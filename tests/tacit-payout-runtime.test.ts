import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PayoutRuntime } from '../src/protected/payout-runtime.ts';
import type { PreparedPayout, PayoutQuote } from '../src/protected/payout-runtime.ts';
import type { BroadcastState } from '../src/tacit/broadcast.ts';

const request = Object.freeze({ recipient: 'bp1' + 'q'.repeat(156), amount: '1', amountWei: 10n ** 18n });
const exitRequest = Object.freeze({ ...request, recipient: '0x' + '12'.repeat(20) });
const hash = '0x' + '34'.repeat(32);
const unknown: BroadcastState = { status: 'unknown', hash, reservationWei: '10' };
const confirmed: BroadcastState = { status: 'confirmed', hash, reservationWei: '10',
  blockHash: '0x' + '56'.repeat(32), blockNumber: '0x1', feeWei: '5' };
function fixture(quote: PayoutQuote = { balanceWei: request.amountWei + 12n, feeWei: 2n, changeWei: 10n }): {
  readonly runtime: PayoutRuntime; readonly prepared: PreparedPayout; readonly sends: () => number;
  readonly setResult: (result: BroadcastState) => void;
} {
  let state: BroadcastState = { status: 'idle' };
  let result = confirmed;
  let sends = 0;
  const prepared: PreparedPayout = {
    quote,
    async broadcast(): Promise<BroadcastState> { sends++; state = unknown; return state; },
    snapshot(): BroadcastState { return state; },
    async reconcile(): Promise<BroadcastState> { state = result; return state; },
  };
  const runtime = new PayoutRuntime({
    async prepare(): Promise<PreparedPayout> { return prepared; },
    async recover(): Promise<bigint> { return 123n; }, cancel(): void {},
  });
  return { runtime, prepared, sends: (): number => sends, setResult: (value): void => { result = value; } };
}
test('default actual runtime blocks preparation and recovery before work', async (): Promise<void> => {
  const runtime = new PayoutRuntime();
  await assert.rejects(runtime.prepare(request, 'payment'), /AUTHORITY_UNAVAILABLE/);
  await assert.rejects(runtime.recover(), /AUTHORITY_UNAVAILABLE/);
  await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/);
  assert.equal(runtime.state().status, 'blocked');
});
test('production preparation without authority cannot execute or enter unknown', async (): Promise<void> => {
  const f = fixture();
  const runtime = new PayoutRuntime({ async prepare(): Promise<PreparedPayout> { return { ...f.prepared, executable: false }; },
    async recover(): Promise<bigint> { return 1n; }, cancel(): void {} });
  await runtime.prepare(request, 'payment');
  await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/);
  const state = runtime.state();
  assert.equal(state.status === 'review' && state.signing, 'blocked');
  assert.equal(f.sends(), 0);
});
test('payment requires immutable conserved quote and explicit execution then reconciliation', async (): Promise<void> => {
  const f = fixture();
  await f.runtime.prepare(request, 'payment');
  assert.equal(f.sends(), 0);
  const review = f.runtime.state();
  assert.equal(review.status, 'review');
  if (review.status !== 'review') return;
  assert.equal(Object.isFrozen(review.quote), true);
  assert.equal(review.quote.changeWei, 10n);
  await assert.rejects(f.runtime.prepare(request, 'payment'), /REVIEW_PENDING/);
  await f.runtime.execute();
  assert.deepEqual(f.runtime.state(), { status: 'unknown', hash });
  await assert.rejects(f.runtime.execute(), /EXECUTION_BLOCKED/);
  await assert.rejects(f.runtime.recover(), /UNRECONCILED/);
  await f.runtime.reconcile();
  assert.deepEqual(f.runtime.state(), { status: 'confirmed', receipt: confirmed });
  assert.equal(f.sends(), 1);
  await assert.rejects(f.runtime.prepare(request, 'payment'), /UNRECONCILED/);
});
test('invalid fee balance change and partial exit never reach execution', async (): Promise<void> => {
  for (const quote of [
    { balanceWei: request.amountWei, feeWei: 1n, changeWei: 0n },
    { balanceWei: request.amountWei, feeWei: -1n, changeWei: 1n },
  ]) {
    const f = fixture(quote);
    await assert.rejects(f.runtime.prepare(request, 'payment'), /CONSERVATION/);
    assert.equal(f.sends(), 0);
  }
  await assert.rejects(fixture().runtime.prepare(exitRequest, 'exit'), /CONSERVATION/);
  const f = fixture({ balanceWei: request.amountWei + 2n, feeWei: 2n, changeWei: 0n });
  await f.runtime.prepare(exitRequest, 'exit');
  assert.equal(f.runtime.state().status, 'review');
});
test('send failure retains hash and blocks resend even after cancellation', async (context): Promise<void> => {
  const f = fixture();
  const original = f.prepared.broadcast;
  context.mock.method(f.prepared, 'broadcast', async (): Promise<BroadcastState> => { await original(); throw new Error('SEND_TIMEOUT'); });
  await f.runtime.prepare(request, 'payment');
  await assert.rejects(f.runtime.execute(), /SEND_TIMEOUT/);
  f.runtime.cancel();
  assert.deepEqual(f.runtime.state(), { status: 'unknown', hash });
  await assert.rejects(f.runtime.execute(), /EXECUTION_BLOCKED/);
  await f.runtime.reconcile();
  assert.equal(f.runtime.state().status, 'confirmed');
  assert.equal(f.sends(), 1);
});
test('canonical reorg or mismatched receipt returns unknown without a new send', async (): Promise<void> => {
  const f = fixture();
  await f.runtime.prepare(request, 'payment');
  await f.runtime.execute();
  await f.runtime.reconcile();
  f.setResult(unknown);
  await f.runtime.reconcile();
  assert.equal(f.runtime.state().status, 'unknown');
  f.setResult({ ...confirmed, hash: '0x' + '78'.repeat(32) });
  await assert.rejects(f.runtime.reconcile(), /RECEIPT_IDENTITY/);
  assert.deepEqual(f.runtime.state(), { status: 'unknown', hash });
  assert.equal(f.sends(), 1);
});
test('reverted receipt is not payout success', async (): Promise<void> => {
  const f = fixture();
  f.setResult({ ...confirmed, status: 'reverted' });
  await f.runtime.prepare(request, 'payment');
  await f.runtime.execute();
  await f.runtime.reconcile();
  assert.equal(f.runtime.state().status, 'reverted');
});
test('cancel fences late preparation and excludes a new operation until settled', async (): Promise<void> => {
  const held = Promise.withResolvers<PreparedPayout>();
  const f = fixture();
  const runtime = new PayoutRuntime({ async prepare(): Promise<PreparedPayout> { return await held.promise; },
    async recover(): Promise<bigint> { return 1n; }, cancel(): void {} });
  const pending = runtime.prepare(request, 'payment');
  runtime.cancel();
  await assert.rejects(runtime.recover(), /BUSY/);
  held.resolve(f.prepared);
  await assert.rejects(pending, /CANCELLED/);
  assert.equal(runtime.state().status, 'cancelled');
  assert.equal(f.sends(), 0);
});
test('read-only recovery exposes a measured balance without creating a payout', async (): Promise<void> => {
  const f = fixture();
  await f.runtime.recover();
  assert.deepEqual(f.runtime.state(), { status: 'recovered', balanceWei: 123n });
  assert.equal(f.sends(), 0);
});
test('premature adapter broadcast is quarantined with reconciliation only', async (): Promise<void> => {
  const f = fixture();
  await f.prepared.broadcast();
  await assert.rejects(f.runtime.prepare(request, 'payment'), /PREMATURE_BROADCAST/);
  assert.deepEqual(f.runtime.state(), { status: 'unknown', hash });
  await assert.rejects(f.runtime.prepare(request, 'payment'), /UNRECONCILED/);
  f.runtime.cancel();
  await f.runtime.reconcile();
  assert.equal(f.runtime.state().status, 'confirmed');
  assert.equal(f.sends(), 1);
});
test('concurrent execution cannot hand control to a second broadcaster', async (): Promise<void> => {
  const held = Promise.withResolvers<BroadcastState>();
  const f = fixture();
  let sends = 0;
  let state: BroadcastState = { status: 'idle' };
  const other = new PayoutRuntime({ async prepare(): Promise<PreparedPayout> { return {
    quote: f.prepared.quote, async broadcast(): Promise<BroadcastState> { sends++; state = unknown; return await held.promise; },
    snapshot(): BroadcastState { return state; }, reconcile: f.prepared.reconcile,
  }; }, async recover(): Promise<bigint> { return 0n; }, cancel(): void {} });
  await other.prepare(request, 'payment');
  const pending = other.execute();
  await assert.rejects(other.execute(), /EXECUTION_BLOCKED/);
  await assert.rejects(other.reconcile(), /RECONCILIATION_BLOCKED/);
  held.resolve(unknown);
  await pending;
  assert.equal(sends, 1);
});
test('adapter method replacement after review cannot change captured snapshot', async (context): Promise<void> => {
  const f = fixture();
  await f.runtime.prepare(request, 'payment');
  context.mock.method(f.prepared, 'snapshot', (): BroadcastState => { throw new Error('SNAPSHOT_LOST'); });
  // Captured method cannot be replaced after review, so the original remains authoritative.
  await f.runtime.execute();
  assert.deepEqual(f.runtime.state(), { status: 'unknown', hash });
  assert.equal(f.sends(), 1);
});
test('request amount substitution refuses before adapter preparation', async (): Promise<void> => {
  const f = fixture();
  await assert.rejects(f.runtime.prepare({ ...request, amountWei: 2n }, 'payment'), /REQUEST_INVALID/);
  await assert.rejects(f.runtime.prepare({ ...request, recipient: '0x' + '00'.repeat(20) }, 'exit'), /REQUEST_INVALID/);
  assert.equal(f.sends(), 0);
});
test('temporary snapshot failure during preparation retains reconciliation capability', async (): Promise<void> => {
  const f = fixture();
  const runtime = new PayoutRuntime({ async prepare(): Promise<PreparedPayout> { return {
    quote: f.prepared.quote, broadcast: f.prepared.broadcast,
    snapshot(): BroadcastState { throw new Error('SNAPSHOT_UNAVAILABLE'); }, reconcile: f.prepared.reconcile,
  }; }, async recover(): Promise<bigint> { return 0n; }, cancel(): void {} });
  await assert.rejects(runtime.prepare(request, 'payment'), /SNAPSHOT_UNAVAILABLE/);
  assert.deepEqual(runtime.state(), { status: 'unknown', hash: null });
  await runtime.reconcile();
  assert.equal(runtime.state().status, 'confirmed');
  assert.equal(f.sends(), 0);
});
test('nonunknown broadcast result still binds identity before snapshot rejection', async (): Promise<void> => {
  const f = fixture();
  let started = false;
  const runtime = new PayoutRuntime({ async prepare(): Promise<PreparedPayout> { return {
    quote: f.prepared.quote,
    async broadcast(): Promise<BroadcastState> { started = true; return confirmed; },
    snapshot(): BroadcastState { return started ? { ...unknown, hash: '0x' + '78'.repeat(32) } : { status: 'idle' }; },
    reconcile: f.prepared.reconcile,
  }; }, async recover(): Promise<bigint> { return 0n; }, cancel(): void {} });
  await runtime.prepare(request, 'payment');
  await assert.rejects(runtime.execute(), /BROADCAST_IDENTITY/);
  assert.deepEqual(runtime.state(), { status: 'unknown', hash });
});
test('restored operation exposes reconciliation only and never a broadcaster', async (): Promise<void> => {
  const runtime = new PayoutRuntime();
  let reads = 0;
  runtime.restoreReconciliation({ snapshot: (): typeof unknown => unknown,
    async reconcile(): Promise<typeof confirmed> { reads++; return confirmed; } });
  assert.deepEqual(runtime.state(), { status: 'unknown', hash });
  await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/);
  await assert.rejects(runtime.prepare(request, 'payment'), /UNRECONCILED/);
  await runtime.reconcile();
  assert.deepEqual(runtime.state(), { status: 'confirmed', receipt: confirmed });
  assert.equal(reads, 1);
  runtime.cancel();
  await assert.rejects(runtime.recover(), /UNRECONCILED/);
  assert.throws(() => runtime.restoreReconciliation(null), /RESTORE_BLOCKED/);
});
test('missing recovery material and corrupt idle restore remain unknown', async (): Promise<void> => {
  const missing = new PayoutRuntime();
  missing.restoreReconciliation(null);
  missing.cancel();
  assert.deepEqual(missing.state(), { status: 'unknown', hash: null });
  await assert.rejects(missing.prepare(request, 'payment'), /UNRECONCILED/);
  await assert.rejects(missing.reconcile(), /RECONCILIATION_BLOCKED/);
  const corrupt = new PayoutRuntime();
  assert.throws(() => corrupt.restoreReconciliation({
    snapshot: (): typeof unknown => JSON.parse('{"status":"idle"}'),
    async reconcile(): Promise<typeof unknown> { return unknown; },
  }), /RESTORE_IDLE_REFUSED/);
  assert.deepEqual(corrupt.state(), { status: 'unknown', hash: null });
  await assert.rejects(corrupt.execute(), /EXECUTION_BLOCKED/);
});
test('restored effect-read failure reorg and wrong hash preserve uncertainty', async (): Promise<void> => {
  const runtime = new PayoutRuntime();
  let result: BroadcastState = confirmed;
  let fail = true;
  runtime.restoreReconciliation({ snapshot: (): typeof unknown => unknown,
    async reconcile(): Promise<Exclude<BroadcastState, { readonly status: 'idle' }>> {
      if (fail) throw new Error('EFFECT_UNVERIFIED');
      if (result.status === 'idle') throw new Error('IDLE');
      return result;
    } });
  await assert.rejects(runtime.reconcile(), /EFFECT_UNVERIFIED/);
  assert.deepEqual(runtime.state(), { status: 'unknown', hash });
  fail = false;
  await runtime.reconcile();
  result = unknown;
  await runtime.reconcile();
  assert.deepEqual(runtime.state(), { status: 'unknown', hash });
  result = { ...confirmed, hash: '0x' + '78'.repeat(32) };
  await assert.rejects(runtime.reconcile(), /RECEIPT_IDENTITY/);
  assert.deepEqual(runtime.state(), { status: 'unknown', hash });
});
test('restored reservation and terminal receipt cannot silently change', async (): Promise<void> => {
  const runtime = new PayoutRuntime();
  let result = confirmed;
  runtime.restoreReconciliation({ snapshot: (): typeof unknown => unknown,
    async reconcile(): Promise<typeof confirmed> { return result; } });
  result = { ...confirmed, reservationWei: '20' };
  await assert.rejects(runtime.reconcile(), /RECEIPT_IDENTITY/);
  result = confirmed;
  await runtime.reconcile();
  result = { ...confirmed, feeWei: '6' };
  await assert.rejects(runtime.reconcile(), /RECEIPT_IDENTITY/);
  await assert.rejects(runtime.reconcile(), /RECEIPT_IDENTITY/);
  assert.deepEqual(runtime.state(), { status: 'unknown', hash });
  const restored = new PayoutRuntime();
  restored.restoreReconciliation({ snapshot: (): typeof confirmed => confirmed,
    async reconcile(): Promise<typeof confirmed> { return result; } });
  await assert.rejects(restored.reconcile(), /RECEIPT_IDENTITY/);
});
test('encrypted import can attach reader after initial quarantine without granting idle', async (): Promise<void> => {
  const runtime = new PayoutRuntime();
  runtime.restoreReconciliation(null);
  runtime.cancel();
  await assert.rejects(runtime.prepare(request, 'payment'), /UNRECONCILED/);
  runtime.attachReconciliation({ snapshot: (): typeof unknown => unknown,
    async reconcile(): Promise<typeof confirmed> { return confirmed; } });
  assert.throws(() => runtime.attachReconciliation({ snapshot: (): typeof unknown => unknown,
    async reconcile(): Promise<typeof confirmed> { return confirmed; } }), /RESTORE_BLOCKED/);
  await runtime.reconcile();
  assert.equal(runtime.state().status, 'confirmed');
});
