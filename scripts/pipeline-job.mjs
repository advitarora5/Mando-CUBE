// Explicit local/staging development controls until the authenticated API exists.
import { JobRepository } from '../src/pipeline/jobs/repository.ts';
import { SupabaseStore } from '../src/pipeline/store/supabase.ts';
import { loadSectionScope } from '../src/pipeline/section-scope.ts';
import { parseJobControl } from '../src/pipeline/jobs/controls.ts';
import { jobControlDatabase } from '../src/pipeline/jobs/config.ts';

async function main() {
  // Validate every argument and target before any manifest registration or database request.
  const parsed=parseJobControl(process.argv.slice(2));
  const {url,key,allowRemote}=jobControlDatabase(process.env,parsed.staging);
  const repo=new JobRepository(url,key,allowRemote);
  if (parsed.command!=='create') {
    if(parsed.command!=='status') return repo[parsed.command](parsed.id);
    const {data,error}=await repo.db.from('pipeline_jobs').select('*').eq('id',parsed.id).single();
    if(error) throw Error(error.message); return data;
  }
  const store=new SupabaseStore(url,key,allowRemote);
  let assignment=null;
  if(parsed.kind==='slice') { const slice=loadSectionScope(parsed.slice_number); await store.ensureSection(slice); assignment=slice.version; }
  const {data,error}=await repo.db.from('pipeline_jobs').insert({requested_by:parsed.staging?'staging-developer':'local-developer',kind:parsed.kind,
    company_id:parsed.company_id,slice_number:parsed.slice_number,assignment_version:assignment,request:parsed.request,
    max_companies:parsed.max_companies,max_runtime_seconds:parsed.max_runtime_seconds,
    max_ai_usd:parsed.max_ai_usd,max_treg_usd:parsed.max_treg_usd}).select('id,status').single();
  if(error) throw Error(error.message);
  return {...data,mode:parsed.staging?'staging':'local',database_target:new URL(url).hostname};
}
main().then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{console.error(error.message);process.exitCode=1;});
