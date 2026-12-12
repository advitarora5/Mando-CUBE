import { randomUUID } from 'node:crypto';
import type { LLMProvider, PipelineContext, TregTransport } from '../types.ts';
import { JobRepository, type Job } from './repository.ts';

// Reserve at the actual provider boundary: extraction retries each need a separate reservation.
// A lost reply leaves the reservation unresolved, preventing automatic repurchase on resume.
export function jobProviders(ctx: PipelineContext, repo: JobRepository, job: Job, check: () => Promise<void>) {
  const totals = { ai: 0, treg: 0 };
  async function call<T extends { cost_usd: number }>(provider: 'ai' | 'treg', worst: number, run: () => Promise<T>): Promise<T> {
    await check();
    if (!Number.isFinite(worst) || worst<0) throw Error('Provider needs a finite cost ceiling');
    const id = await repo.rpc<string>('reserve_pipeline_job_spend', { p_job: job.id, p_token: job.claim_token,
      p_operation: randomUUID(), p_provider: provider, p_usd: worst });
    const response = await run();
    if (!Number.isFinite(response.cost_usd) || response.cost_usd<0) throw Error('Unknown provider charge; reconciliation required');
    await repo.rpc('settle_pipeline_job_spend', { p_job: job.id, p_token: job.claim_token, p_reservation: id, p_usd: response.cost_usd });
    totals[provider] += response.cost_usd;
    if (response.cost_usd>worst) throw Error('Provider exceeded its cost ceiling; reconciliation required');
    await check();
    return response;
  }
  const llm = ctx.llm;
  if (llm) ctx.llm = { name: llm.name, model: llm.model, worstCaseUsd: llm.worstCaseUsd,
    complete: request => call('ai', llm.worstCaseUsd, async () => {
      const result = await llm.complete({ ...request, signal: ctx.signal });
      // Existing adapters return zero on network failures; that is not proof of zero charge.
      if (!result.ok && /unreachable|timeout/i.test(result.error)) throw Error('Unknown AI charge; reconciliation required');
      return result;
    }) } satisfies LLMProvider;
  const treg = ctx.treg;
  if (treg) ctx.treg = { call: (endpoint, options) => call('treg', Number(options.headers?.['X-Treg-Route-Max-Cost'] ?? 0), async () => {
    const result = await treg.call(endpoint, { ...options, signal: ctx.signal });
    if (!result.ok && (result.status===0 || result.status===202)) throw Error('Unknown treg charge; reconciliation required');
    return result;
  }) } satisfies TregTransport;
  // Legacy stages keep their existing reporting API; reservation/settlement now happens above.
  ctx.spend = { allow: async () => { await check(); return true; }, record: async () => {},
    spent: provider => provider === 'llm' ? totals.ai : provider === 'treg' ? totals.treg : totals.ai+totals.treg };
}
