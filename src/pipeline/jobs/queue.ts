import type { CreateJobRequest } from './controls.ts';
import type { JobRepository } from './repository.ts';
import { loadSectionScope } from '../section-scope.ts';
import { SupabaseStore } from '../store/supabase.ts';

export type JobDatabase = { url: string; key: string; allowRemote?: string };

export async function queueJob(
  repo: JobRepository,
  database: JobDatabase,
  request: CreateJobRequest,
  requestedBy: string,
  manifestUrl?: URL,
) {
  let assignmentVersion = null;
  if (request.kind === 'slice') {
    const { url, key, allowRemote } = database;
    const scope = loadSectionScope(request.slice_number, manifestUrl);
    await new SupabaseStore(url, key, allowRemote).ensureSection(scope);
    assignmentVersion = scope.version;
  }

  return repo.db.from('pipeline_jobs').insert({
    kind: request.kind,
    company_id: request.kind === 'company' ? request.company_id : null,
    slice_number: request.kind === 'slice' ? request.slice_number : null,
    request: request.request,
    max_companies: request.max_companies,
    max_runtime_seconds: request.max_runtime_seconds,
    max_ai_usd: request.max_ai_usd,
    max_treg_usd: request.max_treg_usd,
    requested_by: requestedBy,
    assignment_version: assignmentVersion,
  }).select('id,status').single();
}
