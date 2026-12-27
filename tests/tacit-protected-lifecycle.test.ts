import assert from 'node:assert/strict';
import { test } from 'node:test';
import { protectedTacit } from '../src/protected/tacit.ts';
import { protectedTransport } from '../src/protected/transport.ts';
import { makeEvmPoolZk, poolAsset } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import type { WitnessRequest } from '../vendor/tacit/dapp/evm-pool-zk.js';
import type { TestContext } from 'node:test';
import { ProductionTacitCore } from '../src/tacit/production-core.ts';

const config = { pool: '0x' + '12'.repeat(20), fromBlock: '0x0', headSelector: '0x12345678', transactTopic: '0x' + '34'.repeat(32) };
const tip = '0x' + '56'.repeat(32);
const zk = makeEvmPoolZk({ poseidon(values): bigint {
  switch (values.length) {
    case 2: return poseidon2(values);
    case 3: return poseidon3(values);
    case 4: return poseidon4(values);
    case 5: return poseidon5(values);
    case 7: return poseidon7(values);
    default: throw new Error('POSEIDON_ARITY');
  }
} });
const emptyHead = '0x' + zk.tree([]).root.toString(16).padStart(64, '0') + '0'.repeat(64);
function request(): WitnessRequest {
  return { asset: poolAsset({ chainId: 97n, pool: config.pool, token: '0x' + '00'.repeat(20) }),
    leaves: [], inputs: [null, null], outputs: [null, null], extAmount: 0n, fee: 0n, extDataHash: 0n };
}

test('actual protected API exposes orchestrated read-only lifecycle without signing authority', (): void => {
  assert.equal(typeof Reflect.get(protectedTacit, 'recover'), 'function');
  assert.equal(typeof Reflect.get(protectedTacit, 'preparePayment'), 'function');
  assert.equal(typeof Reflect.get(protectedTacit, 'prepareExit'), 'function');
  assert.match(protectedTacit.signing, /^blocked:/);
  assert.equal(Reflect.get(protectedTacit, 'send'), undefined);
});

test('receipt-block history remains reconcilable after latest advances and rejects pinned reorg', async (context): Promise<void> => {
  let reorg = false;
  let reads = 0;
  context.mock.method(protectedTransport, 'rpc', async (method: string, params: readonly unknown[]): Promise<unknown> => {
    if (method === 'eth_chainId') return '0x61';
    if (method === 'eth_getLogs') {
      assert.deepEqual(params, [{ address: config.pool, fromBlock: '0x0', toBlock: '0x1' }]);
      return [];
    }
    if (method === 'eth_call') { assert.equal(params[1], '0x1'); return emptyHead; }
    if (method === 'eth_getBlockByNumber') {
      assert.equal(params[0], '0x1');
      reads++;
      return { number: '0x1', hash: reorg && reads > 1 ? '0x' + '78'.repeat(32) : tip };
    }
    throw new Error('UNEXPECTED_READ');
  });
  assert.equal((await protectedTacit.history(config, { number: '0x1', hash: tip })).tipHash, tip);
  reads = 0;
  reorg = true;
  await assert.rejects(protectedTacit.history(config, { number: '0x1', hash: tip }), /REORG/);
  await assert.rejects(protectedTacit.history(config, { number: '0x01', hash: tip }), /HISTORY_BLOCK/);
});

test('actual protected lifecycle rejects stale history before invoking private builder', async (context): Promise<void> => {
  let latest = 0;
  let builds = 0;
  context.mock.method(protectedTransport, 'rpc', async (method: string): Promise<unknown> => {
    if (method === 'eth_chainId') return '0x61';
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_call') return emptyHead;
    if (method === 'eth_getBlockByNumber') return { number: '0x1', hash: ++latest > 2 ? '0x' + '78'.repeat(32) : tip };
    throw new Error('UNEXPECTED_READ');
  });
  const prepare: unknown = Reflect.get(protectedTacit, 'preparePayment');
  assert.equal(typeof prepare, 'function');
  if (typeof prepare !== 'function') return;
  await assert.rejects(prepare(config, (): WitnessRequest => { builds++; return request(); }, (): void => {}), /PROOF_STALE/);
  assert.equal(builds, 0);
});

test('actual protected cancel interrupts history and prevents private builder or resend', async (context): Promise<void> => {
  let builds = 0;
  context.mock.method(protectedTransport, 'rpc', async (method: string): Promise<unknown> => {
    if (method === 'eth_chainId') return '0x61';
    if (method === 'eth_getBlockByNumber') return { number: '0x1', hash: tip };
    if (method === 'eth_getLogs') { protectedTacit.cancel(); return []; }
    if (method === 'eth_call') return emptyHead;
    throw new Error('UNEXPECTED_READ');
  });
  const prepare: unknown = Reflect.get(protectedTacit, 'prepareExit');
  assert.equal(typeof prepare, 'function');
  if (typeof prepare !== 'function') return;
  await assert.rejects(prepare(config, (): WitnessRequest => { builds++; return request(); }, (): void => {}), /PROOF_CANCELLED/);
  assert.equal(builds, 0);
});

function stableReads(context: TestContext): AbortSignal[] {
  const signals: AbortSignal[] = [];
  context.mock.method(protectedTransport, 'rpc', async (method: string, _params: unknown, signal?: AbortSignal): Promise<unknown> => {
    assert.ok(signal);
    assert.equal(signal.aborted, false);
    signals.push(signal);
    if (method === 'eth_chainId') return '0x61';
    if (method === 'eth_getBlockByNumber') return { number: '0x1', hash: tip };
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_call') return emptyHead;
    throw new Error('UNEXPECTED_READ');
  });
  return signals;
}
class ProtocolWorker {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  postMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) throw new Error('INVALID_MESSAGE');
    if (Reflect.get(message, 'type') === 'init') {
      queueMicrotask((): void => { this.onmessage?.(new MessageEvent('message', { data: { type: 'ready' } })); });
    } else {
      const witness = zk.buildWitness(request());
      queueMicrotask((): void => { this.onmessage?.(new MessageEvent('message', { data: {
        type: 'result', wire: new Uint8Array(256), publicSignals: witness.publicSignals,
      } })); });
    }
  }
  terminate(): void {}
}
function installProtocolWorker(context: TestContext): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { value: ProtocolWorker, configurable: true });
  context.after((): void => {
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
}

test('actual API prepares payment through worker protocol and fresh history; recovery is read-only', async (context): Promise<void> => {
  const signals = stableReads(context);
  installProtocolWorker(context);
  let builds = 0;
  const proof = await protectedTacit.preparePayment(config, (history): WitnessRequest => {
    builds++;
    assert.equal(history.tipHash, tip);
    return request();
  }, (): void => {});
  assert.equal(builds, 1);
  assert.equal(proof.wire.length, 256);
  assert.equal(protectedTacit.status(), 'complete');
  assert.ok(signals.length > 0);
  assert.ok(signals.every((signal) => signal === signals[0]));
  const paymentSignal = signals[0];
  signals.length = 0;
  const recovery = await protectedTacit.recover(config, (): null => null);
  assert.ok(signals.length > 0);
  assert.ok(signals.every((signal) => signal === signals[0]));
  assert.notEqual(signals[0], paymentSignal);
  assert.equal(recovery.balance, 0n);
  assert.equal(recovery.signing, 'blocked');
});

test('actual API rejects changed leaves and wrong operation before worker creation', async (context): Promise<void> => {
  stableReads(context);
  await assert.rejects(protectedTacit.preparePayment(config, (): WitnessRequest => ({ ...request(), leaves: [1n, 2n] }), (): void => {}), /PROOF_HISTORY/);
  await assert.rejects(protectedTacit.prepareExit(config, request, (): void => {}), /PROOF_OPERATION/);
  await assert.rejects(protectedTacit.preparePayment(config, (): WitnessRequest => ({ ...request(), asset: 0n }), (): void => {}), /PROOF_SCOPE/);
});

test('raw prove shares lifecycle exclusion with history, recovery and authentication', async (context): Promise<void> => {
  const held = Promise.withResolvers<unknown>();
  const entered = Promise.withResolvers<AbortSignal>();
  context.mock.method(protectedTransport, 'rpc', async (_method: string, _params: unknown, signal?: AbortSignal): Promise<unknown> => {
    assert.ok(signal);
    entered.resolve(signal);
    return await held.promise;
  });
  const pending = protectedTacit.prove(config.pool, request(), (): void => {});
  const signal = await entered.promise;
  await assert.rejects(protectedTacit.history(config), /PROOF_BUSY/);
  await assert.rejects(protectedTacit.recover(config, (): null => null), /PROOF_BUSY/);
  await assert.rejects(protectedTacit.authenticate(), /PROOF_BUSY/);
  protectedTacit.cancel();
  assert.equal(signal.aborted, true);
  await assert.rejects(protectedTacit.history(config), /PROOF_BUSY/);
  await assert.rejects(protectedTacit.authenticate(), /PROOF_BUSY/);
  held.resolve('0x61');
  await assert.rejects(pending, /PROOF_CANCELLED/);
  assert.equal(protectedTacit.status(), 'cancelled');
});

test('freshness RPC shares operation signal and late history stays cancelled until await settles', async (context): Promise<void> => {
  const held = Promise.withResolvers<unknown>();
  const entered = Promise.withResolvers<AbortSignal>();
  const signals: AbortSignal[] = [];
  context.mock.method(ProductionTacitCore.prototype, 'history', async (): Promise<unknown> => ({
    leaves: [], tipHash: tip, spent: new Set<string>(), outputs: [],
  }));
  context.mock.method(protectedTransport, 'rpc', async (method: string, _params: unknown, signal?: AbortSignal): Promise<unknown> => {
    assert.ok(signal);
    signals.push(signal);
    if (method === 'eth_chainId') return '0x61';
    assert.equal(method, 'eth_getBlockByNumber');
    entered.resolve(signal);
    return await held.promise;
  });
  const pending = protectedTacit.history(config);
  const signal = await entered.promise;
  assert.equal(signals.length, 3);
  assert.ok(signals.every((value) => value === signal));
  protectedTacit.cancel();
  assert.equal(signal.aborted, true);
  await assert.rejects(protectedTacit.recover(config, (): null => null), /PROOF_BUSY/);
  held.resolve({ number: '0x1', hash: tip });
  await assert.rejects(pending, /PROOF_CANCELLED/);
  assert.equal(protectedTacit.status(), 'cancelled');
  await protectedTacit.history(config);
  assert.equal(protectedTacit.status(), 'complete');
  assert.notEqual(signals[3], signal);
  assert.equal(signals[3].aborted, false);
});

test('actual API discards proof when progress callback cancels', async (context): Promise<void> => {
  stableReads(context);
  installProtocolWorker(context);
  await assert.rejects(protectedTacit.preparePayment(config, request, (): void => { protectedTacit.cancel(); }), /PROOF_CANCELLED|PROOF_WORKER_ERROR/);
  assert.equal(protectedTacit.status(), 'cancelled');
});

test('actual recovery filters spent notes, ignores foreign memos and never installs storage', async (context): Promise<void> => {
  stableReads(context);
  context.mock.method(ProductionTacitCore.prototype, 'history', async (): Promise<unknown> => ({
    leaves: [1n, 2n, 3n], tipHash: tip, spent: new Set(['11']),
    outputs: [1n, 2n, 3n].map((leaf, index) => ({ leaf, index, memo: '0x' })),
  }));
  const recovery = await protectedTacit.recover(config, (output) => output.index === 2 ? null : {
    value: 100n, nullifier: output.index === 0 ? 11n : 12n,
  });
  assert.equal(recovery.balance, 100n);
  assert.equal(recovery.notes.length, 1);
  assert.equal(recovery.notes[0].index, 1);
  assert.equal(recovery.signing, 'blocked');
  await assert.rejects(protectedTacit.recover(config, () => ({ value: -1n, nullifier: 1n })), /RECOVERY_NOTE_INVALID/);
});

test('actual exit orchestration passes validated history and negative amount to production core', async (context): Promise<void> => {
  stableReads(context);
  let proofs = 0;
  context.mock.method(ProductionTacitCore.prototype, 'prove', async (built: WitnessRequest, current: () => Promise<boolean>,
    progress: (stage: string) => void, history: { readonly tipHash: string }): Promise<unknown> => {
    proofs++;
    assert.equal(built.extAmount, -100n);
    assert.equal(history.tipHash, tip);
    assert.equal(await current(), true);
    progress('proving');
    return { wire: new Uint8Array(256), publicSignals: [] };
  });
  await protectedTacit.prepareExit(config, (): WitnessRequest => ({ ...request(), extAmount: -100n }), (): void => {});
  assert.equal(proofs, 1);
});
