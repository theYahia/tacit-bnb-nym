import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { assertIdentity, boundedBytes, digest, gitBlob, legalComments, provenanceClosed, safeRelative } from '../scripts/tacit-provenance.ts';

test('provenance rejects changed bytes rather than trusting a version label', () => {
  const bytes = Buffer.from('shipped bytes');
  assert.doesNotThrow(() => assertIdentity(bytes, digest(bytes)));
  assert.throws(() => assertIdentity(Buffer.from('modified bytes'), digest(bytes)), /identity mismatch/);
});
test('git blob identity includes type and byte length', () => {
  assert.equal(gitBlob(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
});
test('acquisition rejects failed status and over-limit bodies', async () => {
  await assert.rejects(boundedBytes(new Response('denied', { status: 403 }), 50), /HTTP 403/);
  await assert.rejects(boundedBytes(new Response('oversized'), 3), /exceeds/);
  assert.equal(Buffer.from(await boundedBytes(new Response('ok'), 2)).toString(), 'ok');
});
test('evidence path containment rejects traversal and drive paths', () => {
  for (const path of ['../outside', '/outside', 'C:/outside', 'a/../../outside', 'a\\outside']) {
    assert.throws(() => safeRelative(path), /Unsafe/);
  }
  assert.equal(safeRelative('build/pq/entry.mjs'), 'build/pq/entry.mjs');
});
test('legal comment inspection does not imply complete license delivery', () => {
  assert.deepEqual(legalComments('/* ordinary */ /*! MIT License */ code /* Copyright X */'), ['/*! MIT License */', '/* Copyright X */']);
  assert.deepEqual(legalComments('export const GPL = 1;'), []);
});
test('bundle reproduction alone cannot close source and legal release gates', () => {
  const all = { exactBundleBuild: true, preferredSourceBuild: true, completeNotices: true, sourceDelivery: true, expertAcceptance: true };
  assert.equal(provenanceClosed(all), true);
  for (const field of ['exactBundleBuild', 'preferredSourceBuild', 'completeNotices', 'sourceDelivery', 'expertAcceptance']) {
    assert.equal(provenanceClosed({ ...all, [field]: false }), false);
  }
});
test('exact consumed vendor builds and derivative retain verified source correspondence', async (context) => {
  const root = 'evidence/tacit-g1/20261218-closure-b';
  if (!existsSync(root)) { context.skip('local historical closure-b evidence not present'); return; }
  for (const name of ['deps', 'poseidon', 'mixer']) {
    const shipped = await readFile(`vendor/tacit/dapp/vendor/tacit-${name}.min.js`);
    for (const run of [1, 2]) assert.equal(digest(await readFile(`${root}/rebuilt/${run}/tacit-${name}.min.js`)), digest(shipped));
  }
  const snarkjs = await readFile('vendor/tacit/snarkjs-browser.js');
  assert.equal(digest(await readFile(`${root}/rebuilt/snarkjs-browser-02-historical-banners.js`)), digest(snarkjs));
});
test('unqualified historical PQ remains a mismatch rather than silent acceptance', async (context) => {
  const rebuiltPath = 'evidence/tacit-g1/20261218-closure-b/rebuilt/1/tacit-pq.min.js';
  if (!existsSync(rebuiltPath)) { context.skip('local historical closure-b evidence not present'); return; }
  const shipped = await readFile('vendor/tacit/dapp/vendor/tacit-pq.min.js');
  const rebuilt = await readFile(rebuiltPath);
  assert.notEqual(digest(shipped), digest(rebuilt));
});
