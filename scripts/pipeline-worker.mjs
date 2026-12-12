import { workPipelineJob } from '../src/pipeline/jobs/worker.ts';

const args=process.argv.slice(2);
if (!(args.length===0 || (args.length===2 && args[0]==='--job-id' && /^[0-9a-f-]{36}$/i.test(args[1])))) {
  console.error('Usage: pipeline-worker [--job-id <uuid>]'); process.exitCode=1;
} else {
  const stop=new AbortController();
  const cancel=()=>stop.abort(Error('Worker interrupted'));
  process.once('SIGINT',cancel); process.once('SIGTERM',cancel);
  try {
    const job=await workPipelineJob({env:process.env,jobId:args[1],signal:stop.signal});
    console.log(JSON.stringify(job ? {job_id:job.id,status:job.status,result:job.result_summary} : {status:'idle'}));
    if (job?.status==='failed') process.exitCode=1;
  } catch(error) { console.error(error.message); process.exitCode=1; }
  finally { process.removeListener('SIGINT',cancel); process.removeListener('SIGTERM',cancel); }
}
