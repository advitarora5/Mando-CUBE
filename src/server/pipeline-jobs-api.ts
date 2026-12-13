import { createHash, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { jobControlDatabase } from '../pipeline/jobs/config.ts';
import { createJobRequest } from '../pipeline/jobs/controls.ts';
import { queueJob } from '../pipeline/jobs/queue.ts';
import { JobRepository } from '../pipeline/jobs/repository.ts';

const jobId = z.uuid();
const jobFields = 'id,kind,company_id,slice_number,assignment_version,status,request,progress,max_companies,max_runtime_seconds,max_ai_usd,max_treg_usd,runtime_seconds,created_at,started_at,finished_at,cancel_requested_at,attempt_count,stop_reason,last_error,result_summary';
const headers = { 'Cache-Control': 'no-store' };

function failure(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, {
    status,
    headers: status === 401 ? { ...headers, 'WWW-Authenticate': 'Bearer' } : headers,
  });
}

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

type Operation = { type: 'create' } | { type: 'status'; id: string } | { type: 'control'; id: string; action: string };

export async function handlePipelineJob(request: Request, operation: Operation, env = process.env) {
  const token = env.PIPELINE_JOBS_API_TOKEN;
  if (!token || token.length < 32) {
    return failure(503, 'not_configured', 'Pipeline job API is unavailable.');
  }
  const supplied = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!supplied || !timingSafeEqual(digest(token), digest(supplied))) {
    return failure(401, 'unauthorized', 'A valid bearer token is required.');
  }

  const parsed = operation.type === 'create'
    ? createJobRequest.safeParse(await request.json().catch(() => undefined))
    : jobId.safeParse(operation.id);
  if (!parsed.success) {
    return failure(400, 'invalid_request', parsed.error.issues.map(issue => {
      const field = issue.path.join('.');
      return field ? `${field}: ${issue.message}` : issue.message;
    }).join('; '));
  }
  if (operation.type === 'control' && operation.action !== 'cancel' && operation.action !== 'resume') {
    return failure(404, 'not_found', 'Unknown job action.');
  }

  try {
    const database = jobControlDatabase(env, env.PIPELINE_WORKER_MODE === 'staging');
    const repo = new JobRepository(database.url, database.key, database.allowRemote);
    if (typeof parsed.data !== 'string') {
      const manifestUrl = pathToFileURL(resolve('src/data/sec-sections-v1.json'));
      const { data, error } = await queueJob(repo, database, parsed.data, 'pipeline-api', manifestUrl);
      if (error?.code === '23503' && parsed.data.kind === 'company') {
        return failure(404, 'not_found', 'Company not found.');
      }
      if (error) throw error;
      return Response.json(data, {
        status: 202,
        headers: { ...headers, Location: `/api/pipeline/jobs/${data.id}` },
      });
    }

    const id = parsed.data;
    const { data, error } = await repo.db.from('pipeline_jobs').select(jobFields).eq('id', id).maybeSingle();
    if (error) throw error;
    if (!data) return failure(404, 'not_found', 'Job not found.');
    if (operation.type === 'status' || operation.type === 'create') return Response.json(data, { headers });

    const action = operation.action === 'cancel' ? 'cancel' : 'resume';
    const job = await repo[action](id);
    return Response.json({
      id: job.id,
      status: job.status,
      cancel_requested_at: job.cancel_requested_at,
    }, { headers });
  } catch (error) {
    if (error instanceof Error && error.message === 'resume_pipeline_job: Only failed or cancelled executable jobs can be resumed') {
      return failure(409, 'invalid_transition', 'Only failed or cancelled executable jobs can be resumed.');
    }
    if (error instanceof Error && error.message === 'cancel_pipeline_job: Job not found') {
      return failure(404, 'not_found', 'Job not found.');
    }
    console.error('Pipeline job API operation failed', operation.type);
    return failure(500, 'job_operation_failed', 'Could not complete the pipeline job operation.');
  }
}
