import test from 'node:test';
import assert from 'node:assert/strict';
import { corporateIdentityLinks, prepareIdentityCase } from '../../src/pipeline/identity-evidence.ts';
import { verifyIdentity } from '../../src/pipeline/identity.ts';
import { identityAttemptDiagnostics } from '../../src/pipeline/identity-diagnostics.ts';
import { WebsiteHttp } from '../../src/pipeline/website.ts';
import { makeCtx, fakeFetch, response } from './helpers.mjs';

const now = new Date('2026-11-16T12:00:00Z');
const target = { id: 'recovery', target_name: 'Fernhill', corporate_url: 'https://fernhill.com/', site: { tenant: 'fernhill', pod: 'wd1', site: 'External' }, review_id: null };
const html = body => response(200, `<html>${body}</html>`, { 'content-type': 'text/html' });
const jobRoutes = [
  { match: /\/jobs$/, respond: () => response(200, { jobPostings: [{ externalPath: '/job/Role_1' }] }) },
  { match: /\/job\/Role_1$/, respond: () => response(200, { hiringOrganization: { name: 'Fernhill LLC' }, jobPostingInfo: { title: 'Manager', jobDescription: 'Fernhill is hiring.' } }) },
];

test('corporate evidence links are same-host, bounded, deduplicated and strip tracking', () => {
  assert.deepEqual(corporateIdentityLinks('<a href="/about?track=1#team">About us</a><a href="/about">About</a><a href="https://eeoc.gov/">Legal</a><a href="http://fernhill.com/legal">Legal</a><a href="/careers">Careers</a><a href="/privacy">Privacy</a>', target.corporate_url),
    ['https://fernhill.com/about', 'https://fernhill.com/careers']);
});

test('live recovery replaces a thin homepage with linked official employer evidence', async () => {
  const ctx = makeCtx({ now: () => now, fetch: fakeFetch([
    { match: /^https:\/\/fernhill.com\/$/, respond: () => html('<a href="/about">About</a>') },
    { match: /fernhill.com\/about$/, respond: () => html('<h1>Fernhill LLC</h1>' + 'Fernhill designs industrial electrical equipment and operates manufacturing facilities. '.repeat(4)) },
    ...jobRoutes,
  ]) });
  const packet = await prepareIdentityCase(ctx, target, new WebsiteHttp(ctx), { refreshJobs: true, recoverCorporatePages: true });
  assert.equal(packet.sources.length, 2);
  assert.equal(packet.sources[0].url, 'https://fernhill.com/about');
  assert.match(packet.sources[0].text, /Fernhill LLC/);
  assert.deepEqual(packet.errors, []);
});

test('unrecovered interstitials stay insufficient input and never reach the model', async () => {
  const ctx = makeCtx({ now: () => now, fetch: fakeFetch([
    { match: /^https:\/\/fernhill.com\/$/, respond: () => html('Click here to enter') }, ...jobRoutes,
  ]) });
  const packet = await prepareIdentityCase(ctx, target, new WebsiteHttp(ctx), { refreshJobs: true, recoverCorporatePages: true });
  assert.equal(packet.sources.filter(source => source.side === 'corporate').length, 0);
  const result = await verifyIdentity(packet, { name: 'ollama', model: 'test', worstCaseUsd: 0, complete: () => { throw Error('Model must not be called'); } }, 'test', now);
  assert.equal(result.status, 'insufficient_input');
  assert.ok(identityAttemptDiagnostics(packet, result).failure_codes.includes('thin_corporate_evidence'));
});

test('recovery respects robots and refuses off-host redirects before fetching the destination', async () => {
  const ctx = makeCtx({ now: () => now, fetch: fakeFetch([
    { match: /^https:\/\/fernhill.com\/robots.txt$/, respond: () => response(200, 'User-agent: *\nDisallow: /legal') },
    { match: /^https:\/\/fernhill.com\/$/, respond: () => html('<a href="/about">About</a><a href="/legal">Legal</a>') },
    { match: /fernhill.com\/about$/, respond: () => response(302, '', { location: 'https://unrelated.example/about' }) }, ...jobRoutes,
  ]) });
  const packet = await prepareIdentityCase(ctx, target, new WebsiteHttp(ctx), { refreshJobs: true, recoverCorporatePages: true });
  assert.equal(ctx.fetch.calls.some(call => call.url.includes('unrelated.example') || call.url.endsWith('/legal')), false);
  assert.match(packet.errors.join(' '), /off-host redirect/);
  assert.match(packet.errors.join(' '), /disallowed by robots/);
  assert.equal(packet.sources.some(source => source.side === 'corporate'), false);
});

test('attempt diagnostics distinguish policy holds, model failures and company mismatches', () => {
  const packet = { ...target, sources: [{ side: 'corporate', text: 'Corporate' }, { side: 'workday', text: 'Employer' }], errors: [] };
  const base = { status: 'done', verdict: 'different_company', error: null, answer: { consistency_holds: [], explanation: 'Different businesses' } };
  assert.deepEqual(identityAttemptDiagnostics(packet, base).failure_codes, ['model_company_mismatch']);
  assert.deepEqual(identityAttemptDiagnostics(packet, { ...base, verdict: 'insufficient_evidence', answer: { ...base.answer, consistency_holds: ['DBA account scope unclear'] } }).failure_codes, ['identity_policy_hold']);
  assert.deepEqual(identityAttemptDiagnostics(packet, { ...base, status: 'model_error', answer: null, error: 'timeout' }).failure_codes, ['model_error']);
});

test('evidence recovery shares the caller request budget and leaves exhausted checks held', async () => {
  const ctx = makeCtx({ now: () => now, fetch: fakeFetch([
    { match: /^https:\/\/fernhill.com\/$/, respond: () => html('<a href="/about">About</a><a href="/careers">Careers</a>') }, ...jobRoutes,
  ]) });
  const http = new WebsiteHttp(ctx, 2);
  const packet = await prepareIdentityCase(ctx, target, http, { refreshJobs: true, recoverCorporatePages: true });
  assert.equal(http.requests, 2);
  assert.equal(ctx.fetch.calls.length, 2);
  assert.equal(packet.sources.length, 0);
  assert.match(packet.errors.join(' '), /request cap reached/);
});
