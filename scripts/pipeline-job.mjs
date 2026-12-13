// Direct database controls for local and staging development.
import { JobRepository } from '../src/pipeline/jobs/repository.ts';
import { queueJob } from '../src/pipeline/jobs/queue.ts';
import { parseJobControl } from '../src/pipeline/jobs/controls.ts';
import { jobControlDatabase } from '../src/pipeline/jobs/config.ts';

async function main() {
  // Validate every argument and target before any manifest registration or database request.
  const parsed=parseJobControl(process.argv.slice(2));
  const {url,key,allowRemote}=jobControlDatabase(process.env,parsed.staging);
  const repo=new JobRepository(url,key,allowRemote);
  if (parsed.command !== 'create') {
    if(parsed.command!=='status') return repo[parsed.command](parsed.id);
    const {data,error}=await repo.db.from('pipeline_jobs').select('*').eq('id',parsed.id).single();
    if(error) throw Error(error.message); return data;
  }

  const {data,error}=await queueJob(repo,{url,key,allowRemote},parsed,parsed.staging?'staging-developer':'local-developer');
  if(error) throw Error(error.message);
  return {...data,mode:parsed.staging?'staging':'local',database_target:new URL(url).hostname};
}
main().then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{console.error(error.message);process.exitCode=1;});
