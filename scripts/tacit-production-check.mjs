import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { preview } from 'vite';
import { chromium } from 'playwright';

const out = resolve(process.argv[2] ?? 'evidence/tacit-g2/20261218-finish-d/protected-final');
await mkdir(out, { recursive: true });
const commands = [];
for (const command of ['node --experimental-strip-types --test tests/tacit-production.test.ts tests/tacit-proof-worker.test.ts tests/tacit-finish-independent.test.ts', 'npm.cmd run typecheck']) {
  const result = spawnSync('cmd.exe', ['/d', '/s', '/c', command], { encoding: 'utf8', timeout: 240000 });
  const receipt = { command, status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error?.message };
  commands.push(receipt);
  await writeFile(resolve(out, 'command-' + commands.length + '.json'), JSON.stringify(receipt, null, 2), { flag: 'wx' });
  assert.equal(result.status, 0, 'targeted verification failed');
}
const files = [];
async function inventory(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = resolve(path, entry.name);
    if (entry.isDirectory()) await inventory(child);
    else { const bytes = await readFile(child); files.push({ path: child, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }); }
  }
}
await inventory(resolve('dist'));
await writeFile(resolve(out, 'build-identities.json'), JSON.stringify(files, null, 2));
const worker = files.find((file) => /production-worker.*\.js$/.test(file.path));
const wasm = files.find((file) => /transact-.*\.wasm$/.test(file.path));
assert.ok(worker); assert.ok(wasm);
const server = await preview({ preview: { port: 4186, strictPort: true, host: '127.0.0.1' } });
let browser;
const checks = [];
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const unexpected = [];
  page.on('request', (request) => { if (!request.url().startsWith('http://127.0.0.1:4186/')) unexpected.push('non-same-origin request'); });
  const response = await page.goto('http://127.0.0.1:4186/protected.html');
  assert.match(response.headers()['content-security-policy'], /connect-src 'self' https:\/\/validator.nymtech.net wss:/);
  await page.waitForFunction(() => globalThis.protectedTacit !== undefined);
  assert.match(await page.evaluate(() => globalThis.protectedTacit.signing), /blocked/);
  await page.evaluate(async () => await globalThis.protectedTacit.authenticate());
  checks.push('actual protected entry authenticates bundled production WASM/zkey/VK in dedicated worker');
  const workerUrl = '/assets/' + worker.path.split(/[\\/]/).at(-1);
  const workerResponse = await context.request.get('http://127.0.0.1:4186' + workerUrl);
  assert.match(workerResponse.headers()['content-security-policy'], /connect-src 'self'; worker-src 'none'/);
  checks.push('actual HTTP document and worker CSP headers enforced');
  await context.route('**/*transact-*.wasm', async (route) => await route.fulfill({ body: 'tampered public artifact' }));
  await assert.rejects(page.evaluate(async () => await globalThis.protectedTacit.authenticate()), /PROOF_FAILED/);
  await context.unroute('**/*transact-*.wasm');
  checks.push('actual built worker rejects tampered WASM before witness');
  await context.route('**/*production-worker*.js', async (route) => await route.fulfill({ contentType: 'text/javascript', body: 'throw new Error("synthetic startup failure")' }));
  await assert.rejects(page.evaluate(async () => await globalThis.protectedTacit.authenticate()), /PROOF_WORKER_ERROR/);
  await context.unroute('**/*production-worker*.js');
  checks.push('actual built worker startup exception fails closed');
  await assert.rejects(page.evaluate(async () => {
    const pending = globalThis.protectedTacit.authenticate(); globalThis.protectedTacit.cancel(); await pending;
  }), /PROOF_CANCELLED/);
  await page.evaluate(async () => await globalThis.protectedTacit.authenticate());
  checks.push('actual built authentication cancellation and fresh-worker recovery');
  await page.reload();
  await page.waitForFunction(() => globalThis.protectedTacit !== undefined);
  await page.evaluate(async () => await globalThis.protectedTacit.authenticate());
  checks.push('actual protected reload reauthenticates without restoring private state');
  assert.deepEqual(unexpected, []);
  checks.push('no outbound network while authenticating; no RPC/sign/broadcast invoked');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  checks.push('390px protected diagnostic viewport has no horizontal overflow (not device/OOM acceptance)');
  await context.close();
} finally {
  await browser?.close();
  await promisify(server.httpServer.close).call(server.httpServer);
   await writeFile(resolve(out, 'browser.json'), JSON.stringify({ checkedAt: new Date().toISOString(), checks,
    applicability: 'Actual intermediate protected production entry authentication/failure/CSP checks, not G1/G2/BSC97/Nym acceptance',
    gaps: ['No accepted production storage anchor/release authorization; signing deliberately blocked', 'Actual built payment/prover/stale/full-history lifecycle remains unexecuted; existing worker-04 test harness is historical separate evidence', 'No OOM/mobile hardware/real Nym network qualification'],
     cleanup: 'Own preview server and browser closed; nonpersistent synthetic context only', commands: commands.map(({ command, status }) => ({ command, status })) }, null, 2), { flag: 'wx' });
}
