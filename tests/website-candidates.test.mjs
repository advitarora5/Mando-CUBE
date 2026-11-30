import test from 'node:test';
import assert from 'node:assert/strict';
import { corporateCandidateUrl, discoverWebsiteCandidates, parseWebsiteCandidateManifest, searchWebsiteCandidates, websiteEmployerNames } from '../src/pipeline/website-candidates.ts';
import { discoverPendingWebsites } from '../scripts/discover-company-websites.mjs';

test('search candidates preserve paths, remove tracking, reject references and deduplicate hosts', () => {
  const body = { results: [
    { url: 'https://www.eeoc.gov/', title: 'Equal opportunity' },
    { url: 'https://www.linkedin.com/company/college/', title: 'College' },
    { url: 'https://college.edu/about?tracking=123#team', title: 'College' },
    { url: 'https://college.edu/careers', title: 'College careers' },
    { url: 'https://careers.college.edu/', title: 'Careers' },
    { url: 'https://county.gov/', title: 'County government' },
    { url: 'https://fourth.example/', title: 'Fourth' },
  ] };
  assert.deepEqual(searchWebsiteCandidates(body).map(row => row.url), ['https://college.edu/about', 'https://careers.college.edu/', 'https://county.gov/']);
  for (const url of ['http://acme.com/', 'https://user:pass@acme.com/', 'https://acme.com:8443/', 'https://127.0.0.1/', 'https://192.168.1.1/', 'https://host.internal/', 'not a URL']) assert.equal(corporateCandidateUrl(url), null);
  assert.throws(() => searchWebsiteCandidates({ results: [{}] }), /malformed/);
  assert.throws(() => searchWebsiteCandidates({}), /malformed/);
});

test('free discovery makes one capped request, returns hypotheses only and rejects billing/provider failures', async () => {
  const calls = [];
  const treg = { call: async (...args) => { calls.push(args); return { ok: true, cost_usd: 0, body: { results: [{ url: 'https://college.edu/', title: 'College official website' }] } }; } };
  const out = await discoverWebsiteCandidates(treg, 'College');
  assert.deepEqual(out.corporate_urls, ['https://college.edu/']);
  assert.equal(out.status, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'tinyfish.web.search');
  assert.equal(calls[0][1].headers['X-Treg-Route-Max-Cost'], '0');
  assert.equal(calls[0][1].headers['X-Treg-Route-Waterfall'], '0');
  for (const response of [{ ok: true, cost_usd: 0.01 }, { ok: true }, { ok: true, cost_usd: NaN }, { ok: false, cost_usd: 0, error: 'treg HTTP 429' }]) {
    await assert.rejects(() => discoverWebsiteCandidates({ call: async () => response }, 'College'), /zero charge|429/);
  }
});

test('manifest validation rejects malformed, duplicate and unsafe entries', () => {
  const manifest = { version: 1, generated_at: '2026-11-16T12:00:00Z', candidates: [{ name: 'College', corporate_urls: ['https://college.edu/'] }] };
  assert.equal(parseWebsiteCandidateManifest(manifest), manifest);
  for (const value of [null, {}, { ...manifest, version: 2 }, { ...manifest, generated_at: 'invalid' },
    { ...manifest, candidates: [...manifest.candidates, { name: 'College Inc.', corporate_urls: [] }] },
    { ...manifest, candidates: [{ name: 'College', corporate_urls: ['https://127.0.0.1/'] }] }]) assert.throws(() => parseWebsiteCandidateManifest(value));
});

test('read-only backfill selects bounded pending no-website reviews and checkpoints progress', async () => {
  const calls = [], snapshots = [];
  const query = {};
  for (const method of ['select', 'eq', 'order']) query[method] = (...args) => { calls.push([method, ...args]); return query; };
  query.limit = limit => { calls.push(['limit', limit]); return { data: [{ candidate_name: 'College' }], error: null }; };
  const db = { from: table => { assert.equal(table, 'review_queue'); return query; } };
  const treg = { call: async () => ({ ok: true, cost_usd: 0, body: { results: [{ url: 'https://college.edu/', title: 'College' }] } }) };
  const result = await discoverPendingWebsites({ db, treg, limit: 5, loadEmployerNames: async () => [], save: value => snapshots.push(JSON.parse(JSON.stringify(value))) });
  assert.deepEqual(calls.filter(row => row[0] === 'eq'), [['eq', 'status', 'pending'], ['eq', 'reason', 'no_website']]);
  assert.equal(result.candidates.length, 1);
  assert.equal(snapshots[0].candidates.length, 0);
  assert.equal(snapshots[1].candidates.length, 1);
  await assert.rejects(() => discoverPendingWebsites({ db, treg, limit: 26, save() {} }), /1–25/);
});

test('employer names come only from fresh exact enabled Workday job captures', () => {
  const now = new Date('2026-11-17T12:00:00Z');
  const site = { tenant: 'unrelatedslug', pod: 'wd1', site: 'External', normalized_name: 'unrelatedslug', enabled: true };
  const capture = { http_status: 200, url: 'https://unrelatedslug.wd1.myworkdayjobs.com/wday/cxs/unrelatedslug/External/job/Role_1',
    fetched_at: now.toISOString(), meta: { kind: 'workday_job', normalized_name: 'unrelatedslug' },
    body: JSON.stringify({ hiringOrganization: { name: 'Fernhill Legal Services LLP' }, jobPostingInfo: { jobDescription: 'A current role' } }) };
  assert.deepEqual(websiteEmployerNames([capture, capture], [site], 'Unrelatedslug', now), ['Fernhill Legal Services LLP']);
  for (const changed of [{ http_status: 403 }, { url: capture.url.replace('unrelatedslug.wd1', 'other.wd1') },
    { url: capture.url.replace('/External/', '/Other/') }, { fetched_at: '2026-10-01T00:00:00Z' },
    { fetched_at: '2026-11-18T00:00:00Z' }, { meta: { kind: 'workday_job', normalized_name: 'other' } },
    { body: JSON.stringify({ hiringOrganization: { name: 'Injected name' } }) }]) {
    assert.deepEqual(websiteEmployerNames([{ ...capture, ...changed }], [site], 'Unrelatedslug', now), []);
  }
  assert.deepEqual(websiteEmployerNames([capture], [{ ...site, enabled: false }], 'Unrelatedslug', now), []);
});

test('observed legal employer improves the search query without renaming the target or adding a paid call', async () => {
  const calls = [];
  const treg = { call: async (...args) => { calls.push(args); return { ok: true, cost_usd: 0, body: { results: [] } }; } };
  const result = await discoverWebsiteCandidates(treg, 'Unrelatedslug', ['Fernhill Legal Services LLP']);
  assert.equal(result.name, 'Unrelatedslug');
  assert.match(result.query, /^Fernhill Legal Services LLP official/);
  assert.deepEqual(result.employer_names, ['Fernhill Legal Services LLP']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].headers['X-Treg-Route-Max-Cost'], '0');
});
