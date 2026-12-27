import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(app, 'evidence/tacit-g1/20261218-closure-a');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const files = ['scripts/tacit-g1-qualification.ts', 'scripts/tacit-g1-qualification-run.mjs',
  'scripts/tacit-g1-qualification-finalize.mjs', 'tests/tacit-g1-qualification.test.ts'];
async function identities() {
  const entries = [];
  for (const path of files) { const bytes = await readFile(resolve(app, path)); entries.push({ path, bytes: bytes.length, sha256: sha(bytes) }); }
  return entries;
}
const receipt = { checkedAt: new Date().toISOString(), question: 'Verify final owned source and changed shared regression after Node ErrorEvent fixture correction',
  scope: 'No acquisition, compilation, global build, upstream modification or operational network; npm tests use existing synthetic local runtime',
  before: await identities(), commands: [], initialFailure: 'qualification-result-1797609098323.json: npm test87/1, Node ErrorEvent undefined; preserved unchanged',
  acquisition: 'One ipfs.io exact-CID GET failed with0 observed bytes; no repeat', status: 'partial-G1' };
for (const [name, command] of [['final-tests', 'npm.cmd test'], ['final-typecheck', 'npm.cmd run typecheck']]) {
  const result = spawnSync('cmd.exe', ['/d', '/s', '/c', command], { cwd: app, encoding: 'utf8', timeout: 300000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  const stdout = `${name}.stdout.txt`, stderr = `${name}.stderr.txt`;
  await writeFile(resolve(root, stdout), result.stdout ?? '', { flag: 'wx' });
  await writeFile(resolve(root, stderr), result.stderr ?? '', { flag: 'wx' });
  receipt.commands.push({ executable: 'cmd.exe', args: ['/d', '/s', '/c', command], cwd: app, exitStatus: result.status,
    error: result.error ? String(result.error) : null, stdout, stderr });
  process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '');
  if (result.error || result.status !== 0) process.exitCode = 1;
}
receipt.after = await identities();
receipt.ownedSourceUnchanged = JSON.stringify(receipt.before) === JSON.stringify(receipt.after);
receipt.outputs = [];
for (const path of await readdir(root)) {
  const bytes = await readFile(resolve(root, path)); receipt.outputs.push({ path, bytes: bytes.length, sha256: sha(bytes) });
}
receipt.fullPtau = 'not-qualified'; receipt.existingZkeyVerify = 'not-executed';
receipt.markerCorrection = 'Unexecuted PTAU verify success marker corrected to exact installed snarkjs0.7.6 source string Powers Of tau file OK!; no crypto execution inferred';
receipt.nextVerification = 'New independent exact-PTAU availability evidence before any retry; qualify full size/SHA256/BLAKE2b, then powersoftau verify and existing-zkey verify. Coordinator owns final integrated build/tests.';
await writeFile(resolve(root, 'final-checkpoint.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
