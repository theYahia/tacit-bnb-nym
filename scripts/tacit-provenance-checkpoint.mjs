import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
const root = resolve('evidence/tacit-g1/20261218-closure-b');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
await mkdir(resolve(root, 'verification'), { recursive: true });
const commands = [];
for (const [label, args] of [
  ['scoped-tests', ['--experimental-strip-types', '--test', 'tests/tacit-provenance.test.ts']],
  ['application-tests', ['--experimental-strip-types', '--test', ...((await readdir('tests')).filter(name => name.endsWith('.test.ts')).map(name => `tests/${name}`))]],
  ['typecheck', ['node_modules/typescript/bin/tsc', '--noEmit']],
]) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 180000, maxBuffer: 10_000_000 });
  await writeFile(resolve(root, `verification/${label}.stdout.txt`), result.stdout ?? '', { flag: 'wx' });
  await writeFile(resolve(root, `verification/${label}.stderr.txt`), result.stderr ?? '', { flag: 'wx' });
  commands.push({ label, executable: process.execPath, args, exitCode: result.status, error: result.error?.message,
    stdout: `verification/${label}.stdout.txt`, stderr: `verification/${label}.stderr.txt`,
    tail: (result.stdout ?? '').split('\n').slice(-12) });
  console.log(`${label}: ${result.status}\n${(result.stdout ?? '').split('\n').slice(-12).join('\n')}`);
}
const wasmNotice = await readFile(resolve(root, 'sandbox/build/node_modules/wasmcurves/COPYING'));
await mkdir(resolve(root, 'delivery/supplement/wasmcurves'), { recursive: true });
await writeFile(resolve(root, 'delivery/supplement/wasmcurves/COPYING'), wasmNotice, { flag: 'wx' });
const wasmManifest = JSON.parse(await readFile(resolve(root, 'sandbox/build/node_modules/wasmcurves/package.json'), 'utf8'));
const wasmFiles = await readdir(resolve(root, 'sandbox/build/node_modules/wasmcurves'));
const recipes = [];
const sourceManifest = JSON.parse(await readFile(resolve(root, 'delivery/source-manifest.json'), 'utf8'));
for (const item of sourceManifest.preferredSource.filter(item => ['snarkjs', 'ffjavascript'].includes(item.name))) {
  if (!item.path) continue;
  const list = (await readFile(resolve(root, `${item.path}.list.txt`), 'utf8')).split(/\r?\n/);
  for (const path of list.filter(path => /(^|\/)(package(-lock)?\.json|rollup[^/]*\.js)$/.test(path) && !path.includes('/test/'))) {
    const result = spawnSync('tar', ['-xOf', resolve(root, item.path), path], { encoding: 'utf8', timeout: 30000, maxBuffer: 3_000_000 });
    const safe = `${item.name}-${path.split('/').slice(1).join('_')}`;
    if (result.status === 0) {
      await mkdir(resolve(root, 'delivery/recipes'), { recursive: true });
      const bytes = Buffer.from(result.stdout);
      await writeFile(resolve(root, 'delivery/recipes', safe), bytes, { flag: 'wx' });
      recipes.push({ archive: item.path, entry: path, saved: `delivery/recipes/${safe}`, sha256: sha(bytes), bytes: bytes.length });
    } else recipes.push({ archive: item.path, entry: path, error: result.stderr, status: 'failed' });
  }
}
const build = JSON.parse(await readFile(resolve(root, 'vendor-build-result.json'), 'utf8'));
const snarkjs = JSON.parse(await readFile(resolve(root, 'snarkjs-reproduction-02.json'), 'utf8'));
const inventory = [];
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'closure-result.json') continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (entry.isFile()) { const bytes = await readFile(path); inventory.push({ path: relative(root, path).replaceAll('\\', '/'), bytes: bytes.length, sha256: sha(bytes) }); }
  }
}
await walk(root);
const tooling = [];
for (const path of ['scripts/tacit-provenance.ts', 'scripts/tacit-provenance-build.mjs', 'scripts/tacit-provenance-delivery.mjs',
  'scripts/tacit-provenance-snarkjs.mjs', 'scripts/tacit-provenance-supplement.mjs', 'scripts/tacit-provenance-checkpoint.mjs', 'tests/tacit-provenance.test.ts']) {
  const bytes = await readFile(path); tooling.push({ path, bytes: bytes.length, sha256: sha(bytes) });
}
const receipt = { checkedAt: new Date().toISOString(), question: 'Exact shipped Tacit vendor source/build provenance and license/source delivery closure',
  scope: 'Agent B only owned scripts/tacit-provenance*, tests/tacit-provenance*, evidence/tacit-g1/20261218-closure-b/. No shared source/package/plans/journal/vendor originals changed.',
  revision: 'a956fa4ee9c221f31c1aaa9e451611e6c346001e', status: 'partial-exact-consumed-vendor-reproduction-closed-source-legal-release-open',
  priorEvidence: ['../20261218-durable-research/research-receipt.json', '../20261218-continuation-g1/licenses.json',
    '../../../../../../планы/2026-12-18-tacit-g1-g2-handoff.md', '../../../../../../ЖУРНАЛ.md'],
  results: { deps: build.results.find(item => item.name === 'deps'), poseidon: build.results.find(item => item.name === 'poseidon'),
    mixer: build.results.find(item => item.name === 'mixer'), pq: build.results.find(item => item.name === 'pq'), snarkjs },
  actualProductionApplicability: 'D declares deps + poseidon + local-01 snarkjs browser + evm-pool-zk/btc-pool-zk/amm-bjj. Mixer and PQ historical closure only, not final D shipped-graph acceptance. Coordinator must bind final dist and Nym dependency closure separately.',
  sourceDelivery: { manifest: 'delivery/source-manifest.json', supplement: 'delivery/supplement-result.json', recipes,
    wasmcurves: { version: wasmManifest.version, license: wasmManifest.license, notice: 'delivery/supplement/wasmcurves/COPYING',
      noticeSha256: sha(wasmNotice), rootFiles: wasmFiles, source: 'Exact installed package source retained in owned sandbox; network tarball exceeds5MB, not delivered SRI-qualified archive.' },
    acceptedRelease: false },
  mandatoryGaps: [
    'Preferred-source -> Rollup-published snarkjs0.7.6 and ffjavascript0.3.1 browser prebundles not rebuilt; full embedded dependency graph/source correspondence is not yet qualified.',
    'wasmcurves0.2.2 GPL-3.0 package source acquisition exceeded5MB; installed COPYING retained, full preferred source and regeneration need qualification. LGPL scope is separate and must be traced to exact actual inputs rather than assigned to wasmcurves.',
    'poseidon-lite0.3.0 exact package/source README declares MIT but lacks full copyright/permission LICENSE; no invented license grant. Owner/upstream/expert resolution mandatory.',
    'noble-hashes1.4.0 preferred Git archive exceeds8MB bound; exact SRI package and MIT notice retained, complete preferred-source recipe collection not closed.',
    'PQ is reproducible but not equal to historical18537-byte bundle under parent esbuild0.24.2; not applicable to declared production graph, otherwise requires exact compiler/recipe resolution.',
    'No expert conclusion about combined GPL/LGPL scope, no accepted source-delivery method/real recipient equivalence, no distribution/publication or legal readiness claim.',
    'Final production dist graph, Nym3.1.2 licenses/source and final release modifications are coordinator integration gates, not covered by these Tacit-specific receipts.'
  ],
  failures: [
    { command: 'node scripts/tacit-provenance-build.mjs prepare', result: 'Initial dependency resolver loop timeout120000ms; corrected to locked nested-or-root resolution; no files emitted by timed-out attempt.' },
    { command: 'node scripts/tacit-provenance-build.mjs build', result: 'PQ does not match; npm snarkjs.min/browser.esm direct copies do not match consumed derivative.' },
    { command: 'node scripts/tacit-provenance-snarkjs.mjs', result: 'Initial default legal-comment-placement mismatch; preserved snarkjs-reproduction.json and artifacts. Inline recipe corrected with new02 receipt, not overwritten.' },
    { source: 'noble-hashes1.4.0 Git source archive', result: 'Exceeds8MB; not retried.' },
    { source: 'wasmcurves0.2.2 npm archive', result: 'Exceeds5MB; not retried.' },
    { source: 'poseidon-lite Git source locator', result: 'Registry metadata has no repository; supplementary prior exact documentary locator used successfully.' }
  ],
  commands, tooling, inventory, operations: { globalBuild: false, realKeys: false, BSC97: false, ceremony: false, Git: false,
    publication: false, spending: false, deployment: false, driveD: false },
  nextVerification: 'Reproduce preferred-source browser prebundles from retained exact archive recipes with qualified lock and missing source inputs; resolve poseidon notice and LGPL conditions; expert/owner acceptance and final-release equivalent-access source linkage remain independent mandatory gates.' };
await writeFile(resolve(root, 'closure-result.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
console.log(`Receipt persisted; ${inventory.length} evidence identities, ${tooling.length} tooling identities.`);
