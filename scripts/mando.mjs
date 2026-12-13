#!/usr/bin/env node

import { parseArgs } from 'node:util';

const usage = `Usage:
  mando run company <company-uuid> [options]
  mando run slice <slice-number> [options]
  mando status <job-uuid>
  mando cancel <job-uuid>
  mando resume <job-uuid>

Run options:
  --max-companies <count>   Maximum companies
  --max-runtime <seconds>  Maximum worker runtime
  --max-ai <usd>           Maximum AI spend
  --max-treg <usd>         Maximum treg spend
  --top-n <count>          Maximum ranked results
  --no-llm                 Disable language model calls
  --no-treg                Disable treg calls

Set MANDO_API_URL to the app origin and MANDO_API_TOKEN to the pipeline API bearer token.
Successful commands print JSON. See docs/pipeline-jobs-api.md for supported values.`;

const numericOptions = {
  'max-companies': 'max_companies',
  'max-runtime': 'max_runtime_seconds',
  'max-ai': 'max_ai_usd',
  'max-treg': 'max_treg_usd',
  'top-n': 'top_n',
};

const runOptions = {
  ...Object.fromEntries(Object.keys(numericOptions).map(name => [name, { type: 'string' }])),
  'no-llm': { type: 'boolean' },
  'no-treg': { type: 'boolean' },
};

const jobsPath = '/api/pipeline/jobs';

function uuid(value) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value ?? '')) {
    throw Error('Expected a UUID. See mando --help.');
  }
  return value;
}

function number(value, label) {
  if (!value.trim() || !Number.isFinite(Number(value))) throw Error(`${label} requires a number.`);
  return Number(value);
}

function parseCommand(command, args) {
  if (command === 'run') {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: runOptions });
    const [kind, target] = positionals;
    if (positionals.length !== 2 || !['company', 'slice'].includes(kind)) {
      throw Error('Usage: mando run company <company-uuid> or mando run slice <slice-number>');
    }

    const body = kind === 'company'
      ? { kind, company_id: uuid(target), request: {} }
      : { kind, slice_number: number(target, 'Slice'), request: {} };
    for (const [flag, field] of Object.entries(numericOptions)) {
      if (values[flag] === undefined) continue;
      const destination = flag === 'top-n' ? body.request : body;
      destination[field] = number(values[flag], `--${flag}`);
    }
    if (values['no-llm']) body.request.no_llm = true;
    if (values['no-treg']) body.request.no_treg = true;
    return { path: jobsPath, method: 'POST', body };
  }

  if (!['status', 'cancel', 'resume'].includes(command)) throw Error('Unknown command. See mando --help.');
  if (args.length !== 1) throw Error(`Usage: mando ${command} <job-uuid>`);
  const jobPath = `${jobsPath}/${uuid(args[0])}`;
  return command === 'status'
    ? { path: jobPath, method: 'GET' }
    : { path: `${jobPath}/${command}`, method: 'POST' };
}

function apiOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error('Set MANDO_API_URL to the app origin.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('MANDO_API_URL must be an HTTPS origin or a local HTTP origin.');
  }
  return url;
}

async function main([command, ...args]) {
  if (!command || ['--help', '-h', 'help'].includes(command) || args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return;
  }

  const { path, method, body } = parseCommand(command, args);
  const url = new URL(path, apiOrigin(process.env.MANDO_API_URL));
  const token = process.env.MANDO_API_TOKEN?.trim();
  if (!token || /\s/.test(token)) throw Error('Set MANDO_API_TOKEN to the pipeline API bearer token.');

  const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
  if (body) headers['Content-Type'] = 'application/json';

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw Error('Could not complete the API request. Check the server and job status before retrying.');
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = payload?.error?.message;
    throw Error(`API returned HTTP ${response.status}${typeof message === 'string' ? `: ${message}` : '.'}`);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Error('API returned an invalid JSON response. Check job status before retrying.');
  }
  console.log(JSON.stringify(payload, null, 2));
}

main(process.argv.slice(2)).catch(error => {
  console.error(`mando: ${error.message}`);
  process.exitCode = 1;
});
