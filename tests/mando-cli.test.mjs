import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/mando.mjs', import.meta.url));
const token = 'test-only-mando-token';

test('mando sends the job API requests and translates API errors into exit failures', async (t) => {
  const id = randomUUID();
  const companyId = randomUUID();
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    requests.push([request.method, request.url, request.headers.authorization, raw && JSON.parse(raw)]);
    const conflict = request.url.endsWith('/resume');
    response.writeHead(conflict ? 409 : 200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(conflict
      ? { error: { message: 'Only failed or cancelled jobs can be resumed.' } }
      : { id, status: 'queued' }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const env = { ...process.env, MANDO_API_URL: `http://127.0.0.1:${server.address().port}`, MANDO_API_TOKEN: token };
  const mando = (...args) => exec(process.execPath, [script, ...args], { env, timeout: 5000 });
  const path = `/api/pipeline/jobs/${id}`;
  const auth = `Bearer ${token}`;

  const result = await mando('run', 'company', companyId, '--top-n', '3', '--no-llm', '--no-treg');
  assert.deepEqual(JSON.parse(result.stdout), { id, status: 'queued' });
  await mando('run', 'slice', '2', '--max-companies', '4', '--max-runtime', '60', '--max-ai', '0.2', '--max-treg', '0.1');
  await mando('status', id);
  await mando('cancel', id);
  await assert.rejects(mando('resume', id), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /HTTP 409: Only failed or cancelled jobs can be resumed/);
    assert.doesNotMatch(error.stderr, new RegExp(token));
    return true;
  });
  await assert.rejects(mando('status', '../bad'), { code: 1 });
  assert.deepEqual(requests, [
    ['POST', '/api/pipeline/jobs', auth,
      { kind: 'company', company_id: companyId, request: { top_n: 3, no_llm: true, no_treg: true } }],
    ['POST', '/api/pipeline/jobs', auth,
      { kind: 'slice', slice_number: 2, request: {}, max_companies: 4, max_runtime_seconds: 60, max_ai_usd: 0.2, max_treg_usd: 0.1 }],
    ['GET', path, auth, ''],
    ['POST', `${path}/cancel`, auth, ''],
    ['POST', `${path}/resume`, auth, ''],
  ]);
});
