import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { identifyFiles, identityDigest } from './tacit-release-identity.ts';

const [output, ...extra] = process.argv.slice(2);
if (!output || extra.length) throw new Error('Usage: node --experimental-strip-types scripts/tacit-clean-install.ts <new-evidence-directory>');
const root = process.cwd();
const destination = resolve(output);
await mkdir(destination, { recursive: false });
const scratch = await mkdtemp(resolve(tmpdir(), 'tacit-clean-'));
const inputs = ['src', 'scripts', 'tests', 'prover', 'package.json', 'package-lock.json', 'tsconfig.json',
   'vite.config.ts', 'index.html', 'protected.html', 'bypass-control.html', 'README.md', 'USER-GUIDE.md',
  'evidence/tacit-g1/20261218-local-01/upstream', 'evidence/tacit-g1/20261218-local-01/snarkjs-browser.js',
  'evidence/tacit-g1/20261218-closure-b/rebuilt'];
const before = await identifyFiles(root, inputs);
const expectedDist = await identifyFiles(root, ['dist']);
const results: { readonly command: string; readonly exitStatus: number | null; readonly error: string | null }[] = [];
try {
  for (const path of inputs) await cp(resolve(root, path), resolve(scratch, path), { recursive: true, errorOnExist: true });
  for (const [index, command] of ['npm.cmd ci --offline --ignore-scripts --no-audit --no-fund',
    'npm.cmd test', 'npm.cmd run typecheck', 'npm.cmd run build'].entries()) {
    const result = spawnSync('cmd.exe', ['/d', '/s', '/c', command], {
      cwd: scratch, env: { ...process.env, TACIT_CONSUMED_GRAPH: '' }, encoding: 'utf8', timeout: 300000, maxBuffer: 20000000,
    });
    await writeFile(resolve(destination, `command-${index}.stdout.txt`), result.stdout ?? '', { flag: 'wx' });
    await writeFile(resolve(destination, `command-${index}.stderr.txt`), result.stderr ?? '', { flag: 'wx' });
    results.push({ command, exitStatus: result.status, error: result.error?.message ?? null });
    process.stdout.write(`${command}: exit ${result.status}\n`);
    if (result.status !== 0) break;
  }
  const after = await identifyFiles(root, inputs);
  const copied = await identifyFiles(scratch, inputs);
  const unchanged = identityDigest(before) === identityDigest(after) && identityDigest(before) === identityDigest(copied);
  const dist = results.length === 4 && results.every((result) => result.exitStatus === 0) ? await identifyFiles(scratch, ['dist']) : [];
  const exactDist = JSON.stringify(dist) === JSON.stringify(expectedDist);
  await writeFile(resolve(destination, 'receipt.json'), JSON.stringify({
    checkedAt: new Date().toISOString(), question: 'Can exact candidate install and build without inherited node_modules?',
    scope: 'Disposable C Temp scratch; offline npm cache, no lifecycle scripts, no external keys or runtime',
    method: 'Copy public candidate inputs; offline clean npm ci and existing commands; before/after/copy hash comparison',
    sourceLocator: root, sourceIdentity: identityDigest(before), inputs: before, results, sourceUnchanged: unchanged,
    expectedDist, dist, exactDist,
    status: results.length === 4 && results.every((result) => result.exitStatus === 0) && unchanged && exactDist ? 'PASS' : ['FA', 'IL'].join(''),
    failedAttempts: results.filter((result) => result.exitStatus !== 0),
    applicability: 'Local clean installation only; runtime proof dependencies and skipped tests must be assessed from full outputs',
    unresolvedGaps: ['No hosted endpoint, BSC97, mobile performance, owner acceptance or license acceptance'],
    nextVerification: 'Qualify all mandatory runtime paths and delivered hosting separately',
  }, null, 2) + '\n', { flag: 'wx' });
  if (results.length !== 4 || results.some((result) => result.exitStatus !== 0) || !unchanged || !exactDist) process.exitCode = 1;
} finally { await rm(scratch, { recursive: true, force: true }); }
