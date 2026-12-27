import type { WitnessRequest } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { ProductionTacitCore } from '../tacit/production-core.ts';
import type { ProductionHistory, HistoryBlock } from '../tacit/production-core.ts';
import type { WorkerProof } from '../tacit/proof-worker.ts';
import { protectedTransport } from './transport.ts';
import { ProtectedTacitLifecycle } from '../tacit/protected-lifecycle.ts';
import type { LifecycleStatus, NoteOpener, PrivateRequestBuilder, ProtectedHistoryConfig, ProtectedRecovery } from '../tacit/protected-lifecycle.ts';

const core = new ProductionTacitCore();
const lifecycle = new ProtectedTacitLifecycle(core, protectedTransport);

export const protectedTacit: {
  readonly signing: string;
  authenticate(): Promise<void>;
  cancel(): void;
  status(): LifecycleStatus;
  recover(config: ProtectedHistoryConfig, open: NoteOpener): Promise<ProtectedRecovery>;
  preparePayment(config: ProtectedHistoryConfig, build: PrivateRequestBuilder, onProgress: (stage: string) => void): Promise<WorkerProof>;
  prepareExit(config: ProtectedHistoryConfig, build: PrivateRequestBuilder, onProgress: (stage: string) => void): Promise<WorkerProof>;
  history(config: ProtectedHistoryConfig, block?: HistoryBlock): Promise<ProductionHistory>;
  prove(pool: string, request: WitnessRequest, onProgress: (stage: string) => void, chainId?: '97' | '1337'): Promise<WorkerProof>;
} = Object.freeze({
  signing: 'blocked: qualified user recovery, wallet enrollment, deployment and runtime required',
  async authenticate(): Promise<void> { await lifecycle.authenticate(); },
  cancel(): void { lifecycle.cancel(); },
  status(): LifecycleStatus { return lifecycle.status(); },
  async recover(config: ProtectedHistoryConfig, open: NoteOpener): Promise<ProtectedRecovery> { return await lifecycle.recover(config, open); },
  async preparePayment(config: ProtectedHistoryConfig, build: PrivateRequestBuilder, onProgress: (stage: string) => void): Promise<WorkerProof> {
    return await lifecycle.prepare(config, 'payment', build, onProgress);
  },
  async prepareExit(config: ProtectedHistoryConfig, build: PrivateRequestBuilder, onProgress: (stage: string) => void): Promise<WorkerProof> {
    return await lifecycle.prepare(config, 'exit', build, onProgress);
  },
  async history(config: ProtectedHistoryConfig, block?: HistoryBlock): Promise<ProductionHistory> {
    return await lifecycle.history(config, block);
  },
  async prove(pool: string, request: WitnessRequest, onProgress: (stage: string) => void, chainId: '97' | '1337' = '97'): Promise<WorkerProof> {
    return await lifecycle.prove(pool, request, onProgress, chainId);
  },
});
