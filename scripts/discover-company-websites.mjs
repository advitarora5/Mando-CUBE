import { createClient } from '@supabase/supabase-js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tregFromEnv } from '../src/pipeline/treg.ts';
import { discoverWebsiteCandidates, websiteEmployerNames } from '../src/pipeline/website-candidates.ts';
import { MAX_IDENTITY_AGE_MS } from '../src/pipeline/identity.ts';

export async function loadWebsiteEmployerNames(db, row, now) {
  const { data: sites, error: siteError } = await db.from('workday_sites').select('*')
    .eq('enabled', true).eq('normalized_name', row.normalized_name);
  if (siteError) throw Error('Could not read Workday website evidence');
  if (!sites.length) return [];
  const { data: captures, error } = await db.from('raw_captures').select('*')
    .eq('http_status', 200).eq('meta->>kind', 'workday_job').eq('meta->>normalized_name', row.normalized_name)
    .gte('fetched_at', new Date(+now - MAX_IDENTITY_AGE_MS).toISOString()).order('fetched_at', { ascending: false }).limit(20);
  if (error) throw Error('Could not read saved employer evidence');
  return websiteEmployerNames(captures, sites, row.candidate_name, now);
}

export async function discoverPendingWebsites({ db, treg, limit, save, now = () => new Date(), loadEmployerNames = loadWebsiteEmployerNames }) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw Error('Website discovery limit must be 1–25');
  const { data, error } = await db.from('review_queue').select('candidate_name,normalized_name,created_at,id')
    .eq('status', 'pending').eq('reason', 'no_website').order('created_at').order('id').limit(limit);
  if (error) throw Error('Could not read pending website candidates');
  const manifest = { version: 1, generated_at: now().toISOString(), candidates: [] };
  save(manifest);
  for (const row of data) {
    const employerNames = await loadEmployerNames(db, row, now());
    manifest.candidates.push(await discoverWebsiteCandidates(treg, row.candidate_name, employerNames));
    save(manifest);
  }
  return manifest;
}

async function main() {
  const args = process.argv.slice(2);
  let limit = 5, output = resolve('var/discovery/website-candidates.json');
  for (let index = 0; index < args.length; index += 2) {
    if (!args[index + 1]) throw Error('Use --limit 1–25 and --output path');
    if (args[index] === '--limit') limit = Number(args[index + 1]);
    else if (args[index] === '--output') output = resolve(args[index + 1]);
    else throw Error('Use --limit 1–25 and --output path');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw Error('Website discovery limit must be 1–25');
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) throw Error('Supabase read credentials required');
  const treg = await tregFromEnv(process.env);
  if (!treg) throw Error('Treg must be configured for free website search');
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });
  const manifest = await discoverPendingWebsites({ db, treg, limit, save: value => {
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  } });
  console.log(JSON.stringify({ companies_searched: manifest.candidates.length, website_hypotheses: manifest.candidates.reduce((sum, row) => sum + row.corporate_urls.length, 0), cost_usd: 0, database_writes: 0, output }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error('Website discovery stopped. Inspect the saved partial manifest; no companies were admitted or edited.'); process.exitCode = 1; });
}
