// Real PostgreSQL (embedded via PGlite), isolated in memory. No Docker, credentials or paid calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

test('durable pipeline jobs: migrations, constraints, leases, checkpoints and callbacks', async t => {
  const db = new PGlite();
  const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const job = async id => one('select * from pipeline_jobs where id = $1', [id]);
  const rpc = async (name, args) => one(`select * from ${name}(${args.map((_, i) => `$${i + 1}`).join(',')})`, args);
  const create = async (extra = {}) => {
    const fields = { kind: 'slice', slice_number: 1, assignment_version: 'jobs-test-v1', requested_by: 'fixture',
      max_companies: 10, max_runtime_seconds: 600, ...extra };
    return one(`insert into pipeline_jobs(${Object.keys(fields).join(',')}) values (${Object.keys(fields).map((_, i) => `$${i + 1}`).join(',')}) returning *`, Object.values(fields));
  };
  const expire = async id => db.query(`update pipeline_jobs set heartbeat_at = clock_timestamp() - interval '6 minutes',
    lease_expires_at = clock_timestamp() - interval '1 minute' where id = $1`, [id]);
  try {
    // Replay the actual history, including triggers and grants; don't replace dependencies with mocks.
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls; grant usage on schema public to service_role;');
    const directory = new URL('../supabase/migrations/', import.meta.url);
    for (const filename of readdirSync(directory).filter(f => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(new URL(filename, directory), 'utf8'));
    }
    await db.exec(`insert into pipeline_section_manifests(version, snapshot_sha256) values ('jobs-test-v1', repeat('a',64));`);

    await t.test('scope, parent relationships, limits and idempotency are constrained', async () => {
      for (const extra of [
        { slice_number: 0 }, { slice_number: 11 }, { max_companies: 0 }, { max_runtime_seconds: -1 },
        { max_ai_usd: '-0.01' }, { max_treg_usd: 'NaN' }, { kind: 'company', slice_number: null },
        { status: 'done' }, { callback_url: 'http://localhost/callback' }, { progress: [] },
      ]) await assert.rejects(create(extra));
      const j = await create({ idempotency_key: 'same-request' });
      await assert.rejects(create({ idempotency_key: 'same-request' }), /duplicate key/);
      await create({ requested_by: 'other-agent', idempotency_key: 'same-request' });
      await assert.rejects(db.query('update pipeline_jobs set slice_number = 2 where id = $1', [j.id]), /immutable/);
      const parent = await create({ kind: 'full', slice_number: null });
      for (let number = 1; number <= 10; number++) await create({ parent_job_id: parent.id, slice_number: number });
      await assert.rejects(create({ parent_job_id: parent.id, slice_number: 1 }), /duplicate key/);
      await assert.rejects(create({ parent_job_id: j.id }), /parent must be a full job/);
      await assert.rejects(create({ parent_job_id: parent.id, max_companies: 11 }), /exceed parent/);
      await assert.rejects(create({ parent_job_id: parent.id, assignment_version: 'other-version' }));
      const claimed = await rpc('claim_pipeline_job', [parent.id]);
      assert.equal(claimed.id, null, 'full coordinators are never claimed by processing workers');
    });

    await t.test('one current claim; heartbeat and expired-lease recovery fence the old worker', async () => {
      const j = await create();
      const first = await rpc('claim_pipeline_job', [j.id]);
      assert.equal(first.status, 'running');
      assert.equal(first.attempt_count, 1);
      assert.equal((await rpc('claim_pipeline_job', [j.id])).id, null);
      await assert.rejects(rpc('heartbeat_pipeline_job', [j.id, '00000000-0000-0000-0000-000000000000', {}]), /no longer current/);
      assert.deepEqual((await rpc('heartbeat_pipeline_job', [j.id, first.claim_token, { stage: 'extract', completed: 2 }])).progress,
        { stage: 'extract', completed: 2 });
      await expire(j.id);
      await assert.rejects(rpc('heartbeat_pipeline_job', [j.id, first.claim_token, null]), /no longer current/);
      const second = await rpc('claim_pipeline_job', [j.id]);
      assert.notEqual(second.claim_token, first.claim_token);
      assert.equal(second.attempt_count, 2);
      assert.ok(Number(second.runtime_seconds) >= 300);
      await assert.rejects(rpc('finish_pipeline_job', [j.id, first.claim_token, 'done', 'completed', {}, null]), /no longer current/);
      await assert.rejects(rpc('checkpoint_pipeline_job', [j.id, first.claim_token, 'cik:123', 'collect', 'done', {}, null, null]), /no longer current/);
      await rpc('finish_pipeline_job', [j.id, second.claim_token, 'done', 'completed', { count: 1 }, null]);
      assert.equal((await job(j.id)).claim_token, null);
    });

    await t.test('completed checkpoints and reserved spend survive failure and resume', async () => {
      const j = await create();
      const first = await rpc('claim_pipeline_job', [j.id]);
      await rpc('checkpoint_pipeline_job', [j.id, first.claim_token, 'cik:456', 'collect', 'done', { capture_id: 'fixture' }, null, null]);
      await rpc('checkpoint_pipeline_job', [j.id, first.claim_token, 'cik:456', 'collect', 'pending', {}, null, null]);
      const checkpoint = await one('select * from pipeline_job_items where job_id = $1', [j.id]);
      assert.equal(checkpoint.status, 'done');
      assert.deepEqual(checkpoint.checkpoint, { capture_id: 'fixture' });
      await db.query(`insert into pipeline_job_spend(job_id, operation_key, provider, reserved_usd) values ($1, 'check:456', 'ai', 0.01)`, [j.id]);
      await assert.rejects(db.query(`insert into pipeline_job_spend(job_id, operation_key, provider, reserved_usd) values ($1, 'check:456', 'ai', 0.01)`, [j.id]), /duplicate key/);
      await rpc('finish_pipeline_job', [j.id, first.claim_token, 'failed', 'error', {}, 'Provider failed']);
      const runtime = Number((await job(j.id)).runtime_seconds);
      await rpc('resume_pipeline_job', [j.id]);
      assert.equal((await job(j.id)).attempt_count, 1);
      assert.equal(Number((await job(j.id)).runtime_seconds), runtime);
      assert.equal((await one('select count(*)::int as count from pipeline_job_items where job_id = $1', [j.id])).count, 1);
      assert.equal((await one('select status from pipeline_job_spend where job_id = $1', [j.id])).status, 'reserved');
      assert.equal((await rpc('claim_pipeline_job', [j.id])).attempt_count, 2);
    });

    await t.test('finish and notification enqueue are atomic; retries preserve earlier events', async () => {
      const j = await create({ callback_url: 'https://agent.example/callback' });
      const first = await rpc('claim_pipeline_job', [j.id]);
      await assert.rejects(rpc('finish_pipeline_job', [j.id, first.claim_token, 'done', 'error', {}, null]));
      assert.equal((await job(j.id)).status, 'running');
      assert.equal((await one('select count(*)::int as count from pipeline_job_callbacks where job_id = $1', [j.id])).count, 0);
      await rpc('finish_pipeline_job', [j.id, first.claim_token, 'failed', 'error', { completed: 1 }, 'Source blocked']);
      await rpc('resume_pipeline_job', [j.id]);
      const second = await rpc('claim_pipeline_job', [j.id]);
      const result = { counts: { scored: 2 }, top_companies: [{ id: 'example', score: 80 }] };
      await rpc('finish_pipeline_job', [j.id, second.claim_token, 'done', 'max_companies', result, null]);
      const events = (await db.query('select * from pipeline_job_callbacks where job_id = $1 order by attempt_number', [j.id])).rows;
      assert.deepEqual(events.map(e => e.attempt_number), [1, 2]);
      assert.equal(events[0].payload.status, 'failed');
      assert.deepEqual(events[1].payload.result, result);
      assert.equal(events[1].payload.stop_reason, 'max_companies');
      await assert.rejects(rpc('resume_pipeline_job', [j.id]), /Only failed or cancelled/);
      await assert.rejects(rpc('finish_pipeline_job', [j.id, second.claim_token, 'done', 'completed', {}, null]), /no longer current/);
    });

    await t.test('cancel is immediate for queued/expired jobs, cooperative for active workers', async () => {
      const queued = await create({ callback_url: 'https://agent.example/callback' });
      assert.equal((await rpc('cancel_pipeline_job', [queued.id])).status, 'cancelled');
      assert.equal((await rpc('claim_pipeline_job', [queued.id])).id, null);
      assert.equal((await one('select attempt_number from pipeline_job_callbacks where job_id = $1', [queued.id])).attempt_number, 0);
      await rpc('resume_pipeline_job', [queued.id]);
      const resumed = await rpc('claim_pipeline_job', [queued.id]);
      await rpc('finish_pipeline_job', [queued.id, resumed.claim_token, 'done', 'completed', {}, null]);
      assert.equal((await one('select count(*)::int as count from pipeline_job_callbacks where job_id = $1', [queued.id])).count, 2);
      const active = await create();
      const claim = await rpc('claim_pipeline_job', [active.id]);
      assert.equal((await rpc('cancel_pipeline_job', [active.id])).status, 'running');
      assert.ok((await rpc('heartbeat_pipeline_job', [active.id, claim.claim_token, null])).cancel_requested_at);
      await rpc('finish_pipeline_job', [active.id, claim.claim_token, 'cancelled', 'cancelled', {}, null]);
      const crashed = await create();
      await rpc('claim_pipeline_job', [crashed.id]);
      await expire(crashed.id);
      assert.equal((await rpc('cancel_pipeline_job', [crashed.id])).status, 'cancelled');
      const parent = await create({ kind: 'full', slice_number: null });
      const child = await create({ parent_job_id: parent.id });
      await rpc('cancel_pipeline_job', [parent.id]);
      assert.equal((await job(child.id)).status, 'cancelled');
      assert.equal((await rpc('claim_pipeline_job', [child.id])).id, null);
      const secondParent = await create({ kind: 'full', slice_number: null });
      const activeChild = await create({ parent_job_id: secondParent.id });
      await rpc('claim_pipeline_job', [activeChild.id]);
      await rpc('cancel_pipeline_job', [secondParent.id]);
      assert.equal((await job(activeChild.id)).status, 'running');
      await expire(activeChild.id);
      await rpc('cancel_pipeline_job', [secondParent.id]);
      assert.equal((await job(activeChild.id)).status, 'cancelled', 'repeated parent cancellation sweeps crashed children');
    });

    await t.test('company jobs and stage history retain foreign-key links', async () => {
      const company = await one(`insert into companies(name, domain) values ('Fictional Jobs Fixture', 'jobs-fixture.example') returning id`);
      const j = await create({ kind: 'company', company_id: company.id, slice_number: null, assignment_version: null });
      await db.query(`insert into pipeline_runs(job, trigger, job_id) values ('collect', 'manual', $1)`, [j.id]);
      assert.equal((await one('select job_id from pipeline_runs where job_id = $1', [j.id])).job_id, j.id);
      await assert.rejects(db.query('delete from companies where id = $1', [company.id]), /foreign key/);
    });

    await t.test('public roles cannot access job data or worker RPCs; service role can claim', async () => {
      for (const role of ['anon', 'authenticated']) {
        await db.exec(`set role ${role}`);
        try {
          for (const table of ['pipeline_jobs', 'pipeline_job_items', 'pipeline_job_spend', 'pipeline_job_callbacks']) {
            await assert.rejects(db.query(`select * from ${table}`), /permission denied/);
          }
          await assert.rejects(rpc('claim_pipeline_job', [null]), /permission denied/);
          await assert.rejects(rpc('cancel_pipeline_job', ['00000000-0000-0000-0000-000000000000']), /permission denied/);
        } finally { await db.exec('reset role'); }
      }
      const j = await create();
      await db.exec('set role service_role');
      try { assert.equal((await rpc('claim_pipeline_job', [j.id])).status, 'running'); }
      finally { await db.exec('reset role'); }
      const flags = (await db.query(`select relrowsecurity from pg_class where oid in (
        'pipeline_jobs'::regclass, 'pipeline_job_items'::regclass, 'pipeline_job_spend'::regclass, 'pipeline_job_callbacks'::regclass)`)).rows;
      assert.ok(flags.every(row => row.relrowsecurity));
    });
  } finally { await db.close(); }
});
