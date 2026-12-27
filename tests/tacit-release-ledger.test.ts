import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SingleBroadcast } from '../src/tacit/broadcast.ts';
import { PublicReleaseLedger, parsePublicTransaction, transactionReservation } from '../src/tacit/release-ledger.ts';
import { replayPublicRelease } from '../src/tacit/release-ledger.ts';
import type { PublicTransaction, ReleaseCaps, ReleaseKind } from '../src/tacit/release-ledger.ts';
import type { PublicJournalStorage, PublicStorageGuard } from '../src/tacit/journal.ts';

const sender = `0x${'a'.repeat(40)}`;
const recipient = `0x${'b'.repeat(40)}`;
const pool = `0x${'c'.repeat(40)}`;
const hash = `0x${'d'.repeat(64)}`;
const blockHash = `0x${'e'.repeat(64)}`;
const scope = { chainId: '1337', pool, release: 'local' };
const caps: ReleaseCaps = { maxGas: 100n, maxGasPrice: 10n, maxValue: 1000n, maxFee: 1000n, totalFee: 10000n, totalValue: 5000n, maxTransactions: 10 };
const tx: PublicTransaction = { chainId: '1337', sender, to: recipient, nonce: '0', value: '100', gasLimit: '10', pricing: { type: 'legacy', gasPrice: '2' } };
function setup(): { ledger: PublicReleaseLedger; disk: PublicJournalStorage; guard: PublicStorageGuard; records: Map<string, string>; anchors: Map<string, string> } {
  const records = new Map<string, string>(); const anchors = new Map<string, string>();
  const disk = { getItem: (key: string): string | null => records.get(key) ?? null, setItem: (key: string, value: string): void => { records.set(key, value); } };
  const guard = { assertExclusive: (): void => {}, readAnchor: (key: string): string | null => anchors.get(key) ?? null,
    writeAnchor: (key: string, value: string): void => { anchors.set(key, value); } };
  return { ledger: new PublicReleaseLedger(disk, scope, caps, guard), disk, guard, records, anchors };
}
function mined(status: 'confirmed' | 'reverted', txHash = hash): { readonly status: 'confirmed' | 'reverted'; readonly hash: string; readonly reservationWei: string; readonly blockHash: string; readonly blockNumber: string; readonly feeWei: string } {
  return { status, hash: txHash, reservationWei: '20', blockHash, blockNumber: '0x1', feeWei: '6' };
}

test('all release kinds reserve public identities and account actual gas including expected negatives', async () => {
  const { ledger, disk, guard } = setup();
  const kinds: readonly ReleaseKind[] = ['deployment', 'funding', 'positive', 'negative'];
  for (const [index, kind] of kinds.entries()) {
    const txHash = `0x${String(index + 1).repeat(64)}`;
    ledger.reserve(kind, kind, { ...tx, nonce: String(index), to: kind === 'deployment' ? null : recipient, value: kind === 'deployment' ? '0' : '100' }, txHash);
    await ledger.persist(kind, mined(kind === 'negative' ? 'reverted' : 'confirmed', txHash));
  }
  assert.deepEqual(ledger.totals(), { spentFeeWei: 24n, reservedFeeWei: 0n, sentValueWei: 200n, reservedValueWei: 0n });
  ledger.assertConservation([{ address: sender, beforeWei: 1000n, afterWei: 776n }, { address: recipient, beforeWei: 0n, afterWei: 200n }]);
  assert.deepEqual(new PublicReleaseLedger(disk, scope, caps, guard).snapshot(), ledger.snapshot());
  const encoded = disk.getItem(ledger.key);
  assert.ok(encoded && !encoded.includes('raw') && !encoded.includes('data') && !encoded.includes('private'));
});

test('lost send response and reconstructed ledger block retry and reconcile canonical receipt once', async () => {
  const { ledger, disk, guard } = setup();
  let sends = 0;
  ledger.reserve('exit', 'positive', tx, hash);
  const receipt = { transactionHash: hash, status: '0x1', blockHash, blockNumber: '0x1', gasUsed: '0x3', effectiveGasPrice: '0x2', logs: [], from: sender, to: recipient };
  const deps = { hashSigned: (): string => hash, persist: async (): Promise<void> => {},
    sendRaw: async (): Promise<string> => { sends++; throw new Error('LOST_RESPONSE'); },
    readReceipt: async (): Promise<unknown> => receipt, readBlockHash: async (): Promise<unknown> => blockHash };
  const first = new SingleBroadcast({ ...deps, persist: async (state) => await ledger.persist('exit', state), validateReceipt: (value) => ledger.validateReceipt('exit', value) });
  await assert.rejects(first.broadcast('0x1234', 20n), /LOST_RESPONSE/);
  const restored = new PublicReleaseLedger(disk, scope, caps, guard);
  const entry = restored.snapshot()[0]; assert.ok(entry);
  const controller = new SingleBroadcast({ ...deps, persist: async (state) => await restored.persist('exit', state), validateReceipt: (value) => restored.validateReceipt('exit', value) }, entry.state);
  await assert.rejects(controller.broadcast('0x1234', 20n), /BLOCKED/);
  await controller.reconcile(); await controller.reconcile();
  assert.equal(sends, 1); assert.equal(restored.totals().spentFeeWei, 6n);
});

test('unknowns reserve value and fee and refuse balance or additional preparations', () => {
  const { ledger } = setup(); ledger.reserve('fund', 'funding', tx, hash);
  assert.deepEqual(ledger.totals(), { spentFeeWei: 0n, reservedFeeWei: 20n, sentValueWei: 0n, reservedValueWei: 100n });
  assert.throws(() => ledger.assertCanPrepare({ ...tx, nonce: '1' }), /UNRECONCILED/);
  assert.throws(() => ledger.assertConservation([]), /UNKNOWN/);
});

test('unexpected revert and unexpected successful negative halt release; expected negative gas is not refunded', async () => {
  for (const [kind, status] of [['positive', 'reverted'], ['negative', 'confirmed']] satisfies readonly [ReleaseKind, 'confirmed' | 'reverted'][]) {
    const { ledger } = setup(); ledger.reserve('send', kind, tx, hash); await ledger.persist('send', mined(status));
    assert.throws(() => ledger.assertCanPrepare({ ...tx, nonce: '1' }), /FAILED/);
    assert.equal(ledger.totals().spentFeeWei, 6n);
  }
});

test('reorg restores reservation and blocks all sends without double fee counting', async () => {
  const { ledger } = setup(); ledger.reserve('send', 'positive', tx, hash); await ledger.persist('send', mined('confirmed'));
  await ledger.persist('send', { status: 'unknown', hash, reservationWei: '20' });
  assert.equal(ledger.totals().spentFeeWei, 0n); assert.equal(ledger.totals().reservedFeeWei, 20n);
  await ledger.persist('send', mined('reverted'));
  assert.equal(ledger.totals().spentFeeWei, 6n); assert.equal(ledger.totals().sentValueWei, 0n);
  await assert.rejects(ledger.persist('send', mined('confirmed')), /TRANSITION/);
});

test('gas, price, value, fee and EIP1559 priority caps fail before reservation', () => {
  for (const candidate of [{ ...tx, gasLimit: '101' }, { ...tx, value: '1001' }, { ...tx, pricing: { type: 'legacy', gasPrice: '11' } },
    { ...tx, pricing: { type: 'eip1559', maxFeePerGas: '2', maxPriorityFeePerGas: '3' } }]) {
    assert.throws(() => transactionReservation(parsePublicTransaction(candidate), caps));
  }
  assert.throws(() => transactionReservation(tx, { ...caps, maxFee: 19n }), /CAP/);
  assert.equal(transactionReservation({ ...tx, pricing: { type: 'eip1559', maxFeePerGas: '3', maxPriorityFeePerGas: '1' } }, caps), 30n);
});

test('release aggregate limits include historic full reservations even after refunds', async () => {
  const { disk, guard } = setup(); const ledger = new PublicReleaseLedger(disk, scope, { ...caps, totalFee: 30n, totalValue: 150n }, guard);
  ledger.reserve('send', 'positive', tx, hash); await ledger.persist('send', mined('confirmed'));
  assert.throws(() => ledger.reserve('next', 'positive', { ...tx, nonce: '1' }, blockHash), /CAP/);
});

test('wrong chain, duplicate sender nonce/hash/operation and secret-bearing records are rejected', async () => {
  const { ledger } = setup();
  assert.throws(() => ledger.reserve('send', 'positive', { ...tx, chainId: '97' }, hash), /CHAIN/);
  assert.throws(() => parsePublicTransaction({ ...tx, data: '0xprivate' }), /RECORD/);
  ledger.reserve('send', 'positive', tx, hash); await ledger.persist('send', mined('confirmed'));
  assert.throws(() => ledger.reserve('next', 'positive', tx, blockHash), /DUPLICATE/);
  assert.throws(() => ledger.reserve('send', 'positive', { ...tx, nonce: '1' }, blockHash), /OPERATION/);
  assert.throws(() => ledger.reserve('next', 'positive', { ...tx, nonce: '1' }, hash), /OPERATION/);
});

test('balance coverage and explicit pool withdrawal deltas are exact, never invented zero', async () => {
  const { ledger } = setup(); ledger.reserve('send', 'positive', { ...tx, value: '0' }, hash); await ledger.persist('send', mined('confirmed'));
  const observations = [{ address: sender, beforeWei: 100n, afterWei: 94n }, { address: pool, beforeWei: 1000n, afterWei: 300n }, { address: recipient, beforeWei: 0n, afterWei: 700n }];
  ledger.assertConservation(observations, { [pool]: -700n, [recipient]: 700n });
  assert.throws(() => ledger.assertConservation(observations, { [pool]: -700n }), /CONSERVED/);
  assert.throws(() => ledger.assertConservation(observations.slice(1), { [pool]: -700n, [recipient]: 700n }), /COVERAGE/);
  assert.throws(() => ledger.assertConservation([{ address: sender, beforeWei: 100n, afterWei: 95n }]), /MISMATCH/);
});

test('receipt sender, target, individual gas and effective price must match even below total fee cap', () => {
  const { ledger } = setup(); ledger.reserve('send', 'positive', tx, hash);
  const receipt = { transactionHash: hash, status: '0x0', blockHash, blockNumber: '0x1', gasUsed: '0x3', effectiveGasPrice: '0x2', logs: [], from: sender, to: recipient };
  ledger.validateReceipt('send', receipt);
  for (const changed of [{ ...receipt, from: recipient }, { ...receipt, to: pool }, { ...receipt, gasUsed: '0xb', effectiveGasPrice: '0x1' }, { ...receipt, effectiveGasPrice: '0x3' }]) {
    assert.throws(() => ledger.validateReceipt('send', changed), /MISMATCH/);
  }
});

test('unsupported ownership, eviction, rollback and anchor write crash fail closed on reconstruction', async () => {
  const { ledger, disk, guard, records, anchors } = setup();
  assert.throws(() => new PublicReleaseLedger(disk, scope, caps, { ...guard, assertExclusive: (): void => { throw new Error('CROSS_TAB_UNSUPPORTED'); } }), /CROSS_TAB/);
  ledger.reserve('send', 'positive', tx, hash); const pending = disk.getItem(ledger.key); assert.ok(pending);
  await ledger.persist('send', mined('confirmed'));
  records.set(ledger.key, pending);
  assert.throws(() => new PublicReleaseLedger(disk, scope, caps, guard), /ROLLBACK/);
  records.delete(ledger.key);
  assert.throws(() => new PublicReleaseLedger(disk, scope, caps, guard), /EVICTION/);
  const { disk: disk2, guard: guard2 } = setup();
  const broken = new PublicReleaseLedger(disk2, scope, caps, { ...guard2, writeAnchor: (): void => { throw new Error('ANCHOR_CRASH'); } });
  assert.throws(() => broken.reserve('send', 'positive', tx, hash), /ANCHOR_CRASH/);
  assert.throws(() => new PublicReleaseLedger(disk2, scope, caps, guard2), /ROLLBACK/);
  assert.ok(anchors.get(ledger.key));
});

test('tampering and caps/scope changes cannot reinterpret a restored release', () => {
  const { ledger, disk, guard } = setup(); ledger.reserve('send', 'positive', tx, hash);
  assert.throws(() => new PublicReleaseLedger(disk, scope, { ...caps, maxGas: 101n }, guard), /RECORD/);
  const original = disk.getItem(ledger.key); assert.ok(original);
  const corrupt = original.replace('"operation":"send"', '"operation":"send","raw":"0x12"');
  disk.setItem(ledger.key, corrupt); guard.writeAnchor(ledger.key, corrupt);
  assert.throws(() => new PublicReleaseLedger(disk, scope, caps, guard), /RECORD/);
});

test('release kind cannot mislabel creation or ordinary sends', () => {
  for (const [kind, transaction] of [['deployment', tx], ['positive', { ...tx, to: null }],
    ['funding', { ...tx, to: null }], ['negative', { ...tx, to: null }]] satisfies readonly [ReleaseKind, PublicTransaction][]) {
    const { ledger } = setup();
    assert.throws(() => ledger.reserve('send', kind, transaction, hash), /RELEASE_KIND_MISMATCH/);
    assert.equal(ledger.snapshot().length, 0);
  }
});

test('public replay reconciles deposit, private payment and exit with exact per-operation balances', async () => {
  const input = publicLifecycle();
  const result = await replayPublicRelease(input);
  assert.deepEqual(result.totals, { spentFeeWei: '18', reservedFeeWei: '0', sentValueWei: '1000', reservedValueWei: '0' });
  assert.deepEqual(result.poolAccounting, { depositedWei: '1000', withdrawnWei: '700', netWei: '300' });
  assert.equal(result.operations.length, 3);
});

function publicLifecycle(): Record<string, unknown> {
  const operations = ['deposit', 'payment', 'withdrawal'].map((operation, index) => {
    const txHash = `0x${String(index + 1).repeat(64)}`;
    return { operation, kind: 'positive', hash: txHash,
      transaction: { ...tx, to: pool, nonce: String(index), value: index === 0 ? '1000' : '0' },
      receipt: { transactionHash: txHash, status: '0x1', blockHash, blockNumber: `0x${index + 1}`, gasUsed: '0x3', effectiveGasPrice: '0x2', logs: [], from: sender, to: pool },
      canonicalBlockHash: blockHash,
      effect: index === 2 ? { type: 'withdrawal', recipient, amountWei: '700' } : { type: 'none' },
      balances: [{ address: sender, beforeWei: index === 0 ? '2000' : index === 1 ? '994' : '988', afterWei: index === 0 ? '994' : index === 1 ? '988' : '982' },
        { address: pool, beforeWei: index === 0 ? '0' : '1000', afterWei: index === 2 ? '300' : '1000' },
        ...(index === 2 ? [{ address: recipient, beforeWei: '0', afterWei: '700' }] : [])] };
  });
  return { schema: 1, scope, caps: Object.fromEntries(Object.entries(caps).map(([key, value]) => [key, typeof value === 'bigint' ? value.toString() : value])), operations };
}

test('public replay refuses reorg, fee substitution, missing balances and invented withdrawal', async () => {
  for (const change of [
    { canonicalBlockHash: hash },
    { balances: [] },
    { effect: { type: 'withdrawal', recipient, amountWei: '701' } },
    { raw: 'forbidden' },
  ]) {
    const input = publicLifecycle();
    assert.ok(Array.isArray(input.operations));
    input.operations[2] = { ...input.operations[2], ...change };
    await assert.rejects(replayPublicRelease(input));
  }
});

test('sparse balance observations fail closed instead of being ignored', () => {
  const { ledger } = setup();
  assert.throws(() => ledger.assertConservation(new Array(1)), /RELEASE_BALANCE/);
});

test('public replay refuses duplicate operations and unexplained inter-operation balance gaps', async () => {
  const repeated = publicLifecycle(); assert.ok(Array.isArray(repeated.operations));
  repeated.operations.push(repeated.operations[2]);
  await assert.rejects(replayPublicRelease(repeated), /DUPLICATE/);
  const gap = publicLifecycle(); assert.ok(Array.isArray(gap.operations));
  const operation: unknown = gap.operations[1]; assert.ok(typeof operation === 'object' && operation !== null);
  const balances: unknown = Reflect.get(operation, 'balances'); assert.ok(Array.isArray(balances));
  balances[0] = { address: sender, beforeWei: '2000', afterWei: '1994' };
  await assert.rejects(replayPublicRelease(gap), /BALANCE_GAP/);
});

test('reservation checks and stores the same nonce despite a mutable transaction getter', async () => {
  const { ledger } = setup();
  ledger.reserve('first', 'positive', tx, hash);
  await ledger.persist('first', mined('confirmed'));
  let reads = 0;
  const candidate = { ...tx, get nonce(): string { return reads++ === 0 ? '1' : '0'; } };
  const entry = ledger.reserve('second', 'positive', candidate, blockHash);
  assert.equal(entry.transaction.nonce, '1');
  assert.equal(new Set(ledger.snapshot().map((item) => item.transaction.nonce)).size, 2);
});

test('public replay balance continuity uses admitted balances across reconciliation awaits', async () => {
  const input = publicLifecycle();
  assert.ok(Array.isArray(input.operations));
  const first: unknown = input.operations[0];
  const second: unknown = input.operations[1];
  const third: unknown = input.operations[2];
  assert.ok(typeof first === 'object' && first !== null && typeof second === 'object' && second !== null && typeof third === 'object' && third !== null);
  const firstBalances: unknown = Reflect.get(first, 'balances');
  const secondBalances: unknown = Reflect.get(second, 'balances');
  const thirdBalances: unknown = Reflect.get(third, 'balances');
  assert.ok(Array.isArray(firstBalances) && Array.isArray(secondBalances) && Array.isArray(thirdBalances));
  secondBalances[0] = { address: sender, beforeWei: '2000', afterWei: '1994' };
  thirdBalances[0] = { address: sender, beforeWei: '1994', afterWei: '1988' };
  Object.defineProperty(first, 'canonicalBlockHash', { enumerable: true, get: (): string => {
    queueMicrotask(() => { firstBalances[0] = { address: sender, beforeWei: '2000', afterWei: '2000' }; });
    return blockHash;
  } });
  await assert.rejects(replayPublicRelease(input), /BALANCE_GAP/);
});
