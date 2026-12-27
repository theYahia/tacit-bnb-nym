import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PayoutDesk, validatePayoutRequest } from '../src/protected/payout-desk.ts';

const recipient = 'bp1' + 'q'.repeat(156);

test('local request validates decimal amounts exactly without floating point', (): void => {
  const result = validatePayoutRequest(recipient, '1.000000000000000001');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.request.amountWei, 1000000000000000001n);
  assert.equal(result.request.recipient, recipient);
  const minimum = validatePayoutRequest(recipient, '0.000000000000000001');
  assert.equal(minimum.ok && minimum.request.amountWei, 1n);
  const normalized = validatePayoutRequest(recipient, '1.2300');
  assert.equal(normalized.ok && normalized.request.amount, '1.23');
});

test('local request refuses malformed zero negative imprecise and oversized amounts', (): void => {
  for (const amount of ['', '0', '0.000', '-1', '+1', '01', '.1', '1.', ' 1', '1 ', '1e3', '1,2', '1.0000000000000000001', '9'.repeat(57)]) {
    const result = validatePayoutRequest(recipient, amount);
    assert.equal(result.ok, false);
    if (!result.ok) assert.notEqual(result.amountError, '');
  }
  assert.equal(validatePayoutRequest(recipient, ((1n << 120n) / 10n ** 18n + 1n).toString()).ok, false);
});

test('recipient admission is format only and rejects zero whitespace and injected text', (): void => {
  for (const address of ['', '0x' + '00'.repeat(20), recipient + ' ', recipient.slice(1), '0x' + 'gg'.repeat(20), '<script>']) {
    const result = validatePayoutRequest(address, '1');
    assert.equal(result.ok, false);
    if (!result.ok) assert.notEqual(result.recipientError, '');
  }
  assert.equal(validatePayoutRequest('0x' + 'AB'.repeat(20), '1', 'exit').ok, true);
});
test('private payment and public exit use different recipient domains', (): void => {
  const publicRecipient = '0x' + '12'.repeat(20);
  assert.equal(validatePayoutRequest(publicRecipient, '1', 'payment').ok, false);
  const privateRecipient = 'bp1' + 'q'.repeat(156);
  assert.equal(validatePayoutRequest(privateRecipient, '1', 'payment').ok, true);
  assert.equal(validatePayoutRequest(privateRecipient, '1', 'exit').ok, false);
  assert.equal(validatePayoutRequest(publicRecipient, '1', 'exit').ok, true);
});

test('review holds a frozen immutable snapshot and prevents duplicate review', (): void => {
  const desk = new PayoutDesk();
  assert.equal(desk.review(recipient, '1').ok, true);
  const state = desk.state();
  assert.equal(state.view, 'review');
  if (state.view !== 'review') return;
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.request), true);
  assert.equal(Reflect.set(state.request, 'amount', '2'), false);
  assert.equal(state.request.amount, '1');
  assert.throws(() => desk.review(recipient, '2'), /DESK_STATE/);
});

test('local readiness can only terminate blocked and cannot start twice', (): void => {
  const desk = new PayoutDesk();
  assert.throws(() => desk.checkRuntime(), /DESK_STATE/);
  desk.review(recipient, '1');
  const generation = desk.checkRuntime();
  assert.equal(desk.state().view, 'progress');
  assert.throws(() => desk.checkRuntime(), /DESK_STATE/);
  assert.equal(desk.blockRuntime(generation), true);
  assert.equal(desk.state().view, 'blocked');
  assert.equal(desk.blockRuntime(generation), false);
});

test('cancel discards snapshot and fences late results even after a new request', (): void => {
  const desk = new PayoutDesk();
  desk.review(recipient, '1');
  const oldGeneration = desk.checkRuntime();
  desk.cancel(true);
  assert.deepEqual(desk.state(), { view: 'cancelled', cancelFailed: true });
  assert.equal(desk.blockRuntime(oldGeneration), false);
  desk.open('request');
  desk.review(recipient, '2');
  const generation = desk.checkRuntime();
  assert.equal(desk.blockRuntime(oldGeneration), false);
  assert.equal(desk.blockRuntime(generation), true);
  const state = desk.state();
  assert.equal(state.view === 'blocked' && state.request.amount, '2');
});

test('recovery exit and edit invalidate old local progress without a success state', (): void => {
  const views: readonly ('request' | 'recovery' | 'exit')[] = ['request', 'recovery', 'exit'];
  for (const view of views) {
    const desk = new PayoutDesk();
    desk.review(recipient, '1');
    const generation = desk.checkRuntime();
    desk.open(view);
    assert.deepEqual(desk.state(), { view });
    assert.equal(desk.blockRuntime(generation), false);
  }
});

test('actual protected entry wires local views separately from diagnostic and secret runtime APIs', (): void => {
  const html = readFileSync(new URL('../protected.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/protected/app.ts', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/protected/payout-desk.css', import.meta.url), 'utf8');
  for (const id of ['request-form', 'recipient', 'amount', 'request-summary', 'local-progress', 'cancel-request', 'show-recovery', 'show-exit', 'run-diagnostic']) {
    assert.ok(html.includes('id="' + id + '"'));
  }
  assert.match(html, /src="\/src\/protected\/app.ts"/);
  assert.match(html, /aria-describedby="recipient-help recipient-error"/);
  assert.match(html, /role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(html, /No transaction receipt exists/);
  assert.match(html, /name="referrer" content="no-referrer"/);
  assert.match(html, /Lost operation state is unknown/);
  assert.match(html, /id="check-local-worker"/);
  assert.match(html, /id="readiness-list"/);
  assert.match(app, /workerButton.addEventListener\('click'/);
  assert.match(app, /generation !== workerGeneration/);
  assert.match(app, /No enrolled private wallet or qualified history configuration/);
  assert.doesNotMatch(app, /Accepted authority, qualified history/);
  assert.doesNotMatch(html, /pending G1\/G2 and accepted independent release storage authority/);
  assert.match(app, /import '\.\/payout-desk.css'/);
  assert.match(app, /protectedTacit.cancel\(\); } catch/);
  const diagnostic = app.slice(app.indexOf('async function runDiagnostic()'), app.indexOf('render(false);', app.indexOf('async function runDiagnostic()')));
  assert.match(diagnostic, /Live read blocked before Nym setup or RPC/);
  assert.doesNotMatch(diagnostic, /await|protectedTransport\.|protectedTacit\./);
  assert.match(app, /runButton.addEventListener\('click'/);
  assert.equal((app.match(/runDiagnostic\(\)/g) ?? []).length, 2);
  assert.match(app, /writable: false, configurable: false/);
  assert.match(app, /let payoutRuntime = new PayoutRuntime\(new ProductionPayoutPreparation\(protectedTacit\)\)/);
  assert.match(app, /button\('enable-local-synthetic'\)\.addEventListener/);
  assert.match(app, /open\('request', editedOperation\)/);
  assert.match(app, /operation = requestedOperation/);
  assert.match(app, /await payoutRuntime\.prepare\(state.request, operation\)/);
  assert.match(app, /if \(review \|\| committed\) progress.hidden = true/);
  for (const method of ['execute', 'reconcile', 'recover']) assert.ok(app.includes('await payoutRuntime.' + method + '()'));
  for (const id of ['execute-payout', 'reconcile-payout', 'runtime-hash', 'runtime-receipt']) assert.ok(html.includes('id="' + id + '"'));
  assert.doesNotMatch(app, /protectedTacit\.(preparePayment|prepareExit|prove|recover|history)\(/);
  assert.doesNotMatch(app, /localStorage|sessionStorage|indexedDB|innerHTML|eth_send|\.send\(/);
  assert.match(html, /id="record-passphrase" type="password"/);
  assert.match(html, /Tacit aims to hide private payment details and deposit-to-exit links within the qualified protocol\. Nym routes permitted application traffic without direct fallback\. Public-chain and timing correlations remain possible\./);
  assert.doesNotMatch(html, /name="(?:key|note|witness)"/);
  assert.match(app, /await decryptRecoveryRecord\(encoded, secret\)/);
  assert.match(app, /recordInput.value = ''/);
  assert.match(app, /passphrase.value = ''/);
  assert.match(app, /payoutRuntime.restoreReconciliation\(null\)/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /@media\(max-width:640px\)/);
  assert.match(css, /color-scheme:dark/);
  assert.match(css, /background:#0d1210;color:var\(--ink\)/);
  assert.match(css, /linear-gradient\(115deg,#d9fa7d,#c9ef65 52%,#a5d773\)/);
});
