import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { identifyFiles, identityDigest } from './tacit-release-identity.ts';
import { parseRecoveryRecord, encryptRecoveryRecord } from '../src/tacit/user-recovery.ts';
import { makeEvmPoolZk, extDataHash, poolAsset } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

async function encryptedFixture(stage) {
  const pool = '0x' + '12'.repeat(20);
  const zero = '0x' + '00'.repeat(20);
  const recipient = '0x' + '34'.repeat(20);
  const zk = makeEvmPoolZk({ poseidon: (values) => poseidon2(values) });
  const root = zk.tree([9n, 10n]).root.toString();
  const ext = { recipient, extAmount: -700n, relayer: zero, fee: 0n, memo0: '0x', memo1: '0x' };
  const field = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
  const signals = [root, root, root, '2', (field - 700n).toString(), extDataHash({ chainId: 97n, pool, ...ext }).toString(),
    poolAsset({ chainId: 97n, pool, token: zero }).toString(), '7', '8', '0', '0'];
  const word = (value) => BigInt.asUintN(256, value).toString(16).padStart(64, '0');
  const data = '0xabca2b04' + '0'.repeat(512) + signals.map((signal) => word(BigInt(signal))).join('') +
    word(BigInt(recipient)) + word(-700n) + word(0n) + word(0n) + word(800n) + word(832n) + word(0n) + word(0n);
  const record = parseRecoveryRecord({ version: 1, chainId: '97', pool, runtimeHash: '0x' + '56'.repeat(32),
    artifactHash: '0x' + '78'.repeat(32), operation: 'synthetic-browser', kind: 'exit',
    transaction: { chainId: '97', sender: '0x' + '90'.repeat(20), to: pool, nonce: '0', value: '0', gasLimit: '100',
      pricing: { type: 'legacy', gasPrice: '2' }, data }, publicSignals: signals,
    expectation: { type: 'exit', recipient, amountWei: '700', changeWei: '0', sourceLeaves: ['9', '10'],
      outputs: [{ leaf: '0', memo: '0x' }, { leaf: '0', memo: '0x' }], inputNullifiers: ['7', '8'] },
    stage: stage === 'intent' ? { type: 'intent' } : { type: 'signed', hash: '0x' + 'ab'.repeat(32), reservationWei: '200' } });
  return await encryptRecoveryRecord(record, 'synthetic-browser-passphrase');
}

const directory = process.argv[2];
if (!directory || process.argv.length !== 3 || !/^evidence\/[a-z0-9-]+$/.test(directory)) throw new Error('UI_OUTPUT_REFUSED');
await mkdir(directory, { recursive: false });
const paths = ['src', 'scripts', 'tests', 'prover', 'package.json', 'package-lock.json', 'tsconfig.json',
  'vite.config.ts', 'index.html', 'protected.html', 'bypass-control.html', 'dist'];
const before = await identifyFiles(process.cwd(), paths);
const origin = 'http://127.0.0.1:4198';
const results = [];
const errors = [];
let externalAttempts = 0;
let browser;
let failure = null;
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
    try {
      await context.route('**/*', async (route) => {
        if (new URL(route.request().url()).origin === origin) await route.continue();
        else { externalAttempts++; await route.abort('blockedbyclient'); }
      });
      await context.routeWebSocket(/.*/, (socket) => { externalAttempts++; socket.close(); });
      const page = await context.newPage();
      page.on('pageerror', () => errors.push({ width, category: 'pageerror', details: 'withheld' }));
      const response = await page.goto(origin + '/protected.html', { waitUntil: 'networkidle', timeout: 30000 });
      assert.equal(response.status(), 200);
      assert.match(await response.headerValue('content-security-policy'), /default-src 'none'/);
      assert.equal(await page.locator('meta[name="referrer"]').getAttribute('content'), 'no-referrer');
      await page.waitForFunction(() => Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.writable === false);
      await page.locator('#request-form button[type="submit"]').click();
      assert.equal(await page.locator('#recipient').getAttribute('aria-invalid'), 'true');
      await page.locator('#recipient').fill('bp1' + 'q'.repeat(156));
      await page.locator('#amount').fill('1.000000000000000001');
      await page.locator('#request-form button[type="submit"]').click();
      assert.equal(await page.locator('#view-title').textContent(), 'Review immutable request');
      assert.equal(await page.locator('#review-recipient-label').textContent(), 'Private payment recipient');
      await page.locator('#edit-request').click();
      assert.equal(await page.locator('#amount').inputValue(), '1.000000000000000001');
      await page.locator('#request-form button[type="submit"]').click();
      await page.locator('#check-runtime').click();
      await page.waitForFunction(() => document.getElementById('view-title').textContent === 'Runtime blocked');
      assert.match(await page.locator('#desk-detail').textContent(), /No private wallet/);
      assert.equal(await page.locator('#execute-payout').isVisible(), false);
      await page.locator('#cancel-request').click();
      assert.equal(await page.locator('#view-title').textContent(), 'Local work cancelled');
      await page.locator('#show-recovery').click();
      await page.locator('#recover-balance').click();
      await page.waitForFunction(() => document.getElementById('view-title').textContent === 'Recovery prerequisites missing');
      assert.match(await page.locator('#desk-status').textContent(), /unknown, not zero/);
      await page.locator('#show-exit').click();
      assert.equal(await page.locator('#recipient-label').textContent(), 'Public exit recipient');
      await page.locator('#recipient').fill('0x' + '12'.repeat(20));
      await page.locator('#amount').fill('1');
      await page.locator('#request-form button[type="submit"]').click();
      assert.equal(await page.locator('#review-recipient-label').textContent(), 'Public exit recipient');
      await page.locator('#edit-request').click();
      assert.equal(await page.locator('#recipient-label').textContent(), 'Public exit recipient');
      assert.equal(await page.locator('#recipient').getAttribute('maxlength'), '42');
      await page.locator('#new-request').click();
      assert.equal(await page.locator('#recipient-label').textContent(), 'Tacit private recipient');
      await page.locator('#check-local-worker').click();
      await page.waitForFunction(() => /authenticated|check failed/.test(document.getElementById('worker-status').textContent), { timeout: 120000 });
      const workerStatus = await page.locator('#worker-status').textContent();
      assert.match(workerStatus, /^Local proof-worker authenticated/);
      assert.equal(await page.locator('#check-local-worker').isEnabled(), true);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      assert.equal(overflow, false);
      await page.locator('#check-enrollment').click();
      assert.match(await page.locator('#enrollment-status').textContent(), /Enrollment blocked locally/);
      await page.locator('#check-sdk-isolation').click();
      await page.waitForFunction(() => /authenticated in owned|check failed/.test(document.getElementById('sdk-status').textContent), { timeout: 40000 });
      assert.match(await page.locator('#sdk-status').textContent(), /authenticated in owned outer worker/);
      assert.equal(await page.locator('#export-operation').isDisabled(), true);
      await page.locator('#run-diagnostic').click();
      assert.match(await page.locator('#status').textContent(), /Live read blocked before Nym/);
      await page.locator('#new-request').focus();
      assert.equal(await page.locator('#new-request').evaluate((node) => node === document.activeElement), true);
      await page.keyboard.press('Tab');
      assert.equal(await page.locator('#show-recovery').evaluate((node) => node === document.activeElement), true);
      await page.reload({ waitUntil: 'networkidle' });
      assert.equal(await page.locator('#recipient').inputValue(), '');
      assert.equal(await page.locator('#execute-payout').isVisible(), false);
      await page.locator('#operation-record').fill('{invalid');
      await page.locator('#record-passphrase').fill('synthetic-browser-passphrase');
      await page.locator('#import-operation').click();
      await page.waitForFunction(() => document.getElementById('operation-import-status').textContent.startsWith('Record could not'));
      assert.equal(await page.locator('#operation-record').inputValue(), '');
      assert.equal(await page.locator('#record-passphrase').inputValue(), '');
      for (const stage of ['intent', 'signed']) {
        if (stage === 'signed') await page.reload({ waitUntil: 'networkidle' });
        await page.locator('#operation-record').fill(await encryptedFixture(stage));
        await page.locator('#record-passphrase').fill('synthetic-browser-passphrase');
        await page.locator('#import-operation').click();
        await page.waitForFunction(() => /Intent recovered|Operation imported|could not/.test(document.getElementById('operation-import-status').textContent));
        await page.waitForFunction(() => document.getElementById('view-title').textContent === 'Outcome unknown');
        assert.equal(await page.locator('#new-request').isDisabled(), true);
        assert.equal(await page.locator('#execute-payout').isVisible(), false);
        assert.equal(await page.locator('#operation-record').inputValue(), '');
        assert.equal(await page.locator('#record-passphrase').inputValue(), '');
        if (stage === 'intent') assert.match(await page.locator('#operation-import-status').textContent(), /transaction hash unknown/);
        else {
          assert.match(await page.locator('#runtime-hash').textContent(), /^0xabab/);
          await page.locator('#reconcile-payout').click();
          await page.waitForFunction(() => !document.getElementById('reconcile-payout').disabled);
          assert.equal(await page.locator('#view-title').textContent(), 'Outcome unknown');
          assert.match(await page.locator('#desk-status').textContent(), /Reconciliation blocked/);
        }
        await page.locator('#cancel-request').click();
        assert.equal(await page.locator('#new-request').isDisabled(), true);
      }
      const storage = await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }));
      assert.deepEqual(storage, { local: 0, session: 0 });
      results.push({ width, result: 'PASS', actions: ['invalid form', 'payment review/edit', 'prerequisite refusal', 'cancel',
        'recovery refusal', 'public exit review/edit', 'new request', 'real local worker authentication', 'no overflow', 'reload',
        'invalid encrypted import', 'real AES-GCM intent/signed import', 'cleared secret fields', 'cancel preserves quarantine', 'no automatic storage/network'],
        workerStatus, screenshots: 'NOT_CAPTURED_PRIVACY_POLICY', enrollment: 'REFUSED_BEFORE_PROVIDER', liveRead: 'REFUSED_BEFORE_SETUP', keyboard: 'PASS' });
    } finally { await context.close(); }
  }
  assert.equal(errors.length, 0);
  assert.equal(externalAttempts, 0);
} catch (error) {
  failure = { name: error instanceof Error ? error.name : 'Unknown', message: error instanceof Error ? error.message.slice(0, 1000) : 'withheld' };
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  const after = await identifyFiles(process.cwd(), paths);
  const sourceUnchanged = JSON.stringify(before) === JSON.stringify(after);
  if (!sourceUnchanged) process.exitCode = 1;
  await writeFile(resolve(directory, 'receipt.json'), JSON.stringify({ checkedAt: new Date().toISOString(),
    question: 'Do actual final protected buttons and local worker function on desktop/mobile without external network?',
    command: 'node --experimental-strip-types scripts/tacit-ui-smoke.mjs ' + directory,
    status: failure || !sourceUnchanged ? 'FAIL' : 'PASS', candidateIdentity: identityDigest(before), identities: before,
    sourceUnchanged, results, errors, externalAttempts, failure, actualUrl: origin + '/protected.html',
    cleanup: { browserClosed: true, preview: 'Separately tracked coordinator process; not owned by this harness' },
    applicability: 'Actual built protected.html and real production worker authentication; synthetic public request values only. No mocked SDK or replacement entry.',
    limitations: ['No payment proof/sign/send or enrolled wallet; encrypted import real, operation fixture synthetic and not sent', 'All external routes denied; no live Nym/BSC97 qualification',
      'Emulated viewport not physical mobile/human accessibility acceptance', 'Screenshots not independently pixel-reviewed', 'No physical SDK teardown exercised'] }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: failure ? 'FAIL' : 'PASS', results, externalAttempts, errors, sourceUnchanged, failure }));
}
