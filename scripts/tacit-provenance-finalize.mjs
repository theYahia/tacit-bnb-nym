import { readFile, writeFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
const root = resolve('evidence/tacit-g1/20261218-closure-b');
const outputs = [];
for (const [label, executable, args] of [
  ['final-scoped-tests', process.execPath, ['--experimental-strip-types', '--test', 'tests/tacit-provenance.test.ts']],
  ['final-npm-test', 'npm.cmd', ['test']],
  ['final-typecheck', process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']],
]) {
  const result = spawnSync(executable, args, { encoding: 'utf8', shell: executable.endsWith('.cmd'), timeout: 180000, maxBuffer: 10_000_000 });
  await writeFile(resolve(root, `verification/${label}.stdout.txt`), result.stdout ?? '', { flag: 'wx' });
  await writeFile(resolve(root, `verification/${label}.stderr.txt`), result.stderr ?? '', { flag: 'wx' });
  outputs.push({ label, executable, args, exitCode: result.status, stdout: `verification/${label}.stdout.txt`,
    stderr: `verification/${label}.stderr.txt`, error: result.error?.message });
  console.log(`${label}: ${result.status}\n${(result.stdout ?? '').split('\n').slice(-10).join('\n')}`);
}
const identities = [];
async function walk(path) {
  for (const item of await readdir(path, { withFileTypes: true })) {
    if (item.name === 'node_modules') continue;
    const target = resolve(path, item.name);
    if (item.isDirectory()) await walk(target);
    else if (item.isFile()) {
      const bytes = await readFile(target);
      identities.push({ path: relative(root, target).replaceAll('\\', '/'), bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex') });
    }
  }
}
await walk(root);
const tooling = [];
for (const path of [...((await readdir('scripts')).filter(name => name.startsWith('tacit-provenance')).map(name => `scripts/${name}`)),
  'tests/tacit-provenance.test.ts']) {
  const bytes = await readFile(path);
  tooling.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
}
await writeFile(resolve(root, 'final-checkpoint.json'), JSON.stringify({ checkedAt: new Date().toISOString(),
  question: 'Persist corrected exact-provenance and final regression evidence without replacing historical receipts',
  authoritativeResult: 'closure-result.json', mandatoryCorrection: 'correction-01.json', deliveryInstructions: 'delivery/BUILD-AND-SOURCE.txt',
  status: 'partial-exact-consumed-vendor-build-closed-full-preferred-source-license-release-open', outputs, tooling, identities,
  build: 'NOT RUN: Agent D sole intermediate build; no concurrent global build by B.',
  permissionBoundary: 'No shared files, package/plans/journal/original vendors, real keys, ceremony, BSC97, D:, Git, publication, spend or deployment.',
  acquisitionCommands: [
    { command: 'node --experimental-strip-types scripts/tacit-provenance.ts', result: '14 pinned source GETs, total328565 bytes, 4 actual bundles independently hashed. Full receipts acquisition.json.' },
    { command: 'node scripts/tacit-provenance-build.mjs prepare', result: 'Initial120s loop timeout (no output/files), corrected; exact65 main/4 PQ lock entries preserved, receipts lock-selection.json.' },
    { command: 'npm.cmd ci --ignore-scripts --no-audit --no-fund --fetch-retries=0 --fetch-timeout=30000', workdir: 'sandbox/build', result: 'exit0; added41 packages in2s. No lifecycle execution.' },
    { command: 'npm.cmd ci --ignore-scripts --no-audit --no-fund --fetch-retries=0 --fetch-timeout=30000', workdir: 'sandbox/build/pq', result: 'exit0; added4 packages in796ms. No lifecycle execution.' },
    { command: 'node scripts/tacit-provenance-build.mjs build', result: 'deps/mixer/poseidon two exact matches; PQ deterministic mismatch; receipts vendor-build-result.json.' },
    { command: 'node scripts/tacit-provenance-delivery.mjs', result: '6 SRI package archives qualified, source archive lists/notices/recipes retained. noble hashes source>8MB failure preserved; poseidon repo metadata absent.' },
    { command: 'node scripts/tacit-provenance-snarkjs.mjs', result: 'Initial comment placement mismatch preserved; inline02 recipe full match after restoring2 path comments. No code-byte substitution.' },
    { command: 'node scripts/tacit-provenance-supplement.mjs', result: 'wasmbuilder/web-worker and exact poseidon source receipts acquired; wasmcurves npm package>5MB failure not retried.' },
    { command: 'node scripts/tacit-provenance-checkpoint.mjs', result: 'scoped6/0/0; application116/0/0; tsc0. Full logs retained; subsequent authoritative correction and final2 artifact tests retained here.' }
  ] }, null, 2) + '\n', { flag: 'wx' });
console.log(`Final ${tooling.length} owned tooling files and ${identities.length} evidence identities persisted.`);
