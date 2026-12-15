import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { hashAgentKey } from '../../src/server/agent-auth.ts';
import { handlePipelineJob as handle } from '../../src/server/pipeline-jobs-api.ts';

const handlePipelineJob = (request, operation, environment) => handle(request, operation, environment, keys);

// Key checks are covered against real Postgres in tests/agent-api-keys.test.mjs; this fake store
// stands in for them so these tests can focus on job behaviour.
const token = `mando_operator_${'a'.repeat(43)}`;
const operatorKeyId = randomUUID();
const keys = {
  findByHash: async hash => hash === hashAgentKey(token) ? { id: operatorKeyId, kind: 'operator', revoked_at: null } : null,
  consumeQuota: async () => 0,
};
const env = {
  PIPELINE_WORKER_MODE: 'staging',
  PIPELINE_SUPABASE_URL: 'https://job-api-fixture.supabase.co',
  PIPELINE_SUPABASE_KEY: 'test-key',
  PIPELINE_STAGING_PROJECT_REF: 'job-api-fixture',
  PIPELINE_ALLOW_REMOTE: 'job-api-fixture',
};

function request(body, auth = token) {
  return new Request('http://localhost/api/pipeline/jobs', {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('auth and validation reject requests before hitting Supabase', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected fetch'); });
  assert.equal((await handlePipelineJob(request({}, 'wrong'), { type: 'create' }, env)).status, 401);
  assert.equal((await handlePipelineJob(request({}), { type: 'create' }, {})).status, 503);
  assert.equal((await handlePipelineJob(request({ kind: 'full' }), { type: 'create' }, env)).status, 400);
  assert.equal((await handlePipelineJob(request({ kind: 'slice', slice_number: 11 }), { type: 'create' }, env)).status, 400);
  assert.equal((await handlePipelineJob(request(undefined), { type: 'status', id: 'bad' }, env)).status, 400);
  assert.equal(upstream.mock.callCount(), 0);
});

test('create queues a company with bounded defaults on the approved staging database', async (t) => {
  const id = randomUUID();
  const companyId = randomUUID();
  const upstream = t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(String(input), `${env.PIPELINE_SUPABASE_URL}/rest/v1/pipeline_jobs?select=id%2Cstatus`);
    assert.deepEqual(JSON.parse(init.body), {
      kind: 'company', company_id: companyId, slice_number: null,
      request: { no_llm: true, no_treg: true, top_n: 3 },
      max_companies: 1, max_runtime_seconds: 300, max_ai_usd: 0, max_treg_usd: 0,
      requested_by: operatorKeyId, assignment_version: null,
    });
    return Response.json({ id, status: 'queued' });
  });
  const result = await handlePipelineJob(request({
    kind: 'company', company_id: companyId, request: { no_llm: true, no_treg: true, top_n: 3 },
  }), { type: 'create' }, env);
  assert.equal(result.status, 202);
  assert.equal(result.headers.get('location'), `/api/pipeline/jobs/${id}`);
  assert.deepEqual(await result.json(), { id, status: 'queued' });
  assert.equal(upstream.mock.callCount(), 1);
});

test('status excludes ownership tokens and controls use atomic RPCs', async (t) => {
  const id = randomUUID();
  let found = true;
  const upstream = t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/pipeline_jobs')) {
      const fields = url.searchParams.get('select').split(',');
      assert.ok(fields.includes('result_summary'));
      assert.ok(!fields.includes('*') && !fields.includes('claim_token'));
      assert.equal(url.searchParams.get('id'), `eq.${id}`);
      return Response.json(found ? [{ id, status: 'running' }] : []);
    }
    assert.deepEqual(JSON.parse(init.body), { p_job_id: id });
    if (url.pathname.endsWith('/cancel_pipeline_job')) {
      return Response.json({ id, status: 'running', cancel_requested_at: 'now', claim_token: 'internal' });
    }
    assert.ok(url.pathname.endsWith('/resume_pipeline_job'));
    return Response.json({ message: 'Only failed or cancelled executable jobs can be resumed' }, { status: 400 });
  });

  const status = await handlePipelineJob(request(undefined), { type: 'status', id }, env);
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await status.json(), { id, status: 'running' });

  const cancelled = await handlePipelineJob(request({}), { type: 'control', id, action: 'cancel' }, env);
  assert.deepEqual(await cancelled.json(), { id, status: 'running', cancel_requested_at: 'now' });
  const conflict = await handlePipelineJob(request({}), { type: 'control', id, action: 'resume' }, env);
  assert.equal(conflict.status, 409);

  found = false;
  const missing = await handlePipelineJob(request(undefined), { type: 'status', id }, env);
  assert.equal(missing.status, 404);
  assert.equal(upstream.mock.callCount(), 6);
});

test('slice creation pins and verifies the frozen assignment before queueing', async (t) => {
  const id = randomUUID();
  let manifest;
  const issuers = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const path = new URL(input).pathname;
    if (path.endsWith('/pipeline_section_manifests')) {
      if (init.method === 'GET') return Response.json(manifest);
      manifest = JSON.parse(init.body);
      return new Response(null, { status: 201 });
    }
    if (path.endsWith('/pipeline_section_issuers')) {
      if (init.method === 'GET') return Response.json(issuers);
      issuers.push(...JSON.parse(init.body));
      return new Response(null, { status: 201 });
    }
    assert.ok(path.endsWith('/pipeline_jobs'));
    assert.ok(issuers.length > 0 && issuers.every(row => row.section === 1));
    const body = JSON.parse(init.body);
    assert.equal(body.assignment_version, manifest.version);
    assert.equal(body.slice_number, 1);
    return Response.json({ id, status: 'queued' });
  });
  const result = await handlePipelineJob(request({ kind: 'slice', slice_number: 1 }), { type: 'create' }, env);
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { id, status: 'queued' });
});
