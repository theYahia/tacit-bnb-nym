// UI-only browser regression for the redesigned LOCAL_INTEGRATION protected
// wallet (protected.html). Builds the exact dist-local artifact, launches the
// loopback launcher on isolated dynamic ports (never the shared 18546/18547
// preview ports and never another process's listener), and drives the real
// built page on desktop and mobile through: first screen + truthful states,
// Open wallet -> bp1 receive, accordion navigation, invalid input (form
// validation + accessibility), keyboard order, no page/console errors, no
// external traffic, and no horizontal overflow.
//
// No signing, raw bytes, real key or external network operation is performed:
// "Open wallet" is device-memory identity generation only, and the invalid-input
// checks fail closed before any relay submission. A separate loopback-only flow
// check performs real on-chain deposits, a private payment and a consolidated
// full exit against the disposable chain1337 fixture.
//
// Usage (whole suite): npm.cmd test
// Usage (isolated):   node --experimental-strip-types --test tests/tacit-ui-wallet.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { getFreePort } from '../scripts/tacit-free-port.ts';

const root = resolve(import.meta.dirname, '..');
const ANVIL = process.env.ANVIL_BIN || (process.platform === 'win32' ? 'anvil.exe' : 'anvil');
const BROWSER_CHANNEL = process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome');
const VITE = resolve(root, 'node_modules/vite/bin/vite.js');
const EVIDENCE_DIR = resolve(root, 'evidence/ui-qa-20261223');

function anvilAvailable() {
  return existsSync(ANVIL) || spawnSync(ANVIL, ['--version'], { stdio: 'ignore' }).status === 0;
}

async function run(command, args, cwd) {
  const child = spawn(command, args, { cwd, stdio: 'inherit', windowsHide: true });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, 'build failed');
}

async function browserAvailable() {
  const configHome = process.env.CHROME_CONFIG_HOME || await mkdtemp(resolve(tmpdir(), 'kilo-tacit-chrome-cfg-'));
  const ownsConfigHome = !process.env.CHROME_CONFIG_HOME;
  try {
    const probe = await chromium.launch({
      channel: BROWSER_CHANNEL,
      headless: true,
      env: { ...process.env, CHROME_CONFIG_HOME: configHome },
    });
    await probe.close();
  } finally {
    if (ownsConfigHome) await rm(configHome, { recursive: true, force: true });
  }
}

test('redesigned wallet renders truthfully and validates forms on desktop and mobile', { timeout: 600000 }, async (context) => {
  if (!anvilAvailable()) { context.skip(`anvil not found (${ANVIL})`); return; }
  try { await browserAvailable(); } catch { context.skip(`${BROWSER_CHANNEL} channel unavailable`); return; }

  await run(process.execPath, [VITE, 'build', '--mode', 'local-integration'], root);

  const httpPort = await getFreePort();
  let anvilPort = await getFreePort();
  while (anvilPort === httpPort) anvilPort = await getFreePort();

  const profile = await mkdtemp(resolve(tmpdir(), 'kilo-tacit-ui-qa-'));
  const handoffFile = resolve(profile, 'handoff.json');
  const origin = `http://127.0.0.1:${httpPort}`;
  const externalRequests = [];
  const pageErrors = [];
  const startedAt = Date.now();

  let launcher = null;
  let browser = null;
  let failure = null;
  const viewports = [];
  let requestCount = 0;
  let deposit = null;

  try {
    launcher = spawn(process.execPath, ['--experimental-strip-types', 'scripts/tacit-local-launcher.mjs',
      'dist-local', String(httpPort), String(anvilPort), handoffFile], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let launchError = false;
    launcher.on('error', () => { launchError = true; });
    launcher.stderr.resume();
    let buffer = '';
    launcher.stdout.on('data', (chunk) => { buffer += chunk.toString(); });
    const deadline = Date.now() + 60000;
    while (!buffer.includes('\n')) {
      if (launchError || launcher.exitCode !== null) throw new Error('LAUNCHER_EARLY_EXIT');
      if (Date.now() >= deadline) throw new Error('LAUNCHER_READY_TIMEOUT');
      await delay(50);
    }
    const handoffLine = buffer.slice(0, buffer.indexOf('\n'));
    const handoff = JSON.parse(handoffLine);
    if (handoff.ready !== true || handoff.httpPort !== httpPort || handoff.anvilPort !== anvilPort) throw new Error('HANDOFF_INVALID');

    const chromeConfigHome = process.env.CHROME_CONFIG_HOME || resolve(profile, 'chrome-config');
    await mkdir(chromeConfigHome, { recursive: true });
    browser = await chromium.launch({
      channel: BROWSER_CHANNEL,
      headless: true,
      env: { ...process.env, CHROME_CONFIG_HOME: chromeConfigHome },
    });

    for (const viewport of [{ width: 1280, height: 900, label: 'desktop' }, { width: 390, height: 844, label: 'mobile' }]) {
      const result = await checkViewport(browser, origin, viewport.width, viewport.height, { externalRequests, pageErrors });
      requestCount += result.requestCount;
      viewports.push({ label: viewport.label, width: viewport.width, ...result.checks });
    }

    deposit = await checkFullFlow(browser, origin, { externalRequests, pageErrors });
    requestCount += deposit.requestCount;

    assert.equal(externalRequests.length, 0, 'unexpected external request: ' + externalRequests[0]);
    assert.equal(pageErrors.length, 0, 'unexpected page/console error: ' + pageErrors[0]);
    assert.equal(deposit.checks.settledTwice, true, 'second deposit did not settle on the non-empty tree');
    assert.equal(deposit.checks.withdrawn, true, 'full exit after consolidation did not settle');
    for (const viewport of viewports) {
      assert.equal(viewport.overflow, false, `${viewport.label} horizontal overflow`);
      assert.equal(viewport.qualified, true, `${viewport.label} not qualified`);
      assert.equal(viewport.openWallet.enrolled, true, `${viewport.label} open wallet did not enroll`);
      assert.equal(viewport.invalidInput.payRecipientAriaInvalid, 'true', `${viewport.label} invalid pay recipient missing aria-invalid`);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message.slice(0, 1000) : 'UI_QA_FAILURE';
    throw error;
  } finally {
    if (browser) await browser.close();
    if (launcher && launcher.exitCode === null) {
      try { await fetch(`${origin}/local/shutdown`, { signal: AbortSignal.timeout(5000) }); } catch {}
      if (launcher.exitCode === null) {
        try { await once(launcher, 'exit', { signal: AbortSignal.timeout(8000) }); } catch {}
      }
      if (launcher.exitCode === null) launcher.kill('SIGKILL');
    }
    let anvilStopped = true;
    try { await fetch(`http://127.0.0.1:${anvilPort}`, { signal: AbortSignal.timeout(1000) }); anvilStopped = false; } catch {}
    if (!anvilStopped) failure ??= 'ANVIL_CLEANUP_FAILED';
    await mkdir(EVIDENCE_DIR, { recursive: true });
    await writeFile(resolve(EVIDENCE_DIR, 'receipt.json'), JSON.stringify({
      schema: 'tacit-ui-wallet-qa/1',
      checkedAt: new Date().toISOString(),
      question: 'Does the redesigned wallet render qualified and truthfully stateful, open a bp1 identity, navigate accordions, validate invalid input with field-level errors, stay keyboard-accessible, and avoid external traffic, page errors and overflow, on desktop and mobile?',
      status: failure === null ? 'PASS' : 'FAIL',
      failure,
      origin,
      requestCount,
      externalRequests: externalRequests.map((url) => url.slice(0, 200)),
      pageErrors,
      viewports,
      deposit: deposit?.checks ?? null,
      ports: { httpPort, anvilPort, anvilStoppedAfter: anvilStopped },
      secretHandling: 'No identity, address, envelope, key, witness or raw signed bytes recorded; only pass/fail booleans and request counts.',
      scope: 'UI usability, keyboard, layout, truthful states, form validation, launcher test isolation and a full loopback regression on the live local tree: two deposits on a non-empty tree, a private payment, and a consolidated full exit. No external operation.',
      durationMs: Date.now() - startedAt,
    }, null, 2) + '\n');
    await rm(profile, { recursive: true, force: true });
    assert.equal(anvilStopped, true, 'owned Anvil must stop');
  }
});

async function checkViewport(browser, origin, width, height, collectors) {
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(90000);
  const pageErrors = [];
  await context.routeWebSocket(/.*/, (socket) => {
    collectors.externalRequests.push('websocket-blocked');
    socket.close();
  });
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    if (new URL(url).origin === origin) { await route.continue(); return; }
    collectors.externalRequests.push('external-http-blocked');
    await route.abort('blockedbyclient');
  });
  page.on('pageerror', () => pageErrors.push('pageerror'));
  page.on('console', (message) => { if (message.type() === 'error') pageErrors.push('console-error'); });
  let requestCount = 0;
  page.on('request', () => { requestCount++; });

  try {
    await page.goto(`${origin}/protected.html`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForFunction(() => {
      const panel = document.getElementById('local-lifecycle-panel');
      return panel !== null && !panel.hidden;
    }, undefined, { timeout: 120000 });
    await page.waitForFunction(() => (document.getElementById('local-lifecycle-status')?.textContent ?? '').includes('Qualified'), undefined, { timeout: 60000 });

    const checks = { qualified: true, overflow: false, openWallet: {}, invalidInput: {}, keyboard: {}, firstScreen: {}, accordions: {} };
    const status = (await page.locator('#local-lifecycle-status').textContent())?.trim() ?? '';
    checks.firstScreen = {
      statusQualified: status.includes('Qualified'),
      statusChain1337: status.includes('chain1337'),
      heroNymDisconnected: ((await page.locator('.hero-status').textContent()) ?? '').includes('Nym disconnected'),
      bannerChain1337: ((await page.locator('.hero-banner').textContent()) ?? '').includes('chain1337'),
      bannerNymOff: ((await page.locator('.hero-banner').textContent()) ?? '').includes('Nym off'),
      addressNotEnrolled: ((await page.locator('#ll-address').textContent()) ?? '').trim() === 'Not enrolled',
      balanceZero: (await page.locator('#ll-balance').getAttribute('data-v')) === '0',
      receivePrompt: ((await page.locator('#ll-receive-address').textContent()) ?? '').includes('Enroll'),
    };
    for (const [name, value] of Object.entries(checks.firstScreen)) assert.equal(value, true, name);

    checks.overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

    // Accordion navigation: each <details> toggles open/closed via its summary.
    for (const [key, selector] of [['network-status', '#network-status'], ['historical-payout-diagnostics', '#historical-payout-diagnostics'], ['local-lifecycle-tools', '#local-lifecycle-tools'], ['identity-backup', '.identity-backup']]) {
      const summary = page.locator(`${selector} summary`);
      await summary.click();
      const opened = await page.evaluate((sel) => document.querySelector(sel).open, selector);
      await summary.click();
      const closed = await page.evaluate((sel) => document.querySelector(sel).open, selector);
      checks.accordions[key] = { opened, closed: !closed };
      assert.equal(opened, true, `${key} did not open`);
      assert.equal(closed, false, `${key} did not close`);
    }

    // Open wallet -> device-memory identity enrol.
    await page.locator('#ll-enroll').click();
    await page.waitForFunction(() => (document.getElementById('ll-address')?.textContent ?? '').includes('bp1'), undefined, { timeout: 120000 });
    const address = (await page.locator('#ll-address').textContent())?.trim() ?? '';
    const receive = (await page.locator('#ll-receive-address').textContent())?.trim() ?? '';
    checks.openWallet = { enrolled: true, addressPatternOk: /^bp1[023456789acdefghjklmnpqrstuvwxyz]{100,220}$/.test(address), addressMatchesReceive: receive === address };
    assert.equal(checks.openWallet.addressPatternOk, true, 'address not a bp1 recipient');
    assert.equal(checks.openWallet.addressMatchesReceive, true, 'receive address does not match identity');
    checks.overflow ||= await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

    // Keyboard: focus enroll then Tab reaches the backup summary.
    await page.locator('#ll-enroll').focus();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'll-enroll');
    await page.keyboard.press('Tab');
    checks.keyboard = { afterEnrollTabIsSummary: await page.evaluate(() => document.activeElement?.tagName) === 'SUMMARY' };
    assert.equal(checks.keyboard.afterEnrollTabIsSummary, true, 'Tab from Open wallet did not reach backup summary');

    // Invalid input: deposit amount must surface a field-level actionable error.
    await page.locator('#ll-deposit-amount').fill('12.5');
    await page.locator('#ll-deposit').click();
    await page.waitForFunction(() => document.getElementById('ll-deposit-amount').getAttribute('aria-invalid') === 'true', undefined, { timeout: 30000 });
    checks.invalidInput.deposit = {
      ariaInvalid: await page.locator('#ll-deposit-amount').getAttribute('aria-invalid'),
      status: (await page.locator('#local-lifecycle-status').textContent())?.trim() ?? '',
    };

    // Invalid pay recipient must surface a truthful bp1 message, never the internal code.
    await page.locator('#ll-pay-recipient').fill('0x1234');
    await page.locator('#ll-pay-amount').fill('100');
    await page.locator('#ll-pay').click();
    await page.waitForFunction(() => document.getElementById('ll-pay-recipient').getAttribute('aria-invalid') === 'true', undefined, { timeout: 30000 });
    const payStatus = (await page.locator('#local-lifecycle-status').textContent())?.trim() ?? '';
    checks.invalidInput.payRecipientAriaInvalid = await page.locator('#ll-pay-recipient').getAttribute('aria-invalid');
    checks.invalidInput.payStatusActionable = payStatus.includes('bp1 recipient') && !payStatus.includes('LOCAL_REQUEST_INVALID');
    assert.equal(checks.invalidInput.payStatusActionable, true, 'pay recipient error not actionable: ' + payStatus);

    // Invalid withdraw recipient must surface a truthful EVM-address message.
    await page.locator('#ll-withdraw-recipient').fill('0x00');
    await page.locator('#ll-withdraw-amount').fill('100');
    await page.locator('#ll-withdraw').click();
    await page.waitForFunction(() => document.getElementById('ll-withdraw-recipient').getAttribute('aria-invalid') === 'true', undefined, { timeout: 30000 });
    const withdrawStatus = (await page.locator('#local-lifecycle-status').textContent())?.trim() ?? '';
    checks.invalidInput.withdrawRecipientAriaInvalid = await page.locator('#ll-withdraw-recipient').getAttribute('aria-invalid');
    checks.invalidInput.withdrawStatusActionable = withdrawStatus.includes('hexadecimal') && !withdrawStatus.includes('LOCAL_REQUEST_INVALID');
    assert.equal(checks.invalidInput.withdrawStatusActionable, true, 'withdraw recipient error not actionable: ' + withdrawStatus);

    collectors.pageErrors.push(...pageErrors);
    return { requestCount, checks };
  } finally {
    await context.close();
  }
}

// Local-chain regression: a deposit witness must be built over the live canonical
// leaves, so the second deposit on a non-empty tree settles too, and a full exit
// must consolidate more than two unspent notes before withdrawing. It performs
// real on-chain deposit/pay/withdraw submissions through the typed loopback relay
// (test fixture funds only) and never touches a key, envelope or external network.
async function checkFullFlow(browser, origin, collectors) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(90000);
  const pageErrors = [];
  await context.routeWebSocket(/.*/, (socket) => {
    collectors.externalRequests.push('websocket-blocked');
    socket.close();
  });
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    if (new URL(url).origin === origin) { await route.continue(); return; }
    collectors.externalRequests.push('external-http-blocked');
    await route.abort('blockedbyclient');
  });
  page.on('pageerror', () => pageErrors.push('pageerror'));
  page.on('console', (message) => { if (message.type() === 'error') pageErrors.push('console-error'); });
  let requestCount = 0;
  page.on('request', () => { requestCount++; });
  try {
    await page.goto(`${origin}/protected.html`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForFunction(() => !document.getElementById('local-lifecycle-panel')?.hidden, undefined, { timeout: 120000 });
    await page.waitForFunction(() => (document.getElementById('local-lifecycle-status')?.textContent ?? '').includes('Qualified'), undefined, { timeout: 60000 });
    await page.locator('#ll-enroll').click();
    await page.waitForFunction(() => (document.getElementById('ll-address')?.textContent ?? '').includes('bp1'), undefined, { timeout: 120000 });
    assert.equal((await page.locator('#ll-enroll').textContent())?.trim(), 'Wallet is open', 'enroll button must reflect the open wallet');
    await page.locator('#ll-deposit').click();
    // A running proof must be visibly in progress, with other actions locked, so a
    // click never looks ignored.
    await page.waitForFunction(() => document.getElementById('ll-deposit')?.getAttribute('aria-busy') === 'true' &&
      document.getElementById('local-lifecycle-status')?.dataset.tone === 'busy' &&
      /Working… \d+s/.test(document.getElementById('ll-deposit')?.textContent ?? ''), undefined, { timeout: 10000 });
    assert.equal(await page.locator('#ll-withdraw').getAttribute('aria-disabled'), 'true', 'other actions must be locked while busy');
    // A click on a locked action must give explicit feedback instead of being ignored.
    await page.locator('#ll-withdraw').click({ force: true });
    await page.waitForFunction(() => (document.getElementById('local-lifecycle-status')?.textContent ?? '').includes('still running'), undefined, { timeout: 10000 });
    await page.waitForFunction(() => document.getElementById('ll-balance')?.getAttribute('data-v') === '1000', undefined, { timeout: 180000 });
    assert.equal(await page.locator('#ll-deposit').isEnabled(), true, 'actions must unlock after completion');
    assert.equal((await page.locator('#ll-deposit').textContent())?.trim(), 'Deposit', 'button label must be restored');
    assert.equal(await page.locator('#local-lifecycle-status').getAttribute('data-tone'), 'ok');
    await page.locator('#ll-deposit').click();
    await page.waitForFunction(() => document.getElementById('ll-balance')?.getAttribute('data-v') === '2000', undefined, { timeout: 180000 });
    const selfAddress = (await page.locator('#ll-address').textContent())?.trim() ?? '';
    await page.locator('#ll-pay-recipient').fill(selfAddress);
    await page.locator('#ll-pay-amount').fill('700');
    await page.locator('#ll-pay').click();
    await page.waitForFunction(() => (document.getElementById('local-lifecycle-status')?.textContent ?? '').includes('payment confirmed'), undefined, { timeout: 180000 });
    await page.locator('#ll-withdraw-recipient').fill('0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65');
    assert.equal(await page.locator('#ll-withdraw-amount').inputValue(), '2000', 'withdraw amount must be prefilled with the full balance');
    await page.locator('#ll-withdraw').click();
    await page.waitForFunction(() => document.getElementById('ll-balance')?.getAttribute('data-v') === '0', undefined, { timeout: 180000 });
    collectors.pageErrors.push(...pageErrors);
    return { requestCount, checks: { settledTwice: true, withdrawn: true } };
  } finally {
    await context.close();
  }
}
