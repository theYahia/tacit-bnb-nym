import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalSyntheticContext } from '../src/protected/local-synthetic.ts';
import { createLocalConsolidation, encryptConsolidationSequence, decryptConsolidationSequence,
  serializeConsolidationSequence, parseConsolidationSequence } from '../src/protected/local-consolidation.ts';
import type { ConsolidationSequence } from '../src/protected/local-consolidation.ts';
import { encryptRecoveryRecord, decryptRecoveryRecord } from '../src/tacit/user-recovery.ts';
import type { RecoveryRecord } from '../src/tacit/user-recovery.ts';
import type { BackupReadback } from '../src/tacit/operation-backup.ts';
import type { SigningAdmissionEnvironment } from '../src/tacit/signing-admission.ts';
import { PayoutRuntime } from '../src/protected/payout-runtime.ts';

const PASSWORD = 'synthetic-file-readback-only';
function environment(): SigningAdmissionEnvironment {
  const storage = new Map<string, string>(); const held = new Set<string>();
  return { storage: { getItem: (key): string | null => storage.get(key) ?? null, setItem: (key, value): void => { storage.set(key, value); } },
    locks: { async request(name, _options, callback) {
      if (held.has(name)) return await callback(null);
      held.add(name); try { return await callback({ name, mode: 'exclusive' }); } finally { held.delete(name); }
    } } };
}
async function readback(record: RecoveryRecord): Promise<BackupReadback> {
  return { ciphertext: await encryptRecoveryRecord(record, PASSWORD), passphrase: PASSWORD, userConfirmedIndependentBackup: true };
}
function hooks(records: ConsolidationSequence[]): { approve(manifest: string): Promise<string>; record(sequence: ConsolidationSequence): Promise<void> } {
  return { async approve(manifest): Promise<string> { return manifest; },
    async record(sequence): Promise<void> {
      const encrypted = await encryptConsolidationSequence(sequence, PASSWORD);
      const restored = await decryptConsolidationSequence(encrypted, PASSWORD, sequence.scope);
      assert.equal(serializeConsolidationSequence(restored), serializeConsolidationSequence(sequence)); records.push(restored);
    } };
}

test('concrete common signer consolidates four notes, explicit releases and full exit request', async () => {
  const context = await createLocalSyntheticContext({ environment: environment(), noteValues: [40n, 30n, 20n, 10n], saveSigned: readback });
  const records: ConsolidationSequence[] = [];
  const sequence = await createLocalConsolidation(context, hooks(records));
  const first = await sequence.next(); assert.equal(first.state.status, 'unknown'); assert.equal(context.counts().sends, 1);
  assert.equal(records.at(-1)?.state.status, 'unknown');
  const confirmed = await sequence.reconcile(); assert.equal(confirmed.state.status, 'ready'); assert.equal(confirmed.checkpoints.length, 1);
  await assert.rejects(sequence.next(), /EXPLICIT_RELEASE_REQUIRED/);
  await sequence.release(); await sequence.next(); await sequence.reconcile(); await sequence.release();
  const complete = sequence.snapshot(); assert.equal(complete.state.status, 'complete'); assert.equal(complete.state.reservedWei, 400n);
  assert.equal(complete.checkpoints.length, 2); assert.equal(complete.released, 2);
  const exit = await sequence.fullExitRequest(context.senderAddress); assert.equal(exit.amountWei, 100n);
  assert.equal(context.counts().signs, 2); assert.equal(context.counts().sends, 2); assert.equal(context.counts().releases, 2);
  context.dispose();
});

test('encrypted unknown sequence cold reload reconstructs fresh wallet/adapter and reconciles without sign/resend', async () => {
  const env = environment();
  const old = await createLocalSyntheticContext({ environment: env, noteValues: [40n, 30n, 20n, 10n], saveSigned: readback });
  const controller = await createLocalConsolidation(old, hooks([])); await controller.next();
  const encrypted = await encryptConsolidationSequence(controller.snapshot(), PASSWORD); old.dispose();
  const record = await decryptConsolidationSequence(encrypted, PASSWORD, old.scope);
  const fresh = await createLocalSyntheticContext({ environment: env, history: record.history, saveSigned: readback });
  const restored = await createLocalConsolidation(fresh, hooks([]), record);
  await assert.rejects(restored.next(), /BLOCKED/);
  assert.equal((await restored.reconcile()).state.status, 'ready');
  assert.equal(fresh.counts().signs, 0); assert.equal(fresh.counts().sends, 0);
  await restored.release(); await restored.next(); await restored.reconcile();
  assert.equal(restored.snapshot().state.status, 'complete'); assert.equal(fresh.counts().sends, 1);
  fresh.dispose();
});

test('pending and reorg cold reload remain blocked with no sign, resend or release', async () => {
  for (const fault of ['pending', 'reorg']) {
    const env = environment();
    const old = await createLocalSyntheticContext({ environment: env, noteValues: [40n, 30n, 20n], saveSigned: readback });
    const sequence = await createLocalConsolidation(old, hooks([])); await sequence.next();
    const snapshot = sequence.snapshot(); old.dispose();
    const fresh = await createLocalSyntheticContext({ environment: env, history: snapshot.history, saveSigned: readback });
    fresh.setFault(fault === 'pending' ? 'pending' : 'reorg');
    const restored = await createLocalConsolidation(fresh, hooks([]), snapshot);
    if (fault === 'pending') assert.equal((await restored.reconcile()).state.status, 'unknown');
    else await assert.rejects(restored.reconcile(), /REORG/);
    await assert.rejects(restored.next(), /BLOCKED/); await assert.rejects(restored.release(), /RELEASE_BLOCKED/);
    assert.equal(fresh.counts().signs, 0); assert.equal(fresh.counts().sends, 0); assert.equal(fresh.counts().releases, 0); fresh.dispose();
  }
});

test('canonical prior anchor recheck blocks another sign even after explicit release', async () => {
  const context = await createLocalSyntheticContext({ environment: environment(), noteValues: [40n, 30n, 20n, 10n], saveSigned: readback });
  const sequence = await createLocalConsolidation(context, hooks([])); await sequence.next(); await sequence.reconcile(); await sequence.release();
  context.setFault('reorg'); await assert.rejects(sequence.next(), /REORG/);
  assert.equal(context.counts().signs, 1); assert.equal(context.counts().sends, 1); context.dispose();
});

test('separate sequence envelope rejects wrong scope, caps, password, truncation and PPD-UR interchange', async () => {
  const context = await createLocalSyntheticContext({ environment: environment(), noteValues: [40n, 30n, 20n], saveSigned: readback });
  const sequence = await createLocalConsolidation(context, hooks([])); await sequence.next();
  const snapshot = sequence.snapshot(); const encrypted = await encryptConsolidationSequence(snapshot, PASSWORD);
  await assert.rejects(decryptConsolidationSequence(encrypted, 'wrong-password-value', context.scope), /DECRYPTION_FAILED/);
  await assert.rejects(decryptRecoveryRecord(encrypted, PASSWORD), /INVALID_RECOVERY/);
  assert.throws(() => parseConsolidationSequence(serializeConsolidationSequence(snapshot), { ...context.scope, executionPolicyHash: '0x' + '33'.repeat(32) }), /INVALID/);
  assert.throws(() => parseConsolidationSequence({ ...snapshot, limits: { ...snapshot.limits, maxNotes: 2 } }, context.scope), /INVALID/);
  assert.throws(() => parseConsolidationSequence({ ...snapshot, checkpoints: [undefined] }, context.scope), /INVALID/);
  await assert.rejects(decryptConsolidationSequence(encrypted.slice(0, -12), PASSWORD, context.scope)); context.dispose();
});

test('six-note sequence respects four steps and full 800 MODEL gas reservation without silently widening exit authority', async () => {
  const context = await createLocalSyntheticContext({ environment: environment(), noteValues: [60n, 50n, 40n, 30n, 20n, 10n], saveSigned: readback });
  const sequence = await createLocalConsolidation(context, {
    async approve(manifest): Promise<string> { return manifest; }, async record(snapshot): Promise<void> { serializeConsolidationSequence(snapshot); },
  });
  for (let index = 0; index < 4; index++) { await sequence.next(); await sequence.reconcile(); await sequence.release(); }
  assert.equal(sequence.snapshot().state.status, 'complete'); assert.equal(sequence.snapshot().state.reservedWei, 800n);
  assert.equal(sequence.snapshot().checkpoints.length, 4); assert.equal(context.counts().sends, 4);
  assert.equal((await sequence.fullExitRequest(context.senderAddress)).amountWei, 210n);
  // Request capability is not authorization for a fifth signed operation under the common cap.
  context.dispose();
});

test('failed user sequence readback before common send retains unknown and never signs/resends old attempt', async () => {
  const context = await createLocalSyntheticContext({ environment: environment(), noteValues: [40n, 30n, 20n], saveSigned: readback });
  const sequence = await createLocalConsolidation(context, { async approve(manifest): Promise<string> { return manifest; },
    async record(snapshot): Promise<void> { if (snapshot.state.status === 'unknown' && snapshot.state.recovery !== undefined) throw new Error('USER_SEQUENCE_READBACK_FAILED'); },
  });
  await assert.rejects(sequence.next(), /USER_SEQUENCE_READBACK_FAILED/);
  assert.equal(sequence.snapshot().state.status, 'unknown'); assert.equal(context.counts().signs, 1); assert.equal(context.counts().sends, 0);
  await assert.rejects(sequence.next(), /BLOCKED/); context.dispose();
});

test('post-release lost file acknowledgement recovers without another sign send or admission release', async () => {
  const env = environment();
  const context = await createLocalSyntheticContext({ environment: env, noteValues: [40n, 30n, 20n], saveSigned: readback });
  let failReleaseFile = true;
  const sequence = await createLocalConsolidation(context, { async approve(manifest): Promise<string> { return manifest; },
    async record(snapshot): Promise<void> { if (failReleaseFile && snapshot.released === 1) throw new Error('LOST_RELEASE_FILE_ACK'); } });
  await sequence.next(); await sequence.reconcile();
  await assert.rejects(sequence.release(), /LOST_RELEASE_FILE_ACK/);
  const before = context.counts(); assert.equal(before.releases, 1); assert.equal(sequence.snapshot().released, 0);
  failReleaseFile = false;
  await sequence.reconcile();
  assert.equal(sequence.snapshot().released, 1); assert.deepEqual(context.counts(), { ...before,
    receiptReads: context.counts().receiptReads, historyReads: context.counts().historyReads });
  context.dispose();
});

test('six notes complete four merges and a fifth full exit through the common signer', async () => {
  const context = await createLocalSyntheticContext({ environment: environment(), noteValues: [60n, 50n, 40n, 30n, 20n, 10n], saveSigned: readback });
  const sequence = await createLocalConsolidation(context, { async approve(manifest): Promise<string> { return manifest; },
    async record(snapshot): Promise<void> { serializeConsolidationSequence(snapshot); } });
  for (let index = 0; index < 4; index++) { await sequence.next(); await sequence.reconcile(); await sequence.release(); }
  const exitBinding = sequence.fullExitBinding();
  const runtime = new PayoutRuntime(context.createAdapter(exitBinding.operationId, exitBinding.nonce));
  await runtime.prepare(await sequence.fullExitRequest(context.senderAddress), 'exit');
  const backup = runtime.operationBackup(); assert.ok(backup); await backup.acknowledge(await readback(backup.record()));
  await runtime.execute(); await runtime.reconcile(); await context.release(backup.record());
  assert.equal(runtime.state().status, 'confirmed'); assert.equal(context.counts().signs, 5); assert.equal(context.counts().sends, 5);
  context.dispose();
});

test('cold post-release ACK recovery retains sequence identity and all admission markers', async () => {
  const env = environment(); const old = await createLocalSyntheticContext({ environment: env, noteValues: [40n, 30n, 20n], saveSigned: readback });
  let failFile = true;
  const sequence = await createLocalConsolidation(old, { async approve(manifest): Promise<string> { return manifest; },
    async record(snapshot): Promise<void> { if (failFile && snapshot.released === 1) throw new Error('LOST_ACK'); } });
  await sequence.next(); await sequence.reconcile(); const preceding = sequence.snapshot();
  await assert.rejects(sequence.release(), /LOST_ACK/); old.dispose(); failFile = false;
  const fresh = await createLocalSyntheticContext({ environment: env, history: preceding.history, saveSigned: readback });
  const restored = await createLocalConsolidation(fresh, { async approve(manifest): Promise<string> { return manifest; },
    async record(snapshot): Promise<void> { serializeConsolidationSequence(snapshot); } }, preceding);
  assert.equal((await restored.reconcile()).released, 1);
  assert.equal(restored.snapshot().sequenceId, preceding.sequenceId);
  assert.equal(fresh.counts().signs, 0); assert.equal(fresh.counts().sends, 0); assert.equal(fresh.counts().releases, 0);
  fresh.dispose();
});

test('new sequences allocate distinct stable IDs and global nonce without reviving old terminal attempts', async () => {
  const context = await createLocalSyntheticContext({ environment: environment(), noteValues: [40n, 30n, 20n], saveSigned: readback });
  const recorder = { async approve(manifest: string): Promise<string> { return manifest; },
    async record(snapshot: ConsolidationSequence): Promise<void> { serializeConsolidationSequence(snapshot); } };
  const first = await createLocalConsolidation(context, recorder); await first.next(); await first.reconcile(); await first.release();
  const second = await createLocalConsolidation(context, recorder); await second.next();
  assert.notEqual(first.snapshot().sequenceId, second.snapshot().sequenceId); assert.equal(second.snapshot().startNonce, '1');
  const exitBinding = second.fullExitBinding(); assert.equal(exitBinding.nonce, '1');
  const runtime = new PayoutRuntime(context.createAdapter(exitBinding.operationId, exitBinding.nonce));
  await runtime.prepare(await second.fullExitRequest(context.senderAddress), 'exit');
  const backup = runtime.operationBackup(); assert.ok(backup); await backup.acknowledge(await readback(backup.record()));
  await runtime.execute(); await runtime.reconcile(); await context.release(backup.record());
  assert.equal(context.counts().signs, 2); assert.equal(context.counts().sends, 2); context.dispose();
});

test('legacy PPD-CS envelope preserves identity and 800 cap without silently permitting six-note exit route', async () => {
  const context = await createLocalSyntheticContext({ environment: environment(), noteValues: [60n, 50n, 40n, 30n, 20n, 10n], saveSigned: readback });
  const hooks = { async approve(manifest: string): Promise<string> { return manifest; },
    async record(snapshot: ConsolidationSequence): Promise<void> { serializeConsolidationSequence(snapshot); } };
  const sequence = await createLocalConsolidation(context, hooks);
  const { sequenceId: _id, startNonce: _nonce, ...snapshot } = sequence.snapshot();
  const legacy = parseConsolidationSequence({ ...snapshot, limits: { ...snapshot.limits, maxTotalGasWei: 800n } }, context.scope);
  assert.equal(Object.hasOwn(legacy, 'sequenceId'), false); assert.equal(legacy.limits.maxTotalGasWei, 800n);
  const restored = await createLocalConsolidation(context, hooks, legacy);
  await assert.rejects(restored.next(), /ROUTE_BUDGET/); assert.equal(context.counts().signs, 0); assert.equal(context.counts().sends, 0);
  assert.throws(() => parseConsolidationSequence({ ...snapshot, sequenceId: sequence.snapshot().sequenceId }, context.scope), /INVALID/);
  context.dispose();
});
