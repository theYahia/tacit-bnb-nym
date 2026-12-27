import { ProtectedTacitLifecycle } from './protected-lifecycle.ts';
import type { RecoveredNote } from './protected-lifecycle.ts';
import { ProductionTacitCore } from './production-core.ts';
import type { HistoryBlock, ProductionHistory } from './production-core.ts';
import type { CampaignCost, CampaignFlow, CampaignIdentity, FlowExecution, FlowExecutor, FlowResult } from './read-only-campaign.ts';
import type { JsonValue, ProtectedTransport, RpcMethod } from '../protected/transport.ts';
import { createRecoveredPayout } from '../protected/recovered-payout.ts';
import { PAYOUT_TRANSACT_TOPIC } from '../protected/production-payout.ts';
import { parseRecoveryRecord } from './user-recovery.ts';
import type { RecoveryRecord } from './user-recovery.ts';
import { poolAsset } from '../../vendor/tacit/dapp/evm-pool-zk.js';

export interface ReadOnlyObservation extends CampaignCost {
  readonly coverage: Readonly<Record<'rpc' | 'artifacts' | 'bootstrap' | 'carrier' | 'coverTraffic' | 'ownedResources', boolean>>;
  readonly pendingOperations: number;
}
export type ReadOnlyRouteAdapter = {
  readonly serviceId: string;
  readonly rpc: ProtectedTransport['rpc'];
  // Per-execution aggregate delta, including setup and traffic outside RPC callbacks.
  readonly observe: () => ReadOnlyObservation;
} & ({ readonly route: 'nym' } | { readonly route: 'direct'; readonly diagnosticPermit: 'explicitly_permitted_isolated_diagnostic' });
export interface ReadOnlyExecutorOptions {
  readonly qualification: {
    readonly identity: CampaignIdentity;
    readonly block: HistoryBlock;
    readonly token: '0x0000000000000000000000000000000000000000';
    readonly asset: bigint;
    readonly readScope: 'qualified_native97_read_only';
    readonly permittedFlows: readonly CampaignFlow[];
  };
  readonly nym: ReadOnlyRouteAdapter;
  readonly direct?: ReadOnlyRouteAdapter;
  readonly upperCost: CampaignCost;
  readonly maxLogBlockRange: number;
  readonly wallet: { readonly open: (output: ProductionHistory['outputs'][number], asset: bigint) => RecoveredNote | null };
  readonly operation: RecoveryRecord;
}
export type ReadOnlyExecutionResult = FlowResult & {
  readonly hardCancellationImplemented: false;
  readonly physicalTeardownConfirmed: false;
};

const keys: readonly (keyof CampaignIdentity)[] = ['pool', 'fromBlock', 'headSelector', 'transactTopic', 'serviceId', 'chainId',
  'stateId', 'receiptId', 'runtimeId', 'clientId', 'workerId', 'artifactsId', 'browserId'];
const quantity = /^0x(?:0|[1-9a-f][0-9a-f]*)$/;
const hash = /^0x[0-9a-f]{64}$/;
const zero = '0x0000000000000000000000000000000000000000';

export function createReadOnlyExecutors(options: ReadOnlyExecutorOptions): Readonly<Record<CampaignFlow, FlowExecutor>> {
  const qualification = Object.freeze({ ...options.qualification, identity: Object.freeze({ ...options.qualification.identity }),
    block: Object.freeze({ ...options.qualification.block }), permittedFlows: [...options.qualification.permittedFlows] });
  const upper = Object.freeze({ ...options.upperCost });
  const nym = { ...options.nym, rpc: options.nym.rpc.bind(options.nym), observe: options.nym.observe.bind(options.nym) };
  const direct = options.direct === undefined ? undefined : { ...options.direct,
    rpc: options.direct.rpc.bind(options.direct), observe: options.direct.observe.bind(options.direct) };
  const open = options.wallet.open.bind(options.wallet);
  const maxRange = options.maxLogBlockRange;
  // Parsing retains only the existing public-operation schema, never a signer or send capability.
  const operation = parseRecoveryRecord(options.operation);
  let busy = false;
  let quarantined = false;
  async function execute(execution: FlowExecution): Promise<ReadOnlyExecutionResult> {
    const incomplete = { hardCancellationImplemented: false, physicalTeardownConfirmed: false } satisfies
      Pick<ReadOnlyExecutionResult, 'hardCancellationImplemented' | 'physicalTeardownConfirmed'>;
    const identity = qualification.identity;
    const block = qualification.block;
    const route = execution.route === 'nym' ? nym : direct;
    const minimumRequests = 12 + upper.logs;
    if (busy || quarantined || qualification.readScope !== 'qualified_native97_read_only' || identity.chainId !== 97 ||
      keys.some((key) => identity[key] !== execution.identity[key] || key !== 'chainId' &&
        (typeof identity[key] !== 'string' || String(identity[key]).trim().length === 0)) ||
      !/^0x[0-9a-f]{40}$/.test(identity.pool) || identity.pool === zero || !quantity.test(identity.fromBlock) ||
      !/^0x[0-9a-f]{8}$/.test(identity.headSelector) || identity.transactTopic !== PAYOUT_TRANSACT_TOPIC ||
      !quantity.test(block.number) || !hash.test(block.hash) || BigInt(block.hash) === 0n ||
      identity.stateId !== block.hash || qualification.token !== zero ||
      !hash.test(identity.runtimeId) || !hash.test(identity.artifactsId) || !hash.test(identity.receiptId) ||
      qualification.asset !== poolAsset({ chainId: 97n, pool: identity.pool, token: zero }) ||
      !qualification.permittedFlows.includes(execution.flowId) || route === undefined || route.route !== execution.route ||
      route.serviceId !== identity.serviceId || execution.route === 'direct' &&
        (route.route !== 'direct' || route.diagnosticPermit !== 'explicitly_permitted_isolated_diagnostic') ||
      !Number.isSafeInteger(maxRange) || maxRange < 1 || BigInt(block.number) < BigInt(identity.fromBlock) ||
      BigInt(block.number) - BigInt(identity.fromBlock) + 1n > BigInt(maxRange) ||
      Object.values(upper).some((value) => !Number.isSafeInteger(value) || value < 0) || upper.bytes < 1 ||
      upper.requests < minimumRequests || operation.pool !== identity.pool || operation.runtimeHash !== identity.runtimeId ||
      operation.artifactHash !== identity.artifactsId || operation.stage.type === 'intent' ||
      operation.stage.type === 'mined' && (operation.stage.state.blockHash !== block.hash || operation.stage.state.blockNumber !== block.number) ||
      (operation.stage.type === 'signed' ? operation.stage.hash : operation.stage.state.hash) !== identity.receiptId) {
      return { ...incomplete, status: 'failed', accountingComplete: false };
    }
    if (execution.signal.aborted) return { ...incomplete, status: 'cancelled', accountingComplete: false };
    const remaining = execution.remainingMs();
    if (!Number.isFinite(remaining) || remaining <= 0 || !Number.isFinite(execution.deadlineMs))
      return { ...incomplete, status: 'timed_out', accountingComplete: false };
    // Reserve the whole upper envelope before RPC, observer or wallet callbacks, not just visible calls.
    execution.reserve(upper, Number(BigInt(block.number) - BigInt(identity.fromBlock) + 1n));
    busy = true;
    let active = true;
    let calls = 0;
    let logs = 0;
    const controller = new AbortController();
    const core = new ProductionTacitCore((): never => { throw new Error('READ_ONLY_PROOF_FORBIDDEN'); });
    let lifecycle: ProtectedTacitLifecycle;
    function check(): void {
      if (!active || execution.signal.aborted || controller.signal.aborted) throw new Error('READ_ONLY_CANCELLED');
      const left = execution.remainingMs();
      if (!Number.isFinite(left) || left <= 0) throw new Error('READ_ONLY_DEADLINE');
    }
    const transport: ProtectedTransport = {
      state: (): 'ready' => 'ready',
      echo: async (): Promise<never> => { throw new Error('READ_ONLY_ECHO_FORBIDDEN'); },
      async rpc(method: RpcMethod, params: readonly JsonValue[]): Promise<unknown> {
        check();
        if (!['eth_chainId', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_call', 'eth_getTransactionReceipt', 'eth_getTransactionByHash'].includes(method))
          throw new Error('READ_ONLY_METHOD');
        if (++calls > upper.requests) throw new Error('READ_ONLY_REQUEST_LIMIT');
        // recover() uses latest for freshness; this view deliberately resolves it to the qualified pinned block.
        const pinned = method === 'eth_getBlockByNumber' && params[0] === 'latest' ? [block.number, false] : params;
        if (method === 'eth_getBlockByNumber' && (typeof pinned[0] !== 'string' || !quantity.test(pinned[0]) ||
          BigInt(pinned[0]) < BigInt(identity.fromBlock) || BigInt(pinned[0]) > BigInt(block.number))) throw new Error('READ_ONLY_BLOCK_SCOPE');
        if (method === 'eth_getTransactionReceipt' || method === 'eth_getTransactionByHash') {
          if (params[0] !== identity.receiptId) throw new Error('READ_ONLY_RECEIPT_SCOPE');
        }
        const result = await route.rpc(method, pinned, controller.signal);
        check();
        if (method === 'eth_getBlockByNumber' && pinned[0] === block.number &&
          (typeof result !== 'object' || result === null || Reflect.get(result, 'number') !== block.number ||
            Reflect.get(result, 'hash') !== block.hash)) throw new Error('READ_ONLY_BLOCK_REORG');
        if (method === 'eth_getLogs') {
          if (!Array.isArray(result) || result.length > upper.logs - logs) throw new Error('READ_ONLY_LOG_LIMIT');
          logs += result.length;
        }
        return result;
      },
    };
    lifecycle = new ProtectedTacitLifecycle(core, transport);
    const stopped = Promise.withResolvers<never>();
    const cancel = (): void => { active = false; controller.abort(); lifecycle.cancel(); stopped.reject(new Error('READ_ONLY_CANCELLED')); };
    const timer = setTimeout((): void => { active = false; controller.abort(); lifecycle.cancel(); stopped.reject(new Error('READ_ONLY_DEADLINE')); }, Math.min(remaining, 2147483647));
    execution.signal.addEventListener('abort', cancel, { once: true });
    async function work(): Promise<boolean> {
      check();
      if (execution.flowId === 'POOL_HISTORY') {
        await lifecycle.history(identity, block);
        return true;
      }
      if (execution.flowId === 'POOL_RECOVERY_READ_ONLY') {
        const recovered = await lifecycle.recover(identity, (output): RecoveredNote | null => {
          check(); const note = open(output, qualification.asset); check(); return note;
        });
        return recovered.tipHash === block.hash && recovered.signing === 'blocked';
      }
      const recovered = createRecoveredPayout(operation, {
        qualify: async (): Promise<void> => { check(); if (await transport.rpc('eth_chainId', []) !== '0x61') throw new Error('READ_ONLY_CHAIN'); },
        readReceipt: async (value): Promise<unknown> => await transport.rpc('eth_getTransactionReceipt', [value]),
        readTransaction: async (value): Promise<unknown> => await transport.rpc('eth_getTransactionByHash', [value]),
        readBlockHash: async (number): Promise<unknown> => {
          if (number !== block.number) throw new Error('READ_ONLY_RECEIPT_BLOCK');
          const value = await transport.rpc('eth_getBlockByNumber', [number, false]);
          return typeof value === 'object' && value !== null ? Reflect.get(value, 'hash') : null;
        },
        readHistory: async (observed): Promise<ProductionHistory> => {
          if (observed.number !== block.number || observed.hash !== block.hash) throw new Error('READ_ONLY_RECEIPT_BLOCK');
          return await lifecycle.history(identity, block);
        },
      });
      return (await recovered.reconcile()).status === 'confirmed';
    }
    try {
      const succeeded = await Promise.race([work(), stopped.promise]);
      check();
      const observed = route.observe();
      check();
      const accountingComplete = (['rpc', 'artifacts', 'bootstrap', 'carrier', 'coverTraffic', 'ownedResources'] satisfies
        readonly (keyof ReadOnlyObservation['coverage'])[]).every((key) => observed.coverage[key] === true) &&
        observed.pendingOperations === 0 && (['requests', 'bytes', 'logs'] satisfies readonly (keyof CampaignCost)[]).every((key) =>
          Number.isSafeInteger(observed[key]) && observed[key] >= 0 && observed[key] <= upper[key]) && observed.requests >= calls && observed.logs >= logs;
      if (!accountingComplete) quarantined = true;
      return succeeded ? { ...incomplete, status: 'succeeded', identity, accountingComplete } : { ...incomplete, status: 'failed', accountingComplete };
    } catch {
      quarantined = true;
      return { ...incomplete, status: execution.signal.aborted ? 'cancelled' : controller.signal.aborted || execution.remainingMs() <= 0 ? 'timed_out' : 'failed', accountingComplete: false };
    } finally {
      active = false; controller.abort(); lifecycle.cancel(); clearTimeout(timer);
      execution.signal.removeEventListener('abort', cancel);
      // A late callback may still own network resources. This latch never asserts physical disposal.
      busy = false;
    }
  }
  return Object.freeze({ POOL_HISTORY: execute, POOL_RECOVERY_READ_ONLY: execute, POOL_RECEIPT_CONFIRMATION: execute });
}
