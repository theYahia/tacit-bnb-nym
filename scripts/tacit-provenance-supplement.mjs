import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
const root = resolve('evidence/tacit-g1/20261218-closure-b');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const lock = JSON.parse(await readFile(resolve(root, 'source/tacit/build/package-lock.json'), 'utf8'));
const records = [];
let total = 0;
async function get(url, bound = 5_000_000) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok || !response.body) throw new Error(`HTTP${response.status}`);
  const reader = response.body.getReader(); const chunks = []; let bytes = 0;
  try { while (true) { const item = await reader.read(); if (item.done) break; bytes += item.value.length;
    if (bytes > bound) { await reader.cancel(); throw new Error(`Exceeds${bound}`); } chunks.push(item.value); }
  } finally { reader.releaseLock(); }
  total += bytes; if (total > 20_000_000) throw new Error('Aggregate20MB exceeded');
  return Buffer.concat(chunks);
}
async function save(path, bytes) {
  await mkdir(dirname(resolve(root, path)), { recursive: true });
  await writeFile(resolve(root, path), bytes, { flag: 'wx' });
  return { path, bytes: bytes.length, sha256: sha(bytes) };
}
for (const name of ['wasmbuilder', 'wasmcurves', 'web-worker']) {
  try {
    const path = `node_modules/${name}`; const entry = lock.packages[path];
    const local = resolve(root, 'sandbox/build', path);
    const manifest = JSON.parse(await readFile(resolve(local, 'package.json'), 'utf8'));
    const metadataUrl = `https://registry.npmjs.org/${name}/${manifest.version}`;
    const bytes = await get(metadataUrl, 1_000_000); const metadata = JSON.parse(bytes.toString('utf8'));
    await save(`delivery/supplement/${name}-metadata.json`, bytes);
    const tar = await get(entry.resolved);
    const [algorithm, expected] = entry.integrity.split('-');
    if (createHash(algorithm).update(tar).digest('base64') !== expected) throw new Error('SRI mismatch');
    const packageReceipt = await save(`delivery/supplement/${name}-${manifest.version}.tgz`, tar);
    const notices = [];
    for (const file of await readdir(local)) if (/^(COPYING|LICENSE|NOTICE)(\.|$)/i.test(file)) {
      notices.push(await save(`delivery/supplement/${name}/${file}`, await readFile(resolve(local, file))));
    }
    const repo = typeof metadata.repository === 'string' ? metadata.repository : metadata.repository?.url;
    const match = repo?.match(/github\.com[/:]([^/]+\/[^/#]+?)(?:\.git)?$/);
    let source = null;
    if (match && /^[0-9a-f]{40}$/.test(metadata.gitHead)) {
      const url = `https://codeload.github.com/${match[1]}/tar.gz/${metadata.gitHead}`;
      const archive = await get(url, 8_000_000);
      source = { url, gitHead: metadata.gitHead, ...await save(`delivery/supplement/${name}-${metadata.gitHead}.tar.gz`, archive) };
      const listing = spawnSync('tar', ['-tzf', resolve(root, source.path)], { encoding: 'utf8', timeout: 30000, maxBuffer: 4_000_000 });
      if (listing.status !== 0) throw new Error('Source listing failed');
      await save(`${source.path}.list.txt`, Buffer.from(listing.stdout));
    }
    records.push({ name, version: manifest.version, license: manifest.license, package: packageReceipt, source, notices,
      incorporation: 'ffjavascript0.3.1 package dependencies; actual preferred-source browser prebundle graph needs Rollup rebuild', status: 'acquired-not-rebuilt' });
  } catch (error) { records.push({ name, status: 'failed', error: error.message }); }
}
// A documentary source locator already established in durable research, not a guessed replacement version.
const poseidonUrl = 'https://codeload.github.com/chancinald/poseidon-lite/tar.gz/d66f7178bd68a89135ec2733522a1852cead20a3';
try {
  const bytes = await get(poseidonUrl, 8_000_000);
  const source = await save('delivery/supplement/poseidon-lite-d66f7178bd68a89135ec2733522a1852cead20a3.tar.gz', bytes);
  const list = spawnSync('tar', ['-tzf', resolve(root, source.path)], { encoding: 'utf8', timeout: 30000 });
  await save(`${source.path}.list.txt`, Buffer.from(list.stdout));
  const readme = await readFile(resolve(root, 'sandbox/build/node_modules/poseidon-lite/README.md'));
  await save('delivery/notices/poseidon-lite-0.3.0/README.md', readme);
  records.push({ name: 'poseidon-lite', version: '0.3.0', source, url: poseidonUrl, licenseStatement: 'README declares versions>=0.2.0 MIT; no full LICENSE in exact source/package', status: 'source-acquired-not-notice-closed' });
} catch (error) { records.push({ name: 'poseidon-lite', status: 'failed', error: error.message }); }
await save('delivery/supplement-result.json', Buffer.from(JSON.stringify({ checkedAt: new Date().toISOString(), records, totalBytes: total,
  scope: 'Bounded public source/license acquisition, no extraction or downloaded lifecycle execution. LGPL obligations preserved as open expert scope/relinking gate.' }, null, 2) + '\n'));
console.log(JSON.stringify(records));
