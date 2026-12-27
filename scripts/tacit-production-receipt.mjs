import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const out = resolve(process.argv[2] ?? 'evidence/tacit-g2/20261218-finish-d/verification');
await mkdir(out, { recursive: true });
const commands = [];
for (const command of ['node --experimental-strip-types --test tests/tacit-production.test.ts tests/tacit-proof-worker.test.ts tests/tacit-finish-independent.test.ts', 'npm.cmd run typecheck']) {
  const result = spawnSync('cmd.exe', ['/d', '/s', '/c', command], { encoding: 'utf8', timeout: 240000 });
  commands.push({ command, status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error?.message });
}
const identities = [];
const paths = ['src/protected', 'src/tacit/production-artifacts.ts', 'src/tacit/production-core.ts', 'src/tacit/production-types.d.ts',
  'src/tacit/production-worker.ts', 'src/tacit/proof-worker.ts', 'tests/tacit-proof-worker.test.ts', 'tests/tacit-production.test.ts',
  'scripts/tacit-production-check.mjs', 'scripts/tacit-production-receipt.mjs', 'protected.html', 'vite.config.ts'];
async function record(path) {
  const bytes = await readFile(resolve(path));
  identities.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
}
for (const path of paths) {
  if (path === 'src/protected') { for (const name of await readdir(resolve(path))) await record(path + '/' + name); }
  else await record(path);
}
await writeFile(resolve(out, 'checkpoint.json'), JSON.stringify({ checkedAt: new Date().toISOString(),
  question: 'Do the shared production proof/history core and worker behavioral regressions pass?',
  scope: 'Targeted source tests and typecheck only; coordinator alone builds final dist',
  sourceRevision: 'a956fa4ee9c221f31c1aaa9e451611e6c346001e', identities, commands,
  status: commands.every((command) => command.status === 0) ? 'PASS_TARGETED' : 'FAILED_TARGETED',
  failures: ['Initial exact worker runtime completed PROOF_TIMEOUT; preserved in ../runtime-initial', 'Initial source typecheck history RPC method typing failed; corrected with precise history RPC union', 'E independent behavioral RED retained in finish-e'],
  gaps: ['Final coordinator frozen dist lifecycle rerun required', 'Actual protected main full payment/recovery/exit and real Nym97 remain untested', 'Independent storage/signing authority and G1 gates remain open'],
  authority: 'No accepted independent storage anchor or release authority; no signer installed, no fallback/extension broadcast or test-only loopback in production',
  applicability: 'Targeted source verification, not full G1/G2 or hackathon acceptance',
  nextVerification: 'Coordinator frozen final candidate lifecycle and independent browser qualification' }, null, 2), { flag: 'wx' });
if (commands.some((command) => command.status !== 0)) process.exitCode = 1;
console.log(JSON.stringify({ commands: commands.map(({ command, status, stdout }) => ({ command, status, summary: stdout.match(/ℹ (?:tests|pass|fail|skipped) .*/g) })), identities: identities.length }, null, 2));
