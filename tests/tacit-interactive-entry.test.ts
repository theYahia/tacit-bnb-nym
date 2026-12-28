import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('historical diagnostics harness opens controls before first click and after reload', async (): Promise<void> => {
  const source = await readFile(new URL('../scripts/tacit-interactive-browser.mjs', import.meta.url), 'utf8');
  const helper = source.slice(source.indexOf('async function openHistoricalDiagnostics('), source.indexOf('async function openPage('));
  assert.match(helper, /historical-payout-diagnostics/);
  assert.match(helper, /getAttribute\('open'\)/);
  assert.match(helper, /locator\('summary'\)\.click\(\)/);
  const openPage = source.slice(source.indexOf('async function openPage('), source.indexOf('async function enable('));
  assert.match(openPage, /await openHistoricalDiagnostics\(page\);\s+return page;/);
  const enable = source.slice(source.indexOf('async function enable('), source.indexOf('async function prepare('));
  assert.match(enable, /await openHistoricalDiagnostics\(page\);\s+await requireControls/);
});

test('workspace-only checkpoint is not promised as a static HTTP artifact', async (): Promise<void> => {
  const html = await readFile(new URL('../protected.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /href="\/evidence\//);
  assert.match(html, /Workspace-only evidence \(not served by this preview\): <code>evidence\/cross-chain-pass-20261220\/checkpoint\.json<\/code>/);
});

test('current product does not present historical payout diagnostics as a cross-chain swap', async (): Promise<void> => {
  const html = await readFile(new URL('../protected.html', import.meta.url), 'utf8');
  assert.match(html, /<title>Tacit \| Private money<\/title>/);
  assert.match(html, /PRIVATE MONEY \/ LOCAL BETA/);
  assert.match(html, /Your money,<br><em>private\.<\/em>/);
  assert.match(html, /id="cross-chain-readiness"/);
  assert.match(html, /No qualified BSC97 swap route/);
  assert.match(html, /Public on-chain links/);
  assert.match(html, /<details id="historical-payout-diagnostics"><summary>Historical local payout diagnostics/);
  assert.doesNotMatch(html, /<details id="historical-payout-diagnostics" open/);
});

test('actual protected entry keeps distinct user-controlled signed-stage and sequence phases', async (): Promise<void> => {
  const html = await readFile(new URL('../protected.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../src/protected/app.ts', import.meta.url), 'utf8');
  for (const id of ['enable-local-synthetic', 'synthetic-scenario', 'release-admission', 'export-signed-operation',
    'acknowledge-signed-backup', 'signed-backup-file', 'signed-backup-confirmation', 'synthetic-consolidate',
    'synthetic-next-step', 'synthetic-reconcile-step', 'release-sequence-admission', 'export-sequence',
    'import-sequence', 'start-owned-resources', 'stop-owned-resources']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes('src="/src/protected/app.ts"'));
  assert.match(source, /owned\.resolve\(\{ ciphertext, passphrase: password, userConfirmedIndependentBackup: true \}\)/);
  assert.match(source, /JSON\.stringify\(recovered\) !== JSON\.stringify\(owned\.record\)/);
  assert.match(source, /serializeConsolidationSequence\(restored\) !== serializeConsolidationSequence\(pendingSequence\.sequence\)/);
  assert.match(source, /window\.addEventListener\('pagehide'/);
  assert.doesNotMatch(source, /localStorage\.setItem|sessionStorage\.setItem/);
});

test('signed-stage controls do not depend on payoutBusy while sole send awaits readback', async (): Promise<void> => {
  const source = await readFile(new URL('../src/protected/app.ts', import.meta.url), 'utf8');
  const start = source.indexOf('function renderSignedWriter(): void');
  const end = source.indexOf('function cancelSignedWriter(): void', start);
  assert.ok(start >= 0 && end > start);
  const writer = source.slice(start, end);
  assert.match(writer, /pendingSigned === null \|\| signedReadbackBusy/);
  assert.doesNotMatch(writer, /payoutBusy/);
});

test('sequence writer refreshes synthetic counters before awaiting exact file acknowledgement', async (): Promise<void> => {
  const source = await readFile(new URL('../src/protected/app.ts', import.meta.url), 'utf8');
  const start = source.indexOf('async function retainSequenceForUser(');
  const end = source.indexOf('async function approveConsolidation(', start);
  assert.ok(start >= 0 && end > start, 'SEQUENCE_WRITER_REQUIRED');
  const writer = source.slice(start, end);
  const refresh = writer.indexOf('renderSynthetic();');
  const waiting = writer.indexOf('await pending.promise');
  assert.ok(refresh >= 0 && waiting > refresh, 'SYNTHETIC_COUNTER_REFRESH_BEFORE_SEQUENCE_ACK_REQUIRED');
});

test('guide and static entry distinguish synthetic interaction from unavailable live execution', async (): Promise<void> => {
  const html = await readFile(new URL('../protected.html', import.meta.url), 'utf8');
  const guide = await readFile(new URL('../docs/LOCAL-SYNTHETIC-GUIDE.md', import.meta.url), 'utf8');
  assert.match(html, /Live execution unavailable/);
  assert.match(html, /consolidation intent BEFORE signing/);
  assert.match(html, /id="synthetic-note-count"><option value="4">/);
  assert.match(html, /<option value="6">Six synthetic notes/);
  assert.match(html, /waiting sole synthetic send without another Send button/);
  assert.match(guide, /npm\.cmd exec vite preview -- --host 127\.0\.0\.1 --port 4198 --strictPort/);
  assert.match(guide, /No preview\s+is promised to be running now/);
  assert.match(guide, /five operations and 1000 MODEL total/);
  assert.match(guide, /post-release sequence acknowledgement was lost/);
  assert.doesNotMatch(guide, /NO Consolidate button|UI does NOT install that signed/);
});

test('actual-entry browser harness retains baseline and bounds two additional recovery routes', async (): Promise<void> => {
  const source = await readFile(new URL('../scripts/tacit-interactive-browser.mjs', import.meta.url), 'utf8');
  const baseline = ['desktop-success', 'mobile-success', 'unknown-reload', 'reorg-no-release',
    'two-tab-exclusion', 'owner-close-no-resend', 'owned-resource-cleanup', 'sequence-cold-recovery',
    'sequence-complete-and-exit', 'full-exit', 'payment-after-release', 'lost-response-reconciliation',
    'wrong-event-no-release', 'cancel-late-readback', 'edit-substitution', 'sequence-unknown-no-resend'];
  for (const name of [...baseline, 'six-note-sequence-and-exit', 'sequence-post-release-ack-recovery']) {
    assert.ok(source.includes(`await scenario('${name}'`), name);
  }
  assert.match(source, /maxSigns: 64, maxSends: 64, maxModelWei: 12800/);
  assert.match(source, /reservedSends: 25, expectedSuccessSends: 21, reservedModelWei: 5000/);
  assert.match(source, /sixNoteMaxOperations: 5, sixNoteMaxModelWei: 1000/);
  assert.match(source, /LOCAL_SYNTHETIC_BUDGET_BEFORE_BROWSER/);
  assert.match(source, /LOCAL_SYNTHETIC_BUDGET_ONLY/);
  assert.match(source, /if \(budgetOnly\) \{/);
  assert.match(source, /Q_SCENARIO_BUDGET_EXCEEDED/);
  assert.match(source, /mkdir\(directory, \{ recursive: false \}\)/);
  assert.match(source, /flag: 'wx'/);
  assert.match(source, /Q_POST_RELEASE_RECOVERY_NO_REPEAT/);
  assert.match(source, /await page\.locator\(ui\.resourceStop\)\.click\(\)/);
  assert.match(source, /route\.abort\('blockedbyclient'\)/);
  assert.match(source, /socket\.close\(\)/);
  assert.match(source, /Q_BUILT_ENTRY_REQUIRED/);
  assert.match(source, /Q_CSP_MISSING/);
});

test('lost acknowledgement cold restore waits for published sequence state before reconciliation', async (): Promise<void> => {
  const source = await readFile(new URL('../scripts/tacit-interactive-browser.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('if (lostReleaseAck) {');
  const end = source.indexOf('if (cold) {', start);
  assert.ok(start >= 0 && end > start);
  const branch = source.slice(start, end);
  assert.match(branch, /await sequenceReadback\(page, preceding\);\s+await page\.waitForFunction\(\(\) => document\.getElementById\('sequence-status'\)\?\.hasAttribute\('data-state'\)\);\s+await driveSequenceAction\(page, '#synthetic-reconcile-step', evidence\);/);
  assert.match(branch, /Q_TERMINAL_RELEASE_ACK_RECOVERED/);
  assert.match(branch, /Q_POST_RELEASE_RECOVERY_NO_REPEAT/);
});
