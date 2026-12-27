import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rmdir } from 'node:fs/promises';
import { join } from 'node:path';

test('public input collector rejects missing, extra and out-of-scope destinations before acquisition', () => {
  for (const args of [[], ['evidence/outside'], ['../outside'], ['evidence/tacit-g1/../outside'], ['evidence/tacit-g1/new', 'extra']]) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/tacit-inputs.ts', ...args], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Usage|must remain/);
    assert.equal(result.stdout, '');
  }
});

test('public input collector refuses an existing run instead of overwriting evidence', async () => {
  await mkdir('evidence/tacit-g1', { recursive: true });
  const directory = await mkdtemp(join('evidence/tacit-g1', 'empty-test-'));
  try {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/tacit-inputs.ts', directory], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /EEXIST/);
    assert.equal(result.stdout, '');
  } finally { await rmdir(directory); }
});
