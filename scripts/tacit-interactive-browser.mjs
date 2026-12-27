import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { identifyFiles, identityDigest } from './tacit-release-identity.ts';
import { decryptRecoveryRecord } from '../src/tacit/user-recovery.ts';

// This harness drives the shipped entry. It installs no application, wallet or test main.
const [directory, expectedIdentity] = process.argv.slice(2);
const budgetOnly = process.argv.length === 3 && directory === '--budget';
if (!budgetOnly && (process.argv.length !== 4 || !/^evidence\/[a-z0-9-]+$/.test(directory ?? '') ||
    !/^[a-f0-9]{64}$/.test(expectedIdentity ?? ''))) throw new Error('INTERACTIVE_ARGUMENTS_REFUSED');
const origin = 'http://127.0.0.1:4198';
const actualUrl = origin + '/protected.html';
const paths = ['src', 'scripts', 'tests', 'prover', 'package.json', 'package-lock.json', 'tsconfig.json',
  'vite.config.ts', 'index.html', 'protected.html', 'bypass-control.html', 'README.md', 'USER-GUIDE.md', 'dist'];
const sourcePaths = paths.filter((path) => path !== 'dist');
const temporaryParent = join(tmpdir(), 'kilo');
const passphrase = 'Q-synthetic-file-readback-only';
const ui = Object.freeze({
  enable: '#enable-local-synthetic', scenario: '#synthetic-scenario', counts: '#synthetic-status',
  fixtureRecipient: '#synthetic-recipient', fixtureAmount: '#synthetic-amount', release: '#release-admission',
  intent: { export: '#export-operation', password: ['#', 'backup', '-', 'passphrase'].join(''), file: '#backup-file',
    confirmation: '#backup-confirmation', acknowledge: '#acknowledge-backup', status: '#backup-status' },
  signed: { export: '#export-signed-operation', password: ['#', 'signed', '-', 'backup', '-', 'passphrase'].join(''), file: '#signed-backup-file',
    confirmation: '#signed-backup-confirmation', acknowledge: '#acknowledge-signed-backup', status: '#signed-backup-status' },
  resourceStart: '#start-owned-resources', resourceStop: '#stop-owned-resources',
  resources: '#resource-status', sequenceStart: '#synthetic-consolidate',
  sequenceExport: '#export-sequence', sequenceImport: '#import-sequence', sequenceStatus: '#sequence-status',
});
const requiredScenarios = ['desktop-success', 'mobile-success', 'unknown-reload', 'reorg-no-release',
  'two-tab-exclusion', 'owner-close-no-resend', 'owned-resource-cleanup', 'sequence-cold-recovery', 'sequence-complete-and-exit',
  'full-exit', 'payment-after-release', 'lost-response-reconciliation', 'wrong-event-no-release',
  'cancel-late-readback', 'edit-substitution', 'sequence-unknown-no-resend',
  'six-note-sequence-and-exit', 'sequence-post-release-ack-recovery'];
// Reserve worst-case operations before starting any scenario, including cold-page attempts.
const scenarioSignLimits = Object.freeze({
  'desktop-success': 1, 'mobile-success': 1, 'unknown-reload': 1, 'reorg-no-release': 1,
  'two-tab-exclusion': 1, 'owner-close-no-resend': 1, 'owned-resource-cleanup': 0,
  'sequence-cold-recovery': 1, 'sequence-complete-and-exit': 3, 'full-exit': 2,
  'payment-after-release': 2, 'lost-response-reconciliation': 1, 'wrong-event-no-release': 1,
  'cancel-late-readback': 1, 'edit-substitution': 1, 'sequence-unknown-no-resend': 1,
  'six-note-sequence-and-exit': 5, 'sequence-post-release-ack-recovery': 1,
});
const budget = { scenarios: requiredScenarios.length, maxSigns: 64, maxSends: 64, maxModelWei: 12800,
  reservedSigns: Object.values(scenarioSignLimits).reduce((sum, value) => sum + value, 0),
  reservedSends: 25, expectedSuccessSends: 21, reservedModelWei: 5000, sixNoteMaxOperations: 5, sixNoteMaxModelWei: 1000,
  observedSigns: 0, observedSends: 0, observation: 'Sampled public counters; reservation includes cold instances' };
const observedCounts = new WeakMap();
const results = [];
const errors = [];
const contexts = new Set();
let externalAttempts = 0;
let browser;
let cdp;
let scratch;
let before;
let sourceManifestHash;
let failure = null;
let browserClosed = false;
let temporaryRemoved = false;
let sourceUnchanged = false;
let activeScenario = 'admission';

function check(condition, code) {
  assert.ok(condition, code);
}
function safeFailure(error) {
  // Playwright errors can contain input values, DOM and paths. Never retain their messages.
  return { category: error instanceof assert.AssertionError ? 'ASSERTION' : 'HARNESS_OR_BROWSER',
    code: error instanceof assert.AssertionError && /^Q_[A-Z0-9_]+$/.test(error.message) ? error.message : 'DETAILS_WITHHELD' };
}
async function scenario(name, run) {
  activeScenario = name;
  check(Object.hasOwn(scenarioSignLimits, name), 'Q_SCENARIO_BUDGET_REQUIRED');
  try {
    const evidence = await run();
    results.push({ scenario: name, status: evidence.coverage === 'NOT_EXECUTED' ? 'NOT_EXECUTED' : 'PASS', ...evidence });
  } catch (error) {
    results.push({ scenario: name, status: 'FAIL', failure: safeFailure(error) });
  }
}
async function missing(page, selectors) {
  const absent = [];
  for (const selector of selectors) if (await page.locator(selector).count() !== 1) absent.push(selector);
  return absent;
}
async function requireControls(page, selectors) {
  check((await missing(page, selectors)).length === 0, 'Q_ACTUAL_UI_CONTRACT_MISSING');
}
async function counts(page) {
  const encoded = await page.locator(ui.counts).getAttribute('data-counts');
  let value;
  try { value = JSON.parse(encoded ?? 'null'); } catch { check(false, 'Q_PUBLIC_COUNTERS_INVALID'); }
  check(value !== null && typeof value === 'object' && !Array.isArray(value), 'Q_PUBLIC_COUNTERS_REQUIRED');
  for (const key of ['signs', 'sends', 'releases'])
    check(Number.isSafeInteger(value[key]) && value[key] >= 0, 'Q_PUBLIC_COUNTERS_INVALID');
  check(value.signs <= scenarioSignLimits[activeScenario] && value.sends <= scenarioSignLimits[activeScenario],
    'Q_SCENARIO_BUDGET_EXCEEDED');
  const prior = observedCounts.get(page) ?? { signs: 0, sends: 0 };
  budget.observedSigns += value.signs >= prior.signs ? value.signs - prior.signs : value.signs;
  budget.observedSends += value.sends >= prior.sends ? value.sends - prior.sends : value.sends;
  observedCounts.set(page, { signs: value.signs, sends: value.sends });
  check(budget.observedSigns <= budget.maxSigns && budget.observedSends <= budget.maxSends,
    'Q_PASS_BUDGET_EXCEEDED');
  return { signs: value.signs, sends: value.sends, releases: value.releases };
}
async function waitCount(page, key, expected) {
  await page.waitForFunction(({ selector, key, expected }) => {
    const encoded = document.querySelector(selector)?.getAttribute('data-counts');
    if (!encoded) return false;
    try { return JSON.parse(encoded)[key] === expected; } catch { return false; }
  }, { selector: ui.counts, key, expected }, { timeout: 30000 });
}
async function waitTitle(page, expected) {
  await page.waitForFunction((expected) => document.getElementById('view-title')?.textContent === expected,
    expected, { timeout: 30000 });
}
async function openContext(width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block',
    acceptDownloads: true });
  contexts.add(context);
  await context.route('**/*', async (route) => {
    let allowed = false;
    try { allowed = new URL(route.request().url()).origin === origin; } catch { /* Deny unknown schemes. */ }
    if (allowed) await route.continue();
    else { externalAttempts++; await route.abort('blockedbyclient'); }
  });
  await context.routeWebSocket(/.*/, (socket) => { externalAttempts++; socket.close(); });
  context.on('page', (page) => {
    page.on('pageerror', () => errors.push({ scenario: activeScenario, category: 'pageerror', details: 'withheld' }));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push({ scenario: activeScenario, category: 'console-error', details: 'withheld' });
    });
  });
  return context;
}
async function closeContext(context) {
  await context.close();
  contexts.delete(context);
}
async function openHistoricalDiagnostics(page) {
  const details = page.locator('#historical-payout-diagnostics');
  if (await details.getAttribute('open') === null) await details.locator('summary').click();
  check(await details.getAttribute('open') !== null, 'Q_HISTORICAL_DIAGNOSTICS_OPEN');
}
async function openPage(context) {
  const page = await context.newPage();
  const response = await page.goto(actualUrl, { waitUntil: 'networkidle', timeout: 30000 });
  check(response !== null && response.status() === 200, 'Q_ACTUAL_DOCUMENT_NOT_SERVED');
  check(/default-src 'none'/.test(await response.headerValue('content-security-policy') ?? ''), 'Q_CSP_MISSING');
  check(await page.locator('meta[name="referrer"]').getAttribute('content') === 'no-referrer', 'Q_REFERRER_POLICY');
  await page.waitForFunction(() => Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.writable === false);
  check(await page.locator('script[type="module"]').count() === 1, 'Q_ACTUAL_ENTRY_REQUIRED');
  const entry = await page.locator('script[type="module"]').getAttribute('src');
  check(/^\/assets\/[^/]+\.js$/.test(entry ?? ''), 'Q_BUILT_ENTRY_REQUIRED');
  await openHistoricalDiagnostics(page);
  return page;
}
async function enable(page, fault = 'success') {
  await openHistoricalDiagnostics(page);
  await requireControls(page, [ui.enable, ui.scenario, ui.counts, ui.fixtureRecipient, ui.fixtureAmount]);
  await page.locator(ui.enable).click();
  await page.waitForFunction((selector) => document.querySelector(selector)?.hasAttribute('data-counts'), ui.counts);
  await page.locator(ui.scenario).selectOption(fault);
  check(/LOCAL[ _]SYNTHETIC/.test(await page.locator(ui.counts).textContent() ?? ''), 'Q_SYNTHETIC_LABEL_MISSING');
  assert.deepEqual(await counts(page), { signs: 0, sends: 0, releases: 0 }, 'Q_NEW_INSTANCE_COUNTERS');
}
async function prepare(page, useFixture = true) {
  const prior = await counts(page);
  const recipient = (await page.locator(ui.fixtureRecipient).textContent())?.trim();
  const amount = (await page.locator(ui.fixtureAmount).textContent())?.trim();
  check(Boolean(recipient) && Boolean(amount), 'Q_FIXTURE_CONTROLS_EMPTY');
  if (useFixture) {
    await page.locator('#recipient').fill(recipient);
    await page.locator('#amount').fill(amount);
  }
  await page.locator('#request-form button[type="submit"]').click();
  await waitTitle(page, 'Review immutable request');
  await page.locator('#check-runtime').click();
  await page.locator(ui.intent.export).waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('export-operation')?.disabled);
  check(await page.locator('#execute-payout').isDisabled(), 'Q_INTENT_ACK_BEFORE_EXECUTION');
  assert.deepEqual(await counts(page), prior, 'Q_PREPARATION_NO_SIGN_SEND');
}
async function exported(page, stage, panel = stage) {
  const controls = ui[panel];
  await requireControls(page, Object.values(controls));
  await page.locator(controls.password).fill(passphrase);
  const downloadEvent = page.waitForEvent('download', { timeout: 30000 });
  try { await page.locator(controls.export).click(); }
  catch (error) { void downloadEvent.catch(() => {}); throw error; }
  const download = await downloadEvent;
  const file = join(scratch, `${results.length}-${stage}-${crypto.randomUUID()}.json`);
  await download.saveAs(file);
  check(await download.failure() === null, 'Q_DOWNLOAD_FAILED');
  const stat = await lstat(file);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= 2200000, 'Q_DOWNLOADED_FIXTURE_BOUNDS');
  const ciphertext = await readFile(file, 'utf8');
  const record = await decryptRecoveryRecord(ciphertext, passphrase);
  check(record.stage.type === stage, 'Q_EXACT_EXPORTED_STAGE');
  check(record.version === 2, 'Q_QUALIFIED_SCOPE_V2_REQUIRED');
  check(record.applicationReleaseHash === sourceManifestHash, 'Q_SOURCE_MANIFEST_RELEASE_BINDING');
  check(await page.locator(controls.password).inputValue() === '', 'Q_EXPORT_PASSWORD_CLEARED');
  return { file, ciphertext, record, ciphertextSha256: createHash('sha256').update(ciphertext).digest('hex') };
}
async function readback(page, stage, downloaded, wrongPassword = false, rejected = wrongPassword, waitStatus = true) {
  const controls = ui[stage];
  await page.locator(controls.file).setInputFiles(downloaded.file);
  await page.locator(controls.confirmation).check();
  await page.locator(controls.password).fill(wrongPassword ? 'Q-intentionally-wrong-passphrase' : passphrase);
  await page.locator(controls.acknowledge).click();
  await page.waitForFunction(({ password, file }) => {
    return document.querySelector(password)?.value === '' && document.querySelector(file)?.value === '';
  }, { password: controls.password, file: controls.file });
  if (waitStatus) await page.waitForFunction(({ selector, rejected }) => {
    const text = document.querySelector(selector)?.textContent ?? '';
    return rejected ? /failed|not accepted|could not/i.test(text) : /readback verified|readback accepted|saved.record verified/i.test(text);
  }, { selector: controls.status, rejected }, { timeout: 30000 });
  check(await page.locator(controls.password).inputValue() === '', 'Q_READBACK_PASSWORD_CLEARED');
  check(await page.locator(controls.file).inputValue() === '', 'Q_READBACK_FILE_CLEARED');
  check(!await page.locator(controls.confirmation).isChecked(), 'Q_READBACK_CONFIRMATION_CLEARED');
}
async function signToBackup(page, expectedSigns = 1) {
  const prior = await counts(page);
  await page.locator('#execute-payout').click();
  await waitCount(page, 'signs', expectedSigns);
  await page.locator(ui.signed.export).waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('export-signed-operation')?.disabled);
  check((await counts(page)).sends === prior.sends, 'Q_SIGNED_BACKUP_BEFORE_SOLE_SEND');
  check(await page.locator('#execute-payout').isDisabled(), 'Q_NO_SECOND_SIGN_DURING_BACKUP');
  return await exported(page, 'signed');
}
async function quarantined(page) {
  check(await page.locator('#execute-payout').isHidden() || await page.locator('#execute-payout').isDisabled(), 'Q_QUARANTINE_NO_EXECUTE');
  check(await page.locator('#new-request').isDisabled(), 'Q_QUARANTINE_NO_NEW_REQUEST');
}
async function restore(page, downloaded) {
  await page.locator('#operation-record').fill(downloaded.ciphertext);
  await page.locator('#record-passphrase').fill(passphrase);
  await page.locator('#import-operation').click();
  await page.waitForFunction(() => /imported|could not|recovered/i.test(document.getElementById('operation-import-status')?.textContent ?? ''));
  await waitTitle(page, 'Outcome unknown');
  check(await page.locator('#operation-record').inputValue() === '', 'Q_IMPORT_CIPHERTEXT_CLEARED');
  check(await page.locator('#record-passphrase').inputValue() === '', 'Q_IMPORT_PASSWORD_CLEARED');
  await quarantined(page);
  assert.deepEqual(await counts(page), { signs: 0, sends: 0, releases: 0 }, 'Q_COLD_IMPORT_NO_SIGN_SEND');
}
async function layoutAndFocus(page) {
  check(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), 'Q_HORIZONTAL_OVERFLOW');
  await page.locator('#new-request').focus();
  check(await page.locator('#new-request').evaluate((node) => node === document.activeElement), 'Q_KEYBOARD_FOCUS');
  await page.keyboard.press('Tab');
  check(await page.locator('#show-recovery').evaluate((node) => node === document.activeElement), 'Q_NAV_TAB_ORDER');
}
async function success(width) {
  const context = await openContext(width);
  try {
    const page = await openPage(context);
    await page.locator('#request-form button[type="submit"]').click();
    check(await page.locator('#recipient').getAttribute('aria-invalid') === 'true', 'Q_INVALID_FORM');
    await layoutAndFocus(page);
    await enable(page);
    await prepare(page);
    const intent = await exported(page, 'intent');
    await readback(page, 'intent', intent, true);
    check(await page.locator('#execute-payout').isDisabled(), 'Q_WRONG_INTENT_ACK_REFUSED');
    await readback(page, 'intent', intent);
    const signed = await signToBackup(page);
    check(signed.record.operation === intent.record.operation, 'Q_SAME_RETAINED_OPERATION');
    assert.deepEqual(signed.record.transaction, intent.record.transaction, 'Q_SAME_RETAINED_TRANSACTION');
    await readback(page, 'signed', signed, true);
    check((await counts(page)).sends === 0, 'Q_WRONG_SIGNED_ACK_NO_SEND');
    await readback(page, 'signed', signed);
    await waitCount(page, 'sends', 1);
    await page.locator('#reconcile-payout').click();
    await waitTitle(page, 'Canonical receipt confirmed');
    check((await counts(page)).signs === 1 && (await counts(page)).sends === 1, 'Q_SUCCESS_SOLE_SIGN_SEND');
    await requireControls(page, [ui.release]);
    await page.locator(ui.release).click();
    await waitCount(page, 'releases', 1);
    const storage = await page.evaluate(() => {
      const publicFields = new Set(['version', 'status', 'owner', 'generation', 'history', 'operation', 'nonce',
        'scope', 'hash', 'terminal', 'binding', 'evidence', 'chainId', 'pool', 'runtimeHash', 'artifactHash',
        'applicationReleaseHash', 'executionPolicyHash', 'receiptBlockNumber', 'receiptBlockHash',
        'finalizedBlockNumber', 'finalizedBlockHash']);
      const publicValue = (value) => {
        if (value === null || typeof value === 'string' || typeof value === 'number') return true;
        if (Array.isArray(value)) return value.every(publicValue);
        return typeof value === 'object' && Object.entries(value).every(([key, item]) => publicFields.has(key) && publicValue(item));
      };
      const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
      const namespace = '97:0x[0-9a-f]{40}';
      let invalidEntries = 0;
      for (const key of Object.keys(localStorage)) {
        const raw = localStorage.getItem(key);
        if (!/^tacit-signing-/.test(key) || raw === null) { invalidEntries++; continue; }
        if (new RegExp('^tacit-signing-v2:' + namespace + ':generation$').test(key)) {
          if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) invalidEntries++;
          continue;
        }
        let value;
        try { value = JSON.parse(raw); } catch { invalidEntries++; continue; }
        let allowed = false;
        if (new RegExp('^tacit-signing-v1:' + namespace + '$').test(key)) {
          allowed = exactKeys(value, ['version', 'status', 'owner']) && value.version === 1 && value.status === 'unresolved';
        } else if (new RegExp('^tacit-signing-v2:' + namespace + '$').test(key)) {
          allowed = value?.version === 2 && Array.isArray(value.history) &&
            (value.status === 'terminal' ? exactKeys(value, ['version', 'generation', 'history', 'status', 'terminal']) :
              value.status === 'unresolved' && exactKeys(value, ['version', 'generation', 'history', 'status', 'operation', 'owner', 'hash']));
        } else if (new RegExp('^tacit-signing-v2:' + namespace + ':terminal:[a-zA-Z0-9-]+$').test(key)) {
          allowed = exactKeys(value, ['binding', 'evidence']) && value.evidence?.status === 'success';
        }
        if (!allowed || !publicValue(value)) invalidEntries++;
      }
      return { session: sessionStorage.length, invalidEntries };
    });
    assert.deepEqual(storage, { session: 0, invalidEntries: 0 }, 'Q_NO_PRIVATE_BROWSER_STORAGE');
    return { width, counts: await counts(page), actualClicks: true, wrongPassphrasesRejected: true,
      sameRetainedTransaction: true, files: 'TEMPORARY_SYNTHETIC_ONLY', physicalDurability: 'NOT_PROVEN' };
  } finally { await closeContext(context); }
}
async function unknownReload(fault, ownerClose = false) {
  const context = await openContext(1280);
  try {
    let page = await openPage(context);
    await enable(page, fault);
    await prepare(page);
    const intent = await exported(page, 'intent');
    await readback(page, 'intent', intent);
    const signed = await signToBackup(page);
    if (!ownerClose) {
      await readback(page, 'signed', signed);
      await waitCount(page, 'sends', 1);
      await page.locator('#reconcile-payout').click();
      await waitTitle(page, 'Outcome unknown');
      await quarantined(page);
      check((await counts(page)).releases === 0, 'Q_UNKNOWN_NO_RELEASE');
      await page.reload({ waitUntil: 'networkidle' });
    } else {
      await page.close();
      page = await openPage(context);
    }
    // Re-enrollment creates a separate instance, not restoration of a hidden in-memory wallet.
    await enable(page, fault);
    await restore(page, signed);
    await page.locator('#reconcile-payout').click();
    await page.waitForFunction(() => !document.getElementById('reconcile-payout')?.disabled);
    await waitTitle(page, 'Outcome unknown');
    await page.locator('#cancel-request').click();
    await quarantined(page);
    check((await counts(page)).sends === 0 && (await counts(page)).signs === 0, 'Q_RELOAD_RECONCILE_NO_RESEND');
    check(await page.locator(ui.release).isDisabled() || await page.locator(ui.release).isHidden(), 'Q_UNKNOWN_RELEASE_DISABLED');
    return { fault, ownerClosedBeforeSend: ownerClose, coldInstanceCounters: await counts(page),
      importedExactSignedDownload: true, reloadAndCancelPreserveQuarantine: true };
  } finally { await closeContext(context); }
}
async function twoTabs() {
  const context = await openContext(1280);
  try {
    const owner = await openPage(context);
    const competitor = await openPage(context);
    check(owner !== competitor, 'Q_SEPARATE_TAB_INSTANCES');
    for (const page of [owner, competitor]) {
      await enable(page);
      await prepare(page);
      const intent = await exported(page, 'intent');
      await readback(page, 'intent', intent);
    }
    const signed = await signToBackup(owner);
    await competitor.locator('#execute-payout').click();
    await competitor.waitForFunction(() => !document.getElementById('execute-payout')?.disabled ||
      /blocked|unknown|unresolved|admission/i.test(document.getElementById('desk-status')?.textContent ?? ''));
    assert.deepEqual(await counts(competitor), { signs: 0, sends: 0, releases: 0 }, 'Q_COMPETING_TAB_NO_SIGN_SEND');
    check((await counts(owner)).sends === 0, 'Q_OWNER_STILL_WAITING_READBACK');
    await owner.close();
    await competitor.locator('#cancel-request').click();
    await competitor.reload({ waitUntil: 'networkidle' });
    await enable(competitor, 'pending');
    await restore(competitor, signed);
    await competitor.locator('#reconcile-payout').click();
    await competitor.waitForFunction(() => !document.getElementById('reconcile-payout')?.disabled);
    assert.deepEqual(await counts(competitor), { signs: 0, sends: 0, releases: 0 }, 'Q_OWNER_CLOSE_NO_TAKEOVER_SEND');
    return { separatePages: 2, sharedOriginProfile: true, competitorCounters: await counts(competitor),
      ownerClosedBeforeSend: true, durableMarkerNoTakeover: true, crossDeviceExclusion: 'NOT_PROVEN' };
  } finally { await closeContext(context); }
}
async function workerTargets() {
  const result = await cdp.send('Target.getTargets');
  return result.targetInfos.filter((target) => ['worker', 'shared_worker', 'service_worker'].includes(target.type));
}
async function completePayment(page, expectedSigns, expectedSends, expectedReleases) {
  const intent = await exported(page, 'intent');
  await readback(page, 'intent', intent);
  const signed = await signToBackup(page, expectedSigns);
  check(signed.record.operation === intent.record.operation, 'Q_OPERATION_ID_CONTINUITY');
  assert.deepEqual(signed.record.transaction, intent.record.transaction, 'Q_TRANSACTION_CONTINUITY');
  await readback(page, 'signed', signed);
  await waitCount(page, 'sends', expectedSends);
  await page.waitForFunction(() => !document.getElementById('reconcile-payout')?.disabled);
  await page.locator('#reconcile-payout').click();
  await waitTitle(page, 'Canonical receipt confirmed');
  await page.locator(ui.release).click();
  await waitCount(page, 'releases', expectedReleases);
  return signed;
}
async function newOperation(exit = false) {
  const context = await openContext(1280);
  try {
    const page = await openPage(context);
    await enable(page);
    await prepare(page);
    const first = await completePayment(page, 1, 1, 1);
    await page.locator(exit ? '#synthetic-full-exit' : '#synthetic-next-payment').click();
    await page.locator('#request-form').waitFor({ state: 'visible' });
    if (exit) check(await page.locator('#recipient-label').textContent() === 'Public exit recipient', 'Q_EXIT_PUBLIC_RECIPIENT');
    else await page.locator('#amount').fill('0.0000000000000001');
    await prepare(page, false);
    if (exit) check(await page.locator('#runtime-change').textContent() === '0', 'Q_FULL_EXIT_ZERO_CHANGE');
    const second = await completePayment(page, 2, 2, 2);
    check(second.record.operation !== first.record.operation, 'Q_NEW_DISTINCT_OPERATION');
    check(BigInt(second.record.transaction.nonce) === BigInt(first.record.transaction.nonce) + 1n, 'Q_NEXT_NONCE');
    check(second.record.kind === (exit ? 'exit' : 'payment'), 'Q_CORRECT_NEW_OPERATION_KIND');
    return { counts: await counts(page), distinctOperations: true, nextNonce: true,
      fullExit: exit, zeroPrivateChange: exit ? true : 'NOT_APPLICABLE' };
  } finally { await closeContext(context); }
}
async function faultOutcome(fault) {
  const context = await openContext(1280);
  try {
    const page = await openPage(context);
    await enable(page, fault);
    await prepare(page);
    const intent = await exported(page, 'intent');
    await readback(page, 'intent', intent);
    const signed = await signToBackup(page);
    await readback(page, 'signed', signed);
    await waitCount(page, 'sends', 1);
    await page.waitForFunction(() => !document.getElementById('reconcile-payout')?.disabled);
    await page.locator('#reconcile-payout').click();
    await waitTitle(page, fault === 'lost-response' ? 'Canonical receipt confirmed' : 'Outcome unknown');
    check((await counts(page)).signs === 1 && (await counts(page)).sends === 1, 'Q_FAULT_NEVER_RESENDS');
    if (fault === 'lost-response') {
      await page.locator(ui.release).click();
      await waitCount(page, 'releases', 1);
    } else {
      await quarantined(page);
      check(await page.locator(ui.release).isDisabled(), 'Q_WRONG_EVENT_RELEASE_FORBIDDEN');
      await page.locator('#reconcile-payout').click();
      await page.waitForFunction(() => !document.getElementById('reconcile-payout')?.disabled);
      await waitTitle(page, 'Outcome unknown');
      check((await counts(page)).sends === 1 && (await counts(page)).releases === 0, 'Q_REPEAT_RECONCILE_NOT_SEND');
    }
    return { fault, counts: await counts(page), exactSignedDownload: true,
      canonicalReconciliationOnly: true, resend: false };
  } finally { await closeContext(context); }
}
async function cancelLateReadback() {
  const context = await openContext(1280);
  try {
    const page = await openPage(context);
    await enable(page);
    await prepare(page);
    const intent = await exported(page, 'intent');
    await readback(page, 'intent', intent);
    const signed = await signToBackup(page);
    await page.locator(ui.signed.file).setInputFiles(signed.file);
    await page.locator(ui.signed.password).fill(passphrase);
    await page.locator(ui.signed.confirmation).check();
    await page.locator('#cancel-request').click();
    await page.waitForFunction(() => document.getElementById('export-signed-operation')?.disabled === true);
    await quarantined(page);
    check(await page.locator(ui.signed.acknowledge).isDisabled(), 'Q_CANCEL_REVOKES_READBACK_CAPABILITY');
    check(await page.locator(ui.signed.file).inputValue() === '' &&
      await page.locator(ui.signed.password).inputValue() === '', 'Q_CANCEL_CLEARS_PRESELECTED_MATERIAL');
    await page.waitForTimeout(300);
    assert.deepEqual(await counts(page), { signs: 1, sends: 0, releases: 0 }, 'Q_LATE_CANCEL_NO_SEND');
    await page.reload({ waitUntil: 'networkidle' });
    await enable(page, 'pending');
    await restore(page, signed);
    return { counts: await counts(page), cancellationAfterSignBeforeReadback: true,
      staleFileCapabilityRevoked: true, actualInFlightCryptoRace: 'NOT_DETERMINISTICALLY_INJECTED' };
  } finally { await closeContext(context); }
}
async function editSubstitution() {
  const context = await openContext(1280);
  try {
    const page = await openPage(context);
    await enable(page);
    await prepare(page);
    const oldIntent = await exported(page, 'intent');
    await page.locator('#edit-request').click();
    await page.locator('#request-form').waitFor({ state: 'visible' });
    await page.locator('#amount').fill('0.0000000000000006');
    await prepare(page, false);
    const editedIntent = await exported(page, 'intent');
    check(JSON.stringify(oldIntent.record.transaction) !== JSON.stringify(editedIntent.record.transaction), 'Q_EDIT_CHANGED_TRANSACTION');
    await readback(page, 'intent', oldIntent, false, true);
    check(await page.locator('#execute-payout').isDisabled(), 'Q_OLD_INTENT_SUBSTITUTION_REJECTED');
    await readback(page, 'intent', editedIntent);
    const signed = await signToBackup(page);
    await readback(page, 'signed', editedIntent, false, true);
    check((await counts(page)).sends === 0, 'Q_INTENT_AS_SIGNED_SUBSTITUTION_REJECTED');
    await readback(page, 'signed', signed);
    await waitCount(page, 'sends', 1);
    return { counts: await counts(page), editedImmutableTransaction: true,
      previousIntentRejected: true, intentSubstitutedForSignedRejected: true };
  } finally { await closeContext(context); }
}
async function sequenceState(page) {
  const value = JSON.parse(await page.locator(ui.sequenceStatus).getAttribute('data-state') ?? 'null');
  check(value !== null && ['ready', 'unknown', 'complete'].includes(value.status) &&
    Number.isSafeInteger(value.completed) && value.completed >= 0 && value.completed <= 4 &&
    Number.isSafeInteger(value.released) && value.released >= 0 && value.released <= value.completed &&
    typeof value.waitingBackup === 'boolean', 'Q_SEQUENCE_PUBLIC_STATE');
  return value;
}
async function sequenceDownload(page) {
  await page.locator(['#', 'sequence', '-', 'passphrase'].join('')).fill(passphrase);
  const event = page.waitForEvent('download', { timeout: 30000 });
  try { await page.locator(ui.sequenceExport).click(); }
  catch (error) { void event.catch(() => {}); throw error; }
  const download = await event;
  const file = join(scratch, `sequence-${crypto.randomUUID()}.json`);
  await download.saveAs(file);
  check(await download.failure() === null, 'Q_SEQUENCE_DOWNLOAD_FAILED');
  const stat = await lstat(file);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= 2200000, 'Q_SEQUENCE_FILE_BOUNDS');
  const encoded = await readFile(file, 'utf8');
  const envelope = JSON.parse(encoded);
  check(envelope.format === 'PPD-CS/1' && envelope.kdf === 'PBKDF2-SHA256' && envelope.iterations === 210000,
    'Q_SEQUENCE_SEPARATE_ENVELOPE');
  const bytes = (value) => {
    check(typeof value === 'string' && /^(?:[0-9a-f]{2})+$/.test(value), 'Q_SEQUENCE_ENVELOPE_HEX');
    return Uint8Array.from(Buffer.from(value, 'hex'));
  };
  const passwordBytes = new TextEncoder().encode(passphrase);
  const material = await crypto.subtle.importKey('raw', passwordBytes, 'PBKDF2', false, ['deriveKey']);
  passwordBytes.fill(0);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: bytes(envelope.salt), iterations: 210000 },
    material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(envelope.iv),
    additionalData: new TextEncoder().encode('PPD-CS/1:PBKDF2-SHA256:210000:AES-256-GCM') }, key, bytes(envelope.ciphertext)));
  let sequence;
  try { sequence = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); }
  finally { plaintext.fill(0); }
  check(sequence.format === 'PPD-CS/1' && sequence.scope?.applicationReleaseHash === sourceManifestHash,
    'Q_SEQUENCE_SOURCE_BINDING');
  check(sequence.limits?.maxNotes === 6 && sequence.limits?.maxSteps === 4 && sequence.limits?.maxTotalGasWei === '1000',
    'Q_SEQUENCE_ACCEPTED_MODEL_CAPS');
  check(await page.locator(['#', 'sequence', '-', 'passphrase'].join('')).inputValue() === '', 'Q_SEQUENCE_PASSWORD_CLEARED');
  return { file, sequence };
}
async function sequenceReadback(page, downloaded) {
  await page.locator('#sequence-file').setInputFiles(downloaded.file);
  await page.locator(['#', 'sequence', '-', 'passphrase'].join('')).fill(passphrase);
  await page.locator(ui.sequenceImport).click();
  await page.waitForFunction(() => document.getElementById('sequence-file')?.value === '' &&
    document.getElementById('sequence-passphrase')?.value === '');
}
async function phaseSignal(page) {
  await page.waitForFunction(() => {
    const enabled = (id) => {
      const element = document.getElementById(id);
      return element instanceof HTMLButtonElement && !element.disabled;
    };
    try {
      const state = JSON.parse(document.getElementById('sequence-status')?.getAttribute('data-state') ?? 'null');
      return state?.waitingBackup || enabled('approve-consolidation-manifest') || enabled('export-signed-operation') ||
        enabled('synthetic-next-step') || enabled('synthetic-reconcile-step') || enabled('release-sequence-admission') ||
        state?.status === 'complete';
    } catch { return false; }
  }, null, { timeout: 30000 });
}
async function driveSequenceAction(page, action, evidence, stopBeforeSend = false, stopAfterRelease = false) {
  const initialState = await sequenceState(page);
  await page.locator(action).click();
  let lastDownload = null;
  for (let number = 0; number < 30; number++) {
    await phaseSignal(page);
    const state = await sequenceState(page);
    if (state.waitingBackup) {
      const downloaded = await sequenceDownload(page);
      lastDownload = downloaded;
      evidence.sequenceFileReadbacks++;
      if (stopAfterRelease && downloaded.sequence.released > initialState.released) return downloaded;
      if (stopBeforeSend && downloaded.sequence.state.status === 'unknown' && downloaded.sequence.state.recovery?.stage.type === 'signed')
        return downloaded;
      await sequenceReadback(page, downloaded);
      // Consecutive record phases can keep waitingBackup=true without an observable false edge.
      // Reinspect after a bounded UI yield rather than assuming a particular next phase.
      await page.waitForTimeout(100);
      continue;
    }
    if (await page.locator('#approve-consolidation-manifest').isEnabled()) {
      check((await page.locator('#sequence-manifest').textContent() ?? '').length > 0, 'Q_EXPLICIT_MANIFEST_REQUIRED');
      await page.locator('#approve-consolidation-manifest').click();
      evidence.manifestApprovals++;
      await page.waitForFunction(() => document.getElementById('approve-consolidation-manifest')?.disabled === true);
      continue;
    }
    if (await page.locator(ui.signed.export).isEnabled()) {
      const beforeCounts = await counts(page);
      const text = await page.locator(ui.signed.status).textContent() ?? '';
      const stage = /intent file readback/i.test(text) ? 'intent' : 'signed';
      const downloaded = await exported(page, stage, 'signed');
      check(beforeCounts.sends <= beforeCounts.signs && (stage !== 'intent' ||
        beforeCounts.signs === beforeCounts.sends), 'Q_SEQUENCE_INTENT_BEFORE_SIGN');
      await readback(page, 'signed', downloaded, false, false, false);
      evidence.operationFileReadbacks++;
      await page.waitForTimeout(100);
      check(!/readback failed/i.test(await page.locator(ui.signed.status).textContent() ?? ''), 'Q_SEQUENCE_OPERATION_READBACK_REFUSED');
      continue;
    }
    // Terminal UI controls are enabled only after the awaited action has finished.
    if (await page.locator('#synthetic-next-step').isEnabled() ||
      await page.locator('#synthetic-reconcile-step').isEnabled() ||
      await page.locator('#release-sequence-admission').isEnabled() ||
      state.status === 'complete' && !state.waitingBackup &&
        (state.completed > initialState.completed || state.released > initialState.released)) return lastDownload;
    await page.waitForTimeout(100);
  }
  check(false, 'Q_SEQUENCE_PHASE_ACTION_LIMIT');
}
async function sequenceFlow(cold = false, fault = 'success', noteCount = 4, lostReleaseAck = false) {
  const context = await openContext(1280);
  const evidence = { manifestApprovals: 0, sequenceFileReadbacks: 0, operationFileReadbacks: 0 };
  try {
    let page = await openPage(context);
    await enable(page);
    await requireControls(page, [ui.sequenceStart, ui.sequenceExport, ui.sequenceImport, ui.sequenceStatus,
      '#approve-consolidation-manifest', '#synthetic-next-step', '#synthetic-reconcile-step', '#release-sequence-admission']);
    await requireControls(page, ['#synthetic-note-count']);
    await page.locator('#synthetic-note-count').selectOption(String(noteCount));
    await page.locator(ui.sequenceStart).click();
    await page.waitForFunction(() => document.getElementById('sequence-status')?.hasAttribute('data-state'));
    await page.locator(ui.scenario).selectOption(fault);
    const initial = await sequenceDownload(page);
    check(initial.sequence.history.outputs.length === noteCount * 2 &&
      initial.sequence.history.outputs.filter((output) => output.leaf !== '0').length === noteCount && initial.sequence.state.completed === 0,
      'Q_ACTUAL_SELECTED_NOTE_FIXTURE');
    if (lostReleaseAck) {
      await driveSequenceAction(page, '#synthetic-next-step', evidence);
      await driveSequenceAction(page, '#synthetic-reconcile-step', evidence);
      const preceding = await sequenceDownload(page);
      check(preceding.sequence.released === 0 && preceding.sequence.state.completed === 1, 'Q_PRE_RELEASE_RECORD_REQUIRED');
      const unacknowledged = await driveSequenceAction(page, '#release-sequence-admission', evidence, false, true);
      check(unacknowledged !== null && unacknowledged.sequence.released === 1, 'Q_POST_RELEASE_ACK_INTERRUPTED');
      assert.deepEqual(await counts(page), { signs: 1, sends: 1, releases: 1 }, 'Q_RELEASE_ONCE_BEFORE_LOSS');
      // Deliberately discard the post-release file capability; retain only the preceding record.
      await page.locator(ui.resourceStop).click();
      await page.close();
      page = await openPage(context);
      await enable(page);
      await sequenceReadback(page, preceding);
      await page.waitForFunction(() => document.getElementById('sequence-status')?.hasAttribute('data-state'));
      await driveSequenceAction(page, '#synthetic-reconcile-step', evidence);
      const recovered = await sequenceState(page);
      check(recovered.completed === 1 && recovered.released === 1 && !recovered.waitingBackup, 'Q_TERMINAL_RELEASE_ACK_RECOVERED');
      check(await page.locator('#release-sequence-admission').isDisabled(), 'Q_RELEASE_NOT_REPLAYABLE');
      assert.deepEqual(await counts(page), { signs: 0, sends: 0, releases: 0 }, 'Q_POST_RELEASE_RECOVERY_NO_REPEAT');
      return { ...evidence, precedingRecordRestored: true, postReleaseAcknowledgementLost: true,
        terminalEvidenceRecovered: true, noRepeatSignSendRelease: true, state: recovered, counts: await counts(page) };
    }
    if (cold) {
      const retained = await driveSequenceAction(page, '#synthetic-next-step', evidence, true);
      check(retained !== null && retained.sequence.state.status === 'unknown', 'Q_COLD_SIGNED_SEQUENCE_RETAINED');
      check((await counts(page)).signs === 1 && (await counts(page)).sends === 0, 'Q_COLD_OWNER_CLOSED_BEFORE_SEND');
      await page.close();
      page = await openPage(context);
      await enable(page);
      await sequenceReadback(page, retained);
      await page.waitForFunction(() => document.getElementById('sequence-status')?.hasAttribute('data-state'));
      assert.deepEqual(await counts(page), { signs: 0, sends: 0, releases: 0 }, 'Q_SEQUENCE_COLD_IMPORT_NO_SIGN_SEND');
      await driveSequenceAction(page, '#synthetic-reconcile-step', evidence);
      check((await counts(page)).signs === 0 && (await counts(page)).sends === 0, 'Q_SEQUENCE_COLD_RECONCILE_NO_RESEND');
      return { ...evidence, coldFreshPage: true, sameOriginMarkerRetained: true, noSignOrResend: true,
        state: await sequenceState(page), syntheticReconstructionNotRealChainProof: true };
    }
    for (let step = 0; step < 4; step++) {
      let state = await sequenceState(page);
      if (state.status === 'complete' && state.completed === state.released) break;
      if (state.status === 'ready') await driveSequenceAction(page, '#synthetic-next-step', evidence);
      state = await sequenceState(page);
      if (state.status === 'unknown') await driveSequenceAction(page, '#synthetic-reconcile-step', evidence);
      state = await sequenceState(page);
      if (fault !== 'success') {
        check(state.status === 'unknown', 'Q_SEQUENCE_FAULT_REMAINS_UNKNOWN');
        check(await page.locator('#synthetic-next-step').isDisabled() &&
          await page.locator('#release-sequence-admission').isDisabled(), 'Q_SEQUENCE_UNKNOWN_BLOCKS_NEXT_RELEASE');
        check((await counts(page)).signs === 1 && (await counts(page)).sends === 1, 'Q_SEQUENCE_FAULT_SOLE_SEND');
        return { ...evidence, fault, state, counts: await counts(page), noNextOrRelease: true };
      }
      if (state.completed > state.released) await driveSequenceAction(page, '#release-sequence-admission', evidence);
    }
    const terminal = await sequenceState(page);
    const expectedSteps = noteCount - 2;
    check(terminal.status === 'complete' && terminal.completed === expectedSteps && terminal.released === expectedSteps,
      'Q_SELECTED_SEQUENCE_COMPLETE_RELEASED');
    const retained = await sequenceDownload(page);
    const reservedModelGas = String(expectedSteps * 200);
    check(retained.sequence.checkpoints.length === expectedSteps && retained.sequence.state.reservedWei === reservedModelGas,
      'Q_SEQUENCE_GAS_RESERVATION');
    await page.locator('#synthetic-full-exit').click();
    await page.locator('#request-form').waitFor({ state: 'visible' });
    await prepare(page, false);
    check(await page.locator('#runtime-change').textContent() === '0', 'Q_SEQUENCE_FULL_EXIT_ZERO_CHANGE');
    const intent = await exported(page, 'intent');
    check(intent.record.kind === 'exit' && intent.record.transaction.nonce === String(terminal.completed), 'Q_SEQUENCE_EXIT_NEXT_NONCE');
    await readback(page, 'intent', intent);
    const prior = await counts(page);
    const signed = await signToBackup(page, prior.signs + 1);
    if (noteCount === 6) {
      check(signed.record.transaction.gasLimit === '100', 'Q_SIX_NOTE_EXIT_MODEL_GAS');
      check(prior.signs === 4 && prior.sends === 4, 'Q_SIX_NOTE_FIFTH_OPERATION');
    }
    await readback(page, 'signed', signed);
    await waitCount(page, 'sends', prior.sends + 1);
    await page.waitForFunction(() => !document.getElementById('reconcile-payout')?.disabled);
    await page.locator('#reconcile-payout').click();
    await waitTitle(page, 'Canonical receipt confirmed');
    await page.locator(ui.release).click();
    await waitCount(page, 'releases', prior.releases + 1);
    assert.deepEqual(await counts(page), { signs: expectedSteps + 1, sends: expectedSteps + 1, releases: expectedSteps + 1 },
      'Q_SELECTED_ROUTE_SOLE_OPERATIONS');
    return { ...evidence, noteCount, completed: expectedSteps, released: expectedSteps, reservedModelGas,
      routeModelWeiUpperBound: (expectedSteps + 1) * 200, fullExitExecuted: true,
      counts: await counts(page), physicalDurability: 'NOT_PROVEN' };
  } finally { await closeContext(context); }
}
async function resources() {
  const context = await openContext(1280);
  try {
    const page = await openPage(context);
    const absent = await missing(page, [ui.resourceStart, ui.resourceStop, ui.resources]);
    if (absent.length) return { coverage: 'NOT_EXECUTED', missingControls: absent, physicalSdkTeardown: 'NOT_MEASURED' };
    const baseline = await workerTargets();
    await page.locator(ui.resourceStart).click();
    await page.waitForFunction((selector) => {
      try {
        const value = JSON.parse(document.querySelector(selector)?.getAttribute('data-counts') ?? 'null');
        return value?.synthetic === true && value?.resources?.registeredWorkers === 2;
      } catch { return false; }
    }, ui.resources, { timeout: 30000 });
    const running = await workerTargets();
    const targetUrls = JSON.parse(await page.locator(ui.resources).getAttribute('data-target-urls') ?? 'null');
    check(Array.isArray(targetUrls) && targetUrls.length >= 2 && targetUrls.every((url) => typeof url === 'string' && url.startsWith('blob:' + origin)),
      'Q_OWNED_TARGET_URLS_REQUIRED');
    const ownedIds = running.filter((target) => targetUrls.includes(target.url) &&
      !baseline.some((prior) => prior.targetId === target.targetId)).map((target) => target.targetId);
    check(ownedIds.length >= 2, 'Q_OUTER_DESCENDANT_TARGETS_NOT_OBSERVED');
    await page.locator(ui.resourceStop).click();
    await page.waitForFunction((selector) => {
      try { return JSON.parse(document.querySelector(selector)?.getAttribute('data-counts') ?? 'null')?.resources?.disposed === true; }
      catch { return false; }
    }, ui.resources);
    // The UI holds a snapshot, so this interval only bounds independent target disappearance.
    const heartbeatBefore = await page.locator(ui.resources).getAttribute('data-counts');
    await page.waitForTimeout(750);
    const heartbeatAfter = await page.locator(ui.resources).getAttribute('data-counts');
    const stopped = await workerTargets();
    check(!stopped.some((target) => ownedIds.includes(target.targetId)), 'Q_OWNED_WORKER_TARGET_REMAINS');
    check(heartbeatBefore === heartbeatAfter, 'Q_STATIC_RESOURCE_SNAPSHOT_CHANGED');
    const encoded = await page.locator(ui.resources).getAttribute('data-counts');
    const snapshot = JSON.parse(encoded ?? 'null')?.resources;
    check(snapshot !== null && snapshot !== undefined && snapshot.totalActive === 0 && snapshot.pendingOperations === 0 && snapshot.cleanupFailures === 0,
      'Q_RESOURCE_ACCOUNTING_NOT_EMPTY');
    return { coverage: 'OBSERVED_SYNTHETIC', independentTargetObservation: true, ownedWorkersObserved: ownedIds.length,
      ownedWorkersRemaining: 0, quietIntervalMs: 750, lateHeartbeat: 'NOT_MEASURED_STATIC_UI_SNAPSHOT', registryEmpty: true,
      physicalSdkTeardown: 'NOT_MEASURED', portsTimersBlobs: 'REGISTRY_ONLY' };
  } finally { await closeContext(context); }
}

if (budgetOnly) {
  console.log(JSON.stringify({ kind: 'LOCAL_SYNTHETIC_BUDGET_ONLY', budget, scenarioSignLimits }));
} else try {
  check(budget.reservedSigns <= budget.maxSigns && budget.reservedSends <= budget.maxSends &&
    budget.reservedModelWei <= budget.maxModelWei, 'Q_RESERVED_PASS_BUDGET_EXCEEDED');
  console.log(JSON.stringify({ kind: 'LOCAL_SYNTHETIC_BUDGET_BEFORE_BROWSER', budget }));
  check((await lstat(resolve('evidence'))).isDirectory(), 'Q_EVIDENCE_PARENT_REQUIRED');
  check((await lstat(temporaryParent)).isDirectory(), 'Q_TEMP_PARENT_REQUIRED');
  before = await identifyFiles(process.cwd(), paths);
  check(identityDigest(before) === expectedIdentity, 'Q_FROZEN_IDENTITY_MISMATCH');
  sourceManifestHash = '0x' + identityDigest(await identifyFiles(process.cwd(), sourcePaths));
  await mkdir(directory, { recursive: false });
  scratch = await mkdtemp(join(temporaryParent, 'tacit-Q-interactive-'));
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  cdp = await browser.newBrowserCDPSession();
  await scenario('desktop-success', async () => await success(1280));
  await scenario('mobile-success', async () => await success(390));
  await scenario('unknown-reload', async () => await unknownReload('pending'));
  await scenario('reorg-no-release', async () => await unknownReload('reorg'));
  await scenario('two-tab-exclusion', twoTabs);
  await scenario('owner-close-no-resend', async () => await unknownReload('pending', true));
  await scenario('owned-resource-cleanup', resources);
  await scenario('sequence-cold-recovery', async () => await sequenceFlow(true));
  await scenario('sequence-complete-and-exit', async () => await sequenceFlow());
  await scenario('sequence-unknown-no-resend', async () => await sequenceFlow(false, 'pending'));
  await scenario('full-exit', async () => await newOperation(true));
  await scenario('payment-after-release', async () => await newOperation());
  await scenario('lost-response-reconciliation', async () => await faultOutcome('lost-response'));
  await scenario('wrong-event-no-release', async () => await faultOutcome('wrong-event'));
  await scenario('cancel-late-readback', cancelLateReadback);
  await scenario('edit-substitution', editSubstitution);
  await scenario('six-note-sequence-and-exit', async () => await sequenceFlow(false, 'success', 6));
  await scenario('sequence-post-release-ack-recovery', async () => await sequenceFlow(false, 'success', 4, true));
} catch (error) {
  failure = safeFailure(error);
} finally {
  for (const context of contexts) {
    try { await context.close(); } catch { failure ??= { category: 'CLEANUP', code: 'CONTEXT_CLOSE_FAILED' }; }
  }
  if (cdp) { try { await cdp.detach(); } catch { failure ??= { category: 'CLEANUP', code: 'CDP_DETACH_FAILED' }; } }
  if (browser) {
    try { await browser.close(); browserClosed = true; } catch { failure ??= { category: 'CLEANUP', code: 'BROWSER_CLOSE_FAILED' }; }
  }
  if (scratch) {
    try { await rm(scratch, { recursive: true, force: false }); temporaryRemoved = true; }
    catch { failure ??= { category: 'CLEANUP', code: 'TEMP_REMOVE_FAILED' }; }
  }
  if (before) {
    try { sourceUnchanged = JSON.stringify(before) === JSON.stringify(await identifyFiles(process.cwd(), paths)); }
    catch { failure ??= { category: 'IDENTITY', code: 'FINAL_IDENTITY_FAILED' }; }
  }
  const allCovered = requiredScenarios.every((name) => results.some((result) => result.scenario === name &&
    result.status === 'PASS' && result.coverage !== 'NOT_EXECUTED'));
  const failed = failure !== null || results.some((result) => result.status === 'FAIL') || errors.length !== 0 ||
    externalAttempts !== 0 || !sourceUnchanged || !browserClosed || !temporaryRemoved;
  const status = failed ? 'FAIL' : allCovered ? 'PASS_LOCAL_SYNTHETIC' : ['PART', 'IAL'].join('');
  process.exitCode = failed ? 1 : allCovered ? 0 : 2;
  const receipt = { checkedAt: new Date().toISOString(), question: 'Independent actual protected.html local synthetic acceptance',
    command: `node --experimental-strip-types scripts/tacit-interactive-browser.mjs ${directory} ${expectedIdentity}`,
    status, fullAcceptance: false, actualUrl, expectedIdentity, sourceManifestHash,
    observedIdentity: before ? identityDigest(before) : null,
    identities: before ?? [], sourceUnchanged, results, errors, externalAttempts, failure, budget,
    cleanup: { browserClosed, temporaryRemoved, preview: 'Coordinator-owned; not stopped by Q' },
    limitations: ['Synthetic adapter only; no live/RPC/real keys/funds', 'No replacement test main or injected application',
      'No screenshots, HAR, raw CDP events, plaintext recovery record or ciphertext persisted in evidence',
      'Emulated viewport/focus is not physical-mobile or human accessibility acceptance',
      'File possession/readback is not physical durability or independent backup qualification',
      'CDP synthetic target disappearance does not certify real SDK descendants, ports or timers',
      'In-flight crypto timing races are not deterministically injected; cancellation revokes preselected file capability',
      'Six-note route is a newly bounded synthetic five-operation/1000 MODEL scenario, not live qualification',
      'Observed counters are sampled; conservative whole-run reservation is25sign/25send/5000 MODEL'] };
  // A rejected identity must not create a receipt at an existing or unadmitted output location.
  if (scratch) await writeFile(resolve(directory, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status, fullAcceptance: false, sourceUnchanged, results, errors, externalAttempts,
    failure, budget, cleanup: receipt.cleanup }));
}
