import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProtectedTacitLifecycle } from '../src/tacit/protected-lifecycle.ts';
import { ProductionTacitCore } from '../src/tacit/production-core.ts';
import type { ProductionHistory } from '../src/tacit/production-core.ts';
import type { ProtectedTransport } from '../src/protected/transport.ts';
import type { WitnessRequest } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { makeEvmPoolZk, poolAsset } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

const pool = '0x' + '12'.repeat(20);
const tip = '0x' + '56'.repeat(32);
const topic = '0x' + '34'.repeat(32);
const config = { pool, fromBlock: '0x0', headSelector: '0x12345678', transactTopic: topic };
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
const word = (value: bigint): string => value.toString(16).padStart(64, '0');
const head = '0x' + word(zk.tree([]).root) + word(0n);
function request(): WitnessRequest {
  return { asset: poolAsset({ chainId: 97n, pool, token: '0x' + '00'.repeat(20) }),
    leaves: [], inputs: [null, null], outputs: [null, null], extAmount: 0n, fee: 0n, extDataHash: 0n };
}
function transport(read?: ProtectedTransport['rpc']): ProtectedTransport {
  return { state: (): 'ready' => 'ready', echo: async (): Promise<string> => { throw new Error('NO_ECHO'); },
    rpc: read ?? (async (method): Promise<unknown> => {
      if (method === 'eth_chainId') return '0x61';
      if (method === 'eth_getBlockByNumber') return { number: '0x1', hash: tip };
      if (method === 'eth_getLogs') return [];
      if (method === 'eth_call') return head;
      throw new Error('READ_ONLY');
    }) };
}
const history: ProductionHistory = { leaves: [1n, 2n], tipHash: tip, spent: new Set(), transacts: [],
  outputs: [{ leaf: 1n, index: 0, memo: '0x' }, { leaf: 2n, index: 1, memo: '0x' }] };

test('history snapshots caller config before the first awaited chain read', async (context): Promise<void> => {
  const mutable = { ...config };
  const core = new ProductionTacitCore();
  let observed = '';
  context.mock.method(core, 'history', async (value: typeof config): Promise<ProductionHistory> => {
    observed = value.pool;
    return { ...history, leaves: [], outputs: [] };
  });
  const lifecycle = new ProtectedTacitLifecycle(core, transport(async (method): Promise<unknown> => {
    if (method === 'eth_chainId') { mutable.pool = '0x' + 'ab'.repeat(20); return '0x61'; }
    return { hash: tip };
  }));
  await lifecycle.history(mutable);
  assert.equal(observed, pool);
});

test('standalone core history snapshots caller config during tip read', async (): Promise<void> => {
  const mutable = { ...config };
  let observed: unknown;
  await new ProductionTacitCore().history(mutable, async (method, params): Promise<unknown> => {
    if (method === 'eth_getBlockByNumber') { mutable.pool = '0x' + 'ab'.repeat(20); return { number: '0x1', hash: tip }; }
    if (method === 'eth_getLogs') { observed = params[0]; return []; }
    return head;
  });
  assert.deepEqual(observed, { address: pool, fromBlock: '0x0', toBlock: '0x1' });
});

test('history refuses a snapshot whose latest tip advanced after collection', async (): Promise<void> => {
  let latest = 0;
  const lifecycle = new ProtectedTacitLifecycle(new ProductionTacitCore(), transport(async (method, params): Promise<unknown> => {
    if (method === 'eth_chainId') return '0x61';
    if (method === 'eth_getLogs') return [];
    if (method === 'eth_call') return head;
    if (params[0] === 'latest') latest++;
    return { number: '0x1', hash: latest > 1 ? '0x' + '78'.repeat(32) : tip };
  }));
  await assert.rejects(lifecycle.history(config), /PROOF_STALE/);
  assert.equal(lifecycle.status(), 'failed');
});

test('raw proof snapshots nested caller request before awaited RPC', async (context): Promise<void> => {
  const output = { v: 0n, npk: 1n, rho: 2n };
  const mutable = { ...request(), outputs: [output, null] };
  const core = new ProductionTacitCore();
  let observed: unknown;
  context.mock.method(core, 'prove', async (value: WitnessRequest): Promise<unknown> => {
    observed = value;
    return { wire: new Uint8Array(256), publicSignals: [] };
  });
  const lifecycle = new ProtectedTacitLifecycle(core, transport(async (method): Promise<unknown> => {
    if (method === 'eth_chainId') { mutable.asset = 0n; output.v = 999n; return '0x61'; }
    return { hash: tip };
  }));
  await lifecycle.prove(pool, mutable, (): void => {});
  assert.deepEqual(observed, { ...request(), outputs: [{ v: 0n, npk: 1n, rho: 2n }, null] });
});

test('recovery callback cannot rewrite validated output index or leaf', async (context): Promise<void> => {
  const core = new ProductionTacitCore();
  context.mock.method(core, 'history', async (): Promise<ProductionHistory> => structuredClone(history));
  const lifecycle = new ProtectedTacitLifecycle(core, transport());
  const result = await lifecycle.recover(config, (output) => {
    const index = output.index;
    Reflect.set(output, 'index', 100);
    Reflect.set(output, 'leaf', 900n);
    return { value: 10n, nullifier: BigInt(index + 1) };
  });
  assert.deepEqual(result.notes.map((note) => [note.index, note.leaf]), [[0, 1n], [1, 2n]]);
});

test('recovery rejects duplicate recovered nullifier rather than double counting', async (context): Promise<void> => {
  const core = new ProductionTacitCore();
  context.mock.method(core, 'history', async (): Promise<ProductionHistory> => history);
  const lifecycle = new ProtectedTacitLifecycle(core, transport());
  await assert.rejects(lifecycle.recover(config, () => ({ value: 10n, nullifier: 7n })), /RECOVERY_DUPLICATE/);
});

test('validated proof rejects sparse leaves at admission before witness or worker', async (): Promise<void> => {
  const sparse: bigint[] = new Array<bigint>(2);
  await assert.rejects(new ProductionTacitCore().prove({ ...request(), leaves: sparse }, async (): Promise<boolean> => true,
    (): void => {}, history), /PROOF_HISTORY/);
});

test('core ignores undeclared tree override and consumes validated leaves', async (): Promise<void> => {
  let created = 0;
  const expected = zk.buildWitness(request()).publicSignals;
  const core = new ProductionTacitCore(() => {
    created++;
    return {
      onmessage: null, onerror: null, onmessageerror: null,
      postMessage(message: unknown): void {
        const type: unknown = typeof message === 'object' && message !== null ? Reflect.get(message, 'type') : null;
        queueMicrotask((): void => { this.onmessage?.(new MessageEvent('message', { data: type === 'init' ? { type: 'ready' } :
          { type: 'result', wire: new Uint8Array(256), publicSignals: expected } })); });
      },
      terminate(): void {},
    };
  });
  const supplied = { ...request(), get tree(): never { throw new Error('UNVALIDATED_TREE_USED'); } };
  const proof = await core.prove(supplied, async (): Promise<boolean> => true, (): void => {},
    { leaves: [], outputs: [], spent: new Set(), tipHash: tip, transacts: [] });
  assert.equal(proof.wire.length, 256);
  assert.equal(created, 1);
});

test('history rejects repeated nonzero nullifiers within a valid canonical event', async (): Promise<void> => {
  const data = '0x' + [0n, 0n, 0n, zk.tree([]).root, 0n, 0n, 0n, 0n, 320n, 352n, 0n, 0n].map(word).join('');
  await assert.rejects(new ProductionTacitCore().history(config, async (method): Promise<unknown> => {
    if (method === 'eth_getBlockByNumber') return { number: '0x1', hash: tip };
    if (method === 'eth_call') return head;
    return [{ address: pool, removed: false, topics: [topic, '0x' + word(7n), '0x' + word(7n)],
      blockHash: tip, blockNumber: '0x1', transactionHash: '0x' + '90'.repeat(32), transactionIndex: '0x0', logIndex: '0x0', data }];
  }), /LOG_NULLIFIER/);
});

test('history rejects a starting block after its selected tip even with empty logs', async (): Promise<void> => {
  await assert.rejects(new ProductionTacitCore().history({ ...config, fromBlock: '0x2' }, async (method): Promise<unknown> => {
    if (method === 'eth_getBlockByNumber') return { number: '0x1', hash: tip };
    if (method === 'eth_getLogs') return [];
    return head;
  }), /LOG_RANGE/);
});

test('history snapshots RPC log topics before awaited canonical block read', async (): Promise<void> => {
  const topics = [topic, '0x' + word(7n), '0x' + word(0n)];
  const data = '0x' + [0n, 0n, 0n, zk.tree([]).root, 0n, 0n, 0n, 0n, 320n, 352n, 0n, 0n].map(word).join('');
  const result = await new ProductionTacitCore().history(config, async (method, params): Promise<unknown> => {
    if (method === 'eth_getBlockByNumber') {
      if (params[0] !== 'latest') topics[1] = '0x' + word(0n);
      return { number: '0x1', hash: tip };
    }
    if (method === 'eth_call') return head;
    return [{ address: pool, removed: false, topics, blockHash: tip, blockNumber: '0x1',
      transactionHash: '0x' + '90'.repeat(32), transactionIndex: '0x0', logIndex: '0x0', data }];
  });
  assert.equal(result.spent.has('7'), true);
});

for (const [name, candidate] of [
  ['coercible amount', { ...request(), extAmount: '0', fee: 0n }],
  ['negative balanced fee', { ...request(), extAmount: -1n, fee: -1n }],
  ['falsy non-null input', { ...request(), inputs: [false, null] }],
  ['falsy non-null output', { ...request(), outputs: [0, null] }],
] satisfies readonly (readonly [string, unknown])[]) {
  test(`core rejects ${name} before worker creation`, async (): Promise<void> => {
    let created = 0;
    const core = new ProductionTacitCore(() => { created++; throw new Error('WORKER_CREATED'); });
    const supplied = request();
    assert.ok(typeof candidate === 'object' && candidate !== null);
    Object.assign(supplied, candidate);
    await assert.rejects(core.prove(supplied, async (): Promise<boolean> => true, (): void => {}), /PROOF_REQUEST/);
    assert.equal(created, 0);
  });
}

test('recovery rejects a nullifier outside the circuit field instead of counting an unspendable note', async (context): Promise<void> => {
  const core = new ProductionTacitCore();
  context.mock.method(core, 'history', async (): Promise<ProductionHistory> => structuredClone(history));
  const lifecycle = new ProtectedTacitLifecycle(core, transport());
  const modulus = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
  await assert.rejects(lifecycle.recover(config, (output) => output.index === 0 ? { value: 10n, nullifier: modulus } : null),
    /RECOVERY_NOTE_INVALID/);
});
