import { extDataHash, poolAsset, publicAmount } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivatePayoutBuild, ProductionPrivateWallet } from '../tacit/private-payout.ts';
import { verifyPublicExitHistory } from '../tacit/private-payout.ts';
import type { WorkerProof } from '../tacit/proof-worker.ts';
import type { ProtectedHistoryConfig } from '../tacit/protected-lifecycle.ts';
import type { protectedTacit } from './tacit.ts';
import type { PayoutRequest } from './payout-desk.ts';
import type { PayoutOperation, PayoutRuntimeAdapter, PreparedPayout } from './payout-runtime.ts';
import type { BroadcastState } from '../tacit/broadcast.ts';
import type { ControlledSigner, ControlledBroadcastDependencies, SignableTransaction } from '../tacit/signer.ts';
import { parsePublicTransaction } from '../tacit/release-ledger.ts';
import type { ProductionHistory } from '../tacit/production-core.ts';
import { validateMinedReceipt } from '../bnb/safety.ts';
import { assertRecoveryScope, parseRecoveryRecord } from '../tacit/user-recovery.ts';
import type { RecoveryRecord, RecoveryScope } from '../tacit/user-recovery.ts';
import { OperationBackup } from '../tacit/operation-backup.ts';
import type { BackupReadback } from '../tacit/operation-backup.ts';
import type { SigningAdmission } from '../tacit/signing-admission.ts';

const ZERO = '0x0000000000000000000000000000000000000000';

export interface PrivatePreparationConfig extends ProtectedHistoryConfig {
  readonly feeWei: bigint;
}

// Explicit injection only. This contract neither enrolls nor qualifies signing authority.
export interface PayoutExecutionBinding {
  readonly recoveryIdentity?: { readonly runtimeHash: string; readonly artifactHash: string };
  readonly recoveryScope?: RecoveryScope;
  readonly admission?: SigningAdmission;
  readonly saveSigned?: (record: RecoveryRecord) => Promise<BackupReadback>;
  readonly qualifyScope?: (scope: RecoveryScope) => Promise<void>;
  readonly signer: ControlledSigner;
  readonly operationId: string;
  readonly transaction: Omit<SignableTransaction, 'data'>;
  readonly dependencies: ControlledBroadcastDependencies;
  readonly readEffect: (receipt: Extract<BroadcastState, { readonly status: 'confirmed' | 'reverted' }>) => Promise<{
    readonly history: ProductionHistory;
    readonly publicExit: { readonly receipt: unknown; readonly transaction: unknown } | null;
  }>;
}

export function payoutCalldata(pool: string, build: PrivatePayoutBuild, proof: WorkerProof, chainId: bigint = 97n): string {
  if (proof.wire.length !== 256 || proof.publicSignals.length !== 11 ||
    proof.publicSignals.some((signal, index) => signal !== build.publicSignals[index])) throw new Error('PAYOUT_PROOF_BINDING');
  const word = (value: bigint): string => BigInt.asUintN(256, value).toString(16).padStart(64, '0');
  const limb = (index: number): string => Array.from(proof.wire.slice(index * 32, (index + 1) * 32),
    (byte) => byte.toString(16).padStart(2, '0')).join('');
  const bytes = (memo: string): string => {
    if (!/^0x(?:[0-9a-f]{2})*$/.test(memo)) throw new Error('PAYOUT_MEMO');
    return word(BigInt((memo.length - 2) / 2)) + memo.slice(2).padEnd(Math.ceil((memo.length - 2) / 64) * 64, '0');
  };
  const ext = build.extData;
  if (extDataHash({ chainId, pool, ...ext }) !== build.request.extDataHash ||
    proof.publicSignals[5] !== build.request.extDataHash.toString() ||
    proof.publicSignals[4] !== publicAmount(ext.extAmount, ext.fee).toString()) throw new Error('PAYOUT_EXTDATA_BINDING');
  const memo0 = bytes(ext.memo0);
  const memo1 = bytes(ext.memo1);
  // Solidity verifier G2 order differs from the authenticated worker's snarkjs wire.
  const head = [0, 1, 3, 2, 5, 4, 6, 7].map(limb).join('') + proof.publicSignals.map((signal) => word(BigInt(signal))).join('') +
    word(BigInt(ext.recipient)) + word(ext.extAmount) + word(BigInt(ext.relayer)) + word(ext.fee) +
    word(25n * 32n) + word(25n * 32n + BigInt(memo0.length / 2));
  return '0x' + TRANSACT_SELECTOR + head + memo0 + memo1;
}

// Exact retained TacitEvmPool.transact signature; selector checked against upstream ABI in tests.
const TRANSACT_SELECTOR = 'abca2b04';

export const PAYOUT_TRANSACT_TOPIC = '0xdf0ed29e998ac2f2ff0f0516cb9c1b95af189e00d55af3764b95bdd2a835e53a';

export function verifyPublicExitEvidence(evidence: { readonly receipt: unknown; readonly transaction: unknown },
  state: Extract<BroadcastState, { readonly status: 'confirmed' | 'reverted' }>, pool: string,
  build: PrivatePayoutBuild, data: string, history: ProductionHistory): boolean {
  try {
    const receipt = validateMinedReceipt(evidence.receipt, state.hash);
    const tx = evidence.transaction;
    if (receipt.status !== '0x1' || receipt.blockHash !== state.blockHash || receipt.blockNumber !== state.blockNumber ||
      typeof tx !== 'object' || tx === null || Array.isArray(tx) || Reflect.get(tx, 'hash') !== state.hash ||
      Reflect.get(tx, 'blockHash') !== state.blockHash || Reflect.get(tx, 'to') !== pool.toLowerCase() ||
      Reflect.get(tx, 'blockNumber') !== state.blockNumber ||
      Reflect.get(tx, 'input') !== data || !Array.isArray(receipt.logs)) return false;
    const transactionIndex: unknown = Reflect.get(tx, 'transactionIndex');
    if (typeof transactionIndex !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(transactionIndex) ||
        Reflect.get(receipt, 'transactionIndex') !== transactionIndex) return false;
    const logs = receipt.logs.filter((log: unknown): boolean => typeof log === 'object' && log !== null &&
      Reflect.get(log, 'address') === pool.toLowerCase() && Array.isArray(Reflect.get(log, 'topics')) &&
      Reflect.get(log, 'topics')[0] === PAYOUT_TRANSACT_TOPIC);
    if (logs.length !== 1) return false;
    const log: unknown = logs[0];
    if (typeof log !== 'object' || log === null || Reflect.get(log, 'removed') !== false ||
      Reflect.get(log, 'transactionHash') !== state.hash || Reflect.get(log, 'blockHash') !== state.blockHash ||
      Reflect.get(log, 'blockNumber') !== state.blockNumber ||
      Reflect.get(log, 'transactionIndex') !== transactionIndex) return false;
    const logIndex: unknown = Reflect.get(log, 'logIndex');
    if (typeof logIndex !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(logIndex)) return false;
    const topics: unknown = Reflect.get(log, 'topics');
    const raw: unknown = Reflect.get(log, 'data');
    if (!Array.isArray(topics) || topics.length !== 3 || typeof raw !== 'string' || !/^0x[0-9a-f]+$/.test(raw)) return false;
    const word = (value: bigint): string => BigInt.asUintN(256, value).toString(16).padStart(64, '0');
    if (topics[1] !== '0x' + word(BigInt(build.publicSignals[7])) || topics[2] !== '0x' + word(BigInt(build.publicSignals[8]))) return false;
    const body = raw.slice(2);
    if (body.length < 640 || body.slice(0, 128) !== word(0n) + word(0n) ||
      BigInt('0x' + body.slice(128, 192)) < BigInt(build.request.leaves.length)) return false;
    const eventTopics: string[] = [];
    for (const topic of topics) {
      if (typeof topic !== 'string') return false;
      eventTopics.push(topic);
    }
    if (!verifyPublicExitHistory(history, { address: pool.toLowerCase(), blockHash: state.blockHash,
      blockNumber: state.blockNumber, transactionHash: state.hash, transactionIndex, logIndex,
      firstIndex: BigInt('0x' + body.slice(128, 192)), newRoot: BigInt('0x' + body.slice(192, 256)),
      data: raw, topics: eventTopics }, build.request.leaves) ||
      build.publicSignals.slice(7, 9).some((nf) => nf !== '0' && !history.spent.has(nf))) return false;
    const memo = (value: string): string => word(BigInt((value.length - 2) / 2)) +
      value.slice(2).padEnd(Math.ceil((value.length - 2) / 64) * 64, '0');
    const first = memo(build.extData.memo0);
    const second = memo(build.extData.memo1);
    const expected = word(BigInt(build.extData.recipient)) + word(build.extData.extAmount) +
      word(BigInt(build.extData.relayer)) + word(build.extData.fee) + word(320n) +
      word(320n + BigInt(first.length / 2)) + first + second;
    // The qualified native pool emits Transact only after settlement; this is not a net-balance claim.
    return build.extData.extAmount < 0n && build.publicSignals[9] === '0' && build.publicSignals[10] === '0' &&
      body.slice(256) === expected;
  } catch { return false; }
}

export class ProductionPayoutPreparation implements PayoutRuntimeAdapter {
  private readonly api: typeof protectedTacit;
  private readonly wallet: ProductionPrivateWallet | null;
  private readonly config: PrivatePreparationConfig | null;
  private readonly execution: PayoutExecutionBinding | null;
  private activeBackup: OperationBackup | null = null;
  private revision = 0;
  constructor(api: typeof protectedTacit, wallet: ProductionPrivateWallet | null = null, config: PrivatePreparationConfig | null = null,
    execution: PayoutExecutionBinding | null = null) {
    this.api = api;
    this.wallet = wallet;
    this.config = config === null ? null : Object.freeze({ ...config });
    this.execution = execution === null ? null : Object.freeze({ signer: execution.signer, operationId: execution.operationId,
      transaction: parsePublicTransaction(execution.transaction), dependencies: Object.freeze({ ...execution.dependencies }),
        readEffect: execution.readEffect, recoveryIdentity: execution.recoveryIdentity === undefined ? undefined : Object.freeze({ ...execution.recoveryIdentity }),
        recoveryScope: execution.recoveryScope === undefined ? undefined : Object.freeze({ ...execution.recoveryScope }),
        admission: execution.admission, saveSigned: execution.saveSigned, qualifyScope: execution.qualifyScope });
  }
  async prepare(request: PayoutRequest, operation: PayoutOperation): Promise<PreparedPayout> {
    const revision = this.revision;
    const wallet = this.wallet;
    const config = this.config;
    if (wallet === null || config === null) throw new Error('PAYOUT_WALLET_AND_QUALIFIED_HISTORY_REQUIRED');
    const execution = this.execution;
    const scope = execution?.recoveryScope;
    if (scope !== undefined) {
      if (execution?.admission === undefined || execution.saveSigned === undefined || execution.qualifyScope === undefined ||
          scope.chainId !== '97' || scope.pool !== config.pool.toLowerCase()) throw new Error('PAYOUT_QUALIFIED_CAPABILITIES_REQUIRED');
      await execution.qualifyScope(scope);
      if (revision !== this.revision) throw new Error('PAYOUT_CANCELLED');
    }
    if (execution !== null && (execution.transaction.chainId !== '97' || execution.transaction.to !== config.pool.toLowerCase() ||
      execution.transaction.value !== '0' || !/^[a-z0-9-]{1,64}$/.test(execution.operationId) ||
      execution.signer.snapshot(execution.operationId).status !== 'idle')) throw new Error('PAYOUT_EXECUTION_BINDING');
    let build: PrivatePayoutBuild | undefined;
    const chainId = BigInt(config.poolChainId ?? '97');
    const builder = (history: Parameters<ProductionPrivateWallet['build']>[0]): PrivatePayoutBuild['request'] => {
      build = wallet.build(history, request, operation, config.pool, config.feeWei, chainId);
      return build.request;
    };
    const proof = operation === 'payment' ? await this.api.preparePayment(config, builder, (): void => {}) :
      await this.api.prepareExit(config, builder, (): void => {});
    if (build === undefined) throw new Error('PAYOUT_BUILDER_NOT_RUN');
    const data = payoutCalldata(config.pool, build, proof, chainId);
    if (revision !== this.revision) throw new Error('PAYOUT_CANCELLED');
    if (execution !== null) {
      const retained = build;
      const witness = build.request;
      const transaction = Object.freeze({ ...execution.transaction, data });
      const recoveryRecord: RecoveryRecord | undefined = scope === undefined && execution.recoveryIdentity === undefined ? undefined : parseRecoveryRecord({
        ...(scope === undefined ? { version: 1, chainId: '97', pool: config.pool.toLowerCase(), ...execution.recoveryIdentity } : { version: 2, ...scope }),
        operation: execution.operationId, kind: operation, transaction, publicSignals: retained.publicSignals,
        expectation: { type: operation, recipient: request.recipient, amountWei: request.amountWei.toString(),
          changeWei: retained.quote.changeWei.toString(), sourceLeaves: witness.leaves.map(String),
          outputs: retained.publicSignals.slice(9, 11).map((leaf, index) => ({ leaf, memo: index === 0 ? retained.extData.memo0 : retained.extData.memo1 })),
           inputNullifiers: retained.publicSignals.slice(7, 9) }, stage: { type: 'intent' } });
      const operationBackup = scope === undefined || recoveryRecord === undefined ? undefined : new OperationBackup(recoveryRecord, execution.saveSigned);
      if (scope !== undefined && recoveryRecord !== undefined) assertRecoveryScope(recoveryRecord, scope);
      this.activeBackup = operationBackup ?? null;
      const thisPreparation = this;
      let attempted = false;
      const snapshot = (): BroadcastState => execution.signer.snapshot(execution.operationId);
      const validateEffect = async (state: Extract<BroadcastState, { readonly status: 'confirmed' | 'reverted' }>): Promise<void> => {
        if (state.status !== 'confirmed') return;
        const effect = await execution.readEffect(state);
        const exitVerified = effect.publicExit !== null && verifyPublicExitEvidence(effect.publicExit, state, config.pool, retained, data, effect.history) &&
          witness.leaves.every((leaf, index) => effect.history.leaves[index] === leaf) &&
          retained.publicSignals.slice(7, 9).every((nf) => nf === '0' || effect.history.spent.has(nf));
        if (effect.history.tipHash !== state.blockHash ||
          (operation === 'payment' ? !retained.verifyEffect(effect.history) : !exitVerified) ||
          await execution.dependencies.readBlockHash(state.blockNumber) !== state.blockHash) throw new Error('PAYOUT_EFFECT_UNVERIFIED');
      };
      return Object.freeze({ quote: build.quote, snapshot, recoveryRecord, operationBackup,
        async broadcast(): Promise<BroadcastState> {
          if (attempted) throw new Error('PAYOUT_RESEND_BLOCKED');
          attempted = true;
          if (revision !== thisPreparation.revision) throw new Error('PAYOUT_CANCELLED');
          if (scope !== undefined) {
            if (recoveryRecord === undefined || operationBackup === undefined || execution.admission === undefined || execution.qualifyScope === undefined)
              throw new Error('PAYOUT_QUALIFIED_CAPABILITIES_REQUIRED');
            assertRecoveryScope(recoveryRecord, scope);
            await execution.qualifyScope(scope);
            if (revision !== thisPreparation.revision) throw new Error('PAYOUT_CANCELLED');
            execution.signer.bindOperationContinuity(execution.operationId, operationBackup, execution.admission);
          }
          execution.signer.bindEffectValidator(execution.operationId, validateEffect);
          return await execution.signer.broadcast(execution.operationId, 'positive', transaction, execution.dependencies);
        },
        async reconcile(): Promise<BroadcastState> {
          return await execution.signer.reconcile(execution.operationId, execution.dependencies);
        } });
    }
    // Proof and calldata are prepared in memory, but neither a signature nor continuity is authorized.
    return Object.freeze({ executable: false, quote: build.quote,
      async broadcast(): Promise<never> { throw new Error('PAYOUT_SIGNING_AUTHORITY_UNAVAILABLE'); },
      snapshot(): BroadcastState { return { status: 'idle' }; },
      async reconcile(): Promise<never> { throw new Error('PAYOUT_NO_SIGNED_OPERATION'); } });
  }
  async recover(): Promise<bigint> {
    const wallet = this.wallet;
    const config = this.config;
    if (wallet === null || config === null) throw new Error('PAYOUT_WALLET_AND_QUALIFIED_HISTORY_REQUIRED');
    const asset = poolAsset({ chainId: BigInt(config.poolChainId ?? '97'), pool: config.pool, token: ZERO });
    return (await this.api.recover(config, (output) => wallet.open(output, asset))).balance;
  }
  cancel(): void { this.revision++; this.activeBackup?.invalidate(); this.api.cancel(); }
}
