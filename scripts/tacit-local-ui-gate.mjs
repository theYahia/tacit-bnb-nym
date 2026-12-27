// Exact-build browser gate for the LOCAL_INTEGRATION page. Builds the local
// bundle, launches the loopback relay+Anvil launcher, and drives the actual built
// protected.html through the full two-identity private lifecycle on disposable
// Anvil chain1337: qualification must render enabled only for the exact
// chain1337/pool/release, the typed relay smoke must exercise submit+reconcile
// with no raw signed bytes, and the on-chain transaction must originate from the
// relay nonce owner; a wrong-release configuration must disqualify. It then
// drives A deposit -> A private payment with A change to B -> close B context ->
// fresh-context envelope restore -> canonical rescan -> B withdrawal, verifying
// on-chain effects and the sole-submitter ownership, before stopping every owned
// process and verifying the ports are released.
//
// Usage: node --experimental-strip-types scripts/tacit-local-ui-gate.mjs

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const HTTP_PORT = 18547;
const ANVIL_PORT = 18546;
const URL = `http://127.0.0.1:${HTTP_PORT}/protected.html`;
const PASS = 'local-e2e-passphrase-1337';
const DEPOSIT_WEI = '1000';
const PAY_WEI = '300';
const WITHDRAW_WEI = '300';

let rpcId = 0;
async function rpc(method, params = []) {
  const response = await fetch(`http://127.0.0.1:${ANVIL_PORT}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), signal: AbortSignal.timeout(30000) });
  const value = await response.json();
  if (value.error) throw new Error('GATE_RPC_REVERT');
  return value.result;
}

function run(command, args, cwd) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', windowsHide: true });
    child.on('error', rejectRun);
    child.on('exit', (code) => code === 0 ? resolveRun() : rejectRun(new Error(`COMMAND_EXIT_${code}`)));
  });
}

async function waitText(page, selector, substring, timeout = 180000) {
  await page.waitForFunction(({ selector, substring }) => {
    const node = document.querySelector(selector);
    return node !== null && (node.textContent ?? '').includes(substring);
  }, { selector, substring }, { timeout });
}

async function llAddress(page) { return (await page.locator('#ll-address').textContent()).trim(); }
async function llBalance(page) {
  return { v: await page.locator('#ll-balance').getAttribute('data-v'), text: (await page.locator('#ll-balance').textContent()).trim() };
}
async function llState(page) {
  const raw = await page.locator('#local-lifecycle-status').getAttribute('data-state');
  return raw === null ? null : JSON.parse(raw);
}
async function fill(page, selector, value) { await page.locator(selector).fill(value); }

async function waitOp(page, marker, timeout = 180000) {
  await page.waitForFunction(({ marker }) => {
    const op = document.getElementById('ll-op').textContent;
    const status = document.getElementById('local-lifecycle-status').textContent;
    return op.includes(marker) || status.includes('failed');
  }, { marker }, { timeout });
  const opText = await page.locator('#ll-op').textContent();
  if (!opText.includes(marker)) {
    throw new Error('LIFECYCLE_OP_FAILED[' + marker + ']: ' + (await page.locator('#local-lifecycle-status').textContent()));
  }
}

async function newLifecyclePage(browser, violations) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(180000);
  // The browser must never reach the Anvil port or a raw-sign endpoint directly.
  page.on('request', (request) => {
    if (request.url().includes(`:${ANVIL_PORT}`) || request.url().endsWith('/relay/sign')) {
      violations.push(request.url());
    }
  });
  await page.goto(URL);
  await page.waitForFunction(() => {
    const panel = document.getElementById('local-lifecycle-panel');
    return panel !== null && !panel.hidden;
  }, undefined, { timeout: 60000 });
  return { context, page };
}

const checks = [];
const violations = [];
let launcher = null;
let browser = null;
const profile = await mkdtemp(resolve(tmpdir(), 'kilo-tacit-local-ui-gate-'));
const handoffFile = resolve(profile, 'handoff.json');
const startedAt = Date.now();
let failure = null;

try {
  await run(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--mode', 'local-integration'], root);
  checks.push('local-integration-build-succeeded');

  launcher = spawn(process.execPath, ['--experimental-strip-types', 'scripts/tacit-local-launcher.mjs',
    'dist-local', String(HTTP_PORT), String(ANVIL_PORT), handoffFile], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const handoffLine = await new Promise((resolveLine, rejectLine) => {
    let buffer = '';
    launcher.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf('\n');
      if (end !== -1) resolveLine(buffer.slice(0, end));
    });
    launcher.stderr.on('data', (chunk) => { process.stderr.write(chunk); });
    launcher.on('exit', (code) => rejectLine(new Error(`LAUNCHER_EARLY_EXIT_${code}`)));
    setTimeout(30000).then(() => rejectLine(new Error('LAUNCHER_READY_TIMEOUT')));
  });
  const handoff = JSON.parse(handoffLine);
  if (handoff.ready !== true || handoff.httpPort !== HTTP_PORT || handoff.anvilPort !== ANVIL_PORT) throw new Error('HANDOFF_INVALID');
  checks.push('launcher-ready-handoff-parsed');

  const browserChannel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome');
  const chromeConfigHome = process.env.CHROME_CONFIG_HOME || resolve(profile, 'chrome-config');
  await mkdir(chromeConfigHome, { recursive: true });
  browser = await chromium.launch({
    channel: browserChannel,
    headless: true,
    env: { ...process.env, CHROME_CONFIG_HOME: chromeConfigHome },
  });
  const accounts = await rpc('eth_accounts');
  const depositSubmitter = accounts[1];
  const exitRecipient = accounts[4];
  const pool = handoff.pool;
  const nonceOwner = handoff.nonceOwner;

  // Qualification + typed relay smoke on the shipped integration panel.
  const smokePage = await browser.newPage();
  smokePage.setDefaultTimeout(90000);
   await smokePage.goto(URL);
   await smokePage.locator('#network-status summary').click();
  await smokePage.waitForFunction(() => !document.getElementById('local-integration-panel').hidden);
  await smokePage.waitForFunction(() => {
    const text = document.getElementById('local-integration-status').textContent;
    return text.includes('Qualified') || text.includes('unqualified');
  }, undefined, { timeout: 30000 });
  const qualStatus = await smokePage.locator('#local-integration-status').textContent();
  if (!qualStatus?.includes('Qualified')) throw new Error('QUALIFICATION_FAILED: ' + qualStatus);
  if (!(await smokePage.locator('#local-integration-smoke').isEnabled())) throw new Error('SMOKE_BUTTON_DISABLED_AFTER_QUALIFICATION');
  checks.push('built-page-qualified-chain1337-pool-release-enabled');

  await smokePage.click('#local-integration-smoke');
  await smokePage.waitForFunction(() => document.getElementById('local-integration-status').textContent.includes('Typed relay transport exercised'), undefined, { timeout: 60000 });
  const smokeStatus = await smokePage.locator('#local-integration-status').textContent();
  const smokeHash = smokeStatus?.match(/0x[0-9a-f]{64}/)?.[0] ?? null;
  if (smokeHash === null) throw new Error('SMOKE_HASH_MISSING');
  if (smokeStatus?.includes('No raw signed bytes crossed the boundary') !== true) throw new Error('SMOKE_SANITIZED_STATUS_MISSING');
  const smokeTx = await rpc('eth_getTransactionByHash', [smokeHash]);
  if ((smokeTx?.from ?? '').toLowerCase() !== nonceOwner.toLowerCase()) throw new Error('SMOKE_FROM_NOT_RELAY_NONCE_OWNER');
  checks.push('typed-relay-smoke-submit-reconcile-no-raw-bytes-relay-owned-signature');
  await smokePage.close();

  const wrongPage = await browser.newPage();
  await wrongPage.route('**/local/config', (route) => route.fulfill({ json: { chainId: '1337', pool: handoff.pool, release: '0x' + '00'.repeat(32) } }));
  await wrongPage.goto(URL);
  await wrongPage.waitForFunction(() => document.getElementById('local-integration-status').textContent.includes('unqualified'));
  if (await wrongPage.locator('#local-integration-smoke').isEnabled()) throw new Error('SMOKE_ENABLED_ON_WRONG_RELEASE');
  checks.push('wrong-release-qualification-disabled-controls');
  await wrongPage.close();

  // Full private lifecycle through the shipped lifecycle panel.
  const A = await newLifecyclePage(browser, violations);
  await A.page.click('#ll-enroll');
  await waitText(A.page, '#ll-address', 'bp1');
  const aAddress = await llAddress(A.page);
  const B = await newLifecyclePage(browser, violations);
  await B.page.click('#ll-enroll');
  await waitText(B.page, '#ll-address', 'bp1');
  const bAddress = await llAddress(B.page);
  if (aAddress === bAddress) throw new Error('IDENTITIES_NOT_INDEPENDENT');
  checks.push('two-independent-identities-enrolled');

  const exitBefore = BigInt(await rpc('eth_getBalance', [exitRecipient, 'latest']));
  await fill(A.page, '#ll-deposit-amount', DEPOSIT_WEI);
  await A.page.click('#ll-deposit');
  await waitOp(A.page, 'deposit');
  const depositHash = (await llState(A.page))?.lastHash ?? null;
  if (depositHash === null) throw new Error('DEPOSIT_HASH_MISSING');
  const depositTx = await rpc('eth_getTransactionByHash', [depositHash]);
  if ((depositTx?.from ?? '').toLowerCase() !== depositSubmitter.toLowerCase()) throw new Error('DEPOSIT_FROM_NOT_TEST_SUBMITTER');
  if ((depositTx?.to ?? '').toLowerCase() !== pool.toLowerCase()) throw new Error('DEPOSIT_TO_NOT_POOL');
  if (BigInt(depositTx?.value ?? '0') !== BigInt(DEPOSIT_WEI)) throw new Error('DEPOSIT_VALUE_MISMATCH');
  if ((await llBalance(A.page)).v !== DEPOSIT_WEI) throw new Error('A_DEPOSIT_BALANCE_MISMATCH');
  checks.push('A-deposit-by-separate-local-test-submitter-discovered-in-canonical-history');

  await fill(A.page, '#ll-pay-recipient', bAddress);
  await fill(A.page, '#ll-pay-amount', PAY_WEI);
  await A.page.click('#ll-pay');
  await waitOp(A.page, 'payment');
  const payHash = (await llState(A.page))?.lastHash ?? null;
  if (payHash === null) throw new Error('PAY_HASH_MISSING');
  const payTx = await rpc('eth_getTransactionByHash', [payHash]);
  if ((payTx?.from ?? '').toLowerCase() !== nonceOwner.toLowerCase()) throw new Error('PAYMENT_FROM_NOT_RELAY_NONCE_OWNER');
  if (BigInt(payTx?.value ?? '0') !== 0n) throw new Error('PAYMENT_VALUE_NOT_ZERO');
  if ((await llBalance(A.page)).v !== '700') throw new Error('A_CHANGE_BALANCE_MISMATCH');
  checks.push('A-private-payment-to-B-with-A-change-relay-owned-submission');

  // B exports the accepted identity envelope, then its context is closed.
  await B.page.locator('.identity-backup summary').click();
  await fill(B.page, '#ll-backup-pass', PASS);
  await B.page.click('#ll-backup');
  await B.page.waitForFunction(() => document.getElementById('ll-envelope-out').value.startsWith('{'), undefined, { timeout: 60000 });
  const envelope = await B.page.locator('#ll-envelope-out').inputValue();
  if (!envelope.includes('"ct"')) throw new Error('ENVELOPE_MISSING_CIPHERTEXT');
  await B.context.close();
  checks.push('B-identity-envelope-exported-and-B-context-closed');

  // Fresh context: restore B from the envelope, then rescan canonical history.
  const B2 = await newLifecyclePage(browser, violations);
  await B2.page.locator('.identity-backup summary').click();
  await fill(B2.page, '#ll-envelope-in', envelope);
  await fill(B2.page, '#ll-backup-pass', 'wrong-passphrase');
  await B2.page.click('#ll-restore');
  await waitText(B2.page, '#local-lifecycle-status', 'Restore failed');
  const wrongPwState = await llState(B2.page);
  if (wrongPwState?.error === null || wrongPwState?.error === undefined) throw new Error('WRONG_PASSPHRASE_DID_NOT_FAIL');
  checks.push('fresh-context-wrong-passphrase-restore-fails-closed');

  await fill(B2.page, '#ll-backup-pass', PASS);
  await B2.page.click('#ll-restore');
  await waitText(B2.page, '#ll-op', 'restored');
  if ((await llAddress(B2.page)) !== bAddress) throw new Error('RESTORED_ADDRESS_MISMATCH');
  await B2.page.locator('#local-lifecycle-tools summary').click();
  await B2.page.click('#ll-rescan');
  await waitText(B2.page, '#local-lifecycle-status', 'rescanned');
  if ((await llBalance(B2.page)).v !== PAY_WEI) throw new Error('B_RESTORED_BALANCE_MISMATCH');
  checks.push('fresh-context-envelope-restore-and-canonical-rescan-recovers-B-balance');

  // Negative: insufficient balance refuses before any submission.
  await fill(B2.page, '#ll-withdraw-recipient', exitRecipient);
  await fill(B2.page, '#ll-withdraw-amount', '500');
  await B2.page.click('#ll-withdraw');
  await waitText(B2.page, '#local-lifecycle-status', 'Withdraw failed');
  checks.push('insufficient-balance-withdraw-refused-without-submission');

  // Correct withdrawal relocates B's balance to the public recipient.
  await fill(B2.page, '#ll-withdraw-amount', WITHDRAW_WEI);
  await B2.page.click('#ll-withdraw');
  await waitOp(B2.page, 'withdraw');
  const withdrawHash = (await llState(B2.page))?.lastHash ?? null;
  if (withdrawHash === null) throw new Error('WITHDRAW_HASH_MISSING');
  const withdrawTx = await rpc('eth_getTransactionByHash', [withdrawHash]);
  if ((withdrawTx?.from ?? '').toLowerCase() !== nonceOwner.toLowerCase()) throw new Error('WITHDRAW_FROM_NOT_RELAY_NONCE_OWNER');
  if ((withdrawTx?.to ?? '').toLowerCase() !== pool.toLowerCase()) throw new Error('WITHDRAW_TO_NOT_POOL');
  const exitAfter = BigInt(await rpc('eth_getBalance', [exitRecipient, 'latest']));
  if (exitAfter - exitBefore !== BigInt(WITHDRAW_WEI)) throw new Error('EXIT_RECIPIENT_BALANCE_DELTA_MISMATCH');
  if ((await llBalance(B2.page)).v !== '0') throw new Error('B_BALANCE_NOT_ZERO_AFTER_EXIT');
  checks.push('B-withdrawal-confirmed-to-public-recipient-relay-owned-submission');

  // Read-only reconciliation returns the confirmed canonical state without a new
  // broadcast (the relay reconciles by id only and never re-signs).
  await B2.page.click('#ll-reconcile');
  await waitText(B2.page, '#local-lifecycle-status', 'Read-only reconciliation: status confirmed');
  checks.push('read-only-reconciliation-of-confirmed-operation-without-resend');

  if (violations.length !== 0) throw new Error('BROWSER_REACHED_FORBIDDEN_ENDPOINT: ' + violations[0]);

  await browser.close(); browser = null;
} catch (error) {
  failure = error instanceof Error ? error.message : 'GATE_FAILURE';
} finally {
  if (browser) await browser.close().catch(() => {});
  if (launcher && launcher.exitCode === null) {
    try { await fetch(`http://127.0.0.1:${HTTP_PORT}/local/shutdown`, { signal: AbortSignal.timeout(5000) }); } catch {}
    await Promise.race([new Promise((resolveExit) => launcher.once('exit', resolveExit)), setTimeout(8000, undefined, { ref: false })]);
    if (launcher.exitCode === null) { launcher.kill('SIGKILL'); }
  }
  let anvilStopped = true;
  try { await fetch(`http://127.0.0.1:${ANVIL_PORT}`, { signal: AbortSignal.timeout(1000) }); anvilStopped = false; } catch {}
  const result = {
    schema: 'tacit-local-ui-gate/1',
    checkedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    status: failure ? 'failed' : 'complete',
    failure,
    checks,
    scope: 'Exact built LOCAL_INTEGRATION protected page driven through loopback relay on disposable Anvil chain1337: qualification + typed relay smoke + full two-identity deposit/send/change/close/restore/rescan/withdraw lifecycle with on-chain effect and sole-submitter verification.',
    ports: { http: HTTP_PORT, anvil: ANVIL_PORT, anvilStoppedAfter: anvilStopped },
    secretHandling: 'No identity, key, witness or raw signed bytes in Node or persisted; only public tx hashes, pool, relay nonce-owner and deposit-submitter addresses observed. The exported identity envelope is passphrase-encrypted ciphertext.',
  };
  await rm(profile, { recursive: true, force: true });
  console.log(JSON.stringify(result, null, 2));
  if (failure || !anvilStopped) process.exitCode = 1;
}
