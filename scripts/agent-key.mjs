// Manage agent API keys. `create` prints the raw key exactly once; only its hash is stored.
// Never log the key: errors below come from the database and only ever see the hash.
import { parseArgs } from 'node:util';
import { jobControlDatabase } from '../src/pipeline/jobs/config.ts';
import { JobRepository } from '../src/pipeline/jobs/repository.ts';
import { generateAgentKey } from '../src/server/agent-auth.ts';

const usage = `Usage:
  agent-key create <name> --kind read|operator [--rate-limit 60] [--staging]
  agent-key list [--staging]
  agent-key revoke <key-id> [--staging]`;
const listed = 'id,name,kind,key_prefix,created_at,last_used_at,revoked_at,rate_limit_per_minute';

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { kind: { type: 'string' }, 'rate-limit': { type: 'string' }, staging: { type: 'boolean', default: false } },
  });
  const [command, argument] = positionals;
  if (!['create', 'list', 'revoke'].includes(command) || positionals.length !== (command === 'list' ? 1 : 2)) throw Error(usage);

  // Validate every argument before touching the database.
  let limit;
  if (command === 'create') {
    if (!['read', 'operator'].includes(values.kind)) throw Error('--kind must be read or operator');
    if (!argument.trim()) throw Error('A key name is required');
    limit = Number(values['rate-limit'] ?? 60);
    if (!Number.isInteger(limit) || limit < 1) throw Error('--rate-limit must be a positive integer');
  }
  if (command === 'revoke' && !/^[0-9a-f-]{36}$/i.test(argument)) throw Error('revoke needs a key id from `list`');

  const { url, key, allowRemote } = jobControlDatabase(process.env, values.staging);
  const { db } = new JobRepository(url, key, allowRemote);

  if (command === 'list') {
    const { data, error } = await db.from('agent_api_keys').select(listed).order('created_at');
    if (error) throw Error(error.message);
    return data;
  }
  if (command === 'revoke') {
    const { data, error } = await db.from('agent_api_keys').update({ revoked_at: new Date().toISOString() })
      .eq('id', argument).is('revoked_at', null).select(listed).maybeSingle();
    if (error) throw Error(error.message);
    if (!data) throw Error('No active key has that id');
    return data;
  }

  const created = generateAgentKey(values.kind);
  const { data, error } = await db.from('agent_api_keys').insert({
    name: argument.trim(), kind: values.kind, key_hash: created.hash, key_prefix: created.prefix, rate_limit_per_minute: limit,
  }).select(listed).single();
  if (error) throw Error(error.message);
  console.error('Store this key now. It cannot be shown again.');
  return { ...data, key: created.key };
}

main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1; });
