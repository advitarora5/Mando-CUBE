import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('read-only evidence recovery flag is accepted without bypassing the local database guard', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mando-identity-prepare-'));
  try {
    const input = join(directory, 'targets.json');
    const output = join(directory, 'packets.json');
    writeFileSync(input, '[]');
    const command = [fileURLToPath(new URL('../scripts/pipeline-identity.mjs', import.meta.url)), 'prepare', '--input', input, '--output', output, '--recover-corporate-pages'];
    const run = spawnSync(process.execPath, command, { encoding: 'utf8', env: { ...process.env, PIPELINE_SUPABASE_URL: 'https://remote.invalid' } });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /prepare requires local Supabase/);
    assert.equal(existsSync(output), false);
    const repeated = spawnSync(process.execPath, [...command, '--recover-corporate-pages'], { encoding: 'utf8' });
    assert.equal(repeated.status, 1);
    assert.match(repeated.stderr, /unknown or repeated flag/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
