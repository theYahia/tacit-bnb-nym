import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identifyFiles, identityDigest } from '../scripts/tacit-release-identity.ts';

test('release identity binds nested source bytes and detects changed candidate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tacit-identity-'));
  try {
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'worker.ts'), 'original');
    const first = await identifyFiles(root, ['src']);
    assert.equal(first.length, 1);
    assert.equal(first[0]?.path, 'src/worker.ts');
    assert.equal(first[0]?.bytes, 8);
    assert.deepEqual(await identifyFiles(root, ['src']), first);
    await writeFile(join(root, 'src', 'worker.ts'), 'changed');
    assert.notEqual(identityDigest(await identifyFiles(root, ['src'])), identityDigest(first));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release identity refuses traversal and does not silently omit missing inputs', async () => {
  await assert.rejects(identifyFiles(tmpdir(), ['../outside']), /IDENTITY_PATH_REFUSED/);
  await assert.rejects(identifyFiles(tmpdir(), ['C:\\outside']), /IDENTITY_PATH_REFUSED/);
  await assert.rejects(identifyFiles(tmpdir(), ['C:/outside']), /IDENTITY_PATH_REFUSED/);
  await assert.rejects(identifyFiles(tmpdir(), ['tacit-missing-input-872839']), /ENOENT/);
});

test('release identity refuses duplicate or overlapping input paths before reading', async () => {
  for (const paths of [['src', 'src'], ['src', 'src/worker.ts'], ['src/worker.ts', 'src']]) {
    await assert.rejects(identifyFiles(tmpdir(), paths), /IDENTITY_INPUT_OVERLAP_REFUSED/);
  }
});

test('release identity refuses ambiguous Windows path components before reading', async () => {
  for (const path of ['src//worker.ts', 'src/', 'src/worker.ts:stream', 'src/worker.ts.', 'src /worker.ts', 'src/\u0000worker.ts']) {
    await assert.rejects(identifyFiles(tmpdir(), [path]), /IDENTITY_PATH_REFUSED/);
  }
});

test('release identity refuses empty manifests and ancestor or root directory links', async () => {
  await assert.rejects(identifyFiles(tmpdir(), []), /IDENTITY_INPUT_EMPTY_REFUSED/);
  const scratch = await mkdtemp(join(tmpdir(), 'tacit-identity-link-'));
  try {
    const root = join(scratch, 'root');
    const outside = join(scratch, 'outside');
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(outside, 'marker.txt'), 'outside');
    await symlink(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(identifyFiles(root, ['linked/marker.txt']), /IDENTITY_SYMLINK_REFUSED/);
    await assert.rejects(identifyFiles(join(root, 'linked'), ['marker.txt']), /IDENTITY_SYMLINK_REFUSED/);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
