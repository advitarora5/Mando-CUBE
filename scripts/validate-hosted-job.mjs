// Read-only preflight for the manual Actions workflow. Never claims or creates work.
import {z} from 'zod';
import {workerConfiguration} from '../src/pipeline/jobs/config.ts';
import {JobRepository} from '../src/pipeline/jobs/repository.ts';

async function main() {
  const args=process.argv.slice(2);
  if(args.length!==2 || args[0]!=='--job-id') throw Error('Usage: validate-hosted-job --job-id <uuid>');
  const id=z.uuid().parse(args[1]);
  const config=workerConfiguration(process.env);
  if(!config.hosted) throw Error('Actions job validation requires staging mode');
  const repo=new JobRepository(config.url,config.key,config.allowRemote);
  const {data,error}=await repo.db.from('pipeline_jobs').select('id,kind,max_runtime_seconds').eq('id',id).maybeSingle();
  if(error) throw Error('Cannot read staging job; verify credentials and applied migrations');
  if(!data) throw Error('Job was not found in staging');
  if(!['company','slice'].includes(data.kind)) throw Error('Full jobs require orchestration; select a company or slice job');
  if(!Number.isInteger(data.max_runtime_seconds) || data.max_runtime_seconds<1 || data.max_runtime_seconds>3000)
    throw Error('Manual hosted jobs require a runtime cap from 1 to 3000 seconds');
  console.log(`Validated staging job ${id}`);
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
