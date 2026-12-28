import { makeEvmPoolZk } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { WitnessRequest } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { scanLogsChunked } from '../bnb/logs.ts';
import { BrowserProofWorker } from './proof-worker.ts';
import type { ProofProgressDetail, ProofWorkerPort, WorkerProof } from './proof-worker.ts';
import type { PublicExitHistoryEvent } from './private-payout.ts';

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

export interface ProductionHistory {
  readonly leaves: readonly bigint[];
  readonly tipHash: string;
  readonly spent: ReadonlySet<string>;
  readonly outputs: readonly { readonly leaf: bigint; readonly index: number; readonly memo: string }[];
  readonly transacts: readonly PublicExitHistoryEvent[];
}
export interface HistoryBlock {
  readonly number: string;
  readonly hash: string;
}
export interface HistoryProgress {
  readonly phase: 'tip' | 'logs' | 'verify' | 'head';
  readonly done: number;
  readonly total: number;
}
export interface HistoryCheckpoint {
  readonly throughBlock: string;
  readonly root?: string;
  readonly leavesCount?: number;
  readonly logs: readonly unknown[];
}
export interface HistoryOptions {
  readonly maxChunkSpan?: bigint;
  readonly concurrency?: number;
  readonly checkpoint?: HistoryCheckpoint;
  readonly onProgress?: (progress: HistoryProgress) => void;
  readonly fallbackRead?: (method: 'eth_getBlockByNumber' | 'eth_getLogs' | 'eth_call', params: readonly HistoryParam[]) => Promise<unknown>;
}
type HistoryParam = string | boolean | { readonly [key: string]: string };

export function snapshotWitnessRequest(request: WitnessRequest): WitnessRequest {
  const snapshot = structuredClone({ asset: request.asset, leaves: request.leaves, inputs: request.inputs,
    outputs: request.outputs, extAmount: request.extAmount, fee: request.fee, extDataHash: request.extDataHash });
  if (typeof snapshot.extAmount !== 'bigint' || typeof snapshot.fee !== 'bigint' || snapshot.fee < 0n ||
    ![snapshot.inputs, snapshot.outputs].every((slots) => Array.isArray(slots) &&
      Array.from(slots).every((slot) => slot === null || typeof slot === 'object' && !Array.isArray(slot)))) {
    throw new Error('PROOF_REQUEST');
  }
  return snapshot;
}

function field(value: unknown, name: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('LOG_INVALID');
  return Reflect.get(value, name);
}
function hexField(value: unknown, name: string, pattern: RegExp): string {
  const result = field(value, name);
  if (typeof result !== 'string' || !pattern.test(result)) throw new Error('LOG_INVALID');
  return result;
}

export class ProductionTacitCore {
  private readonly prover: BrowserProofWorker;
  constructor(createWorker: () => ProofWorkerPort = () => new Worker(new URL('./production-worker.ts', import.meta.url), { type: 'module' })) {
    this.prover = new BrowserProofWorker(createWorker);
  }
  cancel(): void { this.prover.cancel(); }
  async authenticate(): Promise<void> { await this.prover.authenticate(); }
  async history(config: { readonly pool: string; readonly fromBlock: string; readonly headSelector: string; readonly transactTopic: string },
    read: (method: 'eth_getBlockByNumber' | 'eth_getLogs' | 'eth_call', params: readonly HistoryParam[]) => Promise<unknown>,
    block?: HistoryBlock,
    options?: HistoryOptions): Promise<ProductionHistory> {
    config = { pool: config.pool, fromBlock: config.fromBlock, headSelector: config.headSelector, transactTopic: config.transactTopic };
    block = block === undefined ? undefined : { number: block.number, hash: block.hash };
    const hashPattern = /^0x[0-9a-fA-F]{64}$/;
    const quantity = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
    if (!/^0x[0-9a-fA-F]{40}$/.test(config.pool) || !quantity.test(config.fromBlock) ||
      !/^0x[0-9a-fA-F]{8}$/.test(config.headSelector) || !hashPattern.test(config.transactTopic)) throw new Error('HISTORY_SCOPE');
    if (block !== undefined && (!quantity.test(block.number) || !hashPattern.test(block.hash))) throw new Error('HISTORY_BLOCK');
    options?.onProgress?.({ phase: 'tip', done: 0, total: 1 });
    const tip = await read('eth_getBlockByNumber', [block?.number ?? 'latest', false]);
    const tipHash = hexField(tip, 'hash', hashPattern);
    const tipNumber = hexField(tip, 'number', quantity);
    if (block !== undefined && (tipHash !== block.hash || tipNumber !== block.number)) throw new Error('HISTORY_BLOCK_REORG');
    const fromNum = BigInt(config.fromBlock);
    const tipNum = BigInt(tipNumber);
    if (fromNum > tipNum) throw new Error('LOG_RANGE');
    const hexQty = (n: bigint): string => '0x' + n.toString(16);
    const chunkSpan = options?.maxChunkSpan ?? 9_000n;
    const checkpoint = options?.checkpoint;
    let logs: unknown[];
    if (checkpoint !== undefined && quantity.test(checkpoint.throughBlock) && BigInt(checkpoint.throughBlock) >= fromNum && BigInt(checkpoint.throughBlock) <= tipNum) {
      const cpNum = BigInt(checkpoint.throughBlock);
      const baseLogs = structuredClone(checkpoint.logs) as unknown[];
      if (cpNum === tipNum) {
        logs = baseLogs;
        options?.onProgress?.({ phase: 'logs', done: 1, total: 1 });
      } else {
        // Check live head() first: if on-chain inserts occurred after the checkpoint,
        // we MUST scan the full [cpNum + 1 .. tipNum] range (never skipping older blocks,
        // otherwise a deposit >9,000 blocks ago would permanently fail with HISTORY_INCOMPLETE).
        const probeHead = await read('eth_call', [{ to: config.pool, data: config.headSelector }, tipNumber]);
        if (typeof probeHead !== 'string' || !/^0x[0-9a-fA-F]{128}$/.test(probeHead)) throw new Error('HEAD_INVALID');
        const headRootHex = '0x' + probeHead.slice(2, 66).toLowerCase();
        const headLeaves = BigInt('0x' + probeHead.slice(66));
        const headMatchesCheckpoint = checkpoint.root !== undefined
          && checkpoint.leavesCount !== undefined
          && headRootHex === checkpoint.root.toLowerCase()
          && headLeaves === BigInt(checkpoint.leavesCount);

        const deltaStart = cpNum + 1n;
        // When head() is strictly unchanged from the checkpoint, only recent tail logs are needed
        // to detect zero-output withdrawals; when head() advanced, scan the full delta range.
        const effectiveStart = headMatchesCheckpoint && tipNum > chunkSpan && deltaStart < tipNum - chunkSpan + 1n
          ? tipNum - chunkSpan + 1n
          : deltaStart;

        const fetchLogsRange = async (
          reader: (method: 'eth_getBlockByNumber' | 'eth_getLogs' | 'eth_call', params: readonly HistoryParam[]) => Promise<unknown>,
        ): Promise<unknown[]> => await scanLogsChunked<unknown>(
          effectiveStart,
          tipNum,
          async (start, end): Promise<readonly unknown[]> => {
            const chunk: unknown = structuredClone(await reader('eth_getLogs', [{
              address: config.pool,
              fromBlock: hexQty(start),
              toBlock: hexQty(end),
            }]));
            if (!Array.isArray(chunk)) throw new Error('LOG_INVALID');
            return chunk;
          },
          {
            maxChunkSpan: chunkSpan,
            concurrency: options?.concurrency ?? 3,
            onChunkComplete: (done, total): void => { options?.onProgress?.({ phase: 'logs', done, total }); },
          },
        );

        let deltaLogs: unknown[] = [];
        try {
          deltaLogs = await fetchLogsRange(read);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : '';
          const isPrunedOrLimited = /pruned|limit exceeded|block range|too many results|history unavailable/i.test(msg);
          if (!isPrunedOrLimited) throw err;
          if (options?.fallbackRead !== undefined) {
            deltaLogs = await fetchLogsRange(options.fallbackRead);
          } else {
            // Proceed to strict cryptographic head() check below; if any insert was missed,
            // it fails closed with HISTORY_INCOMPLETE.
            options?.onProgress?.({ phase: 'logs', done: 1, total: 1 });
            deltaLogs = [];
          }
        }
        logs = [...baseLogs, ...deltaLogs];
      }
    } else {
      logs = await scanLogsChunked<unknown>(
        fromNum,
        tipNum,
        async (start, end): Promise<readonly unknown[]> => {
          const chunk: unknown = structuredClone(await read('eth_getLogs', [{
            address: config.pool,
            fromBlock: hexQty(start),
            toBlock: hexQty(end),
          }]));
          if (!Array.isArray(chunk)) throw new Error('LOG_INVALID');
          return chunk;
        },
        {
          maxChunkSpan: chunkSpan,
          concurrency: options?.concurrency ?? 3,
          onChunkComplete: (done, total): void => { options?.onProgress?.({ phase: 'logs', done, total }); },
        },
      );
    }
    const blockHashCache = new Map<string, string>();
    const leaves: bigint[] = [];
    const spent = new Set<string>();
    const outputs: { readonly leaf: bigint; readonly index: number; readonly memo: string }[] = [];
    const transacts: PublicExitHistoryEvent[] = [];
    let previous: readonly bigint[] | null = null;
    for (let logIdx = 0; logIdx < logs.length; logIdx++) {
      const log = logs[logIdx];
      options?.onProgress?.({ phase: 'verify', done: logIdx + 1, total: logs.length });
      const topics: unknown = field(log, 'topics');
      if (field(log, 'removed') !== false || hexField(log, 'address', /^0x[0-9a-fA-F]{40}$/).toLowerCase() !== config.pool.toLowerCase() ||
        !Array.isArray(topics) || topics.length !== 3 || topics[0] !== config.transactTopic ||
        !Array.from(topics).every((topic) => typeof topic === 'string' && hashPattern.test(topic))) throw new Error('LOG_INVALID');
      const blockHash = hexField(log, 'blockHash', hashPattern);
      const transactionHash = hexField(log, 'transactionHash', hashPattern);
      const blockNumber = hexField(log, 'blockNumber', quantity);
      const transactionIndex = hexField(log, 'transactionIndex', quantity);
      const logIndex = hexField(log, 'logIndex', quantity);
      const position = [BigInt(blockNumber), BigInt(transactionIndex), BigInt(logIndex)];
      const raw = hexField(log, 'data', /^0x(?:[0-9a-fA-F]{2})+$/).slice(2);
      if (position[0] < fromNum || position[0] > tipNum) throw new Error('LOG_RANGE');
      if (previous && (position[0] < previous[0] || position[0] === previous[0] &&
        (position[1] < previous[1] || position[1] === previous[1] && position[2] <= previous[2]))) throw new Error('LOG_ORDER');
      previous = position;
      let canonicalBlockHash = blockHashCache.get(blockNumber);
      if (canonicalBlockHash === undefined) {
        canonicalBlockHash = hexField(await read('eth_getBlockByNumber', [blockNumber, false]), 'hash', hashPattern);
        blockHashCache.set(blockNumber, canonicalBlockHash);
      }
      if (canonicalBlockHash !== blockHash) throw new Error('LOG_REORG');
      const word = (index: number): bigint => BigInt('0x' + raw.slice(index * 64, (index + 1) * 64));
      if (raw.length < 640 || word(2) !== BigInt(leaves.length)) throw new Error('LOG_INDEX');
      const pair = [word(0), word(1)];
      for (const nf of topics.slice(1)) if (BigInt(nf) !== 0n) {
        const key = BigInt(nf).toString();
        if (spent.has(key)) throw new Error('LOG_NULLIFIER');
        spent.add(key);
      }
      const memos: string[] = [];
      let end = 640;
      for (let index = 0; index < 2; index++) {
        const offset = Number(word(8 + index)) * 2;
        if (!Number.isSafeInteger(offset) || offset !== end || offset + 64 > raw.length) throw new Error('LOG_MEMO');
        const length = Number(BigInt('0x' + raw.slice(offset, offset + 64)));
        if (!Number.isSafeInteger(length) || offset + 64 + length * 2 > raw.length) throw new Error('LOG_MEMO');
        end = offset + 64 + Math.ceil(length / 32) * 64;
        if (end > raw.length || !/^0*$/.test(raw.slice(offset + 64 + length * 2, end))) throw new Error('LOG_MEMO');
        memos.push('0x' + raw.slice(offset + 64, offset + 64 + length * 2));
      }
      if (end !== raw.length) throw new Error('LOG_MEMO');
      if (pair.some((leaf) => leaf !== 0n)) {
        for (const [index, leaf] of pair.entries()) outputs.push({ leaf, index: leaves.length + index, memo: memos[index] });
        leaves.push(...pair);
      }
      if (zk.tree(leaves).root !== word(3)) throw new Error('LOG_ROOT');
      transacts.push(Object.freeze({ address: config.pool.toLowerCase(), blockHash, blockNumber, transactionHash,
        transactionIndex, logIndex, firstIndex: word(2), newRoot: word(3), data: '0x' + raw,
        topics: Object.freeze(topics.map((topic: unknown): string => {
          if (typeof topic !== 'string') throw new Error('LOG_INVALID');
          return topic;
        })) }));
    }
    options?.onProgress?.({ phase: 'head', done: 0, total: 1 });
    const head = await read('eth_call', [{ to: config.pool, data: config.headSelector }, tipNumber]);
    if (typeof head !== 'string' || !/^0x[0-9a-fA-F]{128}$/.test(head)) throw new Error('HEAD_INVALID');
    if (BigInt('0x' + head.slice(2, 66)) !== zk.tree(leaves).root || BigInt('0x' + head.slice(66)) !== BigInt(leaves.length)) throw new Error('HISTORY_INCOMPLETE');
    if (hexField(await read('eth_getBlockByNumber', [tipNumber, false]), 'hash', hashPattern) !== tipHash) throw new Error('REORG');
    options?.onProgress?.({ phase: 'head', done: 1, total: 1 });
    return { leaves, tipHash, spent, outputs, transacts: Object.freeze(transacts) };
  }
  async prove(request: WitnessRequest, isCurrent: () => Promise<boolean>,
    onProgress: (stage: string, detail?: ProofProgressDetail) => void,
    history?: ProductionHistory): Promise<WorkerProof> {
    request = snapshotWitnessRequest(request);
    if (!Array.isArray(request.leaves) || !Array.from(request.leaves).every((leaf) => typeof leaf === 'bigint') ||
      history && (request.leaves.length !== history.leaves.length || Array.from(request.leaves).some((leaf, index) => leaf !== history.leaves[index]))) throw new Error('PROOF_HISTORY');
    const witness = zk.buildWitness(request);
    if (history && witness.publicSignals.slice(7, 9).some((nullifier) => nullifier !== '0' && history.spent.has(nullifier))) throw new Error('PROOF_SPENT');
    return await this.prover.prove(witness.input, witness.publicSignals, isCurrent, onProgress);
  }
}
