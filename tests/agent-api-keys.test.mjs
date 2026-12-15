// Real PostgreSQL (embedded via PGlite), isolated in memory. Key checks and quotas run against the
// replayed migrations; only the pipeline_jobs read itself goes through a mocked Supabase fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { generateAgentKey } from '../src/server/agent-auth.ts';
import { handlePipelineJob } from '../src/server/pipeline-jobs-api.ts';

const env = {
  PIPELINE_WORKER_MODE: 'staging',
  PIPELINE_SUPABASE_URL: 'https://agent-keys-fixture.supabase.co',
  PIPELINE_SUPABASE_KEY: 'test-key',
  PIPELINE_STAGING_PROJECT_REF: 'agent-keys-fixture',
  PIPELINE_ALLOW_REMOTE: 'agent-keys-fixture',
};

function call(key, body) {
  return new Request('http://localhost/api/pipeline/jobs', {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('agent API keys: scoped access, revocation, shared rate limit and hashed storage', async t => {
  const db = new PGlite();
  const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const store = {
    findByHash: async hash => (await one('select id, kind, revoked_at from agent_api_keys where key_hash = $1', [hash])) ?? null,
    consumeQuota: async id => (await one('select consume_api_quota($1) as retry', [id])).retry,
  };
  const createKey = async (kind, name = `${kind} fixture`) => {
    const created = generateAgentKey(kind);
    const row = await one('insert into agent_api_keys(name, kind, key_hash, key_prefix) values ($1, $2, $3, $4) returning id',
      [name, kind, created.hash, created.prefix]);
    return { ...created, id: row.id };
  };
  const jobId = randomUUID();
  const handle = (key, operation, body) => handlePipelineJob(call(key, body), operation, env, store);
  t.mock.method(globalThis, 'fetch', async input => {
    assert.ok(new URL(input).pathname.endsWith('/pipeline_jobs'), 'only the job read should reach Supabase');
    return Response.json([{ id: jobId, status: 'running' }]);
  });

  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls; grant usage on schema public to service_role;');
    const directory = new URL('../supabase/migrations/', import.meta.url);
    for (const filename of readdirSync(directory).filter(f => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(new URL(filename, directory), 'utf8'));
    }
    const status = { type: 'status', id: jobId };
    const createJob = { type: 'create' };
    const companyJob = { kind: 'company', company_id: randomUUID() };
    const keys = [];

    await t.test('public roles cannot read keys or spend quota', async () => {
      for (const role of ['anon', 'authenticated']) {
        await db.exec(`set role ${role}`);
        try {
          for (const table of ['agent_api_keys', 'agent_api_usage']) {
            await assert.rejects(db.query(`select * from ${table}`), /permission denied/);
          }
          await assert.rejects(db.query('select consume_api_quota($1)', [randomUUID()]), /permission denied/);
        } finally { await db.exec('reset role'); }
      }
      const flags = (await db.query(`select relrowsecurity from pg_class where oid in ('agent_api_keys'::regclass, 'agent_api_usage'::regclass)`)).rows;
      assert.ok(flags.every(row => row.relrowsecurity));
    });

    // Everything below runs as the server's service role, as the deployed API does.
    await db.exec('set role service_role');

    await t.test('a read key gets 200 on job status and 403 on job creation', async () => {
      const read = await createKey('read');
      keys.push(read);
      const ok = await handle(read.key, status);
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { id: jobId, status: 'running' });
      const forbidden = await handle(read.key, createJob, companyJob);
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.headers.get('cache-control'), 'no-store');
      assert.equal((await forbidden.json()).error.code, 'forbidden');
      assert.equal((await handle(read.key, { type: 'control', id: jobId, action: 'cancel' }, {})).status, 403);
      assert.ok((await one('select last_used_at from agent_api_keys where id = $1', [read.id])).last_used_at);
    });

    await t.test('missing, unknown and revoked keys get 401', async () => {
      const revoked = await createKey('operator');
      keys.push(revoked);
      assert.equal((await handle(revoked.key, status)).status, 200);
      await db.query('update agent_api_keys set revoked_at = now() where id = $1', [revoked.id]);
      const denied = await handle(revoked.key, status);
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual(Object.keys((await denied.json()).error), ['code', 'message']);
      assert.equal((await handle('', status)).status, 401);
      assert.equal((await handle(generateAgentKey('operator').key, status)).status, 401);
      assert.equal(await store.consumeQuota(revoked.id), null, 'quota refuses a key revoked after lookup');
    });

    await t.test('the 61st request in a minute gets 429 with Retry-After', async () => {
      // Avoid starting near a minute boundary, where the window would reset mid-test.
      const seconds = new Date().getSeconds();
      if (seconds > 50) await sleep((61 - seconds) * 1000);
      const limited = await createKey('read', 'rate fixture');
      keys.push(limited);
      for (let i = 1; i <= 60; i++) assert.equal((await handle(limited.key, status)).status, 200, `request ${i}`);
      const blocked = await handle(limited.key, status);
      assert.equal(blocked.status, 429);
      const retry = Number(blocked.headers.get('retry-after'));
      assert.ok(retry >= 1 && retry <= 60, `Retry-After ${retry}`);
      assert.equal(blocked.headers.get('cache-control'), 'no-store');
      assert.equal((await one('select request_count from agent_api_usage where key_id = $1', [limited.id])).request_count, 61);
      assert.equal((await handle(keys[0].key, status)).status, 200, 'limits are per key');
    });

    await t.test('the database never holds a raw key', async () => {
      const dump = (await db.query(`select row_to_json(k)::text as row from agent_api_keys k
        union all select row_to_json(u)::text from agent_api_usage u`)).rows.map(r => r.row).join('\n');
      for (const { key, hash } of keys) {
        assert.ok(!dump.includes(key.slice(-43)), 'no raw secret');
        assert.ok(dump.includes(hash), 'only the hash');
      }
      await assert.rejects(db.query(`insert into agent_api_keys(name, kind, key_hash, key_prefix) values ('raw', 'read', $1, 'mando_read_abcdefgh')`,
        [generateAgentKey('read').key]), /check constraint/);
    });
  } finally { await db.close(); }
});
