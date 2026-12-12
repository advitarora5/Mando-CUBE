import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { assertAllowedTarget } from '../store/supabase.ts';

export const jobRequest = z.object({ no_llm: z.boolean().default(false), no_treg: z.boolean().default(false), top_n: z.number().int().min(1).max(200).default(10) }).strict();
export type Job = {
  id: string; kind: 'company' | 'slice' | 'full'; company_id: string | null; slice_number: number | null;
  assignment_version: string | null; parent_job_id: string | null; request: unknown;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; claim_token: string; runtime_seconds: number;
  max_runtime_seconds: number; max_companies: number; max_ai_usd: number; max_treg_usd: number;
  cancel_requested_at: string | null; attempt_count: number; result_summary: Record<string, unknown>;
};
export type Item = { item_key: string; stage: string; status: string; company_id: string | null; checkpoint: Record<string, unknown> };

export class JobRepository {
  readonly db: SupabaseClient;
  constructor(url: string, key: string, allowRemote?: string) {
    assertAllowedTarget(url, allowRemote);
    this.db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(15000) }) } });
  }
  async rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db.rpc(name, args);
    if (error) throw new Error(`${name}: ${error.message}`);
    return data as T;
  }
  async claim(id?: string): Promise<Job | null> {
    const job = await this.rpc<Job | null>('claim_pipeline_job', { p_job_id: id ?? null });
    return job?.id ? job : null;
  }
  heartbeat(job: Job, progress?: Record<string, unknown>) { return this.rpc<Job>('heartbeat_pipeline_job', { p_job_id: job.id, p_token: job.claim_token, p_progress: progress ?? null }); }
  assert(job: Job) { return this.rpc<Job>('require_pipeline_job_claim', { p_job: job.id, p_token: job.claim_token }); }
  begin(job: Job, key: string) { return this.rpc<boolean>('begin_pipeline_job_item', { p_job: job.id, p_token: job.claim_token, p_key: key }); }
  async items(id: string): Promise<Item[]> {
    const rows: Item[] = [];
    for (let offset=0; ; offset+=1000) {
      const { data, error } = await this.db.from('pipeline_job_items').select('*').eq('job_id',id).order('item_key').order('stage').range(offset,offset+999);
      if (error) throw Error(error.message);
      rows.push(...data); if (data.length<1000) return rows;
    }
  }
  async spending(id: string) {
    const totals={ai_usd:0,treg_usd:0,reserved_ai_usd:0,reserved_treg_usd:0};
    for(let offset=0;;offset+=1000) {
      const {data,error}=await this.db.from('pipeline_job_spend').select('provider,status,actual_usd,reserved_usd').eq('job_id',id).order('id').range(offset,offset+999);
      if(error) throw Error(error.message);
      for(const row of data) {
        const field=row.provider==='ai'?'ai_usd':'treg_usd';
        if(row.status==='settled') totals[field]+=Number(row.actual_usd);
        if(row.status==='reserved') totals[row.provider==='ai'?'reserved_ai_usd':'reserved_treg_usd']+=Number(row.reserved_usd);
      }
      if(data.length<1000) return totals;
    }
  }
  finishStage(job: Job, run: string, key: string, stage: string, company: string | null, result: unknown) {
    return this.rpc('finish_pipeline_job_stage', { p_job: job.id, p_token: job.claim_token, p_run: run, p_key: key, p_stage: stage, p_company: company, p_result: result });
  }
  finish(job: Job, status: string, reason: string, result: Record<string, unknown>, error?: string) {
    return this.rpc<Job>('finish_pipeline_job', { p_job_id: job.id, p_token: job.claim_token, p_status: status, p_stop_reason: reason, p_result: result, p_error: error ?? null });
  }
  cancel(id: string) { return this.rpc<Job>('cancel_pipeline_job', { p_job_id: id }); }
  resume(id: string) { return this.rpc<Job>('resume_pipeline_job', { p_job_id: id }); }
}
