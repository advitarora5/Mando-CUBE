import { normalizeName } from '../../domain/ingestion/normalize.ts';
import { contextFromEnv } from '../context.ts';
import { collectStage, extractStage, matchStage, scoreStage, type StageResult } from '../stages.ts';
import { enrichStage } from '../enrich.ts';
import { loadSectionScope, type SectionScope } from '../section-scope.ts';
import { SupabaseStore } from '../store/supabase.ts';
import type { PipelineContext } from '../types.ts';
import { JobRepository, jobRequest, type Job } from './repository.ts';
import { jobProviders } from './providers.ts';
import { workerConfiguration } from './config.ts';

type Account = { key: string; name: string; companyId?: string; cik?: number };
type Options = {
  env: NodeJS.ProcessEnv; jobId?: string; signal?: AbortSignal; heartbeatMs?: number;
  context?: (store: SupabaseStore, job: Job) => Promise<PipelineContext>;
  scope?: (slice: number) => SectionScope;
  onStage?: (event: { item: string; stage: string; job: Job }) => Promise<void>;
};
const empty = (): StageResult => ({ counts: {}, errors: [], blocked: null, requests: 0, llm_spend_usd: 0, treg_spend_usd: 0 });
function merge(a: StageResult,b: StageResult) {
  for (const [key,value] of Object.entries(b.counts)) a.counts[key]=(a.counts[key]??0)+value;
  a.errors.push(...b.errors); a.blocked ||= b.blocked; a.requests+=b.requests;
  a.llm_spend_usd+=b.llm_spend_usd; a.treg_spend_usd+=b.treg_spend_usd; return a;
}

export async function workPipelineJob(options: Options): Promise<Job | null> {
  const config=workerConfiguration(options.env);
  const {url,key}=config;
  const env: NodeJS.ProcessEnv={...options.env,PIPELINE_SUPABASE_URL:url,PIPELINE_SUPABASE_KEY:key,PIPELINE_ALLOW_REMOTE:config.allowRemote};
  // Hosted policy/schema reads happen before claiming work; configuration errors leave the queue untouched.
  if (config.hosted) await new SupabaseStore(url,key,config.allowRemote).settings();
  const repo=new JobRepository(url,key,env.PIPELINE_ALLOW_REMOTE);
  let job=await repo.claim(options.jobId);
  if (!job) return null;
  const controller=new AbortController();
  const signal=options.signal ? AbortSignal.any([controller.signal,options.signal]) : controller.signal;
  const deadline=Date.now()+Math.max(0,job.max_runtime_seconds-Number(job.runtime_seconds))*1000;
  let progress: Record<string,unknown>={}, backgroundError: unknown, heartbeat: Promise<void> | null=null;
  const pulse=async () => {
    job=await repo.heartbeat(job!,progress);
    if (job.cancel_requested_at) { controller.abort(Error('Job cancelled')); }
  };
  const timer=setInterval(() => {
    if (!heartbeat) heartbeat=pulse().catch(error => { backgroundError=error; controller.abort(error); }).finally(() => { heartbeat=null; });
  },options.heartbeatMs??10000);
  const deadlineTimer=setTimeout(() => controller.abort(Error('Job max_runtime')),Math.max(0,deadline-Date.now()));
  const completedCompanies=new Set<string>();
  let failure: unknown, limited=false;
  const check=async () => {
    if (backgroundError) throw backgroundError;
    if (Date.now()>=deadline) throw Error('Job max_runtime');
    signal.throwIfAborted();
    await repo.assert(job!);
  };
  try {
    const request=jobRequest.parse(job.request);
    const base=new SupabaseStore(url,key,env.PIPELINE_ALLOW_REMOTE,{id:job.id,token:job.claim_token});
    let accounts: Account[], scope: SectionScope | undefined;
    if (job.kind==='company') {
      const company=await base.companyById(job.company_id!);
      if (!company) throw Error('Requested company no longer exists');
      accounts=[{key:`company:${company.id}`,name:company.name,companyId:company.id}];
    } else if (job.kind==='slice') {
      scope=(options.scope??loadSectionScope)(job.slice_number!);
      if (scope.version!==job.assignment_version) throw Error('Job assignment version differs from worker snapshot');
      await base.ensureSection(scope);
      accounts=scope.issuers.map(i => ({key:`cik:${i.cik}`,name:i.name,cik:i.cik}));
    } else throw Error('Full jobs are coordinators, not executable jobs');
    const saved=await repo.items(job.id);
    // Resume previously started accounts first, preserving the attempted-company budget.
    const started=new Set(saved.map(i=>i.item_key));
    accounts.sort((a,b)=>Number(started.has(b.key))-Number(started.has(a.key)));
    for (const account of accounts) {
      await check();
      if (!(await repo.begin(job,account.key))) { limited=true; break; }
      const fetchWithSignal: typeof fetch=(input,init) => fetch(input,{...init,signal:AbortSignal.any([signal,AbortSignal.timeout(15000),...(init?.signal?[init.signal]:[])])});
      const store=new SupabaseStore(url,key,env.PIPELINE_ALLOW_REMOTE,{id:job.id,token:job.claim_token,accountName:normalizeName(account.name),fetch:fetchWithSignal});
      const ctx=options.context ? await options.context(store,job) : await contextFromEnv(env,{dryRun:false,store,noLlm:request.no_llm,noTreg:request.no_treg});
      if (!options.context) {
        const settings=await store.settings();
        if (ctx.llm && ctx.llm.worstCaseUsd>0) {
          if (!env.PIPELINE_LLM_INPUT_USD_PER_MTOK || !env.PIPELINE_LLM_OUTPUT_USD_PER_MTOK)
            throw Error('Paid worker requires explicit current model input/output pricing');
          if (Number(job.max_ai_usd)>Math.min(Number(env.PIPELINE_LLM_BUDGET_USD??0),settings.max_llm_spend_usd_per_run))
            throw Error('Job AI cap exceeds configured worker policy');
        }
        if (ctx.treg && Number(job.max_treg_usd)>Number(env.TREG_BUDGET_USD??0.5)) throw Error('Job treg cap exceeds configured worker policy');
      }
      ctx.accountScope={name:account.name,companyId:account.companyId};
      if (scope) { ctx.sectionScope={...scope,issuers:scope.issuers.filter(i=>i.cik===account.cik)}; ctx.sectionIssuer=ctx.sectionScope.issuers[0]; }
      ctx.signal=signal;
      const sourceFetch=ctx.fetch;
      ctx.fetch=(input,init) => { signal.throwIfAborted(); return sourceFetch(input,{...init,signal:AbortSignal.any([signal,AbortSignal.timeout(60000),...(init?.signal?[init.signal]:[])])}); };
      const sleep=ctx.sleep;
      ctx.sleep=async ms => { await check(); await sleep(Math.min(ms,Math.max(0,deadline-Date.now()))); await check(); };
      jobProviders(ctx,repo,job,check);
      const sources=await store.sources();
      const resolver=sources.find(s=>s.id==='workday-site-resolver'),postings=sources.find(s=>s.id==='workday-career-sites');
      if (!resolver?.enabled || !postings?.enabled) throw Error('Enabled Workday resolver and postings sources are required');
      const resolveCompany=async () => {
        const siteIds=[...new Set((await store.workdaySites(false,ctx.sectionScope)).map(s=>s.company_id).filter((id):id is string=>!!id))];
        const found=account.companyId ?? (siteIds.length===1?siteIds[0]:undefined);
        ctx.accountScope!.companyId=found;
        return found??null;
      };
      const stage=async (name: string,run:()=>Promise<StageResult>) => {
        const checkpoint=saved.find(i=>i.item_key===account.key && i.stage===name && ['done','skipped'].includes(i.status));
        if (checkpoint) { if (checkpoint.company_id) ctx.accountScope!.companyId=checkpoint.company_id; return; }
        progress={item:account.key,stage:name,completed:completedCompanies.size};
        await pulse(); await check();
        ctx.runId=await store.startRun({job:`worker:${account.key}:${name}`,source_id:null,trigger:'manual'});
        let result: StageResult;
        try { result=await run(); }
        catch(error) {
          // Preserve an unfinished checkpoint, while making the stage failure visible.
          await repo.assert(job!);
          await store.finishRun(ctx.runId,{...empty(),status:'failed',error:'Stage execution failed'});
          throw error;
        }
        await check();
        if (result.blocked || result.errors.length || result.counts.queued_for_model || result.counts.financials_deferred || result.counts.contact_research_busy) {
          await store.finishRun(ctx.runId,{...result,status:'failed',error:'Stage has unfinished work; retry required'});
          throw Error(result.blocked ?? (result.errors.join(' | ') || 'Stage has unfinished work; retry required'));
        }
        const company=await resolveCompany();
        await repo.finishStage(job!,ctx.runId,account.key,name,company,result);
        await options.onStage?.({item:account.key,stage:name,job:job!});
      };
      await stage('collect',()=>collectStage(ctx,resolver,{limit:1,dryRun:false}));
      await stage('extract',async()=>{
        const result=await extractStage(ctx,{limit:1000,sourceIds:[resolver.id,postings.id]});
        merge(result,await collectStage(ctx,postings,{limit:100,dryRun:false}));
        merge(result,await extractStage(ctx,{limit:1000,sourceIds:[resolver.id,postings.id]}));
        if ((await store.pendingCaptures(1,[resolver.id,postings.id],ctx.sectionScope)).length) result.errors.push('Account extraction remains incomplete');
        return result;
      });
      await stage('identity',()=>matchStage(ctx));
      await stage('match',async()=>{ const r=empty(); r.counts[await resolveCompany()?'matched':'held_for_review']=1; return r; });
      await resolveCompany();
      await stage('score',()=>ctx.accountScope!.companyId ? scoreStage(ctx,{companyIds:[ctx.accountScope!.companyId]}) : Promise.resolve(empty()));
      await stage('enrich',()=>ctx.accountScope!.companyId ? enrichStage(ctx,{maxCompanies:1}) : Promise.resolve(empty()));
      if (ctx.accountScope.companyId) completedCompanies.add(ctx.accountScope.companyId);
    }
  } catch(error) { failure=error; }
  finally { clearInterval(timer); clearTimeout(deadlineTimer); if (heartbeat) await heartbeat; }
  // Include resumed results, and only companies belonging to this job's checkpoints.
  try {
    const items=await repo.items(job.id);
    const ids=[...new Set(items.filter(i=>i.company_id).map(i=>i.company_id!))];
    const results: {id:string;name:string;score:number|null;tier:string|null}[]=[];
    const resultStore=new SupabaseStore(url,key,env.PIPELINE_ALLOW_REMOTE);
    for (const id of ids) {
      const company=await resultStore.companyById(id), score=await resultStore.latestScore(id);
      if (company) results.push({id,name:company.name,score:score?Number(Object.keys(score).filter(k=>k.endsWith('_score')).reduce((sum,k)=>sum+Number(score[k as keyof typeof score]??0),0)):null,tier:score?.tier??null});
    }
    const request=jobRequest.safeParse(job.request);
    const summary={spend:await repo.spending(job.id),counts:{attempted:new Set(items.map(i=>i.item_key)).size,completed:new Set(items.filter(i=>i.stage==='enrich'&&i.status==='done').map(i=>i.item_key)).size},
      top_companies:results.sort((a,b)=>(b.score??-1)-(a.score??-1)).slice(0,request.success?request.data.top_n:10)};
    const latest=await repo.heartbeat(job,progress);
    if (latest.cancel_requested_at || options.signal?.aborted) return await repo.finish(job,'cancelled','cancelled',summary);
    const message=failure instanceof Error?failure.message:String(failure??'');
    const limit=message.match(/\bJob (max_(?:ai_spend|treg_spend|runtime))\b/)?.[1];
    if (limit) return await repo.finish(job,'done',limit,summary);
    if (failure || backgroundError) return await repo.finish(job,'failed','error',summary,message.slice(0,300));
    return await repo.finish(job,'done',limited?'max_companies':'completed',summary);
  } catch(error) {
    // A stale worker must never overwrite the replacement's outcome.
    if (/claim is no longer current/.test(String(error))) throw Error('Worker lost its job claim; unfinished work remains recoverable');
    throw error;
  }
}
