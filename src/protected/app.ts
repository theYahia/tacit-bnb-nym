import '../style.css';
import './payout-desk.css';
import { installDirectGuard } from './guard.ts';
import { protectedTransport } from './transport.ts';
import { protectedTacit } from './tacit.ts';
import { PayoutDesk } from './payout-desk.ts';
import { PayoutRuntime } from './payout-runtime.ts';
import { ProductionPayoutPreparation } from './production-payout.ts';
import type { PayoutOperation } from './payout-runtime.ts';
import { decryptRecoveryRecord, encryptRecoveryRecord } from '../tacit/user-recovery.ts';
import type { RecoveryRecord } from '../tacit/user-recovery.ts';
import type { BackupReadback } from '../tacit/operation-backup.ts';
import { createRecoveredPayout, createRecoveryReader } from './recovered-payout.ts';
import { OperationBackup } from '../tacit/operation-backup.ts';
import { SdkIsolation } from './sdk-isolation.ts';
import { createLocalSyntheticContext } from './local-synthetic.ts';
import { createLocalConsolidation, encryptConsolidationSequence, decryptConsolidationSequence,
  serializeConsolidationSequence } from './local-consolidation.ts';
import type { ConsolidationSequence } from './local-consolidation.ts';
import { createSyntheticOwnedResources } from './synthetic-owned-resources.ts';
import { buildLocalTransportSmoke, createLocalIntegration, localIntegrationEnabled } from './local-integration.ts';
import type { LocalIntegrationState } from './local-integration.ts';
import { createLocalLifecycle, fetchLocalRuntimeConfig, parseLocalWeiAmount } from './local-lifecycle.ts';
import type { LocalLifecycle } from './local-lifecycle.ts';
import { validatePayoutRequest } from './payout-desk.ts';

declare const __PPD_APPLICATION_RELEASE_HASH__: string;

installDirectGuard();
// No signing authority is installed before the separate deployment and storage gates.
Object.defineProperty(globalThis, 'protectedTacit', { value: protectedTacit, writable: false, configurable: false });

function element(id: string): HTMLElement {
  const value = document.getElementById(id);
  if (!(value instanceof HTMLElement)) throw new Error('Missing protected application element');
  return value;
}
function button(id: string): HTMLButtonElement {
  const value = element(id);
  if (!(value instanceof HTMLButtonElement)) throw new Error('Missing protected application button');
  return value;
}
function input(id: string): HTMLInputElement {
  const value = element(id);
  if (!(value instanceof HTMLInputElement)) throw new Error('Missing protected application input');
  return value;
}
function textarea(id: string): HTMLTextAreaElement {
  const value = element(id);
  if (!(value instanceof HTMLTextAreaElement)) throw new Error('Missing protected application textarea');
  return value;
}
const form = element('request-form');
if (!(form instanceof HTMLFormElement)) throw new Error('Missing protected request form');
const recipient = input('recipient');
const amount = input('amount');
const title = element('view-title');
const detail = element('desk-detail');
const deskStatus = element('desk-status');
const summary = element('request-summary');
const progress = element('local-progress');
const checkButton = button('check-runtime');
const editButton = button('edit-request');
const cancelButton = button('cancel-request');
const runButton = button('run-diagnostic');
const diagnosticStatus = element('status');
const workerButton = button('check-local-worker');
const workerStatus = element('worker-status');
const desk = new PayoutDesk();
let payoutRuntime = new PayoutRuntime(new ProductionPayoutPreparation(protectedTacit));
let operation: PayoutOperation = 'payment';
let payoutBusy = false;
let diagnosticGeneration = 0;
let diagnosticBusy = false;
let workerBusy = false;
let workerGeneration = 0;
let importBusy = false;
let importGeneration = 0;
let operationImported = false;
let importCompleted = false;
let backup: OperationBackup | null = null;
let backupAcknowledged = false;
let backupBusy = false;
let sdkIsolation: SdkIsolation | null = null;
let pendingSigned: { readonly record: RecoveryRecord; readonly resolve: (readback: BackupReadback) => void;
  readonly reject: (reason: Error) => void } | null = null;
let signedReadbackBusy = false;
let localSynthetic: Awaited<ReturnType<typeof createLocalSyntheticContext>> | null = null;
let localOperationNumber = 0;
let admissionReleased = false;
let importedRecord: RecoveryRecord | null = null;
let ownedResources: Awaited<ReturnType<typeof createSyntheticOwnedResources>> | null = null;
let consolidation: Awaited<ReturnType<typeof createLocalConsolidation>> | null = null;
let pendingSequence: { readonly sequence: ConsolidationSequence; readonly resolve: () => void; readonly reject: (error: Error) => void } | null = null;
let pendingApproval: { readonly manifest: string; readonly resolve: (manifest: string) => void; readonly reject: (error: Error) => void } | null = null;
let sequenceBusy = false;

async function retainSequenceForUser(sequence: ConsolidationSequence): Promise<void> {
  if (pendingSequence !== null) throw new Error('SEQUENCE_WRITER_BUSY');
  const pending = Promise.withResolvers<void>();
  pendingSequence = Object.freeze({ sequence, resolve: (): void => { pending.resolve(); }, reject: pending.reject });
  renderSequence();
  renderSynthetic();
  try { await pending.promise; }
  finally { pendingSequence = null; renderSequence(); }
}
async function approveConsolidation(manifest: string): Promise<string> {
  const pending = Promise.withResolvers<string>();
  pendingApproval = Object.freeze({ manifest, resolve: pending.resolve, reject: pending.reject });
  element('sequence-manifest').textContent = manifest;
  button('approve-consolidation-manifest').disabled = false;
  try { return await pending.promise; }
  finally { pendingApproval = null; button('approve-consolidation-manifest').disabled = true; }
}
button('approve-consolidation-manifest').addEventListener('click', (): void => { pendingApproval?.resolve(pendingApproval.manifest); });
function renderSequence(): void {
  const snapshot = pendingSequence?.sequence ?? consolidation?.snapshot();
  if (snapshot !== undefined) {
    element('sequence-status').textContent = 'LOCAL SYNTHETIC sequence: ' + snapshot.state.status + '; completed ' + snapshot.state.completed + '; released ' + snapshot.released +
      (pendingSequence === null ? '' : '. Exact sequence file export/readback required before continuing.');
    element('sequence-status').dataset.state = JSON.stringify({ status: snapshot.state.status, completed: snapshot.state.completed, released: snapshot.released, waitingBackup: pendingSequence !== null });
  }
  button('synthetic-next-step').disabled = consolidation === null || sequenceBusy || snapshot?.state.status !== 'ready';
   button('synthetic-reconcile-step').disabled = consolidation === null || sequenceBusy || snapshot === undefined ||
     (snapshot.state.status !== 'unknown' && snapshot.released === snapshot.state.completed);
  button('release-sequence-admission').disabled = consolidation === null || sequenceBusy || snapshot?.state.status === 'unknown' || snapshot?.released === snapshot?.state.completed;
  button('export-sequence').disabled = snapshot === undefined;
  button('import-sequence').disabled = localSynthetic === null;
}
button('synthetic-consolidate').addEventListener('click', (): void => { void prepareConsolidation(); });
async function prepareConsolidation(): Promise<void> {
  if (localSynthetic === null || payoutBusy || sequenceBusy || consolidation !== null || payoutRuntime.state().status !== 'idle') return;
  sequenceBusy = true;
  try {
    const noteCount = element('synthetic-note-count');
    if (!(noteCount instanceof HTMLSelectElement) || (noteCount.value !== '4' && noteCount.value !== '6')) throw new Error('SYNTHETIC_NOTE_COUNT');
    localSynthetic = await createLocalSyntheticContext({ saveSigned: saveSignedForUser, saveIntent: saveSignedForUser,
      applicationReleaseHash: __PPD_APPLICATION_RELEASE_HASH__, noteValues: noteCount.value === '6' ? [100n, 200n, 300n, 400n, 500n, 600n] : [100n, 200n, 300n, 400n] });
    consolidation = await createLocalConsolidation(localSynthetic, { approve: approveConsolidation, record: retainSequenceForUser });
  } catch { element('sequence-status').textContent = 'Consolidation preparation failed closed. No signature or send.'; }
  finally { sequenceBusy = false; renderSequence(); }
}
for (const [id, action] of [['synthetic-next-step', 'next'], ['synthetic-reconcile-step', 'reconcile'], ['release-sequence-admission', 'release']] satisfies readonly (readonly [string, 'next' | 'reconcile' | 'release'])[]) {
  button(id).addEventListener('click', (): void => { void sequenceAction(action); });
}
async function sequenceAction(action: 'next' | 'reconcile' | 'release'): Promise<void> {
  if (consolidation === null || sequenceBusy || payoutBusy) return;
  sequenceBusy = true;
  renderSequence();
  try { await consolidation[action](); }
  catch { element('sequence-status').textContent = 'Sequence action refused or unknown. No repeat signature/send; retain exact backup and reconcile.'; }
  finally { sequenceBusy = false; renderSequence(); renderSynthetic(); }
}
button('export-sequence').addEventListener('click', (): void => { void exportSequence(); });
async function exportSequence(): Promise<void> {
  const snapshot = pendingSequence?.sequence ?? consolidation?.snapshot();
  if (snapshot === undefined) return;
  const password = input('sequence-passphrase').value;
  input('sequence-passphrase').value = '';
  try { downloadEncrypted(await encryptConsolidationSequence(snapshot, password), 'ppd-sequence.json'); }
  catch { element('sequence-status').textContent = 'Sequence export failed. No continuing capability granted.'; }
}
button('import-sequence').addEventListener('click', (): void => { void importSequence(); });
async function importSequence(): Promise<void> {
  const local = localSynthetic;
  const files = input('sequence-file').files;
  if (local === null || files === null || files.length !== 1) return;
  const file = files[0];
  const password = input('sequence-passphrase').value;
  input('sequence-passphrase').value = '';
  input('sequence-file').value = '';
  try {
    if (file.size > 2200000) throw new Error('SEQUENCE_BACKUP_TOO_LARGE');
    const restored = await decryptConsolidationSequence(await file.text(), password, local.scope);
    if (pendingSequence !== null) {
      if (serializeConsolidationSequence(restored) !== serializeConsolidationSequence(pendingSequence.sequence)) throw new Error('SEQUENCE_BACKUP_MISMATCH');
      pendingSequence.resolve();
    } else {
      if (sequenceBusy || payoutBusy || consolidation !== null) throw new Error('SEQUENCE_RESTORE_BLOCKED');
      localSynthetic = await createLocalSyntheticContext({ saveSigned: saveSignedForUser, saveIntent: saveSignedForUser,
        applicationReleaseHash: __PPD_APPLICATION_RELEASE_HASH__, history: restored.history });
      consolidation = await createLocalConsolidation(localSynthetic, { approve: approveConsolidation, record: retainSequenceForUser }, restored);
    }
    renderSequence();
  } catch { element('sequence-status').textContent = 'Sequence file refused. Unknown remains closed; no sign/send or takeover.'; }
}
button('start-owned-resources').addEventListener('click', (): void => { void startResources(); });
async function startResources(): Promise<void> {
  if (ownedResources !== null) return;
  button('start-owned-resources').disabled = true;
  try {
    ownedResources = await createSyntheticOwnedResources();
    element('resource-status').dataset.counts = JSON.stringify(ownedResources.snapshot());
    element('resource-status').dataset.targetUrls = JSON.stringify(ownedResources.targetUrls);
    element('resource-status').textContent = 'Synthetic outer/descendant workers, ports and timers active. SDK routing not started; physical stop requires independent observation.';
  } catch { element('resource-status').textContent = 'Owned synthetic resource setup failed; cleanup requested, no live SDK setup.'; }
}
button('stop-owned-resources').addEventListener('click', (): void => { stopResources(); });
function stopResources(): void {
  cancelSignedWriter();
  pendingSequence?.reject(new Error('SEQUENCE_CANCELLED'));
  pendingApproval?.reject(new Error('SEQUENCE_CANCELLED'));
  payoutRuntime.cancel();
  sdkIsolation?.dispose();
  protectedTransport.terminate();
  localSynthetic?.dispose();
  const snapshot = ownedResources?.dispose();
  if (snapshot !== undefined) element('resource-status').dataset.counts = JSON.stringify(snapshot);
  element('resource-status').textContent = 'Owned cancellation/termination/close/clear/revoke requested. Registry cleanup is not physical SDK quiescence; independent worker target observation is separate.';
}

function renderSynthetic(): void {
  const local = localSynthetic;
  const status = element('synthetic-status');
  if (local === null) return;
  const counts = local.counts();
  status.dataset.counts = JSON.stringify(counts);
  status.textContent = 'LOCAL SYNTHETIC ONLY. Sign count ' + counts.signs + '; send count ' + counts.sends + '; releases ' + counts.releases + '. No RPC, real keys or funds.';
  const state = payoutRuntime.state();
  button('release-admission').disabled = payoutBusy || admissionReleased || state.status !== 'confirmed';
  button('synthetic-next-payment').disabled = payoutBusy || !admissionReleased;
  button('synthetic-full-exit').disabled = payoutBusy || sequenceBusy || (!admissionReleased && consolidation?.snapshot().state.status !== 'complete');
  button('synthetic-consolidate').disabled = payoutBusy || state.status !== 'idle';
}
button('enable-local-synthetic').addEventListener('click', (): void => { void enrollSynthetic(); });
async function enrollSynthetic(): Promise<void> {
  if (localSynthetic !== null || payoutBusy) return;
  button('enable-local-synthetic').disabled = true;
  try {
    localSynthetic = await createLocalSyntheticContext({ saveSigned: saveSignedForUser,
      applicationReleaseHash: __PPD_APPLICATION_RELEASE_HASH__ });
    if (!operationImported) newSyntheticRuntime();
    element('enrollment-status').textContent = 'LOCAL SYNTHETIC wallet and separate gas signing installed in device memory. No real wallet enrolled.';
    recipient.value = localSynthetic.recipientAddress;
    amount.value = localSynthetic.defaultAmount;
    element('synthetic-recipient').textContent = localSynthetic.recipientAddress;
    element('synthetic-amount').textContent = localSynthetic.defaultAmount;
    button('import-sequence').disabled = false;
    render(false);
    renderSynthetic();
  } catch { element('synthetic-status').textContent = 'Synthetic enrollment failed closed. No signing or send enabled.'; }
}
function newSyntheticRuntime(nonce: string = String(localOperationNumber)): void {
  const local = localSynthetic;
  if (local === null) throw new Error('SYNTHETIC_NOT_ENROLLED');
  localOperationNumber++;
  payoutRuntime = new PayoutRuntime(local.createAdapter('local-' + localOperationNumber + '-' + crypto.randomUUID(), nonce));
  admissionReleased = false;
  importedRecord = null;
  invalidateBackup();
}
button('release-admission').addEventListener('click', (): void => { void releaseSyntheticAdmission(); });
async function releaseSyntheticAdmission(): Promise<void> {
  const local = localSynthetic;
  const record = backup?.record() ?? importedRecord;
  if (local === null || record === null || payoutBusy || payoutRuntime.state().status !== 'confirmed' || admissionReleased) return;
  payoutBusy = true;
  try {
    await local.release(record);
    admissionReleased = true;
    deskStatus.textContent = 'Qualified synthetic success released only this terminal operation. Old intent remains barred; a new separate operation is now available.';
  } catch { deskStatus.textContent = 'Admission release refused. Retained attempt stays closed; no takeover or resend.'; }
  finally { payoutBusy = false; renderSynthetic(); }
}
button('synthetic-next-payment').addEventListener('click', (): void => {
  if (!admissionReleased || localSynthetic === null || payoutBusy) return;
  newSyntheticRuntime();
  desk.open('request');
  operation = 'payment';
  render();
  recipient.value = localSynthetic.recipientAddress;
  amount.value = localSynthetic.defaultAmount;
});
const syntheticScenario = element('synthetic-scenario');
if (!(syntheticScenario instanceof HTMLSelectElement)) throw new Error('Missing synthetic scenario');
syntheticScenario.addEventListener('change', (): void => {
  const local = localSynthetic;
  const value = syntheticScenario.value;
  if (local === null) return;
  if (value === 'success' || value === 'lost-response' || value === 'pending' || value === 'reorg' || value === 'wrong-event') local.setFault(value);
  renderSynthetic();
});
button('synthetic-full-exit').addEventListener('click', (): void => { void prepareFullSyntheticExit(); });
async function prepareFullSyntheticExit(): Promise<void> {
  const local = localSynthetic;
  if (local === null || payoutBusy || sequenceBusy) return;
  try {
    let requestedAmount: string;
    let exitBinding: { readonly operationId: string; readonly nonce: string } | null = null;
    if (consolidation !== null) {
      requestedAmount = (await consolidation.fullExitRequest('0x' + '56'.repeat(20))).amount;
      exitBinding = consolidation.fullExitBinding();
    }
    else {
      if (!admissionReleased) return;
      const history = await local.history();
      const balance = history.outputs.reduce((sum, output): bigint => {
        const note = local.wallet.open(output, BigInt((backup?.record() ?? importedRecord)?.publicSignals[6] ?? '0'));
        return note === null || history.spent.has(note.nullifier.toString()) ? sum : sum + note.value;
      }, 0n);
      requestedAmount = `${balance / 10n ** 18n}.${(balance % 10n ** 18n).toString().padStart(18, '0')}`;
    }
    if (exitBinding === null) newSyntheticRuntime();
    else {
      payoutRuntime = new PayoutRuntime(local.createAdapter(exitBinding.operationId, exitBinding.nonce));
      admissionReleased = false;
      importedRecord = null;
      invalidateBackup();
    }
    operation = 'exit';
    desk.open('request');
    recipient.maxLength = 42;
    element('recipient-label').textContent = 'Public exit recipient';
    render();
    recipient.value = '0x' + '56'.repeat(20);
    amount.value = requestedAmount;
  } catch { element('sequence-status').textContent = 'Full exit refused: confirmation, explicit release and canonical previous anchor required.'; }
}

async function saveSignedForUser(record: RecoveryRecord): Promise<BackupReadback> {
  if (pendingSigned !== null) throw new Error('SIGNED_WRITER_BUSY');
  const pending = Promise.withResolvers<BackupReadback>();
  pendingSigned = Object.freeze({ record, resolve: pending.resolve, reject: pending.reject });
  element('signed-backup-status').textContent = record.stage.type === 'intent' ? 'Exact consolidation intent file readback required before signing. Sign count remains unchanged.' : 'Signing completed once. Exact signed-stage export and readback required; send count remains 0.';
  renderSignedWriter();
  renderSynthetic();
  try { return await pending.promise; }
  finally { pendingSigned = null; renderSignedWriter(); }
}
function renderSignedWriter(): void {
  button('export-signed-operation').disabled = pendingSigned === null || signedReadbackBusy;
  button('acknowledge-signed-backup').disabled = pendingSigned === null || signedReadbackBusy;
}
function cancelSignedWriter(): void {
  pendingSigned?.reject(new Error('SIGNED_WRITER_CANCELLED'));
  input('signed-backup-passphrase').value = '';
  input('signed-backup-file').value = '';
  input('signed-backup-confirmation').checked = false;
}
function downloadEncrypted(ciphertext: string, name: string): void {
  const url = URL.createObjectURL(new Blob([ciphertext], { type: 'application/json' }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
  } finally { URL.revokeObjectURL(url); }
}
button('export-signed-operation').addEventListener('click', (): void => { void exportSignedStage(); });
async function exportSignedStage(): Promise<void> {
  const owned = pendingSigned;
  if (owned === null || signedReadbackBusy) return;
  const password = input('signed-backup-passphrase').value;
  input('signed-backup-passphrase').value = '';
  signedReadbackBusy = true;
  renderSignedWriter();
  try {
    const ciphertext = await encryptRecoveryRecord(owned.record, password);
    if (owned !== pendingSigned) return;
    downloadEncrypted(ciphertext, 'ppd-signed-' + owned.record.operation + '.json');
    element('signed-backup-status').textContent = 'Signed-stage download requested. Reopen this exact saved file; no send has occurred.';
  } catch { element('signed-backup-status').textContent = 'Signed export failed. Attempt remains unresolved; send is blocked.'; }
  finally { signedReadbackBusy = false; renderSignedWriter(); }
}
button('acknowledge-signed-backup').addEventListener('click', (): void => { void acknowledgeSignedStage(); });
async function acknowledgeSignedStage(): Promise<void> {
  const owned = pendingSigned;
  const files = input('signed-backup-file').files;
  if (owned === null || signedReadbackBusy || files === null || files.length !== 1 || !input('signed-backup-confirmation').checked) return;
  const file = files[0];
  const password = input('signed-backup-passphrase').value;
  input('signed-backup-passphrase').value = '';
  input('signed-backup-file').value = '';
  input('signed-backup-confirmation').checked = false;
  signedReadbackBusy = true;
  renderSignedWriter();
  try {
    if (file.size > 2200000) throw new Error('SIGNED_BACKUP_TOO_LARGE');
    const ciphertext = await file.text();
    const recovered = await decryptRecoveryRecord(ciphertext, password);
    if (owned !== pendingSigned || JSON.stringify(recovered) !== JSON.stringify(owned.record)) throw new Error('SIGNED_BACKUP_MISMATCH');
    owned.resolve({ ciphertext, passphrase: password, userConfirmedIndependentBackup: true });
    element('signed-backup-status').textContent = 'Exact signed-stage readback accepted. The existing sole-send path may proceed once; physical durability is not proven.';
  } catch { element('signed-backup-status').textContent = 'Signed-stage readback failed. No send permitted; exact file is still required.'; }
  finally { signedReadbackBusy = false; renderSignedWriter(); }
}

function invalidateBackup(): void {
  backup?.invalidate();
  backup = null;
  backupAcknowledged = false;
  element('backup-fingerprint').textContent = 'No retained operation record';
  input('backup-passphrase').value = '';
}

function clearInputs(): void {
  recipient.value = '';
  amount.value = '';
  for (const field of [recipient, amount]) {
    field.removeAttribute('aria-invalid');
    element(field.id + '-error').textContent = '';
  }
}
function render(focus: boolean = true): void {
  const state = desk.state();
  form.hidden = state.view !== 'request';
  const hasRequest = state.view === 'review' || state.view === 'progress' || state.view === 'blocked';
  summary.hidden = !hasRequest;
  element('review-recipient').textContent = hasRequest ? state.request.recipient : '';
  element('review-recipient-label').textContent = operation === 'payment' ? 'Private payment recipient' : 'Public exit recipient';
  element('review-amount').textContent = hasRequest ? state.request.amount : '';
  progress.hidden = state.view !== 'progress' && state.view !== 'blocked';
  checkButton.hidden = state.view !== 'review' && state.view !== 'progress';
  checkButton.disabled = state.view === 'progress';
  editButton.hidden = !hasRequest;
  cancelButton.disabled = !hasRequest && !diagnosticBusy && !workerBusy;
  if (state.view === 'request') {
    title.textContent = 'Request';
    detail.textContent = 'Local format validation only. Do not enter keys, private notes or witnesses.';
    deskStatus.textContent = 'Local request only. No transaction receipt exists.';
  } else if (state.view === 'review') {
    title.textContent = 'Review immutable request';
    detail.textContent = 'This snapshot is not an executable Tacit payment. Edit creates a new request; no fee, private change or balance has been checked.';
    deskStatus.textContent = 'Format checked locally. Runtime prerequisites have not been checked.';
  } else if (state.view === 'progress' || state.view === 'blocked') {
    title.textContent = state.view === 'progress' ? 'Local readiness progress' : 'Runtime blocked';
    element('request-step').textContent = 'Local format validation: complete';
    element('runtime-step').textContent = state.view === 'progress' ? 'Runtime prerequisites: awaiting local inspection' : 'Runtime prerequisites: unavailable';
    detail.textContent = 'No private wallet or qualified chain/pool/history configuration is installed. PPD-UR/1 encrypted import is available, but user storage and runtime qualification are unfinished. See Wallet readiness. No proof or execution is started.';
    deskStatus.textContent = state.view === 'progress' ? 'Local inspection only. Proof, signing and send are not started.' : 'Blocked before proof. Signing remains blocked; no transaction or simulated receipt exists.';
  } else if (state.view === 'cancelled') {
    title.textContent = 'Local work cancelled';
    detail.textContent = 'Request snapshot discarded. Late UI results cannot restore it. Cancellation cannot retract signed bytes or abort an in-flight transport read.';
    deskStatus.textContent = state.cancelFailed ? 'Local state cancelled. Protected cancel API failed; runtime quiescence is not confirmed. No retry was made.' : 'Local state cancelled; protected cancel API invoked. No payout was started, and runtime quiescence is not certified.';
  } else if (state.view === 'recovery') {
    title.textContent = 'Recovery unavailable';
    detail.textContent = 'Recovery requires qualified canonical history and an authorized local note opener. This desk does not accept or display keys, notes, nullifiers or witnesses.';
    deskStatus.textContent = 'Recovery not started. Balance is unknown, not zero. Signing remains blocked; unknown transactions require canonical reconciliation, never automatic resend.';
  } else {
    title.textContent = 'Exit unavailable';
    detail.textContent = 'Protected exit requires qualified history, an authorized private builder and separately accepted execution prerequisites. No withdrawal request, proof or signature is created here.';
    deskStatus.textContent = 'Exit not started. This screen neither executes nor certifies an independent Tacit exit. No withdrawal success or receipt is claimed.';
  }
  renderRuntime();
  if (focus) title.focus();
}
function renderRuntime(): void {
  const state = payoutRuntime.state();
  const committed = state.status === 'unknown' || state.status === 'confirmed' || state.status === 'reverted';
  const review = state.status === 'review';
  if (review || committed) progress.hidden = true;
  const result = element('runtime-result');
  result.hidden = !review && !committed;
  element('runtime-fee').textContent = review ? state.quote.feeWei.toString() : 'Not shown';
  element('runtime-change').textContent = review ? state.quote.changeWei.toString() : 'Not shown';
  element('runtime-hash').textContent = state.status === 'unknown' ? state.hash ?? 'Unknown; resend forbidden' :
    state.status === 'confirmed' || state.status === 'reverted' ? state.receipt.hash : 'Not broadcast';
  element('runtime-receipt').textContent = state.status === 'confirmed' || state.status === 'reverted' ?
    state.status + ' at ' + state.receipt.blockNumber + ' / ' + state.receipt.blockHash + ' / gas fee wei ' + state.receipt.feeWei : 'No canonical receipt';
  button('execute-payout').hidden = !review || state.signing === 'blocked';
   button('execute-payout').disabled = payoutBusy || !backupAcknowledged;
   button('export-operation').disabled = payoutBusy || backupBusy || payoutRuntime.recoveryRecord() === null;
   button('acknowledge-backup').disabled = payoutBusy || backupBusy || backup === null;
  button('reconcile-payout').hidden = !committed;
   button('reconcile-payout').disabled = payoutBusy || importBusy;
  button('recover-balance').hidden = desk.state().view !== 'recovery';
  button('recover-balance').disabled = payoutBusy || committed || review;
  for (const id of ['new-request', 'show-exit', 'show-recovery']) button(id).disabled = payoutBusy || committed;
  if (review || committed || payoutBusy) { checkButton.hidden = true; editButton.hidden = committed || payoutBusy; cancelButton.disabled = false; }
  if (review) {
    title.textContent = 'Review ' + state.operation + ', fee and private change';
    detail.textContent = 'Conservation checked against the adapter quote. Confirm separately to execute once. A quote is not authority qualification or a receipt.';
    deskStatus.textContent = 'Prepared, not sent. Private balance wei: ' + state.quote.balanceWei.toString() +
      (state.signing === 'blocked' ? '. Proof/calldata prepared locally; signing authority remains unavailable.' : '');
  } else if (committed) {
    title.textContent = state.status === 'confirmed' ? 'Canonical receipt confirmed' : state.status === 'reverted' ? 'Transaction reverted' : 'Outcome unknown';
    detail.textContent = 'Only canonical reconciliation is available. Cancellation cannot retract signing or send. Reload is not permission to resend.';
    deskStatus.textContent = state.status === 'confirmed' ? 'Adapter reconciled a canonical successful transaction; separate payment-effect verification remains required.' :
      state.status === 'reverted' ? 'Canonical transaction reverted. This is not payout success.' : 'Unknown outcome. Never resend; reconcile the retained operation.';
  } else if (state.status === 'recovered') {
    title.textContent = 'Read-only recovered balance';
    deskStatus.textContent = 'Recovered private balance wei: ' + state.balanceWei.toString() + '. No payout or signature created.';
  } else if (state.status === 'preparing' || state.status === 'recovering') {
    title.textContent = state.status === 'preparing' ? 'Preparing gated ' + state.operation : 'Read-only recovery in progress';
    detail.textContent = 'Awaiting the qualified private adapter. No confirmation or receipt is available; cancellation fences late results.';
    deskStatus.textContent = 'Work pending. Signing and broadcast require separate confirmation and accepted prerequisites.';
  } else if (state.status === 'blocked' && desk.state().view === 'recovery') {
    title.textContent = 'Recovery prerequisites missing';
    deskStatus.textContent = 'No enrolled private wallet or qualified history configuration. Balance remains unknown, not zero. No RPC, proof, signature or send was started.';
  }
  if (localSynthetic !== null) {
    detail.textContent = 'LOCAL SYNTHETIC ONLY. Real retained wallet crypto and transaction-specific checks; synthetic proof/signature/finality. No live Nym, RPC, real funds or physical durability claim.';
    if (state.status === 'confirmed') deskStatus.textContent = 'Exact synthetic transaction, canonical receipt and private payment/change or public exit effects verified. Explicit terminal admission release remains separate.';
  }
  renderSynthetic();
}
form.addEventListener('submit', (event): void => {
  event.preventDefault();
  const validation = desk.review(recipient.value, amount.value, operation);
  if (!validation.ok) {
    element('recipient-error').textContent = validation.recipientError;
    element('amount-error').textContent = validation.amountError;
    recipient.setAttribute('aria-invalid', String(Boolean(validation.recipientError)));
    amount.setAttribute('aria-invalid', String(Boolean(validation.amountError)));
    deskStatus.textContent = 'Request not accepted. Correct the marked fields; nothing was started.';
    (validation.recipientError ? recipient : amount).focus();
    return;
  }
  clearInputs();
  invalidateBackup();
  render();
});
function open(view: 'request' | 'recovery' | 'exit', requestedOperation: PayoutOperation = view === 'exit' ? 'exit' : 'payment'): void {
  const runtime = payoutRuntime.state();
  if (payoutBusy || workerBusy || importBusy || diagnosticBusy || runtime.status === 'unknown' || runtime.status === 'confirmed' || runtime.status === 'reverted') return;
  payoutRuntime.cancel();
  invalidateBackup();
  operation = requestedOperation;
  recipient.maxLength = operation === 'payment' ? 203 : 42;
  element('recipient-label').textContent = operation === 'payment' ? 'Tacit private recipient' : 'Public exit recipient';
  element('recipient-help').textContent = operation === 'payment' ? 'Tacit bp1 address. Full checksum and curve validation occurs in the private builder; an EVM address is not a private recipient.' : 'Nonzero public EVM address for withdrawal. Exit is public, not a private payment.';
  desk.open(view);
  clearInputs();
  render();
}
button('new-request').addEventListener('click', (): void => { open('request'); });
button('show-recovery').addEventListener('click', (): void => { open('recovery'); });
button('show-exit').addEventListener('click', (): void => {
  open('exit');
  if (desk.state().view !== 'exit') return;
  desk.open('request');
  render();
  title.textContent = 'Request full exit';
  detail.textContent = 'Enter the public withdrawal recipient and full amount after private fee. The qualified adapter must prove zero private change; runtime remains gated.';
});
editButton.addEventListener('click', (): void => {
  const state = desk.state();
  if (state.view !== 'review' && state.view !== 'progress' && state.view !== 'blocked') return;
  const request = state.request;
  const editedOperation = operation;
  open('request', editedOperation);
  recipient.value = request.recipient;
  amount.value = request.amount;
  recipient.focus();
});
checkButton.addEventListener('click', (): void => { void checkPayoutRuntime(); });
async function checkPayoutRuntime(): Promise<void> {
  const state = desk.state();
  if (state.view !== 'review' || importBusy) return;
  const generation = desk.checkRuntime();
  payoutBusy = true;
  render();
  try {
    await payoutRuntime.prepare(state.request, operation);
  } catch {
    desk.blockRuntime(generation);
  } finally { payoutBusy = false; render(false); }
}
button('execute-payout').addEventListener('click', (): void => { void runtimeAction('execute'); });
button('reconcile-payout').addEventListener('click', (): void => { void runtimeAction('reconcile'); });
button('recover-balance').addEventListener('click', (): void => { void runtimeAction('recover'); });
async function runtimeAction(action: 'execute' | 'reconcile' | 'recover'): Promise<void> {
  if (payoutBusy || workerBusy || importBusy || diagnosticBusy) return;
  payoutBusy = true;
  render(false);
  let failed = false;
  try {
    if (action === 'execute') {
      if (!backupAcknowledged) throw new Error('BACKUP_REQUIRED');
      await payoutRuntime.execute();
    }
    else if (action === 'reconcile') await payoutRuntime.reconcile();
    else await payoutRuntime.recover();
  } catch { failed = true; }
  finally {
    payoutBusy = false;
    render(false);
    if (failed && action === 'reconcile' && operationImported) deskStatus.textContent = 'Reconciliation blocked: no qualified deployment/history configuration or live permission installed. No RPC was sent by the default recovery reader. Outcome remains unknown; never resend.';
    else if (failed && payoutRuntime.state().status === 'blocked' && action !== 'recover') deskStatus.textContent = 'No enrolled private wallet or qualified chain/pool/history configuration. No automatic retry; signing remains unavailable.';
  }
}
  cancelButton.addEventListener('click', (): void => {
  diagnosticGeneration++;
  workerGeneration++;
   importGeneration++;
   invalidateBackup();
   cancelSignedWriter();
    sdkIsolation?.dispose();
    protectedTransport.terminate();
  let cancelFailed = false;
  try { payoutRuntime.cancel(); } catch { cancelFailed = true; }
  try { protectedTacit.cancel(); } catch { cancelFailed = true; }
  desk.cancel(cancelFailed);
  clearInputs();
  if (diagnosticBusy) diagnosticStatus.textContent = 'Diagnostic cancelled locally. In-flight reads may finish; late results are discarded. No retry or fallback.';
  if (workerBusy) workerStatus.textContent = 'Local worker check cancelled. No signature or send; late results are discarded.';
  render();
});
button('import-operation').addEventListener('click', (): void => { void importOperation(); });
async function importOperation(): Promise<void> {
  if (importBusy || importCompleted || payoutBusy || workerBusy || diagnosticBusy) return;
  const recordInput = element('operation-record');
  if (!(recordInput instanceof HTMLTextAreaElement)) throw new Error('Missing operation record input');
  const passphrase = input('record-passphrase');
  const status = element('operation-import-status');
  if (!operationImported) {
    try { payoutRuntime.restoreReconciliation(null); } catch { return; }
    operationImported = true;
  }
  const encoded = recordInput.value;
  const secret = passphrase.value;
  recordInput.value = '';
  passphrase.value = '';
  importBusy = true;
  const generation = ++importGeneration;
  button('import-operation').disabled = true;
  status.textContent = 'Decrypting locally. No network request or signature.';
  try {
    const record = await decryptRecoveryRecord(encoded, secret);
    if (generation !== importGeneration) { status.textContent = 'Import cancelled. No network request or signing.'; return; }
    if (record.stage.type === 'intent') {
      importCompleted = true;
      status.textContent = 'Intent recovered, transaction hash unknown. Signing and resend forbidden; independently verified transaction identity is required.';
    } else {
       payoutRuntime.attachReconciliation(localSynthetic === null ? createRecoveredPayout(record, createRecoveryReader(protectedTransport)) : localSynthetic.recover(record));
       importedRecord = record;
      importCompleted = true;
       status.textContent = localSynthetic === null ? 'Operation imported locally. Outcome remains unknown. Reconciliation requires qualified deployment/history and a separately permitted network scope; no request was sent.' : 'Synthetic operation imported for exact reconciliation only. No signing or resend capability; no RPC.';
    }
  } catch {
    status.textContent = 'Record could not be authenticated or restored. No network request, signature or resend. Do not interpret missing/corrupt material as unsent.';
  } finally {
    importBusy = false;
    button('import-operation').disabled = importCompleted;
    render(false);
  }
}
runButton.addEventListener('click', (): void => { void runDiagnostic(); });
if (localIntegrationEnabled()) {
  const localPanel = element('local-integration-panel');
  const localStatus = element('local-integration-status');
  const localRun = button('local-integration-smoke');
  const localRelease = element('local-integration-release');
  let localQualified: Extract<LocalIntegrationState, { readonly qualified: true }> | null = null;
  let localBusy = false;
  let localGeneration = 0;
  localPanel.hidden = false;
  localRelease.textContent = 'Compile-time LOCAL_INTEGRATION build. Default chain97 build stays blocked; this mode is not activatable by URL or storage.';
  localRun.disabled = true;
  localStatus.textContent = 'Qualifying chain1337 pool, release and loopback relay…';
  const qualification = (async (): Promise<Extract<LocalIntegrationState, { readonly qualified: true }> | null> => {
    const state = await createLocalIntegration();
    if (!state.qualified) {
      localStatus.textContent = 'Local integration unqualified: ' + state.reason + '. Controls remain disabled; no signing or send is available.';
      localRun.disabled = true;
      return null;
    }
    localQualified = state;
    localStatus.textContent = 'Qualified: chain1337, pool ' + state.pool + ', bound ' + state.bound + ', release ' + state.release + '.';
    localRun.disabled = false;
    return state;
  })();
  localRun.addEventListener('click', (): void => { void runLocalTransportSmoke(); });
  async function runLocalTransportSmoke(): Promise<void> {
    const integration = localQualified;
    if (integration === null || localBusy) return;
    localBusy = true;
    localRun.disabled = true;
    const generation = ++localGeneration;
    localStatus.textContent = 'Submitting a typed proof-bound smoke payload to the loopback relay (transport diagnostic only; no real note or value).';
    try {
      const id = 'smoke-' + crypto.randomUUID();
      const submitted = await integration.relay.submit(id, buildLocalTransportSmoke(integration.pool));
      if (generation !== localGeneration) return;
      const reconciled = await integration.relay.reconcile(id);
      if (generation !== localGeneration) return;
      localStatus.textContent = 'Typed relay transport exercised: id ' + submitted.id + ', status ' + reconciled.status +
        ', hash ' + (reconciled.hash ?? 'none') + ', digest ' + submitted.digest.slice(0, 16) + '… No raw signed bytes crossed the boundary.' +
        (reconciled.status === 'failed' ? ' The synthetic smoke transaction reverted on-chain, as expected for an invalid proof.' : '');
    } catch (error) {
      if (generation === localGeneration) {
        localStatus.textContent = 'Typed relay transport failed: ' + (error instanceof Error ? error.message : 'RELAY_FAILURE') + '. No raw signed bytes crossed the boundary.';
      }
    } finally {
      localBusy = false;
      if (generation === localGeneration && localQualified !== null) localRun.disabled = false;
    }
  }

  // Full local lifecycle: deposit -> private payment with change -> envelope
  // export -> fresh-context restore -> canonical rescan -> withdrawal -> read-only
  // reconciliation. No signing authority or raw bytes exist in the browser; the
  // typed relay owns private-operation signing and a separate test submitter owns
  // the public deposit.
  const lifecyclePanel = element('local-lifecycle-panel');
  const lifecycleStatus = element('local-lifecycle-status');
  const llAddress = element('ll-address');
  const llReceiveAddress = element('ll-receive-address');
  const llBalance = element('ll-balance');
  const llOp = element('ll-op');
  const envelopeIn = textarea('ll-envelope-in');
  const envelopeOut = textarea('ll-envelope-out');
  let localLifecycleInstance: LocalLifecycle | null = null;
  let llBusy = false;
  let llLast: { readonly hash: string; readonly kind: string; readonly changeWei: string } | null = null;
  const llActionIds = ['ll-enroll', 'll-backup', 'll-restore', 'll-rescan', 'll-deposit', 'll-pay', 'll-withdraw', 'll-reconcile'] as const;
  const llCardFeedbackIds: Readonly<Partial<Record<typeof llActionIds[number], string>>> = {
    'll-deposit': 'll-deposit-feedback',
    'll-pay': 'll-pay-feedback',
    'll-withdraw': 'll-withdraw-feedback',
  };
  let llActiveAction: typeof llActionIds[number] | null = null;
  function llCardWrite(actionId: typeof llActionIds[number] | null, text: string, tone: 'busy' | 'ok' | 'error'): void {
    if (actionId === null) return;
    const fbId = llCardFeedbackIds[actionId];
    if (fbId === undefined) return;
    const node = document.getElementById(fbId);
    if (node === null) return;
    node.textContent = text;
    node.dataset.tone = tone;
  }
  function llWrite(outcome: { readonly phase: string; readonly error?: string; readonly tone?: 'busy' | 'ok' }): void {
    const rendered = outcome.error === undefined ? outcome.phase : outcome.phase + ' — ' + llExplain(outcome.error);
    const tone: 'busy' | 'ok' | 'error' = outcome.error !== undefined ? 'error' : outcome.tone ?? 'ok';
    lifecycleStatus.textContent = rendered;
    lifecycleStatus.dataset.tone = tone;
    lifecycleStatus.dataset.state = JSON.stringify({
      address: localLifecycleInstance?.address() ?? null,
      balance: llBalance.dataset.v ?? null,
      lastHash: llLast?.hash ?? null, lastKind: llLast?.kind ?? null, changeWei: llLast?.changeWei ?? null,
      error: outcome.error ?? null,
    });
    llCardWrite(llActiveAction, rendered, tone);
  }
  function llExplain(code: string): string {
    const known: ReadonlyMap<string, string> = new Map([
      ['LOCAL_ALREADY_ENROLLED', 'The wallet is already open; keep using the identity shown above.'],
      ['LOCAL_IDENTITY_REQUIRED', 'Click "Open wallet" first.'],
      ['PRIVATE_INSUFFICIENT', 'The amount is larger than your private balance.'],
      ['PRIVATE_FULL_EXIT', 'Withdraw must equal your whole private balance (full exit).'],
      ['LOCAL_NO_OPERATION', 'There is no operation to reconcile yet.'],
    ]);
    const friendly = known.get(code);
    return friendly === undefined ? code : friendly + ' (' + code + ')';
  }
  // A proof takes seconds to a minute; without a visible running state a click
  // looks ignored and repeated clicks are silently dropped by the busy guard.
  let llTicker: ReturnType<typeof setInterval> | null = null;
  let llWaitNotice: string | null = null;
  function llBegin(activeId: typeof llActionIds[number], phase: string): void {
    llBusy = true;
    llActiveAction = activeId;
    const started = Date.now();
    for (const id of llActionIds) if (id !== activeId) button(id).setAttribute('aria-disabled', 'true');
    const active = button(activeId);
    active.setAttribute('aria-busy', 'true');
    const label = active.textContent ?? '';
    const render = (): void => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      active.textContent = 'Working… ' + seconds + 's';
      if (llWaitNotice === null) {
        llWrite({ phase: phase + ' ' + seconds + 's elapsed — generating the proof and waiting for the chain can take up to a minute. Other actions stay locked until it finishes.', tone: 'busy' });
      }
    };
    active.dataset.label = label;
    render();
    llTicker = setInterval(render, 1000);
  }
  function llEnd(): void {
    if (llTicker !== null) clearInterval(llTicker);
    llTicker = null;
    llWaitNotice = null;
    for (const id of llActionIds) {
      const control = button(id);
      control.removeAttribute('aria-disabled');
      if (control.dataset.label !== undefined) {
        control.textContent = control.dataset.label;
        delete control.dataset.label;
      }
      control.removeAttribute('aria-busy');
    }
    if (localLifecycleInstance?.address() !== null && localLifecycleInstance?.address() !== undefined) button('ll-enroll').textContent = 'Wallet is open';
    llBusy = false;
  }
  function llShowBalance(balance: bigint): void {
    llBalance.textContent = balance.toString();
    llBalance.dataset.v = balance.toString();
    // Withdrawal is a full exit, so the only accepted amount is the whole balance.
    if (balance > 0n) input('ll-withdraw-amount').value = balance.toString();
  }
  function focusLocalWallet(): void {
    element('ll-balance').focus();
  }
  function llParseWei(field: HTMLInputElement): bigint {
    const parsed = parseLocalWeiAmount(field.value);
    if (!parsed.ok) {
      field.setAttribute('aria-invalid', 'true');
      field.focus();
      throw new Error(parsed.reason);
    }
    field.removeAttribute('aria-invalid');
    return parsed.amount;
  }
  function llParseRecipient(field: HTMLInputElement, operation: 'payment' | 'exit'): string {
    const recipientValue = field.value.trim();
    if (operation === 'exit' && recipientValue.startsWith('bp1')) {
      field.setAttribute('aria-invalid', 'true');
      field.focus();
      throw new Error('Withdraw needs a public 0x… EVM address (42 chars). Private bp1… addresses belong in "Send privately".');
    }
    const validation = validatePayoutRequest(recipientValue, '1', operation);
    if (!validation.ok) {
      field.setAttribute('aria-invalid', 'true');
      field.focus();
      throw new Error(validation.recipientError || 'Enter a valid recipient.');
    }
    field.removeAttribute('aria-invalid');
    return recipientValue;
  }
  // Runs one wallet action with a visible busy state; a click while another action
  // is in flight is refused with an explicit status instead of being silently dropped.
  async function llRun(activeId: typeof llActionIds[number], phase: string, failure: string, fallback: string,
    action: (instance: LocalLifecycle) => Promise<void>): Promise<void> {
    const instance = localLifecycleInstance;
    if (instance === null) { llWrite({ phase: 'No identity enrolled yet.', error: 'LOCAL_IDENTITY_REQUIRED' }); return; }
    if (llBusy) {
      llWaitNotice = 'Wait — another wallet action is still running. Let it finish before starting a new one.';
      llWrite({ phase: llWaitNotice, tone: 'busy' });
      return;
    }
    llBegin(activeId, phase);
    try { await action(instance); }
    catch (error) { llWrite({ phase: failure, error: error instanceof Error ? error.message : fallback }); }
    finally { llEnd(); }
  }
  button('ll-enroll').addEventListener('click', (): void => {
    void llRun('ll-enroll', 'Opening wallet…', 'Enrollment failed', 'LOCAL_ENROLL_FAILURE', async (instance): Promise<void> => {
      if (instance.address() !== null) {
        llWrite({ phase: 'Wallet is already open. Continue with Deposit below.' });
        return;
      }
      const address = await instance.enroll();
      llAddress.textContent = address;
      llReceiveAddress.textContent = address;
      llOp.textContent = 'enrolled';
      focusLocalWallet();
      llWrite({ phase: 'Identity enrolled (device memory only). Export the encrypted envelope before closing this context.' });
    });
  });
  button('ll-backup').addEventListener('click', (): void => {
    void llRun('ll-backup', 'Encrypting identity envelope…', 'Backup failed', 'LOCAL_BACKUP_FAILURE', async (instance): Promise<void> => {
      envelopeOut.value = await instance.backup(input('ll-backup-pass').value);
      input('ll-backup-pass').value = '';
      llWrite({ phase: 'Encrypted identity envelope exported. Copy it; it cannot be recovered from this page.' });
    });
  });
  button('ll-restore').addEventListener('click', (): void => {
    void llRun('ll-restore', 'Restoring identity…', 'Restore failed', 'LOCAL_RESTORE_FAILURE', async (instance): Promise<void> => {
      const passphrase = input('ll-backup-pass').value;
      input('ll-backup-pass').value = '';
      const address = await instance.restore(envelopeIn.value, passphrase);
      envelopeIn.value = '';
      llLast = null;
      llAddress.textContent = address;
      llReceiveAddress.textContent = address;
      llOp.textContent = 'restored';
      focusLocalWallet();
      llWrite({ phase: 'Identity restored from envelope in this fresh context. Rescan to discover balance.' });
    });
  });
  button('ll-rescan').addEventListener('click', (): void => {
    void llRun('ll-rescan', 'Rescanning canonical history…', 'Rescan failed', 'LOCAL_RESCAN_FAILURE', async (instance): Promise<void> => {
      llShowBalance(await instance.balance());
      llWrite({ phase: 'Canonical history rescanned. Balance is above.' });
    });
  });
  button('ll-deposit').addEventListener('click', (): void => {
    void llRun('ll-deposit', 'Depositing…', 'Deposit failed', 'LOCAL_DEPOSIT_FAILURE', async (instance): Promise<void> => {
      const result = await instance.deposit(llParseWei(input('ll-deposit-amount')));
      llLast = { hash: result.hash, kind: 'deposit', changeWei: '0' };
      llShowBalance(result.balance);
      llOp.textContent = 'deposit ' + result.hash;
      llWrite({ phase: 'Deposit submitted by the local test submitter and discovered in canonical history.' });
    });
  });
  button('ll-pay').addEventListener('click', (): void => {
    void llRun('ll-pay', 'Sending privately…', 'Payment failed', 'LOCAL_PAY_FAILURE', async (instance): Promise<void> => {
      const recipientValue = llParseRecipient(input('ll-pay-recipient'), 'payment');
      const result = await instance.pay(recipientValue, llParseWei(input('ll-pay-amount')));
      llLast = { hash: result.hash, kind: 'payment', changeWei: result.changeWei.toString() };
      llShowBalance(result.changeWei);
      llOp.textContent = 'payment ' + result.hash + ' change ' + result.changeWei.toString();
      llWrite({ phase: 'Private payment confirmed on chain; change returned to sender.' });
    });
  });
  button('ll-withdraw').addEventListener('click', (): void => {
    void llRun('ll-withdraw', 'Withdrawing (merging notes first if needed)…', 'Withdraw failed', 'LOCAL_WITHDRAW_FAILURE', async (instance): Promise<void> => {
      const recipientValue = llParseRecipient(input('ll-withdraw-recipient'), 'exit');
      const result = await instance.withdraw(recipientValue, llParseWei(input('ll-withdraw-amount')));
      llLast = { hash: result.hash, kind: 'withdraw', changeWei: '0' };
      llShowBalance(await instance.balance());
      llOp.textContent = 'withdraw ' + result.hash;
      llWrite({ phase: 'Withdrawal confirmed and public exit effect verified in canonical history.' });
    });
  });
  button('ll-reconcile').addEventListener('click', (): void => {
    void llRun('ll-reconcile', 'Reconciling last operation…', 'Reconciliation unavailable', 'LOCAL_RECONCILE_FAILURE', async (instance): Promise<void> => {
      const result = await instance.reconcileLast();
      llWrite({ phase: 'Read-only reconciliation: status ' + result.status + (result.hash === null ? '' : ', hash ' + result.hash) + '. No resend.' });
    });
  });

  // Lifecycle setup runs after the qualification completes; the identity is only
  // created by the explicit Enroll control and never on page load.
  void (async (): Promise<void> => {
    const state = await qualification;
    if (state === null) {
      lifecyclePanel.hidden = false;
      llWrite({ phase: 'Local lifecycle unavailable', error: 'LOCAL_QUALIFICATION_FAILED' });
      return;
    }
    const runtimeConfig = await fetchLocalRuntimeConfig();
    if (runtimeConfig === null) {
      lifecyclePanel.hidden = false;
      llWrite({ phase: 'Local lifecycle unavailable', error: 'LOCAL_RUNTIME_CONFIG_UNAVAILABLE' });
      return;
    }
    localLifecycleInstance = await createLocalLifecycle(runtimeConfig, state.relay);
    lifecyclePanel.hidden = false;
    llWrite({ phase: 'Qualified: chain1337, pool ' + runtimeConfig.pool + ', fromBlock ' + runtimeConfig.fromBlock + '. Enroll an identity to begin.' });
  })();
} else {
  const prodNotice = document.getElementById('prod-build-notice');
  if (prodNotice instanceof HTMLElement) prodNotice.hidden = false;
}
button('check-enrollment').addEventListener('click', (): void => {
  element('enrollment-status').textContent = 'Enrollment blocked locally: no qualified device-only private wallet adapter, separate per-user gas signer, immutable native BSC97 runtime/artifact configuration or accepted signing replacement. No wallet provider was contacted. Do not enter a seed or private key. Balance is unknown.';
});
button('check-sdk-isolation').addEventListener('click', (): void => { void checkSdkIsolation(); });
async function checkSdkIsolation(): Promise<void> {
  if (workerBusy || payoutBusy || importBusy || backupBusy) return;
  const status = element('sdk-status');
  const owned = new SdkIsolation(new Worker(new URL('./sdk-worker.ts', import.meta.url), { type: 'module' }));
  sdkIsolation = owned;
  workerBusy = true;
  button('check-sdk-isolation').disabled = true;
  try {
    const result = await owned.request('authenticate-local', new AbortController().signal, 30000);
    if (result !== 'SDK_MODULE_AUTHENTICATED_NO_SETUP') throw new Error('SDK_RESULT');
    status.textContent = 'SDK module authenticated in owned outer worker; outer worker terminated. No setup, RPC or keys. Physical SDK descendants/ports/traffic teardown NOT VERIFIED.';
  } catch { status.textContent = 'SDK isolation check failed or cancelled. Owned outer worker termination requested; no live setup or retry.'; }
  finally { owned.dispose(); sdkIsolation = null; workerBusy = false; button('check-sdk-isolation').disabled = false; render(false); }
}
button('export-operation').addEventListener('click', (): void => { void exportOperation(); });
button('acknowledge-backup').addEventListener('click', (): void => { void acknowledgeBackup(); });
async function exportOperation(): Promise<void> {
  const record = payoutRuntime.recoveryRecord();
  if (record === null || backupBusy) return;
  backupBusy = true;
  backupAcknowledged = false;
   backup = payoutRuntime.operationBackup();
   if (backup === null) { backupBusy = false; element('backup-status').textContent = 'Export unavailable: retained signing operation and signed-stage writer are not installed.'; render(false); return; }
  const owned = backup;
  const password = input('backup-passphrase').value;
  input('backup-passphrase').value = '';
  let url: string | null = null;
  try {
    const exported = await owned.export(password);
    if (backup !== owned) return;
    element('backup-fingerprint').textContent = exported.fingerprint;
    url = URL.createObjectURL(new Blob([exported.ciphertext], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'ppd-' + exported.operation + '.json';
    link.click();
    element('backup-status').textContent = 'Encrypted download requested, NOT proof of saving. This mode accepts public synthetic fixtures only; keep their temporary files in the approved C Temp scratch, then reopen the exact file. Real recovery material is not authorized here. No signature enabled.';
  } catch { element('backup-status').textContent = 'Export failed. Signing remains blocked; no retry or storage was performed.'; }
  finally { if (url !== null) URL.revokeObjectURL(url); backupBusy = false; render(false); }
}
async function acknowledgeBackup(): Promise<void> {
  const owned = backup;
  const files = input('backup-file').files;
  const confirmed = input('backup-confirmation').checked;
  if (owned === null || backupBusy || files === null || files.length !== 1 || !confirmed) return;
  const file = files[0];
  const password = input('backup-passphrase').value;
  input('backup-passphrase').value = '';
  input('backup-file').value = '';
  input('backup-confirmation').checked = false;
  backupBusy = true;
  try {
    if (file.size > 2200000) throw new Error('BACKUP_TOO_LARGE');
    const fingerprint = await owned.acknowledge({ ciphertext: await file.text(), passphrase: password, userConfirmedIndependentBackup: true });
    if (backup !== owned) return;
    backupAcknowledged = true;
    element('backup-status').textContent = 'Exact record readback verified: ' + fingerprint + '. Independent backup is your assertion, not proven durability. Existing signing/runtime gates remain closed; signed-hash backup is separately required before any send.';
  } catch { backupAcknowledged = false; element('backup-status').textContent = 'Exact saved-record authentication failed. No signature or send; acknowledgement not accepted.'; }
  finally { backupBusy = false; render(false); }
}
workerButton.addEventListener('click', (): void => { void checkLocalWorker(); });
async function checkLocalWorker(): Promise<void> {
  if (workerBusy || importBusy || diagnosticBusy || payoutBusy) return;
  const generation = ++workerGeneration;
  workerBusy = true;
  workerButton.disabled = true;
  runButton.disabled = true;
  workerStatus.textContent = 'Checking the real same-origin proof-worker and pinned local artifacts. No wallet, RPC, proof or signature.';
  render(false);
  try {
    await protectedTacit.authenticate();
    if (generation !== workerGeneration) return;
    workerStatus.textContent = 'Local proof-worker authenticated. Its owned worker was closed by the authentication lifecycle. No payment proof, Nym connection, RPC, signature or send. Wallet and recovery prerequisites remain missing.';
  } catch {
    if (generation === workerGeneration) workerStatus.textContent = 'Local proof-worker check failed. No network fallback, signature or send. Worker readiness is not established.';
  } finally {
    workerBusy = false;
    workerButton.disabled = false;
    if (!diagnosticBusy) runButton.disabled = false;
    render(false);
  }
}
async function runDiagnostic(): Promise<void> {
  diagnosticStatus.textContent = 'Live read blocked before Nym setup or RPC. Exact endpoints, enrollment and network scope require separate permission. Local preview is not permission.';
}
render(false);
window.addEventListener('pagehide', (): void => {
  stopResources();
});
