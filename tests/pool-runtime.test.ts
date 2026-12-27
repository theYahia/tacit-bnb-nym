import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('fresh private note works with pinned isolated prover and local EVM', { timeout: 240000 }, (t) => {
  const installed = join(homedir(), '.local', 'share', 'kilo', 'bnb-nym-private', 'prover-20261218', 'node_modules', 'websnark');
  if (!existsSync(installed)) { t.skip('Run node scripts/testnet-private.mjs setup for isolated legacy prover regression'); return; }
  const result = spawnSync(process.execPath, ['prover/check.cjs'], { encoding: 'utf8', timeout: 220000 });
  process.stdout.write(result.stdout);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /LOCAL chain1337 only/);
});
