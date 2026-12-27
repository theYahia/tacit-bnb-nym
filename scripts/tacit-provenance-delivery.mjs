import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile, copyFile } from 'node:fs/promises';
import { resolve, dirname, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve('evidence/tacit-g1/20261218-closure-b');
const installed = resolve(root, 'sandbox/build/node_modules');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const originalLock = JSON.parse(await readFile(resolve(root, 'source/tacit/build/package-lock.json'), 'utf8'));
const records = [];
const files = [];
async function save(path, bytes) {
  const target = resolve(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes, { flag: 'wx' });
  files.push({ path, bytes: bytes.length, sha256: sha(bytes) });
}
async function acquire(url, limit) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok || !response.body) throw new Error(`HTTP${response.status}`);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.length;
      if (size > limit) { await reader.cancel(); throw new Error(`Exceeds${limit}`); }
      chunks.push(item.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

const graph = new Map();
for (const name of ['deps', 'poseidon', 'mixer']) {
  const meta = JSON.parse(await readFile(resolve(root, `rebuilt/1/tacit-${name}.min.js.meta.json`), 'utf8'));
  for (const [path, input] of Object.entries(meta.inputs)) {
    const match = path.match(/node_modules\/(?:@[^/]+\/)?[^/]+/g);
    if (!match) continue;
    const offset = path.lastIndexOf(match.at(-1));
    const packageRoot = path.slice(0, offset + match.at(-1).length);
    const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
    const id = `${manifest.name}@${manifest.version}`;
    if (!graph.has(id)) graph.set(id, { name: manifest.name, version: manifest.version, license: manifest.license,
      packageRoot, bundles: [], inputCount: 0, bytes: 0 });
    const item = graph.get(id);
    if (!item.bundles.includes(name)) item.bundles.push(name);
    item.inputCount++;
    item.bytes += input.bytes;
  }
}
for (const item of graph.values()) {
  const safe = `${item.name.replace(/[@/]/g, '_')}-${item.version}`;
  const notices = [];
  for (const name of await readdir(resolve(item.packageRoot))) {
    if (!/^(LICENSE|COPYING|NOTICE|COPYRIGHT)(\.|$)/i.test(name)) continue;
    const bytes = await readFile(resolve(item.packageRoot, name));
    await save(`delivery/notices/${safe}/${name}`, bytes);
    notices.push({ name, bytes: bytes.length, sha256: sha(bytes) });
  }
  let metadata;
  const metadataUrl = `https://registry.npmjs.org/${item.name}/${item.version}`;
  try {
    const bytes = await acquire(metadataUrl, 1_000_000);
    await save(`delivery/metadata/${safe}.json`, bytes);
    metadata = JSON.parse(bytes.toString('utf8'));
    const locked = Object.values(originalLock.packages).find(entry => entry.version === item.version && entry.resolved === metadata.dist.tarball);
    if (!locked || locked.integrity !== metadata.dist.integrity) throw new Error('Registry metadata does not match pinned lock integrity');
    const tar = await acquire(metadata.dist.tarball, 5_000_000);
    const parts = metadata.dist.integrity.split('-');
    if (createHash(parts[0]).update(tar).digest('base64') !== parts.slice(1).join('-')) throw new Error('Package SRI mismatch');
    const tarPath = `delivery/packages/${safe}.tgz`;
    await save(tarPath, tar);
    records.push({ ...item, packageRoot: relative(root, resolve(item.packageRoot)), notices, metadataUrl,
      gitHead: metadata.gitHead ?? null, repository: metadata.repository, tarball: { url: metadata.dist.tarball,
        integrity: metadata.dist.integrity, sha256: sha(tar), bytes: tar.length, path: tarPath }, status: 'sri-qualified-package' });
  } catch (error) {
    records.push({ ...item, packageRoot: relative(root, resolve(item.packageRoot)), notices, metadataUrl, status: 'failed', error: error.message });
  }
}
const esm = await readFile(resolve(installed, 'snarkjs/build/browser.esm.js'));
const consumed = await readFile(resolve('evidence/tacit-g1/20261218-local-01/snarkjs-browser.js'));
const snarkjs = { publishedEsmSha256: sha(esm), consumedSha256: sha(consumed), exactMatch: esm.equals(consumed), bytes: consumed.length };
await save('delivery/notices/snarkjs-0.7.6/COPYING-browser', await readFile(resolve(installed, 'snarkjs/COPYING')));

// Git source archives retain preferred source and controlling scripts omitted from npm files lists.
const sourceRecords = [];
let sourceBytes = 0;
for (const item of records) {
  try {
    if (!item.gitHead || !/^[0-9a-f]{40}$/.test(item.gitHead)) throw new Error('No immutable gitHead');
    const repo = typeof item.repository === 'string' ? item.repository : item.repository?.url;
    const match = repo?.match(/github\.com[/:]([^/]+\/[^/#]+?)(?:\.git)?$/);
    if (!match) throw new Error('No qualified GitHub repository locator');
    const url = `https://codeload.github.com/${match[1]}/tar.gz/${item.gitHead}`;
    const bytes = await acquire(url, 8_000_000);
    sourceBytes += bytes.length;
    if (sourceBytes > 30_000_000) throw new Error('Aggregate source limit exceeded');
    const path = `delivery/preferred-source/${item.name.replace(/[@/]/g, '_')}-${item.version}-${item.gitHead}.tar.gz`;
    await save(path, bytes);
    const listing = spawnSync('tar', ['-tzf', resolve(root, path)], { encoding: 'utf8', timeout: 30000, maxBuffer: 4_000_000 });
    if (listing.status !== 0) throw new Error(`Archive listing failed: ${listing.stderr}`);
    const names = listing.stdout.split(/\r?\n/).filter(Boolean);
    if (names.some(name => name.startsWith('/') || name.includes('\\') || name.split('/').includes('..'))) throw new Error('Unsafe source archive paths');
    await save(`${path}.list.txt`, Buffer.from(listing.stdout));
    sourceRecords.push({ name: item.name, version: item.version, gitHead: item.gitHead, url, path,
      sha256: sha(bytes), bytes: bytes.length, entries: names.length,
      scripts: names.filter(name => /(^|\/)(config|scripts|src|ts)\/|package(-lock)?\.json$|rollup|tsconfig|LICENSE|COPYING|NOTICE/.test(name)),
      status: 'acquired-archive-not-build-qualified' });
  } catch (error) { sourceRecords.push({ name: item.name, version: item.version, status: 'failed', error: error.message }); }
}
const upstream = resolve('evidence/tacit-g1/20261218-local-01/upstream');
for (const path of ['LICENSE', 'dapp/evm-pool-zk.js', 'dapp/btc-pool-zk.js', 'dapp/amm-bjj.js',
  'contracts/src/TransactVerifier.sol', 'contracts/src/TacitEvmPool.sol', 'contracts/foundry.toml']) {
  await save(`delivery/tacit/${path}`, await readFile(resolve(upstream, path)));
}
await save('delivery/source-manifest.json', Buffer.from(JSON.stringify({ checkedAt: new Date().toISOString(), graph: records,
  preferredSource: sourceRecords, snarkjs, limits: { requestMs: 30000, packageBytes: 5_000_000, archiveBytes: 8_000_000,
    aggregateSourceBytes: 30_000_000, sourceBytes, redirects: 'reject', archiveExtractionOrExecution: false },
  qualification: 'Local delivery candidate only. Exact npm package SRI verified; unsigned registry gitHead source archives are not independently authenticated or reproduced package builds. Legal scope and actual release equivalent-access delivery require expert/owner acceptance.' }, null, 2) + '\n'));
await save('delivery/file-manifest.json', Buffer.from(JSON.stringify(files, null, 2) + '\n'));
console.log(JSON.stringify({ packageCount: records.length, sourceCount: sourceRecords.length, sourceBytes, snarkjs, failures: records.filter(item => item.status === 'failed').length }));
