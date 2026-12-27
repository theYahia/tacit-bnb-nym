import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { bindPacket, verifyPacket } from '../scripts/tacit-provenance-packet.mjs';
import { sha } from '../scripts/tacit-provenance-finish.mjs';

async function fixture(t) {
  const root = await mkdtemp(resolve(tmpdir(), 'tacit-packet-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const input = resolve(root, 'input');
  await mkdir(input);
  await writeFile(resolve(input, 'source.js'), 'source');
  await writeFile(resolve(input, 'COPYING'), 'notice');
  return { root, input, output: resolve(root, 'packet'), selections: ['source.js', 'COPYING'].map(path => ({ path, bytes: 6, sha256: sha(path === 'source.js' ? 'source' : 'notice'), role: path === 'COPYING' ? 'notice' : 'source' })) };
}

test('packet contains actual source and notices and verifies exact bytes', async t => {
  const f = await fixture(t);
  await bindPacket(f.input, f.output, f.selections, { legalAcceptance: false });
  assert.equal(await readFile(resolve(f.output, 'files/COPYING'), 'utf8'), 'notice');
  assert.equal((await verifyPacket(f.output)).fileCount, 2);
  await assert.rejects(bindPacket(f.input, f.output, f.selections, {}), /EEXIST/);
});
test('changed source rejects before creating any packet', async t => {
  const f = await fixture(t);
  await writeFile(resolve(f.input, 'source.js'), 'tamper');
  await assert.rejects(bindPacket(f.input, f.output, f.selections, {}), /Identity mismatch/);
  await assert.rejects(readFile(resolve(f.output, 'manifest.json')), /ENOENT/);
});
test('changed and missing notice cannot verify as source delivery', async t => {
  const f = await fixture(t);
  await bindPacket(f.input, f.output, f.selections, {});
  await writeFile(resolve(f.output, 'files/COPYING'), 'change');
  await assert.rejects(verifyPacket(f.output), /Identity mismatch/);
  await rm(resolve(f.output, 'files/COPYING'));
  await assert.rejects(verifyPacket(f.output), /ENOENT/);
});
test('empty, duplicate, escape and malformed identity selections fail closed', async t => {
  const f = await fixture(t);
  for (const selections of [[], [f.selections[0], f.selections[0]], [{ ...f.selections[0], path: '../source.js' }], [{ ...f.selections[0], bytes: '6' }], [{ ...f.selections[0], sha256: 'claimed' }]]) await assert.rejects(bindPacket(f.input, f.output, selections, {}));
});
test('symlink directory escape cannot bind external source', async t => {
  const f = await fixture(t);
  await symlink(f.input, resolve(f.root, 'linked'), 'junction');
  await assert.rejects(bindPacket(f.root, f.output, [{ ...f.selections[0], path: 'linked/source.js' }], {}), /Non-regular/);
  await assert.rejects(bindPacket(resolve(f.root, 'linked'), f.output, f.selections, {}), /Non-regular packet root/);
});
test('manifest duplicate or empty coverage cannot verify', async t => {
  const f = await fixture(t);
  const manifest = await bindPacket(f.input, f.output, f.selections, {});
  await writeFile(resolve(f.output, 'manifest.json'), JSON.stringify({ ...manifest, files: [f.selections[0], f.selections[0]] }));
  await assert.rejects(verifyPacket(f.output), /Duplicate/);
  await writeFile(resolve(f.output, 'manifest.json'), JSON.stringify({ ...manifest, files: [] }));
  await assert.rejects(verifyPacket(f.output), /Invalid packet/);
});
