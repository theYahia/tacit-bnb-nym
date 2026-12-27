import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRecoveredPayout, createRecoveryReader, verifyRecoveredEffect } from '../src/protected/recovered-payout.ts';
import type { RecoveryReader } from '../src/protected/recovered-payout.ts';
import { parseRecoveryRecord } from '../src/tacit/user-recovery.ts';
import type { RecoveryScope } from '../src/tacit/user-recovery.ts';
import type { RecoveryRecord } from '../src/tacit/user-recovery.ts';
import type { ProductionHistory } from '../src/tacit/production-core.ts';
import type { PublicExitHistoryEvent } from '../src/tacit/private-payout.ts';
import type { BroadcastState } from '../src/tacit/broadcast.ts';
import type { ProtectedTransport } from '../src/protected/transport.ts';
import { PAYOUT_TRANSACT_TOPIC } from '../src/protected/production-payout.ts';
import { extDataHash, poolAsset, publicAmount, makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

const POOL = '0x' + '12'.repeat(20);
const SENDER = '0x' + 'aa'.repeat(20);
const RECIPIENT = '0x' + '56'.repeat(20);
const HASH = '0x' + 'bb'.repeat(32);
const BLOCK = '0x' + 'cc'.repeat(32);
const OTHER = '0x' + 'dd'.repeat(32);
const ZERO = '0x' + '00'.repeat(20);
const zk = makeEvmPoolZk({ poseidon: (values: readonly bigint[]): bigint => poseidon2(values) });
const word = (value: bigint): string => BigInt.asUintN(256, value).toString(16).padStart(64, '0');
const memo = (value: string): string => word(BigInt((value.length - 2) / 2)) +
  value.slice(2).padEnd(Math.ceil((value.length - 2) / 64) * 64, '0');

// Checksum-valid synthetic payload, not a wallet identity or a usable recipient key.
function privateRecipient(): string {
  const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const words = Array.from({ length: 156 }, () => 0);
  let checksum = 1;
  for (const value of [3, 3, 0, 2, 16, ...words, 0, 0, 0, 0, 0, 0]) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (const [index, generator] of [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].entries()) {
      if ((top >>> index) & 1) checksum ^= generator;
    }
  }
  checksum ^= 0x2bc830a3;
  return 'bp1' + words.map((value) => alphabet[value]).join('') +
    Array.from({ length: 6 }, (_, index) => alphabet[(checksum >>> (5 * (5 - index))) & 31]).join('');
}

interface Fixture {
  readonly record: RecoveryRecord;
  readonly receipt: Readonly<Record<string, unknown>>;
  readonly transaction: Readonly<Record<string, unknown>>;
  readonly history: ProductionHistory;
  readonly event: PublicExitHistoryEvent;
}

function fixture(kind: 'payment' | 'exit' = 'exit', intervening = false): Fixture {
  const source = [11n, 12n];
  const outputs = kind === 'payment' ? [{ leaf: '21', memo: '0x' + 'ab'.repeat(65) },
    { leaf: '22', memo: '0x' + 'cd'.repeat(65) }] : [{ leaf: '0', memo: '0x' }, { leaf: '0', memo: '0x' }];
  const ext = { recipient: kind === 'exit' ? RECIPIENT : ZERO, extAmount: kind === 'exit' ? -700n : 0n,
    relayer: ZERO, fee: 0n, memo0: outputs[0]?.memo ?? '', memo1: outputs[1]?.memo ?? '' };
  const root = zk.tree(source).root;
  const inserted = outputs.map((output) => BigInt(output.leaf));
  const signals = [root.toString(), root.toString(), (kind === 'payment' ? zk.tree([...source, ...inserted]).root : root).toString(),
    '2', publicAmount(ext.extAmount, 0n).toString(), extDataHash({ chainId: 97n, pool: POOL, ...ext }).toString(),
    poolAsset({ chainId: 97n, pool: POOL, token: ZERO }).toString(), '7', '8', ...outputs.map((output) => output.leaf)];
  const first = memo(ext.memo0);
  const suffix = word(BigInt(ext.recipient)) + word(ext.extAmount) + word(0n) + word(0n);
  const data = '0xabca2b04' + Array.from({ length: 8 }, (_, index) => word(BigInt(index + 1))).join('') +
    signals.map((signal) => word(BigInt(signal))).join('') + suffix + word(800n) +
    word(800n + BigInt(first.length / 2)) + first + memo(ext.memo1);
  const record = parseRecoveryRecord({ version: 1, chainId: '97', pool: POOL, runtimeHash: OTHER, artifactHash: BLOCK,
    operation: 'synthetic-' + kind, kind, transaction: { chainId: '97', sender: SENDER, to: POOL,
      nonce: '0', value: '0', gasLimit: '100', pricing: { type: 'legacy', gasPrice: '2' }, data }, publicSignals: signals,
    expectation: { type: kind, recipient: kind === 'exit' ? RECIPIENT : privateRecipient(), amountWei: '700',
      changeWei: kind === 'exit' ? '0' : '400', sourceLeaves: source.map(String), outputs, inputNullifiers: ['7', '8'] },
    stage: { type: 'signed', hash: HASH, reservationWei: '200' } });
  const atEvent = kind === 'exit' && intervening ? [...source, 13n, 14n] : source;
  const eventLeaves = kind === 'payment' ? [...atEvent, ...inserted] : atEvent;
  const event: PublicExitHistoryEvent = { address: POOL, blockHash: BLOCK, blockNumber: '0x1', transactionHash: HASH,
    transactionIndex: '0x2', logIndex: '0x3', firstIndex: BigInt(atEvent.length), newRoot: zk.tree(eventLeaves).root,
    topics: [PAYOUT_TRANSACT_TOPIC, '0x' + word(7n), '0x' + word(8n)],
    data: '0x' + outputs.map((output) => word(BigInt(output.leaf))).join('') + word(BigInt(atEvent.length)) +
      word(zk.tree(eventLeaves).root) + suffix + word(320n) + word(320n + BigInt(first.length / 2)) + first + memo(ext.memo1) };
  const leaves = [...eventLeaves, 31n, 32n];
  const history: ProductionHistory = { leaves, tipHash: BLOCK, spent: new Set(['7', '8']), transacts: [event],
    outputs: leaves.map((leaf, index) => ({ leaf, index,
      memo: kind === 'payment' && index >= source.length && index < source.length + 2 ? outputs[index - source.length]?.memo ?? '' : '0x' })) };
  const receipt = { transactionHash: HASH, status: '0x1', blockHash: BLOCK, blockNumber: '0x1',
    gasUsed: '0x3', effectiveGasPrice: '0x2', from: SENDER, to: POOL, transactionIndex: '0x2', logs: [{ ...event, removed: false }] };
  const transaction = { hash: HASH, chainId: '0x61', from: SENDER, to: POOL, nonce: '0x0', value: '0x0',
    gas: '0x64', gasPrice: '0x2', type: '0x0', input: data, blockHash: BLOCK, blockNumber: '0x1', transactionIndex: '0x2' };
  return { record, receipt, transaction, history, event };
}

class Reader implements RecoveryReader {
  receipt: unknown;
  transaction: unknown;
  history: ProductionHistory;
  blockHash = BLOCK;
  lateReorg = false;
  failure: Error | null = null;
  readonly calls: string[] = [];
  constructor(value: Fixture) { this.receipt = value.receipt; this.transaction = value.transaction; this.history = value.history; }
  async qualify(record: RecoveryRecord): Promise<void> { this.calls.push('qualify'); assert.equal(record.pool, POOL); }
  async readReceipt(hash: string): Promise<unknown> {
    this.calls.push('receipt'); assert.equal(hash, HASH); if (this.failure !== null) throw this.failure; return this.receipt;
  }
  async readTransaction(hash: string): Promise<unknown> { this.calls.push('transaction'); assert.equal(hash, HASH); return this.transaction; }
  async readBlockHash(number: string): Promise<unknown> { this.calls.push('block'); assert.equal(number, '0x1'); return this.blockHash; }
  async readHistory(block: { readonly number: string; readonly hash: string }): Promise<ProductionHistory> {
    this.calls.push('history'); assert.deepEqual(block, { number: '0x1', hash: BLOCK });
    if (this.lateReorg) this.blockHash = OTHER;
    return this.history;
  }
}

const unknownState = { status: 'unknown', hash: HASH, reservationWei: '200' };
const confirmedState = { status: 'confirmed', hash: HASH, reservationWei: '200', blockHash: BLOCK,
  blockNumber: '0x1', feeWei: '6' } satisfies BroadcastState;

for (const kind of ['exit', 'payment'] satisfies readonly ('exit' | 'payment')[]) {
  test(`recovered ${kind} verifies exact calldata11 receipt transaction and event before confirmation`, async (): Promise<void> => {
    const value = fixture(kind, true);
    assert.equal(value.record.publicSignals.length, 11);
    assert.deepEqual(Array.from({ length: 11 }, (_, index) =>
      BigInt('0x' + value.record.transaction.data.slice(10 + (8 + index) * 64, 10 + (9 + index) * 64)).toString()), value.record.publicSignals);
    const reader = new Reader(value);
    const operation = createRecoveredPayout(value.record, reader);
    assert.deepEqual(operation.snapshot(), unknownState);
    assert.equal('broadcast' in operation, false);
    assert.equal('sendRaw' in operation, false);
    assert.equal(verifyRecoveredEffect(value.record, confirmedState, value.receipt, value.history), true);
    assert.deepEqual(await operation.reconcile(), confirmedState);
    assert.deepEqual(reader.calls, ['qualify', 'receipt', 'transaction', 'block', 'history', 'block']);
    assert.deepEqual(await operation.reconcile(), confirmedState);
    assert.deepEqual(operation.snapshot(), confirmedState);
  });
}

test('null receipt and lost read stay unknown without transaction history or send capabilities', async (): Promise<void> => {
  const value = fixture();
  const reader = new Reader(value);
  reader.receipt = null;
  const operation = createRecoveredPayout(value.record, reader);
  assert.deepEqual(await operation.reconcile(), unknownState);
  assert.deepEqual(await operation.reconcile(), unknownState);
  assert.deepEqual(reader.calls, ['qualify', 'receipt', 'qualify', 'receipt']);
  reader.failure = new Error('LOST_RESPONSE');
  await assert.rejects(operation.reconcile(), /LOST_RESPONSE/);
  assert.deepEqual(operation.snapshot(), unknownState);
  reader.failure = null;
  reader.receipt = value.receipt;
  assert.deepEqual(await operation.reconcile(), confirmedState);
  reader.receipt = null;
  await assert.rejects(operation.reconcile(), /REORG/);
  assert.deepEqual(operation.snapshot(), unknownState);
});

test('intent without retained signed hash refuses before reader access', (): void => {
  const value = fixture();
  const reader = new Reader(value);
  assert.throws(() => createRecoveredPayout({ ...value.record, stage: { type: 'intent' } }, reader), /IDENTITY_UNKNOWN/);
  assert.deepEqual(reader.calls, []);
});

test('wrong transaction identity calldata nonce pricing and receipt fees stay unknown', async (): Promise<void> => {
  const value = fixture();
  const mutations: readonly (readonly [string, unknown, unknown])[] = [
    ['hash', { ...value.transaction, hash: OTHER }, value.receipt],
    ['sender', { ...value.transaction, from: RECIPIENT }, value.receipt],
    ['nonce', { ...value.transaction, nonce: '0x1' }, value.receipt],
    ['input', { ...value.transaction, input: value.record.transaction.data.slice(0, -1) + '1' }, value.receipt],
    ['chain', { ...value.transaction, chainId: '0x1' }, value.receipt],
    ['type', { ...value.transaction, type: '0x2' }, value.receipt],
    ['pricing', { ...value.transaction, gasPrice: '0x3' }, value.receipt],
    ['missing transaction', null, value.receipt],
    ['receipt sender', value.transaction, { ...value.receipt, from: RECIPIENT }],
    ['receipt hash', value.transaction, { ...value.receipt, transactionHash: OTHER }],
    ['gas limit', value.transaction, { ...value.receipt, gasUsed: '0x65' }],
    ['effective fee', value.transaction, { ...value.receipt, effectiveGasPrice: '0x3' }],
    ['receipt position', value.transaction, { ...value.receipt, transactionIndex: '0x4' }],
  ];
  for (const [label, transaction, receipt] of mutations) {
    const reader = new Reader(value); reader.transaction = transaction; reader.receipt = receipt;
    const operation = createRecoveredPayout(value.record, reader);
    await assert.rejects(operation.reconcile(), /RECOVERY|receipt|malformed/i, label);
    assert.deepEqual(operation.snapshot(), unknownState, label);
    assert.equal(reader.calls.includes('history'), false, label);
  }
});

test('mutated source nullifiers outputs memo event and history cannot confirm', async (): Promise<void> => {
  const value = fixture('payment');
  const histories: readonly ProductionHistory[] = [
    { ...value.history, leaves: value.history.leaves.map((leaf, index) => index === 0 ? leaf + 1n : leaf) },
    { ...value.history, spent: new Set(['7']) },
    { ...value.history, leaves: value.history.leaves.map((leaf, index) => index === 2 ? leaf + 1n : leaf) },
    { ...value.history, outputs: value.history.outputs.map((output) => output.index === 3 ? { ...output, memo: '0x' } : output) },
    { ...value.history, transacts: [] },
    { ...value.history, transacts: [value.event, value.event] },
    { ...value.history, transacts: [{ ...value.event, data: value.event.data + '00' }] },
    { ...value.history, transacts: [{ ...value.event, logIndex: '0x4' }] },
    { ...value.history, tipHash: OTHER },
  ];
  for (const history of histories) {
    const reader = new Reader(value); reader.history = history;
    const operation = createRecoveredPayout(value.record, reader);
    await assert.rejects(operation.reconcile(), /EFFECT_UNVERIFIED/);
    assert.deepEqual(operation.snapshot(), unknownState);
  }
  for (const logs of [[], [{ ...value.event, removed: true }], [{ ...value.event, removed: false, transactionHash: OTHER }],
    [{ ...value.event, removed: false }, { ...value.event, removed: false }]]) {
    const reader = new Reader(value); reader.receipt = { ...value.receipt, logs };
    await assert.rejects(createRecoveredPayout(value.record, reader).reconcile(), /EFFECT_UNVERIFIED/);
  }
});

test('early and effect-time reorg never publish confirmed and can reconcile again', async (): Promise<void> => {
  for (const late of [false, true]) {
    const value = fixture(); const reader = new Reader(value);
    if (late) reader.lateReorg = true; else reader.blockHash = OTHER;
    const operation = createRecoveredPayout(value.record, reader);
    await assert.rejects(operation.reconcile(), /REORG|EFFECT_UNVERIFIED/);
    assert.deepEqual(operation.snapshot(), unknownState);
    reader.lateReorg = false; reader.blockHash = BLOCK;
    assert.deepEqual(await operation.reconcile(), confirmedState);
  }
});

test('reverted exact transaction reconciles fees without asserting private effect', async (): Promise<void> => {
  const value = fixture(); const reader = new Reader(value);
  reader.receipt = { ...value.receipt, status: '0x0', logs: [] };
  assert.deepEqual(await createRecoveredPayout(value.record, reader).reconcile(), { ...confirmedState, status: 'reverted' });
  assert.equal(reader.calls.includes('history'), false);
});

test('terminal receipt identity survives rejection on repeated reconciliation', async (): Promise<void> => {
  const value = fixture(); const reader = new Reader(value);
  const operation = createRecoveredPayout(value.record, reader);
  assert.deepEqual(await operation.reconcile(), confirmedState);
  reader.receipt = { ...value.receipt, gasUsed: '0x4' };
  await assert.rejects(operation.reconcile(), /RECEIPT_CHANGED/);
  assert.deepEqual(operation.snapshot(), unknownState);
  await assert.rejects(operation.reconcile(), /RECEIPT_CHANGED/);
  assert.deepEqual(operation.snapshot(), unknownState);
});

test('default recovery reader refuses qualification before any RPC', async (): Promise<void> => {
  let calls = 0;
  const transport: ProtectedTransport = { async rpc(): Promise<never> { calls++; throw new Error('UNEXPECTED_RPC'); },
    async echo(): Promise<never> { calls++; throw new Error('UNEXPECTED_ECHO'); }, state(): 'idle' { return 'idle'; } };
  const operation = createRecoveredPayout(fixture().record, createRecoveryReader(transport));
  await assert.rejects(operation.reconcile(), /DEPLOYMENT_RUNTIME_AND_LIVE_SCOPE_REQUIRED/);
  assert.deepEqual(operation.snapshot(), unknownState);
  assert.equal(calls, 0);
});

test('bound recovery requires supplied exact application policy scope before qualification', async (): Promise<void> => {
  const value = fixture();
  const expected: RecoveryScope = { chainId: '97', pool: POOL, runtimeHash: OTHER, artifactHash: BLOCK,
    applicationReleaseHash: HASH, executionPolicyHash: OTHER };
  const record = parseRecoveryRecord({ ...value.record, version: 2, applicationReleaseHash: HASH, executionPolicyHash: OTHER });
  const reader = new Reader(value);
  assert.throws(() => createRecoveredPayout(record, reader), /EXPECTED_SCOPE_REQUIRED/);
  assert.throws(() => createRecoveredPayout(value.record, reader, expected), /SCOPE_MISMATCH/);
  for (const field of ['pool', 'runtimeHash', 'artifactHash', 'applicationReleaseHash', 'executionPolicyHash'] satisfies readonly (keyof RecoveryScope)[]) {
    const foreign = { ...expected, [field]: field === 'pool' ? SENDER : '0x' + 'ef'.repeat(32) };
    assert.throws(() => createRecoveredPayout(record, reader, foreign), /SCOPE_MISMATCH/);
  }
  assert.deepEqual(reader.calls, []);
  const mutable = { ...expected };
  const operation = createRecoveredPayout(record, reader, mutable);
  mutable.executionPolicyHash = BLOCK;
  assert.deepEqual(await operation.reconcile(), confirmedState);
  assert.equal('broadcast' in operation, false);
});
