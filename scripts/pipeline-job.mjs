// Local development controls until the authenticated API and mando wrapper are implemented.
import { JobRepository, jobRequest } from '../src/pipeline/jobs/repository.ts';
import { SupabaseStore, assertAllowedTarget } from '../src/pipeline/store/supabase.ts';
import { loadSectionScope } from '../src/pipeline/section-scope.ts';

async function main() {
  const [command,target,...args]=process.argv.slice(2);
  const env=process.env,url=env.PIPELINE_SUPABASE_URL,key=env.PIPELINE_SUPABASE_KEY;
  if (!url || !key) throw Error('Set local PIPELINE_SUPABASE_URL and PIPELINE_SUPABASE_KEY');
  assertAllowedTarget(url,undefined); // Deliberately refuses remote targets, even with an allowance.
  const repo=new JobRepository(url,key);
  if (['cancel','resume','status'].includes(command)) {
    if (!target || args.length) throw Error('Usage: pipeline-job status|cancel|resume <job-id>');
    if(command!=='status') return repo[command](target);
    const {data,error}=await repo.db.from('pipeline_jobs').select('*').eq('id',target).single();
    if(error) throw Error(error.message); return data;
  }
  if(command!=='create' || !['company','slice'].includes(target)) throw Error('Usage: pipeline-job create company <id>|slice <1-10> [--max-companies N] [--max-runtime N] [--max-ai USD] [--max-treg USD] [--no-llm] [--no-treg]');
  const [scope,...flags]=args, opts={};
  for(let i=0;i<flags.length;i++) {
    const flag=flags[i];
    if(!['--max-companies','--max-runtime','--max-ai','--max-treg','--no-llm','--no-treg'].includes(flag) || flag in opts) throw Error('Unknown or repeated option');
    opts[flag]=flag.startsWith('--no-')?true:Number(flags[++i]);
    if(typeof opts[flag]==='number' && !Number.isFinite(opts[flag])) throw Error('Invalid numeric option');
  }
  const store=new SupabaseStore(url,key);
  let assignment=null;
  if(target==='slice') { const slice=loadSectionScope(Number(scope)); await store.ensureSection(slice); assignment=slice.version; }
  const {data,error}=await repo.db.from('pipeline_jobs').insert({requested_by:'local-developer',kind:target,
    company_id:target==='company'?scope:null,slice_number:target==='slice'?Number(scope):null,assignment_version:assignment,
    request:jobRequest.parse({no_llm:!!opts['--no-llm'],no_treg:!!opts['--no-treg']}),
    max_companies:opts['--max-companies']??1,max_runtime_seconds:opts['--max-runtime']??300,
    max_ai_usd:opts['--max-ai']??0,max_treg_usd:opts['--max-treg']??0}).select('id,status').single();
  if(error) throw Error(error.message); return data;
}
main().then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{console.error(error.message);process.exitCode=1;});
