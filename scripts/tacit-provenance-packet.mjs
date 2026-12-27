import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { safePath, sha } from './tacit-provenance-finish.mjs';

const evidence = 'evidence/tacit-g1/';
const destination = resolve(`${evidence}20261218-resume-b`);
const closure = `${evidence}20261218-closure-b`;
const finish = `${evidence}20261218-finish-b`;

async function regularFile(root, path) {
  safePath(path);
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error(`Non-regular packet root ${root}`);
  let current = root;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink() || (index < parts.length - 1 ? !info.isDirectory() : !info.isFile())) throw new Error(`Non-regular packet input ${path}`);
  }
  return await readFile(current);
}

function identity(bytes) { return { bytes: bytes.length, sha256: sha(bytes) }; }
function checkIdentity(bytes, expected, path) {
  if (!expected || !Number.isSafeInteger(expected.bytes) || expected.bytes < 0 || !/^[a-f0-9]{64}$/.test(expected.sha256)) throw new Error(`Invalid identity ${path}`);
  if (bytes.length !== expected.bytes || sha(bytes) !== expected.sha256) throw new Error(`Identity mismatch ${path}`);
}

export async function bindPacket(inputRoot, outputRoot, selections, context) {
  if (!Array.isArray(selections) || selections.length === 0) throw new Error('Empty packet selection');
  const names = new Set();
  const prepared = [];
  for (const item of selections) {
    safePath(item.path);
    if (names.has(item.path)) throw new Error(`Duplicate packet path ${item.path}`);
    names.add(item.path);
    const bytes = await regularFile(inputRoot, item.path);
    checkIdentity(bytes, item, item.path);
    prepared.push({ item, bytes });
  }
  // Validate every retained identity before creating a new, write-once packet.
  await mkdir(outputRoot);
  for (const { item, bytes } of prepared) {
    const target = resolve(outputRoot, 'files', item.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: 'wx' });
  }
  const manifest = { schema: 'tacit-source-notice-packet-v1', context, files: selections };
  await writeFile(resolve(outputRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return manifest;
}

export async function verifyPacket(root) {
  const bytes = await regularFile(root, 'manifest.json');
  const manifest = JSON.parse(bytes);
  if (manifest.schema !== 'tacit-source-notice-packet-v1' || !Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error('Invalid packet manifest');
  const paths = new Set();
  for (const item of manifest.files) {
    safePath(item.path);
    if (paths.has(item.path)) throw new Error(`Duplicate packet path ${item.path}`);
    paths.add(item.path);
    checkIdentity(await regularFile(resolve(root, 'files'), item.path), item, item.path);
  }
  return { status: 'EXACT_PACKET_BYTES_VERIFIED', manifest: identity(bytes), fileCount: paths.size, bytes: manifest.files.reduce((sum, item) => sum + item.bytes, 0) };
}

async function assemble() {
  const selections = new Map();
  async function add(path, expected, role = 'retained-source-or-notice') {
    const bytes = await regularFile(process.cwd(), path);
    if (expected) checkIdentity(bytes, expected, path);
    const item = { path, ...identity(bytes), role };
    const old = selections.get(path);
    if (old && (old.sha256 !== item.sha256 || old.bytes !== item.bytes)) throw new Error(`Conflicting identity ${path}`);
    selections.set(path, old ?? item);
    return bytes;
  }
  const checkpoint = JSON.parse(await add(`${closure}/final-checkpoint.json`, undefined, 'historical-identity-authority'));
  for (const item of checkpoint.identities.filter(item => /^(delivery\/|source\/)/.test(item.path))) await add(`${closure}/${item.path}`, item);
  async function source(directory) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = `${directory}/${item.name}`;
      if (item.isDirectory()) await source(path);
      else await add(path);
    }
  }
  await source(`${finish}/source`);
  const bindings = [];
  for (const [name, run] of [['ffjavascript', '03'], ['snarkjs', '05']]) {
    const receiptPath = `${finish}/preferred-build-result-${run}.json`;
    const receipt = JSON.parse(await add(receiptPath, undefined, 'prior-build-receipt-not-rerun'));
    const result = receipt.results.find(item => item.name === name);
    if (!result || result.exactMatch !== true || result.outputSha256 !== result.publishedSha256) throw new Error(`No retained exact build ${name}`);
    await add(`${finish}/rebuilt/${run}-${name}-browser.esm.js`, { bytes: result.bytes, sha256: result.outputSha256 }, 'exact-retained-object-code');
    const packages = new Set();
    for (const input of result.inputs) {
      if (input.virtualModule !== undefined) continue;
      await add(`${finish}/${input.path}`, input, 'exact-recorded-build-input');
      const match = input.path.match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//);
      if (match) packages.add(match[1]);
      if (input.path.startsWith('build/historical-noble/')) packages.add('build/historical-noble');
    }
    const notices = [];
    for (const packagePath of [...packages].sort()) {
      const manifest = JSON.parse(await add(`${finish}/${packagePath}/package.json`, undefined, 'transitive-package-manifest'));
      const files = [];
      for (const file of await readdir(`${finish}/${packagePath}`)) {
        if (/^(LICENSE|COPYING|NOTICE|COPYRIGHT)(\.|$)/i.test(file)) {
          await add(`${finish}/${packagePath}/${file}`, undefined, 'transitive-notice');
          files.push(file);
        }
      }
      notices.push({ name: manifest.name, version: manifest.version, declaredLicense: manifest.license ?? null, packagePath, noticeFiles: files, status: files.length ? 'ROOT_NOTICES_BOUND_NOT_COMPLETENESS_PROOF' : 'NO_ROOT_NOTICE_RETAINED' });
    }
    for (const path of ['package.json', 'package-lock.json', 'selection.json', name === 'snarkjs' ? 'config/rollup.browser.posix05.config.js' : 'rollup.browser.esm.config.js']) await add(`${finish}/build/${name}/${path}`, undefined, 'actual-build-recipe');
    bindings.push({ name, run, objectSha256: result.outputSha256, recordedInputs: result.inputs.length, virtualInputs: result.inputs.filter(item => item.virtualModule !== undefined), notices, platformRecipe: receipt.platformRecipe, dependencyDiscrepancy: receipt.historicalDependency, preferredSourceStatus: name === 'snarkjs' ? 'EXACT_VARIANT_NOT_ORIGINAL_LOCK' : 'EXACT_RETAINED_SOURCE_BUILD' });
  }
  await add(`${finish}/pause-checkpoint.json`, undefined, 'mandatory-gaps-and-nym-prior-observations');
  await add(`${finish}/acquisition/prepare-receipt.json`, undefined, 'prior-bounded-source-acquisition');
  await add(`${finish}/acquisition/snarkjs-tree.json`, undefined, 'retained-git-blob-authority');
  // Recheck immutable Git blob correspondence of retained snarkjs source without fetching.
  const tree = JSON.parse(await readFile(`${finish}/acquisition/snarkjs-tree.json`));
  for (const item of selections.values()) {
    const prefix = `${finish}/source/snarkjs/`;
    if (!item.path.startsWith(prefix)) continue;
    const path = item.path.slice(prefix.length);
    const entry = tree.tree.find(entry => entry.path === path && entry.type === 'blob' && entry.mode !== '120000');
    const bytes = await regularFile(process.cwd(), item.path);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (!entry || entry.sha !== blob) throw new Error(`Retained Git blob mismatch ${path}`);
  }
  const context = { checkedAt: new Date().toISOString(), question: 'Bind actual retained source, recipes, recorded build inputs and notices to exact prebundles without new builds/acquisition', scope: 'Local technical packet, not final application dist or legally accepted distribution', bindings, status: 'PARTIAL', gates: ['snarkjs source lock1.7.1 versus historical noble-hashes1.4.0 alias', 'Full preferred-source regeneration of transitive packages and embedded WASM', 'Exact Nym revision/Rust/Cargo/WASM/source and all embedded notices unavailable; prior observations retained, no Nym archive acquired', 'Final frozen application dist consumed graph binding by coordinator', 'Expert/owner legal acceptance and actual recipient equivalent-access delivery'], operations: { networkRequests: 0, builds: 0, publication: false, finalDistQualified: false, legalAcceptance: false } };
  await mkdir(destination, { recursive: true });
  await bindPacket(process.cwd(), resolve(destination, 'packet'), [...selections.values()].sort((a, b) => a.path.localeCompare(b.path)), context);
  const verification = await verifyPacket(resolve(destination, 'packet'));
  await writeFile(resolve(destination, 'packet-receipt.json'), JSON.stringify({ ...context, verification }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(verification));
}

async function tests() {
  await mkdir(destination, { recursive: true });
  const args = ['--test', 'tests/tacit-provenance-finish.test.mjs', 'tests/tacit-provenance-packet.test.mjs'];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120000, maxBuffer: 4_000_000 });
  for (const [label, text] of [['stdout', result.stdout ?? ''], ['stderr', result.stderr ?? '']]) await writeFile(resolve(destination, `targeted-tests.${label}.txt`), text, { flag: 'wx' });
  const tooling = [];
  for (const path of ['scripts/tacit-provenance-finish.mjs', 'scripts/tacit-provenance-packet.mjs', 'tests/tacit-provenance-finish.test.mjs', 'tests/tacit-provenance-packet.test.mjs']) tooling.push({ path, ...identity(await regularFile(process.cwd(), path)) });
  await writeFile(resolve(destination, 'targeted-tests.json'), JSON.stringify({ checkedAt: new Date().toISOString(), executable: process.execPath, args, exitCode: result.status, error: result.error?.message ?? null, stdout: 'targeted-tests.stdout.txt', stderr: 'targeted-tests.stderr.txt', tooling, scope: 'Targeted mjs node:test only; no full suite/typecheck/build' }, null, 2) + '\n', { flag: 'wx' });
  console.log(result.stdout ?? '');
  console.error(result.stderr ?? '');
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === 'assemble') await assemble();
  else if (process.argv[2] === 'test') await tests();
  else if (process.argv[2] === 'verify') console.log(JSON.stringify(await verifyPacket(resolve(destination, 'packet'))));
  else throw new Error('Use assemble, test or verify');
}
