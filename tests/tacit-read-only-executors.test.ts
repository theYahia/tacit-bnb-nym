import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReadOnlyExecutors } from '../src/tacit/read-only-executors.ts';
import type { ReadOnlyExecutorOptions, ReadOnlyObservation, ReadOnlyRouteAdapter } from '../src/tacit/read-only-executors.ts';
import type { CampaignFlow, CampaignIdentity, FlowExecution } from '../src/tacit/read-only-campaign.ts';
import type { JsonValue, RpcMethod } from '../src/protected/transport.ts';
import { parseRecoveryRecord } from '../src/tacit/user-recovery.ts';
import { PAYOUT_TRANSACT_TOPIC } from '../src/protected/production-payout.ts';
import { extDataHash, poolAsset, makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

// Every RPC response, observer and wallet callback below is synthetic. No network or keys.
const POOL = '0x' + '12'.repeat(20);
const SENDER = '0x' + 'aa'.repeat(20);
const RECIPIENT = '0x' + '56'.repeat(20);
const HASH = '0x' + 'bb'.repeat(32);
const BLOCK = '0x' + 'cc'.repeat(32);
const RUNTIME = '0x' + 'dd'.repeat(32);
const ZERO = '0x0000000000000000000000000000000000000000';
const word = (value: bigint): string => BigInt.asUintN(256, value).toString(16).padStart(64, '0');
const zk = makeEvmPoolZk({ poseidon: (values: readonly bigint[]): bigint => poseidon2(values) });
const root = zk.tree([11n, 12n]).root;
const asset = poolAsset({ chainId: 97n, pool: POOL, token: ZERO });
const ext = { recipient: RECIPIENT, extAmount: -700n, relayer: ZERO, fee: 0n, memo0: '0x', memo1: '0x' };
const signals = [root, root, root, 2n, 21888242871839275222246405745257275088548364400416034343698204186575808495617n - 700n,
  extDataHash({ chainId: 97n, pool: POOL, ...ext }), asset, 7n, 8n, 0n, 0n].map(String);
const suffix = word(BigInt(RECIPIENT)) + word(-700n) + word(0n) + word(0n);
const calldata = '0xabca2b04' + Array.from({ length: 8 }, (_, index) => word(BigInt(index + 1))).join('') +
  signals.map((value) => word(BigInt(value))).join('') + suffix + word(800n) + word(832n) + word(0n) + word(0n);
const operation = parseRecoveryRecord({ version: 1, chainId: '97', pool: POOL, runtimeHash: RUNTIME, artifactHash: BLOCK,
  operation: 'synthetic-exit', kind: 'exit', transaction: { chainId: '97', sender: SENDER, to: POOL,
    nonce: '0', value: '0', gasLimit: '100', pricing: { type: 'legacy', gasPrice: '2' }, data: calldata }, publicSignals: signals,
  expectation: { type: 'exit', recipient: RECIPIENT, amountWei: '700', changeWei: '0', sourceLeaves: ['11', '12'],
    outputs: [{ leaf: '0', memo: '0x' }, { leaf: '0', memo: '0x' }], inputNullifiers: ['7', '8'] },
  stage: { type: 'signed', hash: HASH, reservationWei: '200' } });
function log(exit: boolean): Readonly<Record<string, unknown>> {
  return { address: POOL, blockHash: BLOCK, blockNumber: '0x1', transactionHash: exit ? HASH : RUNTIME,
    transactionIndex: exit ? '0x2' : '0x1', logIndex: exit ? '0x3' : '0x2', removed: false,
    topics: [PAYOUT_TRANSACT_TOPIC, '0x' + word(exit ? 7n : 0n), '0x' + word(exit ? 8n : 0n)],
    data: '0x' + word(exit ? 0n : 11n) + word(exit ? 0n : 12n) + word(exit ? 2n : 0n) + word(root) +
      (exit ? suffix : word(0n).repeat(4)) + word(320n) + word(352n) + word(0n) + word(0n) };
}
const identity: CampaignIdentity = { pool: POOL, fromBlock: '0x1', headSelector: '0x12345678', transactTopic: PAYOUT_TRANSACT_TOPIC,
  serviceId: 'synthetic-same-service', chainId: 97, stateId: BLOCK, receiptId: HASH, runtimeId: RUNTIME,
  clientId: 'synthetic-client', workerId: 'synthetic-worker', artifactsId: BLOCK, browserId: 'synthetic-node-test' };
const flows: readonly CampaignFlow[] = ['POOL_HISTORY', 'POOL_RECOVERY_READ_ONLY', 'POOL_RECEIPT_CONFIRMATION'];

class SyntheticAdapter {
  readonly route = 'nym';
  readonly serviceId = identity.serviceId;
  readonly events: string[] = [];
  calls = 0;
  opened = 0;
  observed = 0;
  chain = '0x61';
  receipt: unknown = { transactionHash: HASH, status: '0x1', blockHash: BLOCK, blockNumber: '0x1',
    gasUsed: '0x3', effectiveGasPrice: '0x2', from: SENDER, to: POOL, transactionIndex: '0x2', logs: [log(true)] };
  logs: unknown = [log(false), log(true)];
  coverage: ReadOnlyObservation['coverage'] = { rpc: true, artifacts: true, bootstrap: true, carrier: true, coverTraffic: true, ownedResources: true };
  async rpc(method: RpcMethod, params: readonly JsonValue[]): Promise<unknown> {
    this.events.push(method); this.calls++;
    switch (method) {
      case 'eth_chainId': return this.chain;
      case 'eth_getBlockByNumber': assert.equal(params[0], '0x1'); return { number: '0x1', hash: BLOCK };
      case 'eth_getLogs': assert.deepEqual(params, [{ address: POOL, fromBlock: '0x1', toBlock: '0x1' }]); return this.logs;
      case 'eth_call': assert.equal(params[1], '0x1'); return '0x' + word(root) + word(2n);
      case 'eth_getTransactionReceipt': assert.equal(params[0], HASH); return this.receipt;
      case 'eth_getTransactionByHash': return { hash: HASH, chainId: '0x61', from: SENDER, to: POOL, nonce: '0x0', value: '0x0',
        gas: '0x64', gasPrice: '0x2', type: '0x0', input: calldata, blockHash: BLOCK, blockNumber: '0x1', transactionIndex: '0x2' };
      default: throw new Error('SYNTHETIC_UNEXPECTED_METHOD');
    }
  }
  observe(): ReadOnlyObservation {
    this.observed++; this.events.push('observe');
    return { requests: this.calls, bytes: 4096, logs: this.events.includes('eth_getLogs') ? 2 : 0,
      coverage: this.coverage, pendingOperations: 0 };
  }
}
function options(adapter: ReadOnlyRouteAdapter = new SyntheticAdapter()): ReadOnlyExecutorOptions {
  return { qualification: { identity, block: { number: '0x1', hash: BLOCK }, token: ZERO, asset,
    readScope: 'qualified_native97_read_only', permittedFlows: flows }, nym: adapter,
    upperCost: { requests: 32, bytes: 65536, logs: 3 }, maxLogBlockRange: 1,
    wallet: { open: (output): { readonly value: bigint; readonly nullifier: bigint } => ({ value: 100n, nullifier: BigInt(output.index) + 9n }) }, operation };
}
function execution(flowId: CampaignFlow, adapter: SyntheticAdapter, extra: Partial<FlowExecution> = {}): FlowExecution {
  return { flowId, identity, route: 'nym', phase: 'cold', pairId: 0, signal: new AbortController().signal,
    deadlineMs: 1000, remainingMs: (): number => 1000,
    reserve: (cost, range): void => { assert.deepEqual(cost, { requests: 32, bytes: 65536, logs: 3 });
      assert.equal(range, 1); assert.equal(adapter.calls, 0); assert.equal(adapter.observed, 0); adapter.events.push('reserve'); }, ...extra };
}

for (const flow of flows) {
  test(`synthetic actual lifecycle/core ${flow} validates pinned history without sign or send`, async (): Promise<void> => {
    const adapter = new SyntheticAdapter();
    const result = await createReadOnlyExecutors(options(adapter))[flow](execution(flow, adapter));
    assert.equal(result.status, 'succeeded'); assert.equal(result.accountingComplete, true);
    assert.equal(Reflect.get(result, 'physicalTeardownConfirmed'), false);
    assert.equal(adapter.events[0], 'reserve'); assert.ok(adapter.events.includes('eth_getLogs'));
    assert.ok(adapter.events.includes('eth_call')); assert.equal(adapter.events.includes('eth_sendRawTransaction'), false);
    if (flow === 'POOL_RECEIPT_CONFIRMATION') assert.ok(adapter.events.includes('eth_getTransactionByHash'));
  });
}

test('synthetic mismatched identity, native asset, pinned range and read permission refuse before callbacks', async (): Promise<void> => {
  const original = options();
  const variants: readonly ReadOnlyExecutorOptions[] = [
    { ...original, qualification: { ...original.qualification, asset: asset + 1n } },
    { ...original, qualification: { ...original.qualification, block: { number: '0x2', hash: BLOCK } } },
    { ...original, qualification: { ...original.qualification, permittedFlows: [] } },
    { ...original, qualification: { ...original.qualification, identity: { ...identity, stateId: RUNTIME } } },
    { ...original, qualification: { ...original.qualification, identity: { ...identity, runtimeId: BLOCK } } },
  ];
  for (const variant of variants) {
    const adapter = new SyntheticAdapter(); const value = { ...variant, nym: adapter };
    assert.equal((await createReadOnlyExecutors(value).POOL_HISTORY(execution('POOL_HISTORY', adapter))).status, 'failed');
    assert.deepEqual(adapter.events, []);
  }
  const adapter = new SyntheticAdapter();
  assert.equal((await createReadOnlyExecutors(options(adapter)).POOL_HISTORY(execution('POOL_HISTORY', adapter,
    { identity: { ...identity, clientId: 'wrong-client' } }))).status, 'failed'); assert.deepEqual(adapter.events, []);
});

test('synthetic direct is explicit separate diagnostic only and Nym failure never falls back', async (): Promise<void> => {
  const adapter = new SyntheticAdapter(); const baseline = new SyntheticAdapter();
  const direct: ReadOnlyRouteAdapter = { route: 'direct', serviceId: identity.serviceId,
    diagnosticPermit: 'explicitly_permitted_isolated_diagnostic', rpc: baseline.rpc.bind(baseline), observe: baseline.observe.bind(baseline) };
  const value = options(adapter);
  assert.equal((await createReadOnlyExecutors(value).POOL_HISTORY(execution('POOL_HISTORY', adapter, { route: 'direct' }))).status, 'failed');
  const successful = await createReadOnlyExecutors({ ...value, direct }).POOL_HISTORY(execution('POOL_HISTORY', baseline, { route: 'direct' }));
  assert.equal(successful.status, 'succeeded'); assert.equal(adapter.calls, 0);
  baseline.calls = 0; baseline.events.length = 0; adapter.chain = '0x1';
  assert.equal((await createReadOnlyExecutors({ ...value, direct }).POOL_HISTORY(execution('POOL_HISTORY', adapter))).status, 'failed');
  assert.equal(baseline.calls, 0);
});

test('synthetic missing carrier/cover visibility is accounting unknown and quarantines subsequent work', async (): Promise<void> => {
  const adapter = new SyntheticAdapter(); adapter.coverage = { ...adapter.coverage, carrier: false, coverTraffic: false };
  const executors = createReadOnlyExecutors(options(adapter));
  const result = await executors.POOL_HISTORY(execution('POOL_HISTORY', adapter));
  assert.equal(result.status, 'succeeded'); assert.equal(result.accountingComplete, false);
  const calls = adapter.calls;
  assert.equal((await executors.POOL_HISTORY(execution('POOL_HISTORY', adapter))).status, 'failed'); assert.equal(adapter.calls, calls);
});

test('synthetic null receipt and malformed effect cannot simulate confirmed operation', async (): Promise<void> => {
  for (const receipt of [null, { transactionHash: HASH, status: '0x1' }]) {
    const adapter = new SyntheticAdapter(); adapter.receipt = receipt;
    assert.equal((await createReadOnlyExecutors(options(adapter)).POOL_RECEIPT_CONFIRMATION(execution('POOL_RECEIPT_CONFIRMATION', adapter))).status, 'failed');
  }
  const adapter = new SyntheticAdapter(); adapter.logs = [log(false)];
  assert.equal((await createReadOnlyExecutors(options(adapter)).POOL_RECEIPT_CONFIRMATION(execution('POOL_RECEIPT_CONFIRMATION', adapter))).status, 'failed');
});

test('synthetic reservation failure, log overflow and invalid recovery notes prevent successful flow', async (): Promise<void> => {
  const adapter = new SyntheticAdapter();
  await assert.rejects(createReadOnlyExecutors(options(adapter)).POOL_HISTORY(execution('POOL_HISTORY', adapter,
    { reserve: (): never => { throw new Error('SYNTHETIC_BUDGET'); } })), /SYNTHETIC_BUDGET/); assert.equal(adapter.calls, 0);
  adapter.logs = [log(false), log(true), log(true), log(true)];
  assert.equal((await createReadOnlyExecutors(options(adapter)).POOL_HISTORY(execution('POOL_HISTORY', adapter))).status, 'failed');
  const recovery = new SyntheticAdapter(); let opened = 0;
  const value = options(recovery);
  assert.equal((await createReadOnlyExecutors({ ...value, wallet: { open: (): { readonly value: bigint; readonly nullifier: bigint } => {
    opened++; return { value: -1n, nullifier: 9n }; } } }).POOL_RECOVERY_READ_ONLY(execution('POOL_RECOVERY_READ_ONLY', recovery))).status, 'failed');
  assert.equal(opened, 1);
});

test('synthetic cancellation/deadline returns without physical teardown or late publication', async (): Promise<void> => {
  for (const cancelled of [true, false]) {
    const adapter = new SyntheticAdapter(); const deferred = Promise.withResolvers<unknown>();
    const controller = new AbortController();
    const value = options({ route: 'nym', serviceId: identity.serviceId, observe: adapter.observe.bind(adapter),
      rpc: async (): Promise<unknown> => { adapter.calls++; if (cancelled) controller.abort(); return await deferred.promise; } });
    const executors = createReadOnlyExecutors(value);
    const result = await executors.POOL_HISTORY(execution('POOL_HISTORY', adapter, { signal: controller.signal, remainingMs: (): number => 5 }));
    assert.equal(result.status, cancelled ? 'cancelled' : 'timed_out'); assert.equal(result.accountingComplete, false);
    assert.equal(Reflect.get(result, 'physicalTeardownConfirmed'), false); assert.equal(adapter.observed, 0);
    deferred.resolve('0x61');
    assert.equal((await executors.POOL_HISTORY(execution('POOL_HISTORY', adapter))).status, 'failed');
    assert.equal(adapter.calls, 1);
  }
});

test('synthetic changed pinned hash refuses before wallet opener and observer', async (): Promise<void> => {
  const adapter = new SyntheticAdapter(); let opened = 0;
  const value = options({ route: 'nym', serviceId: identity.serviceId, observe: adapter.observe.bind(adapter),
    rpc: async (method, params): Promise<unknown> => method === 'eth_getBlockByNumber' ?
      { number: '0x1', hash: RUNTIME } : await adapter.rpc(method, params) });
  const result = await createReadOnlyExecutors({ ...value, wallet: { open: (): null => { opened++; return null; } } })
    .POOL_RECOVERY_READ_ONLY(execution('POOL_RECOVERY_READ_ONLY', adapter));
  assert.equal(result.status, 'failed'); assert.equal(opened, 0); assert.equal(adapter.observed, 0);
});

test('synthetic observer aggregate overflow cannot claim complete resource accounting', async (): Promise<void> => {
  const adapter = new SyntheticAdapter();
  const value = options({ route: 'nym', serviceId: identity.serviceId, rpc: adapter.rpc.bind(adapter),
    observe: (): ReadOnlyObservation => ({ ...adapter.observe(), bytes: 65537, pendingOperations: 1 }) });
  const result = await createReadOnlyExecutors(value).POOL_HISTORY(execution('POOL_HISTORY', adapter));
  assert.equal(result.status, 'succeeded'); assert.equal(result.accountingComplete, false);
});
