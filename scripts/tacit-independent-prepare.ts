import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { independentIdentity, independentDigest, safeOutbound } from './tacit-independent-inventory.ts';

const root = process.cwd();
const output = resolve('evidence/tacit-g2/20261218-closure-e');
await mkdir(output, { recursive: true });
const paths = ['src/protected', 'src/tacit', 'protected.html', 'vite.config.ts', 'package.json', 'package-lock.json',
  'node_modules/@nymproject/mix-fetch', 'node_modules/@nymproject/mix-tunnel',
  'scripts/tacit-independent-inventory.ts', 'scripts/tacit-independent-browser.mjs', 'scripts/tacit-independent-prepare.ts',
  'tests/tacit-independent-worker.test.ts', 'tests/tacit-independent-inventory.test.ts'];
const before = await independentIdentity(root, paths);
const commands: { readonly command: string; readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }[] = [];
for (const args of [['--experimental-strip-types', '--test', 'tests/tacit-independent-worker.test.ts', 'tests/tacit-independent-inventory.test.ts'],
  ['--experimental-strip-types', '--test', ...(await readdir('tests')).filter((file) => file.endsWith('.test.ts')).sort().map((file) => `tests/${file}`)],
  ['node_modules/typescript/bin/tsc', '--noEmit']]) {
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 120000 });
  commands.push({ command: `node ${args.join(' ')}`, exitCode: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' });
}
const literals: { readonly source: string; readonly category: string; readonly locator: string }[] = [];
for (const identity of before) {
  if (!/\.(js|ts|html)$/.test(identity.path)) continue;
  const source = await readFile(resolve(root, identity.path), 'utf8');
  for (const match of source.matchAll(/(?:https?|wss?):\/\/[^\s'"`<>\\]{1,300}/g)) {
    const candidate = { source: identity.path, ...safeOutbound(match[0], 'http://127.0.0.1:4198') };
    if (!literals.some((literal) => JSON.stringify(literal) === JSON.stringify(candidate))) literals.push(candidate);
  }
}
const after = await independentIdentity(root, paths);
const receipt = { schema: 1, checkedAt: new Date().toISOString(), question: 'Are independent adversarial controls executable and prepared without modifying the production candidate?',
  scope: 'Preparation and source-only outbound literals; no global build, browser final-byte run or live network',
  command: 'node --experimental-strip-types scripts/tacit-independent-prepare.ts', before, after,
  beforeDigest: independentDigest(before), afterDigest: independentDigest(after), unchanged: JSON.stringify(before) === JSON.stringify(after), commands, literals,
  inventoryBoundaries: [
    { surface: 'first-load', route: 'direct same-origin hosting', qualification: 'hosting sees browser source; not Nym' },
    { surface: 'application/artifacts/WASM', route: 'same-origin assets allowed by CSP/guard', qualification: 'artifact identity not anonymity; final bytes pending' },
    { surface: 'Nym bootstrap', route: 'HTTPS validator.nymtech.net allowed directly', qualification: 'explicit exception; offline runner blocks external network' },
    { surface: 'Nym carrier', route: 'broad WSS allowed in main CSP', qualification: 'not destination allowlist or proof of anonymity; final actual carrier pending' },
    { surface: 'dedicated/blob workers', route: 'self/blob permitted; worker HTTP policy separate', qualification: 'main JS guard does not install into worker; final worker headers pending' },
    { surface: 'RPC and echo', route: 'mixFetch only; direct main fetch/XHR forbidden', qualification: 'synthetic dependencies do not establish live Nym routing' },
  ],
  hypotheses: [
    { question: 'Cancellation callback posts witness after worker termination', status: 'not reproduced against actual current run; concurrent source correction observed', evidence: 'independent worker test' },
    { question: 'Mutable expected signals replace request binding', status: 'not reproduced against actual current run; concurrent source correction observed', evidence: 'independent worker test' },
  ],
  status: 'prepared-not-final-qualified', finalRun: 'Requires explicit coordinator candidate identity message and matching schema1 candidate manifest',
  limitations: ['URL literal extraction is discovery only: comments/examples/embedded-WASM strings do not prove runtime outbound', 'D source may change concurrently; only unchanged=true supports tested-source identity', 'No BSC97/IP/exit correlation, proof lifecycle or device/mobile/OOM qualification', 'No build run while D; candidate final dist untouched', 'Missing project AGENTS.md and missing SDK dist/tunnel.js observed; existing actual package entries inspected instead'] };
const path = join(output, `preparation-${Date.now()}.json`);
await writeFile(path, JSON.stringify(receipt, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ receipt: path, unchanged: receipt.unchanged, sourceDigest: receipt.afterDigest, commands: commands.map(({ command, exitCode }) => ({ command, exitCode })), finalRun: receipt.finalRun }, null, 2));
if (commands.some((command) => command.exitCode !== 0)) process.exitCode = 1;
