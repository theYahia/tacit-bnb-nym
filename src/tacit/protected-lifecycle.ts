import type { WitnessRequest } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { poolAsset } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { ProductionHistory, ProductionTacitCore, HistoryBlock } from './production-core.ts';
import { snapshotWitnessRequest } from './production-core.ts';
import type { WorkerProof } from './proof-worker.ts';
import type { ProtectedTransport } from '../protected/transport.ts';

export type ProtectedChainId = '97' | '1337';

const CHAIN_HEX: Readonly<Record<ProtectedChainId, string>> = Object.freeze({ '97': '0x61', '1337': '0x539' });
const CHAIN_BIGINT: Readonly<Record<ProtectedChainId, bigint>> = Object.freeze({ '97': 97n, '1337': 1337n });

export interface ProtectedHistoryConfig {
  readonly pool: string;
  readonly fromBlock: string;
  readonly headSelector: string;
  readonly transactTopic: string;
  // The chain whose chainId enters poolAsset/extDataHash and the eth_chainId gate.
  // Defaults to chain97 so the historical production/synthetic paths are unchanged.
  readonly poolChainId?: ProtectedChainId;
}

export function protectedChain(chainId: ProtectedChainId): { readonly hex: string; readonly bigint: bigint } {
  return { hex: CHAIN_HEX[chainId], bigint: CHAIN_BIGINT[chainId] };
}
export interface RecoveredNote {
  readonly value: bigint;
  readonly nullifier: bigint;
}
export interface ProtectedRecovery {
  readonly balance: bigint;
  readonly notes: readonly (RecoveredNote & { readonly index: number; readonly leaf: bigint })[];
  readonly tipHash: string;
  readonly signing: 'blocked';
}
export type PrivateRequestBuilder = (history: ProductionHistory) => WitnessRequest;
export type NoteOpener = (output: ProductionHistory['outputs'][number]) => RecoveredNote | null;
export type LifecycleStatus = 'idle' | 'history' | 'recovering' | 'authenticating' | 'proving' | 'complete' | 'cancelled' | 'failed';

export class ProtectedTacitLifecycle {
  private generation = 0;
  private busy = false;
  private operationController: AbortController | undefined;
  private currentStatus: LifecycleStatus = 'idle';
  private readonly core: ProductionTacitCore;
  private readonly transport: ProtectedTransport;
  constructor(core: ProductionTacitCore, transport: ProtectedTransport) {
    this.core = core;
    this.transport = transport;
  }
  status(): LifecycleStatus { return this.currentStatus; }
  cancel(): void {
    this.generation++;
    if (this.busy) this.currentStatus = 'cancelled';
    this.operationController?.abort();
    this.core.cancel();
  }
  private check(generation: number): void {
    if (generation !== this.generation) throw new Error('PROOF_CANCELLED');
  }
  private async run<T>(status: LifecycleStatus, operation: (generation: number, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.busy) throw new Error('PROOF_BUSY');
    this.busy = true;
    this.currentStatus = status;
    const generation = this.generation;
    const controller = new AbortController();
    this.operationController = controller;
    try {
      const result = await operation(generation, controller.signal);
      this.check(generation);
      this.currentStatus = 'complete';
      return result;
    } catch (error: unknown) {
      this.currentStatus = generation === this.generation ? 'failed' : 'cancelled';
      throw error;
    } finally { this.operationController = undefined; this.busy = false; }
  }
  private async chain(generation: number, signal: AbortSignal, chainId: ProtectedChainId): Promise<void> {
    this.check(generation);
    const chain = await this.transport.rpc('eth_chainId', [], signal);
    this.check(generation);
    if (chain !== protectedChain(chainId).hex) throw new Error('PROOF_CHAIN:' + String(chain));
  }
  private async fresh(tipHash: string, generation: number, signal: AbortSignal, chainId: ProtectedChainId): Promise<boolean> {
    await this.chain(generation, signal, chainId);
    const tip = await this.transport.rpc('eth_getBlockByNumber', ['latest', false], signal);
    this.check(generation);
    if (typeof tip !== 'object' || tip === null) throw new Error('PROOF_BLOCK_INVALID');
    const hash: unknown = Reflect.get(tip, 'hash');
    if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error('PROOF_BLOCK_INVALID');
    return hash === tipHash;
  }
  private async readHistory(config: ProtectedHistoryConfig, generation: number, signal: AbortSignal, chainId: ProtectedChainId, block?: HistoryBlock): Promise<ProductionHistory> {
    config = { pool: config.pool, fromBlock: config.fromBlock, headSelector: config.headSelector, transactTopic: config.transactTopic };
    await this.chain(generation, signal, chainId);
    return await this.core.history(config, async (method, params): Promise<unknown> => {
      this.check(generation);
      const result = await this.transport.rpc(method, [...params], signal);
      this.check(generation);
      return result;
    }, block);
  }
  async authenticate(): Promise<void> {
    await this.run('authenticating', async (): Promise<void> => { await this.core.authenticate(); });
  }
  async history(config: ProtectedHistoryConfig, block?: HistoryBlock): Promise<ProductionHistory> {
    const chainId = config.poolChainId ?? '97';
    const pinned = block === undefined ? undefined : Object.freeze({ number: block.number, hash: block.hash });
    return await this.run('history', async (generation, signal): Promise<ProductionHistory> => {
      const history = await this.readHistory(config, generation, signal, chainId, pinned);
      if (pinned === undefined) {
        if (!await this.fresh(history.tipHash, generation, signal, chainId)) throw new Error('PROOF_STALE');
      } else {
        await this.chain(generation, signal, chainId);
        const tip = await this.transport.rpc('eth_getBlockByNumber', [pinned.number, false], signal);
        this.check(generation);
        if (history.tipHash !== pinned.hash || typeof tip !== 'object' || tip === null ||
          Reflect.get(tip, 'hash') !== pinned.hash || Reflect.get(tip, 'number') !== pinned.number) throw new Error('HISTORY_BLOCK_REORG');
      }
      return history;
    });
  }
  async prove(pool: string, request: WitnessRequest, onProgress: (stage: string) => void,
    chainId: ProtectedChainId = '97'): Promise<WorkerProof> {
    return await this.run('proving', async (generation, signal): Promise<WorkerProof> => {
      request = snapshotWitnessRequest(request);
      if (!/^0x[0-9a-fA-F]{40}$/.test(pool) || BigInt(pool) === 0n ||
        request.asset !== poolAsset({ chainId: protectedChain(chainId).bigint, pool, token: '0x0000000000000000000000000000000000000000' })) throw new Error('PROOF_SCOPE');
      await this.chain(generation, signal, chainId);
      const tip = await this.transport.rpc('eth_getBlockByNumber', ['latest', false], signal);
      this.check(generation);
      if (typeof tip !== 'object' || tip === null) throw new Error('PROOF_BLOCK_INVALID');
      const hash: unknown = Reflect.get(tip, 'hash');
      if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error('PROOF_BLOCK_INVALID');
      return await this.core.prove(request, async (): Promise<boolean> => await this.fresh(hash, generation, signal, chainId),
        (stage): void => { this.check(generation); onProgress(stage); this.check(generation); });
    });
  }
  async recover(config: ProtectedHistoryConfig, open: NoteOpener): Promise<ProtectedRecovery> {
    const chainId = config.poolChainId ?? '97';
    return await this.run('recovering', async (generation, signal): Promise<ProtectedRecovery> => {
      const history = await this.readHistory(config, generation, signal, chainId);
      const notes: (RecoveredNote & { readonly index: number; readonly leaf: bigint })[] = [];
      const recovered = new Set<string>();
      for (const output of history.outputs) {
        this.check(generation);
        const opened = open({ ...output });
        this.check(generation);
        if (opened === null) continue;
        const note = { value: opened.value, nullifier: opened.nullifier };
        if (typeof note.value !== 'bigint' || note.value < 0n || note.value >= 1n << 120n ||
          typeof note.nullifier !== 'bigint' || note.nullifier <= 0n ||
          note.nullifier >= 21888242871839275222246405745257275088548364400416034343698204186575808495617n) throw new Error('RECOVERY_NOTE_INVALID');
        if (output.leaf !== 0n && !history.spent.has(note.nullifier.toString())) {
          const key = note.nullifier.toString();
          if (recovered.has(key)) throw new Error('RECOVERY_DUPLICATE');
          recovered.add(key);
          notes.push({ ...note, index: output.index, leaf: output.leaf });
        }
      }
      if (!await this.fresh(history.tipHash, generation, signal, chainId)) throw new Error('PROOF_STALE');
      return { balance: notes.reduce((sum, note): bigint => sum + note.value, 0n), notes, tipHash: history.tipHash, signing: 'blocked' };
    });
  }
  async prepare(config: ProtectedHistoryConfig, kind: 'payment' | 'exit', build: PrivateRequestBuilder,
    onProgress: (stage: string) => void): Promise<WorkerProof> {
    const chainId = config.poolChainId ?? '97';
    return await this.run('history', async (generation, signal): Promise<WorkerProof> => {
      config = { pool: config.pool, fromBlock: config.fromBlock, headSelector: config.headSelector, transactTopic: config.transactTopic };
      const history = await this.readHistory(config, generation, signal, chainId);
      if (!await this.fresh(history.tipHash, generation, signal, chainId)) throw new Error('PROOF_STALE');
      // The builder operates on a copy; it cannot mutate the validated history used for proof admission.
      const request = snapshotWitnessRequest(build({ ...history, leaves: [...history.leaves], spent: new Set(history.spent), outputs: history.outputs.map((output) => ({ ...output })) }));
      this.check(generation);
      if (!/^0x[0-9a-fA-F]{40}$/.test(config.pool) || BigInt(config.pool) === 0n ||
        request.asset !== poolAsset({ chainId: protectedChain(chainId).bigint, pool: config.pool, token: '0x0000000000000000000000000000000000000000' })) throw new Error('PROOF_SCOPE');
      if (kind === 'payment' ? request.extAmount !== 0n : request.extAmount >= 0n) throw new Error('PROOF_OPERATION');
      this.currentStatus = 'proving';
      return await this.core.prove(request, async (): Promise<boolean> => await this.fresh(history.tipHash, generation, signal, chainId),
        (stage): void => { this.check(generation); onProgress(stage); this.check(generation); }, history);
    });
  }
}
