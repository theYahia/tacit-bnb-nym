import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { encodeProductionProof, loadProductionArtifact } from '../src/tacit/production-artifacts.ts';
import { PROOF_WORKER_CSP } from '../src/protected/csp.ts';
import { ProductionTacitCore } from '../src/tacit/production-core.ts';
import { BSC97_POOL_CHECKPOINT } from '../src/bsc97/pool-checkpoint.ts';
import { PAYOUT_TRANSACT_TOPIC } from '../src/protected/production-payout.ts';
import { makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

test('production artifacts refuse remote URLs before fetch', async () => {
  let sends = 0;
  await assert.rejects(loadProductionArtifact('https://remote.invalid/transact.wasm', 'dapp/evm-pool/transact.wasm', 'http://localhost',
    async () => { sends++; throw new Error('unexpected'); }), /ARTIFACT_SCOPE/);
  assert.equal(sends, 0);
});
test('production artifact HTTP, declared size, actual size and byte tampering fail closed', async () => {
  for (const response of [new Response(null, { status: 404 }), new Response('x', { headers: { 'content-length': '1' } }), new Response('x')]) {
    await assert.rejects(loadProductionArtifact('/artifact', 'dapp/evm-pool/transact.wasm', 'http://localhost', async () => response), /ARTIFACT_/);
  }
  await assert.rejects(loadProductionArtifact('/artifact', 'dapp/evm-pool/transact_vk.json', 'http://localhost', async () => new Response('bad')), /SHA-256/);
});
test('production artifact accepts Brotli/gzip compressed Content-Length when decoded bytes match pinned size and SHA-256', async () => {
  const vkBytes = await readFile(new URL('../vendor/tacit/dapp/evm-pool/transact_vk.json', import.meta.url));
  const wasmBytes = await readFile(new URL('../vendor/tacit/dapp/evm-pool/transact.wasm', import.meta.url));
  const compressedVk = new Response(vkBytes, { headers: { 'content-encoding': 'br', 'content-length': '1200' } });
  const loadedVk = await loadProductionArtifact('/assets/transact_vk.json', 'dapp/evm-pool/transact_vk.json', 'https://app.example', async () => compressedVk);
  assert.equal(loadedVk.byteLength, vkBytes.byteLength);
  let reportedLoaded = 0;
  const compressedWasm = new Response(wasmBytes, { headers: { 'content-encoding': 'gzip', 'content-length': '1131630' } });
  const loadedWasm = await loadProductionArtifact('/assets/transact.wasm', 'dapp/evm-pool/transact.wasm', 'https://app.example',
    async () => compressedWasm, (loaded) => { reportedLoaded = loaded; });
  assert.equal(loadedWasm.byteLength, wasmBytes.byteLength);
  assert.equal(reportedLoaded, wasmBytes.byteLength);
});
test('canonical history chunks wide block ranges, bisects RPC range limits, and caches repeated block hashes', async () => {
  const zk = makeEvmPoolZk({ poseidon: poseidon2 });
  const core = new ProductionTacitCore(() => { throw new Error('NO_WORKER'); });
  const pool = '0x' + '22'.repeat(20);
  const blockHash = '0x' + 'ab'.repeat(32);
  const tipHash = '0x' + 'cd'.repeat(32);
  const topic = '0x' + 'ef'.repeat(32);
  const word = (value: bigint): string => value.toString(16).padStart(64, '0');
  const event = (pair: readonly bigint[], firstIndex: bigint, root: bigint, blockNumber: string, txIdx: string, logIdx: string) => ({
    address: pool, removed: false, blockHash, blockNumber, transactionHash: '0x' + '11'.repeat(32),
    transactionIndex: txIdx, logIndex: logIdx, topics: [topic, '0x' + word(0n), '0x' + word(0n)],
    data: '0x' + [...pair, firstIndex, root, 0n, 0n, 0n, 0n, 320n, 352n, 0n, 0n].map(word).join(''),
  });
  const logs = [
    event([21n, 22n], 0n, zk.tree([21n, 22n]).root, '0x100', '0x0', '0x0'),
    event([23n, 24n], 2n, zk.tree([21n, 22n, 23n, 24n]).root, '0x100', '0x1', '0x1'),
  ];
  let blockLookupsFor0x100 = 0;
  let logCalls = 0;
  const tipNumber = '0x' + (250_000n).toString(16);
  const read = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'latest' || params[0] === tipNumber) return { hash: tipHash, number: tipNumber };
      if (params[0] === '0x100') { blockLookupsFor0x100++; return { hash: blockHash, number: '0x100' }; }
      throw new Error('UNEXPECTED_BLOCK');
    }
    if (method === 'eth_getLogs') {
      logCalls++;
      const filter = params[0] as { fromBlock: string; toBlock: string };
      const from = BigInt(filter.fromBlock);
      const to = BigInt(filter.toBlock);
      if (to - from > 15_000n) throw new Error('query exceeds max block range 15000');
      return logs.filter((item) => BigInt(item.blockNumber) >= from && BigInt(item.blockNumber) <= to);
    }
    if (method === 'eth_call') return '0x' + word(zk.tree([21n, 22n, 23n, 24n]).root) + word(4n);
    throw new Error('UNEXPECTED_READ');
  };
  const progressPhases = new Set<string>();
  const canonical = await core.history(
    { pool, fromBlock: '0x0', headSelector: '0x12345678', transactTopic: topic },
    read,
    undefined,
    { maxChunkSpan: 50_000n, concurrency: 3, onProgress: (p) => { progressPhases.add(p.phase); } },
  );
  assert.deepEqual(canonical.leaves, [21n, 22n, 23n, 24n]);
  assert.equal(blockLookupsFor0x100, 1, 'duplicate block hash lookups for same block must be cached');
  assert.ok(logCalls > 5, 'wide 250k range must split into multiple chunks + bisect over 15k RPC cap');
  assert.ok(progressPhases.has('logs') && progressPhases.has('head'));
});
test('checkpoint-accelerated history survives pruned RPCs via live blockHash + head() verification and fails closed if tampered', async () => {
  const zk = makeEvmPoolZk({ poseidon: poseidon2 });
  const core = new ProductionTacitCore(() => { throw new Error('NO_WORKER'); });
  const pool = '0x' + '33'.repeat(20);
  const cpBlockHash = '0x' + 'aa'.repeat(32);
  const tipHash = '0x' + 'bb'.repeat(32);
  const topic = '0x' + 'cc'.repeat(32);
  const word = (value: bigint): string => value.toString(16).padStart(64, '0');
  const root1 = zk.tree([41n, 42n]).root;
  const cpLog = {
    address: pool, removed: false, blockHash: cpBlockHash, blockNumber: '0x10',
    transactionHash: '0x' + 'dd'.repeat(32), transactionIndex: '0x0', logIndex: '0x0',
    topics: [topic, '0x' + word(0n), '0x' + word(0n)],
    data: '0x' + [41n, 42n, 0n, root1, 0n, 0n, 0n, 0n, 320n, 352n, 0n, 0n].map(word).join(''),
  };
  const tipNumber = '0x' + (150_000n).toString(16);
  const prunedRead = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'latest' || params[0] === tipNumber) return { hash: tipHash, number: tipNumber };
      if (params[0] === '0x10') return { hash: cpBlockHash, number: '0x10' };
      throw new Error('UNEXPECTED_BLOCK');
    }
    if (method === 'eth_getLogs') {
      const filter = params[0] as { fromBlock: string; toBlock: string };
      if (BigInt(filter.fromBlock) < 100_000n) throw new Error('pruned history unavailable');
      return [];
    }
    if (method === 'eth_call') return '0x' + word(root1) + word(2n);
    throw new Error('UNEXPECTED_' + method);
  };
  const verified = await core.history(
    { pool, fromBlock: '0x1', headSelector: '0x8f7dcfa3', transactTopic: topic },
    prunedRead,
    undefined,
    { checkpoint: { throughBlock: '0x10', root: '0x' + word(root1), leavesCount: 2, logs: [cpLog] } },
  );
  assert.deepEqual(verified.leaves, [41n, 42n]);

  // When on-chain head() advances >9,000 blocks after checkpoint, history() MUST scan the
  // full [cp+1 .. tip] delta (never skipping older deposits!) and succeed cleanly.
  const root2 = zk.tree([41n, 42n, 43n, 44n]).root;
  const newDepositLog = {
    address: pool, removed: false, blockHash: '0x' + 'ef'.repeat(32), blockNumber: '0x200',
    transactionHash: '0x' + 'fe'.repeat(32), transactionIndex: '0x0', logIndex: '0x0',
    topics: [topic, '0x' + word(0n), '0x' + word(0n)],
    data: '0x' + [43n, 44n, 2n, root2, 0n, 0n, 0n, 0n, 320n, 352n, 0n, 0n].map(word).join(''),
  };
  const fullDeltaRead = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'latest' || params[0] === tipNumber) return { hash: tipHash, number: tipNumber };
      if (params[0] === '0x10') return { hash: cpBlockHash, number: '0x10' };
      if (params[0] === '0x200') return { hash: '0x' + 'ef'.repeat(32), number: '0x200' };
      throw new Error('UNEXPECTED_BLOCK');
    }
    if (method === 'eth_getLogs') {
      const f = params[0] as { fromBlock: string; toBlock: string };
      return BigInt(f.fromBlock) <= 0x200n && BigInt(f.toBlock) >= 0x200n ? [newDepositLog] : [];
    }
    if (method === 'eth_call') return '0x' + word(root2) + word(4n);
    throw new Error('UNEXPECTED_' + method);
  };
  const recoveredNewDeposit = await core.history(
    { pool, fromBlock: '0x1', headSelector: '0x8f7dcfa3', transactTopic: topic },
    fullDeltaRead,
    undefined,
    { checkpoint: { throughBlock: '0x10', root: '0x' + word(root1), leavesCount: 2, logs: [cpLog] } },
  );
  assert.deepEqual(recoveredNewDeposit.leaves, [41n, 42n, 43n, 44n]);

  // If on-chain head() has newer inserts missing from pruned delta scan, MUST fail closed!
  const staleHeadRead = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    if (method === 'eth_call') return '0x' + word(root2) + word(4n);
    return await prunedRead(method, params);
  };
  await assert.rejects(
    core.history({ pool, fromBlock: '0x1', headSelector: '0x8f7dcfa3', transactTopic: topic }, staleHeadRead, undefined,
      { checkpoint: { throughBlock: '0x10', root: '0x' + word(root1), leavesCount: 2, logs: [cpLog] } }),
    /HISTORY_INCOMPLETE/,
  );
});
test('actual BSC97_POOL_CHECKPOINT parses cleanly and matches canonical Poseidon root and leaf count', async () => {
  const core = new ProductionTacitCore(() => { throw new Error('NO_WORKER'); });
  const tipHash = '0x' + 'ee'.repeat(32);
  const tipNumber = '0x9020000';
  const blockMap = new Map<string, string>(BSC97_POOL_CHECKPOINT.logs.map((l) => [l.blockNumber, l.blockHash]));
  const history = await core.history(
    { pool: BSC97_POOL_CHECKPOINT.pool, fromBlock: '0x8ff90f1', headSelector: '0x8f7dcfa3', transactTopic: PAYOUT_TRANSACT_TOPIC },
    async (method, params) => {
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'latest' || params[0] === tipNumber) return { hash: tipHash, number: tipNumber };
        const h = blockMap.get(String(params[0]));
        if (h) return { hash: h, number: String(params[0]) };
        throw new Error('UNEXPECTED_BLOCK_' + String(params[0]));
      }
      if (method === 'eth_getLogs') return [];
      if (method === 'eth_call') return BSC97_POOL_CHECKPOINT.root + BSC97_POOL_CHECKPOINT.leavesCount.toString(16).padStart(64, '0');
      throw new Error('UNEXPECTED_' + method);
    },
    undefined,
    { checkpoint: BSC97_POOL_CHECKPOINT },
  );
  assert.equal(history.leaves.length, 4);
  assert.equal(history.transacts.length, 3);
  assert.equal(history.spent.size, 2);
});
test('production proof wire preserves snarkjs G2 order and rejects out-of-field coordinates', () => {
  const proof = { protocol: 'groth16', curve: 'bn128', pi_a: ['1', '2'], pi_b: [['3', '4'], ['5', '6']], pi_c: ['7', '8'] };
  const wire = encodeProductionProof(proof);
  assert.deepEqual(Array.from({ length: 8 }, (_, index) => wire[index * 32 + 31]), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.throws(() => encodeProductionProof({ ...proof, pi_a: [(1n << 256n).toString(), '2'] }), /PROOF_ENCODING/);
});
test('actual protected production entry imports core and excludes test harness and broad wallet', async () => {
  const app = await readFile(new URL('../src/protected/app.ts', import.meta.url), 'utf8');
  const core = await readFile(new URL('../src/tacit/production-core.ts', import.meta.url), 'utf8');
  const worker = await readFile(new URL('../src/tacit/production-worker.ts', import.meta.url), 'utf8');
  assert.match(app, /protectedTacit/);
  assert.match(core, /new Worker\(new URL\('\.\/production-worker\.ts'/);
  assert.doesNotMatch(app + core + worker, /tacit-browser-core|tacitLocal|evm-pool-wallet|\/rpc|makeGroth16System|tacit-mixer/);
  assert.match(PROOF_WORKER_CSP, /connect-src 'self'; worker-src 'none'/);
  assert.match(worker, /curves\.getCurveFromName\('bn128', \{ singleThread: true \}\)/);
  assert.match(worker, /Reflect\.set\(globalThis, 'curve_bn128'/);
});
test('local lifecycle shares production history and witness core without production transport injection', async () => {
  const local = await readFile(new URL('../scripts/tacit-browser-core.mjs', import.meta.url), 'utf8');
  const protectedEntry = await readFile(new URL('../src/protected/tacit.ts', import.meta.url), 'utf8');
  const lifecycle = await readFile(new URL('../src/tacit/protected-lifecycle.ts', import.meta.url), 'utf8');
  const runtime = await readFile(new URL('../scripts/tacit-local.mjs', import.meta.url), 'utf8');
  assert.match(local, /new ProductionTacitCore/);
  assert.match(local, /prover\.history/);
  assert.doesNotMatch(local, /LOG_ORDER|LOG_MEMO|HISTORY_INCOMPLETE/);
  assert.match(protectedEntry, /lifecycle\.history\(config/);
  assert.match(lifecycle, /core\.history\(config/);
  // The lifecycle is now chain-parameterized (poolChainId '97' | '1337') so the
  // local gate can qualify chain1337; it must still never inject a transport,
  // spawn a worker, or reference the disposable local ports/RPC endpoints.
  assert.doesNotMatch(protectedEntry + lifecycle, /18545|\/rpc|createWorker|setTransport/);
  assert.match(runtime, /anvil = spawn/);
  assert.match(runtime, /anvil\.kill\('SIGKILL'\)/);
  assert.doesNotMatch(runtime, /npm\.cmd run build/);
  // The relay-as-submitter architecture moved Anvil access out of the browser
  // bundle: the browser posts relative /rpc, /relay/sign and /relay/submit and
  // never fetches the Anvil JSON-RPC port directly or submits raw signed bytes.
  assert.doesNotMatch(local, /fetch\('http:\/\/127\.0\.0\.1:18545'|eth_sendRawTransaction/);
  assert.match(local, /'\/relay\/submit'|'\/relay\/sign'/);
  assert.doesNotMatch(runtime, /request\.params\[0\]\.slice|request\.method === 'eth_sendRawTransaction'/);
});

test('canonical history retains frozen event positions and unchanged zero-output head before later inserts', async () => {
  const zk = makeEvmPoolZk({ poseidon: poseidon2 });
  const core = new ProductionTacitCore(() => { throw new Error('NO_WORKER'); });
  const pool = '0x' + '11'.repeat(20);
  const blockHash = '0x' + 'aa'.repeat(32);
  const topic = '0x' + 'bb'.repeat(32);
  const word = (value: bigint): string => value.toString(16).padStart(64, '0');
  const event = (pair: readonly bigint[], firstIndex: bigint, root: bigint, transactionIndex: string, logIndex: string) => ({
    address: pool, removed: false, blockHash, blockNumber: '0x1', transactionHash: '0x' + 'cc'.repeat(32),
    transactionIndex, logIndex, topics: [topic, '0x' + word(0n), '0x' + word(0n)],
    data: '0x' + [...pair, firstIndex, root, 0n, 0n, 0n, 0n, 320n, 352n, 0n, 0n].map(word).join(''),
  });
  const logs = [event([11n, 12n], 0n, zk.tree([11n, 12n]).root, '0x0', '0x0'),
    event([0n, 0n], 2n, zk.tree([11n, 12n]).root, '0x1', '0x1'),
    event([13n, 14n], 2n, zk.tree([11n, 12n, 13n, 14n]).root, '0x2', '0x2')];
  const config = { pool, fromBlock: '0x0', headSelector: '0x12345678', transactTopic: topic };
  const read = async (method: string): Promise<unknown> => {
    if (method === 'eth_getBlockByNumber') return { hash: blockHash, number: '0x1' };
    if (method === 'eth_getLogs') return logs;
    if (method === 'eth_call') return '0x' + word(zk.tree([11n, 12n, 13n, 14n]).root) + word(4n);
    throw new Error('UNEXPECTED_READ');
  };
  const canonical = await core.history(config, read, { number: '0x1', hash: blockHash });
  assert.deepEqual(canonical.leaves, [11n, 12n, 13n, 14n]);
  assert.equal(canonical.outputs.length, 4);
  assert.equal(canonical.transacts.length, 3);
  const exit = canonical.transacts[1];
  if (exit === undefined) throw new Error('TEST_EXIT');
  assert.equal(exit.firstIndex, 2n);
  assert.equal(exit.newRoot, zk.tree([11n, 12n]).root);
  assert.equal(exit.transactionIndex, '0x1');
  assert.equal(exit.logIndex, '0x1');
  assert.equal(Reflect.set(exit, 'logIndex', '0x9'), false);
  assert.equal(Reflect.set(exit.topics, '0', '0x00'), false);
  assert.equal(Reflect.set(canonical.transacts, '1', null), false);
  const original = logs[1];
  if (original === undefined) throw new Error('TEST_LOG');
  original.logIndex = '0x9';
  original.topics[0] = '0x00';
  assert.equal(exit.logIndex, '0x1');
  assert.equal(exit.topics[0], topic);
});

test('canonical zero-output history rejects invented first index, root and duplicate positions', async () => {
  const zk = makeEvmPoolZk({ poseidon: poseidon2 });
  const core = new ProductionTacitCore(() => { throw new Error('NO_WORKER'); });
  const pool = '0x' + '11'.repeat(20), blockHash = '0x' + 'aa'.repeat(32), topic = '0x' + 'bb'.repeat(32);
  const word = (value: bigint): string => value.toString(16).padStart(64, '0');
  const base = { address: pool, removed: false, blockHash, blockNumber: '0x1',
    transactionHash: '0x' + 'cc'.repeat(32), transactionIndex: '0x0', logIndex: '0x0',
    topics: [topic, '0x' + word(0n), '0x' + word(0n)],
    data: '0x' + [0n, 0n, 0n, zk.tree([]).root, 0n, 0n, 0n, 0n, 320n, 352n, 0n, 0n].map(word).join('') };
  for (const [logs, error] of [
    [[{ ...base, data: base.data.slice(0, 130) + word(2n) + base.data.slice(194) }], /LOG_INDEX/],
    [[{ ...base, data: base.data.slice(0, 194) + word(1n) + base.data.slice(258) }], /LOG_ROOT/],
    [[base, base], /LOG_ORDER/],
  ] satisfies readonly (readonly [readonly typeof base[], RegExp])[]) {
    await assert.rejects(core.history({ pool, fromBlock: '0x0', headSelector: '0x12345678', transactTopic: topic },
      async (method): Promise<unknown> => method === 'eth_getLogs' ? logs : method === 'eth_call' ?
        '0x' + word(zk.tree([]).root) + word(0n) : { hash: blockHash, number: '0x1' }), error);
  }
});
