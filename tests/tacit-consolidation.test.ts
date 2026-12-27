import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SequentialSelfConsolidation, consolidationManifest, createConsolidationRecovery } from '../src/tacit/consolidation.ts';
import type { ConsolidationDependencies, ConsolidationLimits, ConsolidationRecord, ConsolidationResolution, ConsolidationStep, LegacyQualifiedConsolidationAdapter } from '../src/tacit/consolidation.ts';
import type { PrivatePayoutBuild } from '../src/tacit/private-payout.ts';
import type { ProductionHistory } from '../src/tacit/production-core.ts';
import type { RecoveredNote } from '../src/tacit/protected-lifecycle.ts';
import type { PayoutRequest } from '../src/protected/payout-desk.ts';
import type { PayoutOperation } from '../src/protected/payout-runtime.ts';
import { poolAsset, extDataHash } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { parseRecoveryRecord } from '../src/tacit/user-recovery.ts';
import type { RecoveryRecord, RecoveryScope } from '../src/tacit/user-recovery.ts';
import type { RecoveryReader } from '../src/protected/recovered-payout.ts';
import { PAYOUT_TRANSACT_TOPIC } from '../src/protected/production-payout.ts';

const POOL = '0x' + '11'.repeat(20);
const ZERO = '0x' + '00'.repeat(20);
const TIP = '0x' + 'aa'.repeat(32);
const MEMO = '0x' + '11'.repeat(65);
const LIMITS: ConsolidationLimits = { maxNotes: 6, maxSteps: 4, maxValueWei: 10000n,
  gasLimit: 100n, maxGasPriceWei: 2n, maxTotalGasWei: 800n };

// Controller-only injected evidence: no identities, keys, encryption, proofs, signing or chain lifecycle.
function fixture(values: readonly bigint[] = [40n, 30n, 20n, 10n]): {
  readonly wallet: { address(): string; open(output: ProductionHistory['outputs'][number], asset: bigint): RecoveredNote | null;
    build(history: ProductionHistory, request: PayoutRequest, operation: PayoutOperation, pool: string, feeWei: bigint): PrivatePayoutBuild };
  readonly dependencies: ConsolidationDependencies;
  readonly events: string[];
  readonly records: ConsolidationRecord[];
  readonly builds: PrivatePayoutBuild[];
  getHistory(): ProductionHistory;
  setHistory(history: ProductionHistory): void;
  setResolution(resolution: ConsolidationResolution): void;
  landed(step: ConsolidationStep): ProductionHistory;
} {
  let current: ProductionHistory = { tipHash: TIP, leaves: values.flatMap((value) => [value + 1000n, 0n]),
    outputs: values.flatMap((value, index) => [{ index: index * 2, leaf: value + 1000n, memo: `owned:${value}` },
      { index: index * 2 + 1, leaf: 0n, memo: '0x' }]), spent: new Set(), transacts: [] };
  let resolution: ConsolidationResolution = { status: 'pending' };
  const events: string[] = [];
  const records: ConsolidationRecord[] = [];
  const builds: PrivatePayoutBuild[] = [];
  const known = new Map<string, bigint>();
  const wallet = {
    address(): string { return 'bp1-injected-owner-not-a-protocol-address'; },
    open(output: ProductionHistory['outputs'][number], _asset: bigint): RecoveredNote | null {
      const value = output.memo.startsWith('owned:') ? BigInt(output.memo.slice(6)) : known.get(`${output.index}:${output.leaf}:${output.memo}`);
      return value === undefined ? null : { value, nullifier: BigInt(output.index + 1) };
    },
    build(history: ProductionHistory, request: PayoutRequest, operation: PayoutOperation, pool: string, feeWei: bigint): PrivatePayoutBuild {
      events.push('build');
      assert.equal(operation, 'payment'); assert.equal(pool, POOL); assert.equal(feeWei, 0n);
      assert.equal(request.recipient, wallet.address());
      const owned = history.outputs.flatMap((output) => {
        const note = wallet.open(output, 0n);
        return note === null || history.spent.has(note.nullifier.toString()) ? [] : [{ ...note, index: output.index }];
      }).sort((a, b) => a.value === b.value ? a.index - b.index : a.value > b.value ? -1 : 1).slice(0, 2);
      const inputs = owned.map((note) => ({ v: note.value, index: note.index, rho: 1n, sk: 1n, nk: 1n }));
      const extData = { recipient: ZERO, extAmount: 0n, relayer: ZERO, fee: 0n, memo0: MEMO, memo1: '0x' };
      const asset = poolAsset({ chainId: 97n, pool, token: ZERO });
      const hash = extDataHash({ chainId: 97n, pool, ...extData });
      const publicSignals = ['1', '1', '0', history.leaves.length.toString(), '0', hash.toString(), asset.toString(), ...owned.map((note) => note.nullifier.toString()),
        (request.amountWei + 2000n).toString(), '0'];
      const build: PrivatePayoutBuild = { request: { asset, leaves: [...history.leaves], inputs,
        outputs: [{ v: request.amountWei, npk: 1n, rho: 1n }, null], extAmount: 0n, fee: 0n, extDataHash: hash },
        quote: { balanceWei: owned.reduce((sum, note) => sum + note.value, 0n), changeWei: 0n, feeWei: 0n },
        extData,
        publicSignals, verifyEffect(): boolean { throw new Error('FIXTURE_NOT_CHAIN_VERIFICATION'); } };
      builds.push(build); return build;
    },
  };
  const dependencies: ConsolidationDependencies = {
    async history(): Promise<ProductionHistory> { events.push('history'); return structuredClone(current); },
    async estimateGas(): Promise<bigint> { events.push('gas'); return 90n; },
    async approve(manifest): Promise<string> { events.push('approve'); return manifest; },
    async record(state): Promise<void> { events.push(`record:${state.status}`); records.push(structuredClone(state)); },
    async submitOnce(_build, step, manifest): Promise<void> {
      events.push('submit'); assert.equal(manifest, consolidationManifest(step));
      assert.equal(records.at(-1)?.status, 'unknown');
    },
    async reconcile(_step, _manifest): Promise<ConsolidationResolution> { events.push('reconcile'); return resolution; },
  };
  return { wallet, dependencies, events, records, builds,
    getHistory(): ProductionHistory { return structuredClone(current); },
    setHistory(history): void { current = structuredClone(history); },
    setResolution(value): void { resolution = value; },
    landed(step): ProductionHistory {
      const leaf = BigInt(step.publicSignals[9]);
      known.set(`${step.leaves.length}:${leaf}:${step.memo0}`, step.valueWei);
      return { ...current, tipHash: '0x' + 'bb'.repeat(32), leaves: [...current.leaves, leaf, 0n],
        spent: new Set([...current.spent, ...step.inputs.map((note) => note.nullifier.toString())]),
        outputs: [...current.outputs, { index: step.leaves.length, leaf, memo: step.memo0 },
          { index: step.leaves.length + 1, leaf: 0n, memo: step.memo1 }] };
    },
  };
}

function pending(controller: SequentialSelfConsolidation): Extract<ConsolidationRecord, { readonly status: 'unknown' }> {
  const state = controller.snapshot();
  assert.equal(state.status, 'unknown');
  if (state.status !== 'unknown') throw new Error('TEST_STATE');
  return state;
}

test('injected controller consolidates four owned notes sequentially to two, preserving value and exact approval/record order', async () => {
  const f = fixture();
  const controller = new SequentialSelfConsolidation(f.wallet, POOL, LIMITS, f.dependencies);
  await controller.next();
  assert.deepEqual(f.events, ['history', 'build', 'gas', 'approve', 'history', 'record:unknown', 'submit']);
  const first = pending(controller);
  assert.equal(first.step.valueWei, 70n);
  assert.equal(first.approval, consolidationManifest(first.step));
  assert.equal(Reflect.set(first.step, 'valueWei', 1n), false);
  assert.equal(Reflect.set(first.step.notes[0], 'value', 1n), false);
  await assert.rejects(controller.next(), /BLOCKED/);
  await controller.reconcile();
  assert.equal(controller.snapshot().status, 'unknown');
  const history = f.landed(first.step);
  f.setHistory(history); f.setResolution({ status: 'confirmed', history, gasUsed: 90n, gasPriceWei: 2n });
  await controller.reconcile();
  assert.equal(controller.snapshot().status, 'ready');
  await controller.next();
  const second = pending(controller);
  assert.equal(second.step.valueWei, 90n);
  assert.equal(second.step.notes.length, 3);
  assert.equal(second.reservedWei, 400n);
  const final = f.landed(second.step);
  f.setResolution({ status: 'confirmed', history: final, gasUsed: 90n, gasPriceWei: 2n });
  await controller.reconcile();
  assert.equal(controller.snapshot().status, 'complete');
  assert.equal(controller.snapshot().completed, 2);
  assert.equal(f.events.filter((event) => event === 'submit').length, 2);
  await assert.rejects(controller.next(), /BLOCKED/);
});

test('no-op for at most two notes; count, total value and remaining count/gas budgets fail before builder', async () => {
  const noOp = fixture([10n, 20n]);
  const done = new SequentialSelfConsolidation(noOp.wallet, POOL, LIMITS, noOp.dependencies);
  assert.equal((await done.next()).status, 'complete');
  assert.equal(noOp.builds.length, 0);
  for (const limits of [{ ...LIMITS, maxNotes: 3 }, { ...LIMITS, maxSteps: 1 },
    { ...LIMITS, maxValueWei: 99n }, { ...LIMITS, maxTotalGasWei: 399n }]) {
    const f = fixture();
    const controller = new SequentialSelfConsolidation(f.wallet, POOL, limits, f.dependencies);
    await assert.rejects(controller.next(), /BUDGET/);
    assert.equal(f.builds.length, 0);
    assert.equal(f.records.length, 0);
  }
});

test('wrong approval, gas estimate, stale post-approval history and non-conserving builder cannot submit', async () => {
  for (const failure of ['approval', 'gas', 'stale', 'build']) {
    const f = fixture();
    const dependencies: ConsolidationDependencies = { ...f.dependencies,
      async approve(manifest): Promise<string> {
        if (failure === 'stale') f.setHistory({ ...f.getHistory(), tipHash: '0x' + 'cc'.repeat(32) });
        return failure === 'approval' ? manifest + ' ' : manifest;
      },
      async estimateGas(): Promise<bigint> { return failure === 'gas' ? 101n : 90n; },
    };
    const wallet = failure === 'build' ? { ...f.wallet,
      build(...args: Parameters<typeof f.wallet.build>): PrivatePayoutBuild {
        const build = f.wallet.build(...args); return { ...build, quote: { ...build.quote, changeWei: 1n } };
      } } : f.wallet;
    const controller = new SequentialSelfConsolidation(wallet, POOL, LIMITS, dependencies);
    await assert.rejects(controller.next(), /APPROVAL|GAS|STALE|BUILD/);
    assert.equal(controller.snapshot().status, 'ready');
    assert.equal(f.events.includes('submit'), false);
  }
});

test('record failure or lost submit latches unknown, recovery reconciles only and never resends', async () => {
  for (const failure of ['record', 'submit']) {
    const f = fixture();
    let submits = 0;
    const dependencies: ConsolidationDependencies = { ...f.dependencies,
      async record(state): Promise<void> { if (failure === 'record') throw new Error('DISK'); await f.dependencies.record(state); },
      async submitOnce(): Promise<void> { submits++; throw new Error('LOST_ACK'); },
    };
    const controller = new SequentialSelfConsolidation(f.wallet, POOL, LIMITS, dependencies);
    await assert.rejects(controller.next(), /DISK|LOST_ACK/);
    const state = pending(controller);
    await assert.rejects(controller.next(), /BLOCKED/);
    const restored = new SequentialSelfConsolidation(f.wallet, POOL, LIMITS, f.dependencies, state);
    await assert.rejects(restored.next(), /BLOCKED/);
    await restored.reconcile();
    assert.equal(restored.snapshot().status, 'unknown');
    assert.equal(submits, failure === 'record' ? 0 : 1);
    assert.equal(f.events.includes('submit'), false);
    const history = f.landed(state.step);
    f.setResolution({ status: 'confirmed', history, gasUsed: 90n, gasPriceWei: 2n });
    assert.equal((await restored.reconcile()).status, 'ready');
  }
});

test('pending/reverted, mismatched effects and exceeded mined gas caps never unlock the next step', async () => {
  const f = fixture();
  const controller = new SequentialSelfConsolidation(f.wallet, POOL, LIMITS, f.dependencies);
  await controller.next();
  const step = pending(controller).step;
  const history = f.landed(step);
  for (const resolution of [{ status: 'pending' }, { status: 'reverted' }]) {
    if (resolution.status === 'pending') f.setResolution({ status: 'pending' });
    else f.setResolution({ status: 'reverted' });
    assert.equal((await controller.reconcile()).status, 'unknown');
  }
  const badHistories = [f.getHistory(), { ...history, spent: new Set<string>() },
    { ...history, leaves: history.leaves.map((leaf, index) => index === 0 ? leaf + 1n : leaf) },
    { ...history, outputs: history.outputs.map((output) => output.index === step.leaves.length ? { ...output, memo: '0x' } : output) },
    { ...history, spent: new Set([...history.spent, '5']) }];
  for (const bad of badHistories) {
    f.setResolution({ status: 'confirmed', history: bad, gasUsed: 90n, gasPriceWei: 2n });
    await assert.rejects(controller.reconcile(), /EFFECT|HISTORY/);
    assert.equal(controller.snapshot().status, 'unknown');
  }
  for (const [gasUsed, gasPriceWei] of [[101n, 2n], [90n, 3n], [0n, 2n], [90n, -1n]]) {
    f.setResolution({ status: 'confirmed', history, gasUsed, gasPriceWei });
    await assert.rejects(controller.reconcile(), /EFFECT/);
  }
  await assert.rejects(controller.next(), /BLOCKED/);
});

test('persisting confirmed recovery must finish before ready; a later reorg blocks preparation', async () => {
  const f = fixture();
  let fail = false;
  const controller = new SequentialSelfConsolidation(f.wallet, POOL, LIMITS, { ...f.dependencies,
    async record(state): Promise<void> { if (fail && state.status === 'ready') throw new Error('DISK'); await f.dependencies.record(state); },
  });
  await controller.next();
  const history = f.landed(pending(controller).step);
  f.setResolution({ status: 'confirmed', history, gasUsed: 90n, gasPriceWei: 2n });
  fail = true;
  await assert.rejects(controller.reconcile(), /DISK/);
  assert.equal(controller.snapshot().status, 'unknown');
  fail = false;
  await controller.reconcile();
  await assert.rejects(controller.next(), /REORG/);
  assert.equal(f.builds.length, 1);
});

test('foreign and spent notes are excluded; duplicate owned nullifiers and malformed histories fail closed', async () => {
  const f = fixture([40n, 30n, 20n, 10n, 5n]);
  const history = f.getHistory();
  f.setHistory({ ...history, spent: new Set(['1']), outputs: history.outputs.map((output) =>
    output.index === 8 ? { ...output, memo: 'foreign' } : output) });
  const controller = new SequentialSelfConsolidation(f.wallet, POOL, LIMITS, f.dependencies);
  await controller.next();
  assert.equal(pending(controller).step.notes.length, 3);
  assert.equal(pending(controller).step.valueWei, 50n);
  const duplicate = fixture();
  const bad = new SequentialSelfConsolidation({ ...duplicate.wallet,
    open(output, asset): RecoveredNote | null {
      const note = duplicate.wallet.open(output, asset); return note === null ? null : { ...note, nullifier: 1n };
    } }, POOL, LIMITS, duplicate.dependencies);
  await assert.rejects(bad.next(), /NOTE/);
  const malformed = fixture();
  malformed.setHistory({ ...malformed.getHistory(), outputs: [] });
  await assert.rejects(new SequentialSelfConsolidation(malformed.wallet, POOL, LIMITS, malformed.dependencies).next(), /HISTORY/);
});

test('busy exclusion spans approval, and restored exact manifests/caps cannot be silently changed', async () => {
  const f = fixture();
  const held = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<string>();
  const controller = new SequentialSelfConsolidation(f.wallet, POOL, LIMITS, { ...f.dependencies,
    async approve(manifest): Promise<string> { entered.resolve(manifest); return await held.promise; },
  });
  const operation = controller.next();
  const manifest = await entered.promise;
  await assert.rejects(controller.next(), /BLOCKED/);
  await assert.rejects(controller.reconcile(), /BLOCKED/);
  held.resolve(manifest); await operation;
  const state = pending(controller);
  const copy = structuredClone(state);
  Reflect.set(copy.step, 'valueWei', 1n);
  assert.throws(() => new SequentialSelfConsolidation(f.wallet, POOL, LIMITS, f.dependencies, copy), /STEP|RECORD/);
  assert.throws(() => new SequentialSelfConsolidation(f.wallet, POOL, { ...LIMITS, maxGasPriceWei: 1n }, f.dependencies, state), /STEP|RECORD/);
  assert.throws(() => new SequentialSelfConsolidation(f.wallet, POOL, LIMITS, f.dependencies,
    { ...state, approval: state.approval + ' ' }), /RECORD/);
});

// Valid roots, calldata and checksum, but still synthetic: no keys, signing or live qualification.
function qualifiedFixture(): {
  readonly f: ReturnType<typeof fixture>;
  readonly wallet: ReturnType<typeof fixture>['wallet'];
  readonly scope: RecoveryScope;
  readonly reader: RecoveryReader;
  readonly calls: string[];
  readonly dependencies: ConsolidationDependencies & { readonly qualified: LegacyQualifiedConsolidationAdapter };
  record(build: PrivatePayoutBuild, step: ConsolidationStep): RecoveryRecord;
  mine(step: ConsolidationStep, record: RecoveryRecord): void;
  setReceipt(value: unknown): void;
  setTransaction(value: unknown): void;
} {
  const f = fixture();
  const calls: string[] = [];
  const hash = '0x' + 'ee'.repeat(32);
  const block = '0x' + 'bb'.repeat(32);
  const sender = '0x' + 'aa'.repeat(20);
  const scope: RecoveryScope = { chainId: '97', pool: POOL, runtimeHash: TIP, artifactHash: block,
    applicationReleaseHash: hash, executionPolicyHash: '0x' + 'dd'.repeat(32) };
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
  const recipient = 'bp1' + words.map((value) => alphabet[value]).join('') +
    Array.from({ length: 6 }, (_, index) => alphabet[(checksum >>> (5 * (5 - index))) & 31]).join('');
  const tree = makeEvmPoolZk({ poseidon: (values: readonly bigint[]): bigint => poseidon2(values) });
  const wallet = { ...f.wallet, address(): string { return recipient; },
    build(history: ProductionHistory, request: PayoutRequest, operation: PayoutOperation, pool: string, fee: bigint): PrivatePayoutBuild {
      const build = f.wallet.build(history, { ...request, recipient: f.wallet.address() }, operation, pool, fee);
      const root = tree.tree(history.leaves).root.toString();
      return { ...build, publicSignals: [root, root,
        tree.tree([...history.leaves, BigInt(build.publicSignals[9] ?? '-1'), 0n]).root.toString(), ...build.publicSignals.slice(3)] };
    } };
  const word = (value: bigint): string => BigInt.asUintN(256, value).toString(16).padStart(64, '0');
  const memo = (value: string): string => word(BigInt((value.length - 2) / 2)) +
    value.slice(2).padEnd(Math.ceil((value.length - 2) / 64) * 64, '0');
  function record(build: PrivatePayoutBuild, step: ConsolidationStep): RecoveryRecord {
    const first = memo(step.memo0);
    const data = '0xabca2b04' + Array.from({ length: 8 }, (_, index) => word(BigInt(index + 1))).join('') +
      step.publicSignals.map((signal) => word(BigInt(signal))).join('') + word(0n).repeat(4) +
      word(800n) + word(800n + BigInt(first.length / 2)) + first + memo(step.memo1);
    assert.deepEqual(build.publicSignals, step.publicSignals);
    return parseRecoveryRecord({ version: 2, ...scope, operation: 'consolidation-' + step.number, kind: 'payment',
      transaction: { chainId: '97', sender, to: POOL, nonce: '0', value: '0', gasLimit: '100',
        pricing: { type: 'legacy', gasPrice: '2' }, data }, publicSignals: step.publicSignals,
      expectation: { type: 'payment', recipient, amountWei: step.valueWei.toString(), changeWei: '0',
        sourceLeaves: step.leaves.map(String), outputs: [{ leaf: step.publicSignals[9], memo: step.memo0 }, { leaf: '0', memo: '0x' }],
        inputNullifiers: step.inputs.map((note) => note.nullifier.toString()) }, stage: { type: 'signed', hash, reservationWei: '200' } });
  }
  let receipt: unknown = null;
  let transaction: unknown = null;
  let history = f.getHistory();
  const reader: RecoveryReader = {
    async qualify(value): Promise<void> { calls.push('qualify'); assert.equal(value.version, 2); },
    async readReceipt(): Promise<unknown> { calls.push('receipt'); return receipt; },
    async readTransaction(): Promise<unknown> { calls.push('transaction'); return transaction; },
    async readBlockHash(): Promise<unknown> { calls.push('block'); return block; },
    async readHistory(): Promise<ProductionHistory> { calls.push('history'); return history; },
  };
  const dependencies: ConsolidationDependencies & { readonly qualified: LegacyQualifiedConsolidationAdapter } = { ...f.dependencies, qualified: { expectedScope: scope, reader,
    operation(step): string { return 'consolidation-' + step.number; },
    async prepare(build, step): Promise<RecoveryRecord> { calls.push('prepare'); return record(build, step); },
    async sendOnce(value): Promise<void> { calls.push('send'); assert.equal(value.stage.type, 'signed');
      const persisted = f.records.at(-1); assert.equal(persisted?.status, 'unknown');
      if (persisted?.status !== 'unknown') throw new Error('TEST_STATE');
      assert.deepEqual(persisted.recovery, value); },
  } };
  return { f, wallet, scope, reader, calls, dependencies, record,
    setReceipt(value): void { receipt = value; }, setTransaction(value): void { transaction = value; },
    mine(step, value): void {
      history = f.landed(step);
      const first = memo(step.memo0);
      const event = { address: POOL, blockHash: block, blockNumber: '0x1', transactionHash: hash,
        transactionIndex: '0x0', logIndex: '0x0', firstIndex: BigInt(step.leaves.length), newRoot: BigInt(step.publicSignals[2] ?? '-1'),
        topics: [PAYOUT_TRANSACT_TOPIC, ...step.inputs.map((note) => '0x' + word(note.nullifier))],
        data: '0x' + step.publicSignals.slice(9).map((signal) => word(BigInt(signal))).join('') + word(BigInt(step.leaves.length)) +
          word(BigInt(step.publicSignals[2] ?? '-1')) + word(0n).repeat(4) + word(320n) +
          word(320n + BigInt(first.length / 2)) + first + memo(step.memo1) };
      history = { ...history, transacts: [event] };
      f.setHistory(history);
      receipt = { transactionHash: hash, blockHash: block, blockNumber: '0x1', status: '0x1', transactionIndex: '0x0',
        gasUsed: '0x5a', effectiveGasPrice: '0x2', from: sender, to: POOL, logs: [{ ...event, removed: false }] };
      transaction = { hash, chainId: '0x61', from: sender, to: POOL, nonce: '0x0', value: '0x0', gas: '0x64',
        gasPrice: '0x2', type: '0x0', input: value.transaction.data, blockHash: block, blockNumber: '0x1', transactionIndex: '0x0' };
    },
  };
}

test('qualified mode persists immutable transaction-specific signed recovery before sole send and restores read-only', async () => {
  const q = qualifiedFixture();
  const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.dependencies);
  await controller.next();
  const state = pending(controller);
  assert.equal(q.f.events.includes('submit'), false);
  assert.deepEqual(q.calls, ['prepare', 'send']);
  assert.equal(q.f.records.length, 2);
  assert.equal(q.f.records[0]?.status, 'unknown');
  assert.ok(state.recovery);
  assert.equal(Reflect.set(state.recovery.transaction, 'nonce', '1'), false);
  const restored = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.dependencies, state);
  await assert.rejects(restored.next(), /BLOCKED/);
  q.f.setResolution({ status: 'confirmed', history: q.f.landed(state.step), gasUsed: 90n, gasPriceWei: 2n });
  assert.equal((await restored.reconcile()).status, 'unknown');
  q.mine(state.step, state.recovery);
  assert.equal((await restored.reconcile()).status, 'ready');
  assert.equal(q.calls.filter((call) => call === 'send').length, 1);
  assert.equal(q.f.events.includes('reconcile'), false);
});

test('qualified preparation and signed backup failures latch unknown without sending or legacy fallback', async () => {
  for (const failure of ['prepare', 'persist', 'send']) {
    const q = qualifiedFixture();
    const adapter = q.dependencies.qualified;
    assert.ok(adapter);
    const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, { ...q.dependencies,
      async record(state): Promise<void> {
        if (failure === 'persist' && state.status === 'unknown' && state.recovery !== undefined) throw new Error('BACKUP_FAILED');
        await q.f.dependencies.record(state);
      }, qualified: { ...adapter,
        async prepare(...args): Promise<RecoveryRecord> { if (failure === 'prepare') throw new Error('PREPARE_FAILED'); return await adapter.prepare(...args); },
        async sendOnce(...args): Promise<void> { await adapter.sendOnce(...args); if (failure === 'send') throw new Error('SEND_ACK_LOST'); },
      } });
    await assert.rejects(controller.next(), /FAILED|LOST/);
    await assert.rejects(controller.next(), /BLOCKED/);
    assert.equal(q.calls.includes('send'), failure === 'send');
    assert.equal(q.f.events.includes('submit'), false);
    if (failure === 'prepare') await assert.rejects(controller.reconcile(), /IDENTITY_UNKNOWN/);
    else assert.equal((await controller.reconcile()).status, 'unknown');
  }
});

test('transaction-specific seam rejects changed scope, operation, recipient, value, caps, inputs and fake roots before reads', async () => {
  const q = qualifiedFixture();
  const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.dependencies);
  await controller.next();
  const state = pending(controller); assert.ok(state.recovery);
  const input = { step: state.step, record: state.recovery, expectedScope: q.scope,
    expectedOperation: 'consolidation-1', recipient: q.wallet.address(), limits: LIMITS, reader: q.reader };
  const valid = createConsolidationRecovery(input);
  assert.equal('sendOnce' in valid, false);
  assert.equal('broadcast' in valid, false);
  for (const changed of [
    { ...input, expectedScope: { ...q.scope, executionPolicyHash: TIP } },
    { ...input, expectedOperation: 'consolidation-2' },
    { ...input, recipient: 'not-own' },
    { ...input, record: { ...state.recovery, expectation: { ...state.recovery.expectation, amountWei: '71' } } },
    { ...input, limits: { ...LIMITS, gasLimit: 101n } },
    { ...input, step: { ...state.step, inputs: [...state.step.inputs].reverse() } },
    { ...input, record: { ...state.recovery, publicSignals: ['1', ...state.recovery.publicSignals.slice(1)] } },
    { ...input, record: { ...state.recovery, stage: { type: 'intent' } } },
  ]) assert.throws(() => createConsolidationRecovery(changed), /CONSOLIDATION|RECOVERY/);
  assert.deepEqual(q.calls, ['prepare', 'send']);
});

test('transaction-specific recovery excludes concurrent receipt-history reads', async () => {
  const q = qualifiedFixture();
  const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.dependencies);
  await controller.next();
  const state = pending(controller); assert.ok(state.recovery);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const recovery = createConsolidationRecovery({ step: state.step, record: state.recovery, expectedScope: q.scope,
    expectedOperation: 'consolidation-1', recipient: q.wallet.address(), limits: LIMITS,
    reader: { ...q.reader, async qualify(record): Promise<void> { entered.resolve(); await release.promise; await q.reader.qualify(record); } } });
  const first = recovery.reconcile();
  await entered.promise;
  await assert.rejects(recovery.reconcile(), /CONSOLIDATION_BLOCKED/);
  release.resolve();
  await first;
});

test('qualified mode rejects absent Transact, wrong transaction and orphan receipt instead of callback confirmation', async () => {
  for (const failure of ['event', 'transaction', 'block']) {
    const q = qualifiedFixture();
    const adapter = q.dependencies.qualified; assert.ok(adapter);
    const reader: RecoveryReader = { ...q.reader,
      async readHistory(block): Promise<ProductionHistory> { const history = await q.reader.readHistory(block);
        return failure === 'event' ? { ...history, transacts: [] } : history; },
      async readBlockHash(number): Promise<unknown> { return failure === 'block' ? TIP : await q.reader.readBlockHash(number); },
    };
    const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, { ...q.dependencies, qualified: { ...adapter, reader } });
    await controller.next();
    const state = pending(controller); assert.ok(state.recovery);
    q.mine(state.step, state.recovery);
    if (failure === 'transaction') q.setTransaction(null);
    await assert.rejects(controller.reconcile(), /EFFECT_UNVERIFIED|TRANSACTION_MISMATCH|REORG/);
    assert.equal(controller.snapshot().status, 'unknown');
    assert.equal(q.calls.filter((call) => call === 'send').length, 1);
  }
});

test('qualified restore refuses legacy records and cannot downgrade a bound transaction to callback-only recovery', async () => {
  const q = qualifiedFixture();
  const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.dependencies);
  await controller.next();
  const state = pending(controller); assert.ok(state.recovery);
  assert.throws(() => new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.f.dependencies, state), /QUALIFIED/);
  const legacy = parseRecoveryRecord({ version: 1, chainId: state.recovery.chainId, pool: state.recovery.pool,
    runtimeHash: state.recovery.runtimeHash, artifactHash: state.recovery.artifactHash, operation: state.recovery.operation,
    kind: state.recovery.kind, transaction: state.recovery.transaction, publicSignals: state.recovery.publicSignals,
    expectation: state.recovery.expectation, stage: state.recovery.stage });
  assert.throws(() => new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.dependencies, { ...state, recovery: legacy }), /SCOPE/);
});

test('second qualified step cannot reuse the first transaction when preparation fails', async () => {
  const q = qualifiedFixture();
  const adapter = q.dependencies.qualified; assert.ok(adapter);
  const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, { ...q.dependencies,
    qualified: { ...adapter, async prepare(build, step, manifest): Promise<RecoveryRecord> {
      if (step.number === 2) throw new Error('SECOND_PREPARE_FAILED');
      return await adapter.prepare(build, step, manifest);
    } },
  });
  await controller.next();
  const first = pending(controller); assert.ok(first.recovery);
  q.mine(first.step, first.recovery);
  assert.equal((await controller.reconcile()).status, 'ready');
  await assert.rejects(controller.next(), /SECOND_PREPARE_FAILED/);
  assert.equal(pending(controller).step.number, 2);
  assert.equal(pending(controller).recovery, undefined);
  await assert.rejects(controller.reconcile(), /IDENTITY_UNKNOWN/);
  assert.equal(q.calls.filter((call) => call === 'send').length, 1);
});

test('qualified canonical anchor is rechecked before another build or restored advance', async () => {
  const q = qualifiedFixture();
  const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.dependencies);
  await controller.next();
  const first = pending(controller); assert.ok(first.recovery);
  q.mine(first.step, first.recovery);
  const ready = await controller.reconcile();
  const { recoveryAnchor: _anchor, ...stripped } = ready;
  assert.throws(() => new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.dependencies, stripped), /QUALIFIED_ANCHOR/);
  q.setReceipt(null);
  const restored = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, q.dependencies, ready);
  await assert.rejects(restored.next(), /REORG/);
  assert.equal(q.f.builds.length, 1);
  assert.equal(q.calls.filter((call) => call === 'send').length, 1);
});

test('atomic qualified seam retains exact signed record inside execute before common send', async () => {
  const q = qualifiedFixture();
  const adapter = q.dependencies.qualified; assert.ok(adapter); assert.ok('prepare' in adapter);
  const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, { ...q.dependencies,
    qualified: { expectedScope: q.scope, reader: q.reader, operation: adapter.operation,
      async execute(build, step, manifest, retainSigned): Promise<void> {
        q.calls.push('admitted');
        await retainSigned(await adapter.prepare(build, step, manifest));
        const persisted = q.f.records.at(-1); assert.equal(persisted?.status, 'unknown');
        if (persisted?.status !== 'unknown' || persisted.recovery === undefined) throw new Error('TEST_STATE');
        await adapter.sendOnce(persisted.recovery, step, manifest);
      } },
  });
  await controller.next();
  assert.deepEqual(q.calls, ['admitted', 'prepare', 'send']);
  assert.equal(q.f.events.includes('submit'), false);
  assert.ok(pending(controller).recovery);
});

test('atomic qualified retention failure prevents sole send and latches unknown', async () => {
  const q = qualifiedFixture();
  const adapter = q.dependencies.qualified; assert.ok(adapter); assert.ok('prepare' in adapter);
  const controller = new SequentialSelfConsolidation(q.wallet, POOL, LIMITS, { ...q.dependencies,
    async record(state): Promise<void> { if (state.status === 'unknown' && state.recovery !== undefined) throw new Error('USER_FILE_FAILED'); },
    qualified: { expectedScope: q.scope, reader: q.reader, operation: adapter.operation,
      async execute(build, step, manifest, retainSigned): Promise<void> {
        await retainSigned(await adapter.prepare(build, step, manifest));
        await adapter.sendOnce(q.record(build, step), step, manifest);
      } },
  });
  await assert.rejects(controller.next(), /USER_FILE_FAILED/);
  await assert.rejects(controller.next(), /BLOCKED/);
  assert.equal(q.calls.includes('send'), false);
  assert.ok(pending(controller).recovery);
});
