// PostgREST/independent connection coverage; CI's disposable Supabase runs this automatically.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { integrationDatabase } from '../helpers/integration-database.mjs';

const { db, skip } = await integrationDatabase();

test('independent worker requests claim a durable job once and reject a replaced token', { skip }, async () => {
  const clients = Array.from({ length: 8 }, () => createClient(process.env.PIPELINE_SUPABASE_URL,
    process.env.PIPELINE_SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }));
  const version = `jobs-test-${randomUUID()}`;
  const check = response => { assert.ifError(response.error); return response.data; };
  let job;
  try {
    check(await db.from('pipeline_section_manifests').insert({ version, snapshot_sha256: 'd'.repeat(64) }));
    job = check(await db.from('pipeline_jobs').insert({ kind: 'slice', slice_number: 1,
      assignment_version: version, requested_by: 'integration-fixture', max_companies: 1, max_runtime_seconds: 600,
      callback_url: 'https://fixture.example/callback' }).select().single());
    const claims = (await Promise.all(clients.map(client => client.rpc('claim_pipeline_job', { p_job_id: job.id })))).map(check);
    // PostgREST represents a null composite as either null or an object of null fields.
    const winners = claims.filter(claim => claim?.id);
    assert.equal(winners.length, 1);
    const first = winners[0];
    check(await db.from('pipeline_jobs').update({ heartbeat_at: new Date(Date.now() - 360000).toISOString(),
      lease_expires_at: new Date(Date.now() - 60000).toISOString() }).eq('id', job.id));
    const replacement = check(await clients[1].rpc('claim_pipeline_job', { p_job_id: job.id }));
    assert.notEqual(replacement.claim_token, first.claim_token);
    assert.equal(replacement.attempt_count, 2);
    const stale = await clients[0].rpc('finish_pipeline_job', { p_job_id: job.id, p_token: first.claim_token,
      p_status: 'done', p_stop_reason: 'completed' });
    assert.match(stale.error?.message ?? '', /no longer current/);
    check(await clients[1].rpc('finish_pipeline_job', { p_job_id: job.id, p_token: replacement.claim_token,
      p_status: 'done', p_stop_reason: 'completed', p_result: { counts: { completed: 1 } } }));
    const callbacks = check(await db.from('pipeline_job_callbacks').select().eq('job_id', job.id));
    assert.equal(callbacks.length, 1);
    assert.equal(callbacks[0].payload.status, 'done');
  } finally {
    if (job) {
      check(await db.from('pipeline_job_callbacks').delete().eq('job_id', job.id));
      check(await db.from('pipeline_jobs').delete().eq('id', job.id));
    }
    check(await db.from('pipeline_section_manifests').delete().eq('version', version));
  }
});

test('local API preserves checkpoints and spend across resume, cancels jobs, and queues callbacks', { skip }, async () => {
  const version = `jobs-lifecycle-${randomUUID()}`, ids = [];
  const check = response => { assert.ifError(response.error); return response.data; };
  const rpc = async (name, args) => check(await db.rpc(name, args));
  const create = async (extra = {}) => {
    const job = check(await db.from('pipeline_jobs').insert({ kind: 'slice', slice_number: 1,
      assignment_version: version, requested_by: 'integration-fixture', max_companies: 10, max_runtime_seconds: 600,
      callback_url: 'https://fixture.example/callback', ...extra }).select().single());
    ids.push(job.id);
    return job;
  };
  try {
    check(await db.from('pipeline_section_manifests').insert({ version, snapshot_sha256: 'b'.repeat(64) }));
    const job = await create();
    const claim = await rpc('claim_pipeline_job', { p_job_id: job.id });
    const heartbeat = await rpc('heartbeat_pipeline_job', { p_job_id: job.id, p_token: claim.claim_token,
      p_progress: { stage: 'extract', attempted: 1 } });
    assert.deepEqual(heartbeat.progress, { stage: 'extract', attempted: 1 });
    const checkpoint = { p_job_id: job.id, p_token: claim.claim_token, p_item_key: 'cik:123',
      p_stage: 'collect', p_status: 'done', p_checkpoint: { saved: true } };
    await rpc('checkpoint_pipeline_job', checkpoint);
    await rpc('checkpoint_pipeline_job', { ...checkpoint, p_status: 'pending', p_checkpoint: {} });
    check(await db.from('pipeline_job_spend').insert({ job_id: job.id, provider: 'ai', operation_key: 'check:123', reserved_usd: 0.01 }));
    await rpc('finish_pipeline_job', { p_job_id: job.id, p_token: claim.claim_token,
      p_status: 'failed', p_stop_reason: 'error', p_error: 'Fictional source outage' });
    const resumed = await rpc('resume_pipeline_job', { p_job_id: job.id });
    assert.equal(resumed.status, 'queued');
    assert.equal(resumed.attempt_count, 1);
    assert.ok(Number(resumed.runtime_seconds) >= 0);
    const items = check(await db.from('pipeline_job_items').select().eq('job_id', job.id));
    assert.equal(items.length, 1);
    assert.equal(items[0].status, 'done');
    assert.deepEqual(items[0].checkpoint, { saved: true });
    const spending = check(await db.from('pipeline_job_spend').select().eq('job_id', job.id));
    assert.equal(spending.length, 1);
    assert.equal(spending[0].status, 'reserved');
    const second = await rpc('claim_pipeline_job', { p_job_id: job.id });
    assert.equal(second.attempt_count, 2);
    const invalid = await db.rpc('finish_pipeline_job', { p_job_id: job.id, p_token: second.claim_token,
      p_status: 'done', p_stop_reason: 'error' });
    assert.ok(invalid.error, 'invalid outcome must roll back');
    assert.equal(check(await db.from('pipeline_jobs').select('status').eq('id', job.id).single()).status, 'running');
    const cancelling = await rpc('cancel_pipeline_job', { p_job_id: job.id });
    assert.equal(cancelling.status, 'running');
    assert.ok(cancelling.cancel_requested_at);
    await rpc('finish_pipeline_job', { p_job_id: job.id, p_token: second.claim_token,
      p_status: 'cancelled', p_stop_reason: 'cancelled', p_result: { counts: { completed: 1 } } });
    const events = check(await db.from('pipeline_job_callbacks').select().eq('job_id', job.id).order('attempt_number'));
    assert.deepEqual(events.map(event => event.payload.status), ['failed', 'cancelled']);
    assert.deepEqual(events.map(event => event.attempt_number), [1, 2]);

    const parent = await create({ kind: 'full', slice_number: null });
    for (let slice = 1; slice <= 10; slice++) await create({ parent_job_id: parent.id, slice_number: slice });
    const invalidSlice = await db.from('pipeline_jobs').insert({ kind: 'slice', slice_number: 11,
      assignment_version: version, requested_by: 'integration-fixture', max_companies: 1, max_runtime_seconds: 600 });
    assert.ok(invalidSlice.error);
    const coordinatorClaim = await rpc('claim_pipeline_job', { p_job_id: parent.id });
    assert.ok(!coordinatorClaim?.id);
    await rpc('cancel_pipeline_job', { p_job_id: parent.id });
    const children = check(await db.from('pipeline_jobs').select('status').eq('parent_job_id', parent.id));
    assert.equal(children.length, 10);
    assert.ok(children.every(child => child.status === 'cancelled'));
  } finally {
    if (ids.length) {
      for (const table of ['pipeline_job_callbacks', 'pipeline_job_items', 'pipeline_job_spend']) {
        check(await db.from(table).delete().in('job_id', ids));
      }
      // Children precede parents to preserve foreign keys throughout cleanup.
      for (const id of ids.toReversed()) check(await db.from('pipeline_jobs').delete().eq('id', id));
    }
    check(await db.from('pipeline_section_manifests').delete().eq('version', version));
  }
});
