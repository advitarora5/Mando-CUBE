import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { integrationDatabase } from '../helpers/integration-database.mjs';
import { workPipelineJob } from '../../src/pipeline/jobs/worker.ts';
import { JobRepository } from '../../src/pipeline/jobs/repository.ts';
import { SupabaseStore } from '../../src/pipeline/store/supabase.ts';
import { makeCtx, worldFetch, worldTreg, groundedModel, randomNames, worldTenant } from '../ingestion/helpers.mjs';

const {db,skip}=await integrationDatabase();
const check=r=>{assert.ifError(r.error);return r.data;};
// These tests deliberately execute local fixture providers, including when CI runs on Actions.
const env={...process.env,PIPELINE_ALLOW_REMOTE:undefined,GITHUB_ACTIONS:undefined,PIPELINE_WORKER_MODE:'local'};
const context=(names,extra={})=>async store=>({...makeCtx({store,fetch:worldFetch({names}),llm:groundedModel(),treg:worldTreg(),...extra})});
async function fixture(run) {
  const names=randomNames(2),companies=[],jobs=[],versions=new Set();
  try {
    for(const name of names) companies.push(check(await db.from('companies').insert({name,domain:`${worldTenant(name)}.example`}).select().single()));
    const create=async(extra={})=>{
      const job=check(await db.from('pipeline_jobs').insert({kind:'company',company_id:companies[0].id,requested_by:'worker-fixture',
        max_companies:1,max_runtime_seconds:120,max_ai_usd:0,max_treg_usd:0.1,request:{},...extra}).select().single());
      jobs.push(job.id);if(job.assignment_version)versions.add(job.assignment_version);return job;
    };
    await run({names,companies,create});
  } finally {
    for(const id of jobs.toReversed()) {
      for(const table of ['pipeline_job_callbacks','pipeline_job_items','pipeline_job_spend']) check(await db.from(table).delete().eq('job_id',id));
      // Captures are append-only and reference run logs; preserve logs but detach test job IDs.
      check(await db.from('pipeline_runs').update({job_id:null}).eq('job_id',id));
      check(await db.from('pipeline_jobs').delete().eq('id',id));
    }
    for(const company of companies) check(await db.from('companies').delete().eq('id',company.id));
    for(const version of versions) {
      for(const table of ['pipeline_section_captures','pipeline_section_issuers','pipeline_section_manifests']) check(await db.from(table).delete().eq('version',version));
    }
  }
}

test('worker executes real stages against local Supabase and scopes writes to one company', {skip},async()=>fixture(async({names,companies,create})=>{
  const job=await create();
  const result=await workPipelineJob({env,jobId:job.id,context:context(names)});
  assert.equal(result.status,'done',JSON.stringify(result));
  assert.equal(result.stop_reason,'completed');
  const items=check(await db.from('pipeline_job_items').select().eq('job_id',job.id));
  assert.equal(items.filter(i=>i.status==='done').length,6);
  assert.ok(items.every(i=>i.company_id===companies[0].id));
  const scores=check(await db.from('scores').select('id,company_id').in('company_id',companies.map(c=>c.id)));
  assert.ok(scores.some(s=>s.company_id===companies[0].id));
  assert.ok(!scores.some(s=>s.company_id===companies[1].id));
  assert.ok(result.result_summary.top_companies.every(c=>c.id===companies[0].id));
}));

test('slice worker shares the same stages and stops at its durable company limit', {skip},async()=>fixture(async({names,companies,create})=>{
  const version=`worker-slice-${randomUUID()}`;
  const scope={version,section:1,snapshotSha256:'c'.repeat(64),ambiguousNames:[],issuers:names.map((name,i)=>({name,cik:9900000+i}))};
  const base=new SupabaseStore(env.PIPELINE_SUPABASE_URL,env.PIPELINE_SUPABASE_KEY);
  await base.ensureSection(scope);
  const job=await create({kind:'slice',company_id:null,slice_number:1,assignment_version:version,max_companies:1});
  const result=await workPipelineJob({env,jobId:job.id,context:context(names),scope:()=>scope});
  assert.equal(result.status,'done',JSON.stringify(result));
  assert.equal(result.stop_reason,'max_companies');
  assert.equal(result.result_summary.counts.attempted,1);
  const other=check(await db.from('scores').select('id').eq('company_id',companies[1].id));
  assert.equal(other.length,0);
}));

test('shared parent budgets serialize competing reservations and uncertain calls are not repurchased', {skip},async()=>fixture(async({create})=>{
  const version=`worker-budget-${randomUUID()}`;
  check(await db.from('pipeline_section_manifests').insert({version,snapshot_sha256:'f'.repeat(64)}));
  const parent=await create({kind:'full',company_id:null,assignment_version:version,max_ai_usd:0.01});
  const children=[];
  for(let slice=1;slice<=2;slice++) children.push(await create({kind:'slice',company_id:null,assignment_version:version,
    parent_job_id:parent.id,slice_number:slice,max_ai_usd:0.01}));
  const repo=new JobRepository(env.PIPELINE_SUPABASE_URL,env.PIPELINE_SUPABASE_KEY);
  const claims=await Promise.all(children.map(j=>repo.claim(j.id)));
  const reserved=await Promise.allSettled(claims.map(j=>repo.rpc('reserve_pipeline_job_spend',{p_job:j.id,p_token:j.claim_token,p_operation:randomUUID(),p_provider:'ai',p_usd:0.01})));
  assert.equal(reserved.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(reserved.filter(r=>r.status==='rejected').length,1);
  const winner=claims[reserved.findIndex(r=>r.status==='fulfilled')];
  await assert.rejects(repo.rpc('reserve_pipeline_job_spend',{p_job:winner.id,p_token:winner.claim_token,p_operation:randomUUID(),p_provider:'ai',p_usd:0}),/reconciliation/);
}));

test('worker observes cancellation, runtime and paid-provider limits', {skip},async()=>fixture(async({names,create})=>{
  const repo=new JobRepository(env.PIPELINE_SUPABASE_URL,env.PIPELINE_SUPABASE_KEY);
  const cancelled=await create();
  const result=await workPipelineJob({env,jobId:cancelled.id,context:context(names),onStage:async e=>{if(e.stage==='collect')await repo.cancel(cancelled.id);}});
  assert.equal(result.status,'cancelled');
  const timed=await create({max_runtime_seconds:1});
  const expired=await workPipelineJob({env,jobId:timed.id,context:context(names),onStage:async()=>new Promise(resolve=>setTimeout(resolve,1050))});
  assert.equal(expired.stop_reason,'max_runtime');
  const paid=await create({max_ai_usd:0});
  let calls=0;
  const limited=await workPipelineJob({env,jobId:paid.id,context:context(names,{llm:{...groundedModel(),worstCaseUsd:0.01,complete:async r=>{calls++;return groundedModel().complete(r);}}})});
  assert.equal(limited.stop_reason,'max_ai_spend',JSON.stringify(limited));
  assert.equal(calls,0);
  const noTreg=await create({max_treg_usd:0});
  const tregLimited=await workPipelineJob({env,jobId:noTreg.id,context:context(names)});
  assert.equal(tregLimited.stop_reason,'max_treg_spend',JSON.stringify(tregLimited));
}));

test('worker process kill preserves completed checkpoints and replacement resumes', {skip},async()=>fixture(async({names,create})=>{
  const job=await create({max_runtime_seconds:600});
  const code=`
    import {workPipelineJob} from './src/pipeline/jobs/worker.ts';
    import {makeCtx,worldFetch,worldTreg,groundedModel} from './tests/ingestion/helpers.mjs';
    const {id,names}=JSON.parse(process.argv[1]);
    await workPipelineJob({env:process.env,jobId:id,context:async store=>makeCtx({store,fetch:worldFetch({names}),llm:groundedModel(),treg:worldTreg()}),
      onStage:async e=>{if(e.stage==='collect'){console.log('checkpoint-saved');await new Promise(()=>{});}}});
  `;
  const child=spawn(process.execPath,['--input-type=module','-e',code,JSON.stringify({id:job.id,names})],{cwd:process.cwd(),env,stdio:['ignore','pipe','pipe']});
  let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);
  const exited=new Promise(resolve=>child.once('exit',resolve));
  try {
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error(`Child checkpoint timeout: ${stderr}`)),15000);
      let stdout='';
      child.stdout.on('data',chunk=>{stdout+=chunk;if(stdout.includes('checkpoint-saved')){clearTimeout(timer);resolve();}});
      child.once('exit',()=>{clearTimeout(timer);reject(Error(`Worker exited before checkpoint: ${stderr}`));});
    });
    child.kill('SIGKILL');await exited;
    const before=check(await db.from('pipeline_jobs').select().eq('id',job.id).single());
    check(await db.from('pipeline_jobs').update({heartbeat_at:new Date(Date.now()-360000).toISOString(),lease_expires_at:new Date(Date.now()-60000).toISOString()}).eq('id',job.id));
    // Simulated expiry accounts for five minutes; use a larger original budget for this fixture.
    const result=await workPipelineJob({env,jobId:job.id,context:context(names)});
    assert.equal(result.status,'done',JSON.stringify(result));
    assert.equal(result.stop_reason,'completed');
    assert.equal(result.attempt_count,2);
    const old=new SupabaseStore(env.PIPELINE_SUPABASE_URL,env.PIPELINE_SUPABASE_KEY,undefined,{id:job.id,token:before.claim_token});
    await assert.rejects(old.startRun({job:'stale',source_id:null,trigger:'manual'}),/claim is no longer current/);
    const runs=check(await db.from('pipeline_runs').select('job').eq('job_id',job.id));
    assert.equal(runs.filter(r=>r.job.endsWith(':collect')).length,1,'completed collect stage was not repeated');
  } finally {if(child.exitCode===null){child.kill('SIGKILL');await exited;}}
}));
