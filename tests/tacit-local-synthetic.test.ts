import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createLocalSyntheticContext, LOCAL_SYNTHETIC_POLICY } from '../src/protected/local-synthetic.ts';
import type { LocalSyntheticContext, LocalSyntheticFault } from '../src/protected/local-synthetic.ts';
import { encodeSyntheticTransaction, inspectSyntheticTransaction } from '../src/protected/local-synthetic-signing.ts';
import { PayoutRuntime } from '../src/protected/payout-runtime.ts';
import { encryptRecoveryRecord, parseRecoveryRecord } from '../src/tacit/user-recovery.ts';
import type { RecoveryRecord } from '../src/tacit/user-recovery.ts';
import type { BackupReadback } from '../src/tacit/operation-backup.ts';
import type { SigningAdmissionEnvironment, SigningLocks } from '../src/tacit/signing-admission.ts';

const password = 'synthetic-test-passphrase';
function environment(): SigningAdmissionEnvironment {
  const markers = new Map<string, string>(); let busy = false;
  const locks: SigningLocks = { async request(name, _options, callback) {
    if (busy) return await callback(null);
    busy = true; try { return await callback({ name, mode: 'exclusive' }); } finally { busy = false; }
  } };
  return { locks, storage: { getItem: (key): string | null => markers.get(key) ?? null,
    setItem: (key, value): void => { markers.set(key, value); } } };
}
async function readback(record: RecoveryRecord): Promise<BackupReadback> {
  return { ciphertext: await encryptRecoveryRecord(record, password), passphrase: password, userConfirmedIndependentBackup: true };
}
async function prepare(context: LocalSyntheticContext, operation = 'payment-0'): Promise<PayoutRuntime> {
  const runtime = new PayoutRuntime(context.createAdapter(operation));
  await runtime.prepare({ recipient: context.recipientAddress, amount: context.defaultAmount, amountWei: 700n }, 'payment');
  const backup = runtime.operationBackup(); if (backup === null) throw new Error('TEST_BACKUP');
  await backup.acknowledge(await readback(backup.record())); return runtime;
}

test('synthetic reversible bytes independently SHA256 inspect without retained transaction map', (): void => {
  const tx = { chainId: '97', sender: '0x' + 'aa'.repeat(20), to: '0x' + '12'.repeat(20), nonce: '0', value: '0',
    gasLimit: '100', pricing: { type: 'legacy', gasPrice: '2' }, data: '0xabca2b04' } satisfies import('../src/tacit/signer.ts').SignableTransaction;
  const raw = encodeSyntheticTransaction(tx);
  const inspected = inspectSyntheticTransaction(raw);
  assert.deepEqual(inspected.transaction, tx);
  assert.equal(inspected.hash, '0x' + createHash('sha256').update(Buffer.from(raw.slice(2), 'hex')).digest('hex'));
  assert.throws(() => inspectSyntheticTransaction('0x1234'));
  assert.equal(LOCAL_SYNTHETIC_POLICY.proof, 'zero-worker-wire-NOT-VALID-GROTH16');
});

test('actual ProductionPayoutPreparation wallet path orders intent sign inspect signed readback sole-send release', async (): Promise<void> => {
  let context: LocalSyntheticContext; let signed: RecoveryRecord | null = null;
  context = await createLocalSyntheticContext({ environment: environment(), async saveSigned(record): Promise<BackupReadback> {
    const counts = context.counts(); const prior = record.operation === 'full-exit' ? 1 : 0;
    assert.equal(counts.signs, prior + 1); assert.equal(counts.inspections, prior + 1); assert.equal(counts.sends, prior);
    assert.equal(record.stage.type, 'signed'); signed = record; return await readback(record);
  } });
  assert.match(context.recipientAddress, /^bp1/);
  const runtime = await prepare(context); assert.equal(context.counts().signs, 0);
  await runtime.execute(); assert.equal(runtime.state().status, 'unknown'); assert.equal(context.counts().sends, 1);
  await runtime.reconcile(); assert.equal(runtime.state().status, 'confirmed');
  await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/);
  assert.equal(context.counts().releases, 0);
  if (signed === null) throw new Error('TEST_SIGNED');
  await context.release(signed); assert.equal(context.counts().releases, 1);
  await assert.rejects(context.release(signed), /RELEASE_BINDING/);
  const source = await context.history(); const asset = BigInt(parseRecoveryRecord(signed).publicSignals[6]);
  const change = source.outputs.at(-1); if (change === undefined) throw new Error('TEST_CHANGE');
  assert.equal(context.wallet.open(change, asset)?.value, 400n);
  const next = new PayoutRuntime(context.createAdapter('full-exit', '1'));
  await next.prepare({ recipient: context.senderAddress, amount: '0.0000000000000004', amountWei: 400n }, 'exit');
  const backup = next.operationBackup(); if (backup === null) throw new Error('TEST_BACKUP');
  await backup.acknowledge(await readback(backup.record()));
  await next.execute(); await next.reconcile(); assert.equal(next.state().status, 'confirmed');
  const exitRecord = backup.record(); await context.release(exitRecord);
  const cold = await createLocalSyntheticContext({ environment: environment(), saveSigned: readback });
  assert.equal((await cold.recover(exitRecord).reconcile()).status, 'confirmed');
  assert.equal(cold.counts().sends, 0); cold.dispose(); context.dispose();
});

test('cold exact-record recovery reconstructs hash transaction events effects without adapter memory or resend', async (): Promise<void> => {
  let signed: RecoveryRecord | null = null; const shared = environment();
  const first = await createLocalSyntheticContext({ environment: shared, async saveSigned(record): Promise<BackupReadback> { signed = record; return await readback(record); } });
  const runtime = await prepare(first); await runtime.execute(); first.dispose();
  if (signed === null) throw new Error('TEST_SIGNED');
  const record = parseRecoveryRecord(JSON.stringify(signed));
  const fresh = await createLocalSyntheticContext({ environment: shared, saveSigned: readback });
  const recovered = new PayoutRuntime(); recovered.restoreReconciliation(fresh.recover(record));
  await recovered.reconcile(); assert.equal(recovered.state().status, 'confirmed');
  assert.equal(fresh.counts().signs, 0); assert.equal(fresh.counts().sends, 0);
  await assert.rejects(recovered.execute(), /EXECUTION_BLOCKED/);
  const wrong = parseRecoveryRecord({ ...record, stage: { type: 'signed', hash: '0x' + 'ff'.repeat(32), reservationWei: '200' } });
  await assert.rejects(fresh.recover(wrong).reconcile(), /RECORD_HASH_MISMATCH/);
  await fresh.release(record); assert.equal(fresh.counts().releases, 1); fresh.dispose();
});

for (const fault of ['lost-response', 'pending', 'wrong-hash', 'wrong-event', 'reorg'] satisfies LocalSyntheticFault[]) {
  test(`synthetic ${fault} never resends and non-success never releases`, async (): Promise<void> => {
    let signed: RecoveryRecord | null = null;
    const context = await createLocalSyntheticContext({ environment: environment(), async saveSigned(record): Promise<BackupReadback> { signed = record; return await readback(record); } });
    const runtime = await prepare(context); context.setFault(fault);
    if (fault === 'lost-response' || fault === 'wrong-hash') await assert.rejects(runtime.execute()); else await runtime.execute();
    await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/); assert.equal(context.counts().sends, 1);
    if (fault === 'reorg' || fault === 'wrong-event') await assert.rejects(runtime.reconcile()); else await runtime.reconcile();
    if (fault === 'pending') assert.equal(runtime.state().status, 'unknown');
    if (signed === null) throw new Error('TEST_SIGNED');
    if (fault === 'pending' || fault === 'wrong-event' || fault === 'reorg') await assert.rejects(context.release(signed));
    assert.equal(context.counts().sends, 1); context.dispose();
  });
}

test('wrong signed file and cancellation fail before sole-send and do not create release permission', async (): Promise<void> => {
  for (const cancel of [false, true]) {
    let context: LocalSyntheticContext;
    context = await createLocalSyntheticContext({ environment: environment(), async saveSigned(record): Promise<BackupReadback> {
      if (cancel) context.setFault('cancel');
      return await readback(parseRecoveryRecord({ ...record, stage: { type: 'signed', hash: '0x' + 'ee'.repeat(32), reservationWei: '200' } }));
    } });
    const runtime = await prepare(context); await assert.rejects(runtime.execute());
    assert.equal(context.counts().signs, 1); assert.equal(context.counts().sends, 0);
    await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/); assert.equal(context.counts().releases, 0); context.dispose();
  }
});

test('generic consolidation execution shares admission backup sign and awaited retain before sole send', async (): Promise<void> => {
  let context: LocalSyntheticContext; const order: string[] = [];
  context = await createLocalSyntheticContext({ environment: environment(), noteValues: [600n, 500n, 400n],
    async saveIntent(record): Promise<BackupReadback> { order.push('intent'); assert.equal(context.counts().signs, 0); return await readback(record); },
    async saveSigned(record): Promise<BackupReadback> { order.push('signed'); assert.equal(context.counts().sends, 0); return await readback(record); } });
  const history = await context.history();
  const build = context.wallet.build(history, { recipient: context.walletAddress, amount: '0.0000000000000011', amountWei: 1100n }, 'payment', context.scope.pool, 0n);
  const record = await context.execute(build, 'consolidation-1', '0', async (signed): Promise<void> => {
    order.push('retained'); assert.equal(signed.stage.type, 'signed'); assert.equal(context.counts().sends, 0);
  });
  assert.deepEqual(order, ['intent', 'signed', 'retained']); assert.equal(context.counts().sends, 1);
  assert.equal((await context.recover(record).reconcile()).status, 'confirmed');
  await context.release(record);
  assert.equal(context.counts().releases, 1); context.dispose();
});

test('durable admission generation rejects nonce reuse after reload before signing', async (): Promise<void> => {
  const shared = environment(); let signed: RecoveryRecord | null = null;
  const first = await createLocalSyntheticContext({ environment: shared, async saveSigned(record): Promise<BackupReadback> { signed = record; return await readback(record); } });
  const runtime = await prepare(first); await runtime.execute(); await runtime.reconcile();
  if (signed === null) throw new Error('TEST_SIGNED'); await first.release(signed); first.dispose();
  const fresh = await createLocalSyntheticContext({ environment: shared, saveSigned: readback });
  const reused = await prepare(fresh, 'other-operation');
  await assert.rejects(reused.execute()); assert.equal(fresh.counts().signs, 0); assert.equal(fresh.counts().sends, 0);
  assert.throws(() => fresh.createAdapter('outside-pass', '64'), /CAP_OR_DUPLICATE/); fresh.dispose();
});

test('synthetic new policy caps route attempts at five and pass nonce at64 without reset', async (): Promise<void> => {
  const context = await createLocalSyntheticContext({ environment: environment(), saveSigned: readback });
  assert.equal(LOCAL_SYNTHETIC_POLICY.label, 'LOCAL_SYNTHETIC_ROUTE/2');
  assert.equal(LOCAL_SYNTHETIC_POLICY.maxTotalGas, '1000'); assert.equal(LOCAL_SYNTHETIC_POLICY.maxTransactions, 5);
  for (let index = 0; index < 5; index++) context.createAdapter(`bounded-${index}`, String(index));
  assert.throws(() => context.createAdapter('sixth', '5'), /CAP_OR_DUPLICATE/);
  assert.throws(() => context.createAdapter('outside-pass', '64'), /CAP_OR_DUPLICATE/);
  assert.equal(context.counts().signs, 0); assert.equal(context.counts().sends, 0); context.dispose();
});
