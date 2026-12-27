import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { identifyFiles, identityDigest } from './tacit-release-identity.ts';

const [directory, ...extra] = process.argv.slice(2);
if (!directory || extra.length) throw new Error('Usage: node --experimental-strip-types scripts/tacit-regression.ts <existing-run-directory>');
const root = resolve(directory);
const commands = ['test', 'run typecheck', 'run build'];
const sourcePaths = ['src', 'scripts', 'tests', 'prover', 'package.json', 'package-lock.json',
  'tsconfig.json', 'vite.config.ts', 'index.html', 'protected.html', 'bypass-control.html'];
const sourcesBefore = await identifyFiles(process.cwd(), sourcePaths);
const results: { command: string; exitCode: number | null; stdout: string; stderr: string }[] = [];
for (const [index, command] of commands.entries()) {
  const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `npm.cmd ${command}`], { encoding: 'utf8', timeout: 300000, maxBuffer: 10000000 });
  const stdout = `regression-${index + 1}.stdout.txt`;
  const stderr = `regression-${index + 1}.stderr.txt`;
  await writeFile(resolve(root, stdout), result.stdout ?? '', { flag: 'wx' });
  await writeFile(resolve(root, stderr), result.stderr ?? '', { flag: 'wx' });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  results.push({ command: `npm.cmd ${command}`, exitCode: result.status, stdout, stderr });
}
const sources = await identifyFiles(process.cwd(), sourcePaths);
const sourceIdentity = identityDigest(sources);
const sourceUnchanged = sourceIdentity === identityDigest(sourcesBefore);
const buildFiles = await identifyFiles(process.cwd(), ['dist']);
await writeFile(resolve(root, 'regression.json'), `${JSON.stringify({ checkedAt: new Date().toISOString(),
  question: 'Do application regressions, typecheck and build pass on an unchanged exact candidate?',
  method: 'Existing node:test and npm scripts; full stdout/stderr capture; recursive before/after source and delivered build identities',
  results, sourcesBefore, sources, sourceIdentity, sourceUnchanged, buildFiles, buildIdentity: identityDigest(buildFiles),
  status: results.every((result) => result.exitCode === 0) && sourceUnchanged ? 'passed' : 'failed',
  limitations: ['Legacy private-note test is not Tacit G2', 'No browser payment flow or BSC97/Nym acceptance implied'] }, null, 2)}\n`, { flag: 'wx' });
if (results.some((result) => result.exitCode !== 0) || !sourceUnchanged) process.exitCode = 1;
