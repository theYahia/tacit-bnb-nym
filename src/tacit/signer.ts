import { parsePublicTransaction, transactionReservation } from './release-ledger.ts';
import type { PublicReleaseLedger, PublicTransaction, ReleaseCaps, ReleaseKind } from './release-ledger.ts';
import { SingleBroadcast } from './broadcast.ts';
import type { BroadcastDependencies, BroadcastState } from './broadcast.ts';
import { SigningAdmission } from './signing-admission.ts';

export interface SignableTransaction extends PublicTransaction { readonly data: string }
export interface InspectedTransaction { readonly transaction: SignableTransaction; readonly hash: string }
export interface SignerDependencies {
  readonly readBalance: (sender: string) => Promise<bigint>;
  readonly sign: (transaction: SignableTransaction) => Promise<string>;
  readonly inspectSigned: (raw: string) => Promise<InspectedTransaction>;
}
export interface SignerCaps extends ReleaseCaps { readonly chainId: string; readonly sender: string; readonly allowedRecipients: readonly string[]; readonly allowDeployment: boolean }
export interface PreparedTransaction { readonly raw: string; readonly hash: string; readonly reservationWei: bigint }
export type ControlledBroadcastDependencies = Pick<BroadcastDependencies, 'hashSigned' | 'sendRaw' | 'readReceipt' | 'readBlockHash'>;
export interface UserOperationContinuity {
  readonly persistIntent: (operation: string, kind: ReleaseKind, transaction: SignableTransaction, reservationWei: bigint) => Promise<void>;
  readonly persistSignedHash: (operation: string, hash: string, reservationWei: bigint) => Promise<void>;
}

// Same-realm admission only; reload, independent ledgers and devices need accepted recovery continuity.
const admittedLedgers = new WeakSet<PublicReleaseLedger>();

export class ControlledSigner {
  private readonly dependencies: SignerDependencies;
  private readonly caps: SignerCaps;
  private readonly ledger: PublicReleaseLedger;
  private readonly continuity: UserOperationContinuity | null;
  private intentAttempted = false;
  private preparationAttempted = false;
  private operationBinding: { readonly operation: string; readonly continuity: UserOperationContinuity;
    readonly run: SigningAdmission['run'] } | null = null;
  private readonly effectValidators = new Map<string, NonNullable<BroadcastDependencies['validateEffect']>>();
  private busy = false;
  constructor(dependencies: SignerDependencies, caps: SignerCaps, ledger: PublicReleaseLedger,
    continuity: UserOperationContinuity | null = null) {
    this.dependencies = Object.freeze({ readBalance: dependencies.readBalance, sign: dependencies.sign, inspectSigned: dependencies.inspectSigned });
    this.caps = Object.freeze({ ...caps, allowedRecipients: Object.freeze([...caps.allowedRecipients]) });
    this.ledger = ledger;
    this.continuity = continuity === null ? null : Object.freeze({ persistIntent: continuity.persistIntent.bind(continuity),
      persistSignedHash: continuity.persistSignedHash.bind(continuity) });
  }
  private controller(operation: string, dependencies: ControlledBroadcastDependencies, restored: BroadcastState,
    validateEffect?: BroadcastDependencies['validateEffect'], assertOwned?: () => void): SingleBroadcast {
    return new SingleBroadcast({ ...dependencies, validateEffect,
      persist: async (state): Promise<void> => await this.ledger.persist(operation, state),
      assertCanSend: (): void => { this.ledger.snapshot(); assertOwned?.(); },
      validateReceipt: (receipt): void => {
        this.ledger.validateReceipt(operation, receipt);
        const entry = this.ledger.snapshot().find((candidate) => candidate.operation === operation);
        if (!entry || (receipt.status === '0x0') !== (entry.kind === 'negative')) throw new Error('RELEASE_UNEXPECTED_STATUS');
      } }, restored);
  }
  async send(operation: string, kind: ReleaseKind, transaction: SignableTransaction, dependencies: ControlledBroadcastDependencies): Promise<BroadcastState> {
    const captured = Object.freeze({ hashSigned: dependencies.hashSigned, sendRaw: dependencies.sendRaw,
      readReceipt: dependencies.readReceipt, readBlockHash: dependencies.readBlockHash });
    await this.broadcast(operation, kind, transaction, captured);
    return await this.reconcile(operation, captured);
  }
  snapshot(operation: string): BroadcastState {
    return this.ledger.snapshot().find((entry) => entry.operation === operation)?.state ?? Object.freeze({ status: 'idle' });
  }
  bindEffectValidator(operation: string, validator: NonNullable<BroadcastDependencies['validateEffect']>): void {
    if (!/^[a-z0-9-]{1,64}$/.test(operation) || this.snapshot(operation).status !== 'idle' ||
      this.effectValidators.has(operation)) throw new Error('RELEASE_EFFECT_BINDING');
    this.effectValidators.set(operation, validator);
  }
  bindOperationContinuity(operation: string, continuity: UserOperationContinuity, admission: SigningAdmission): void {
    if (!/^[a-z0-9-]{1,64}$/.test(operation) || this.preparationAttempted || this.busy || this.operationBinding !== null ||
        this.snapshot(operation).status !== 'idle' || !(admission instanceof SigningAdmission) ||
        typeof continuity?.persistIntent !== 'function' || typeof continuity?.persistSignedHash !== 'function') throw new Error('SIGNING_ADMISSION_BINDING');
    this.operationBinding = Object.freeze({ operation, continuity: Object.freeze({ persistIntent: continuity.persistIntent.bind(continuity),
      persistSignedHash: continuity.persistSignedHash.bind(continuity) }), run: admission.run.bind(admission) });
  }
  async broadcast(operation: string, kind: ReleaseKind, transaction: SignableTransaction, dependencies: ControlledBroadcastDependencies): Promise<BroadcastState> {
    const captured = Object.freeze({ hashSigned: dependencies.hashSigned, sendRaw: dependencies.sendRaw,
      readReceipt: dependencies.readReceipt, readBlockHash: dependencies.readBlockHash });
    this.preparationAttempted = true;
    const binding = this.operationBinding;
    if (binding !== null && binding.operation !== operation) throw new Error('SIGNING_ADMISSION_REQUIRED');
    if (binding === null && typeof window !== 'undefined' && this.caps.chainId !== '1337') throw new Error('SIGNING_ADMISSION_REQUIRED');
    const requested = Object.freeze({ ...transaction, pricing: Object.freeze({ ...transaction.pricing }) });
    const execute = async (assertOwned?: () => void): Promise<BroadcastState> => {
      const prepared = await this.prepareInternal(operation, kind, requested, binding?.continuity ?? this.continuity, assertOwned);
      assertOwned?.();
      if (captured.hashSigned(prepared.raw) !== prepared.hash) throw new Error('SIGNED_TRANSACTION_HASH_MISMATCH');
      const controller = this.controller(operation, captured, { status: 'idle' }, undefined, assertOwned);
      return await controller.broadcast(prepared.raw, prepared.reservationWei);
    };
    // Unbound APIs are shipped synthetic compatibility, not a production admission capability.
    return binding === null ? await execute() : await binding.run(`${this.caps.chainId}:${this.caps.sender}`, execute);
  }
  async reconcile(operation: string, dependencies: ControlledBroadcastDependencies,
    validateEffect?: BroadcastDependencies['validateEffect']): Promise<BroadcastState> {
    const entry = this.ledger.snapshot().find((candidate) => candidate.operation === operation);
    if (!entry) throw new Error('INVALID_RELEASE_OPERATION');
    const bound = this.effectValidators.get(operation);
    if (bound !== undefined && validateEffect !== undefined && bound !== validateEffect) throw new Error('RELEASE_EFFECT_BINDING');
    return await this.controller(operation, dependencies, entry.state, bound ?? validateEffect).reconcile();
  }
  async prepare(operation: string, kind: ReleaseKind, transaction: SignableTransaction): Promise<PreparedTransaction> {
    this.preparationAttempted = true;
    if (this.operationBinding !== null) throw new Error('SIGNING_ADMISSION_PREPARE_FORBIDDEN');
    if (typeof window !== 'undefined' && this.caps.chainId !== '1337') throw new Error('SIGNING_ADMISSION_REQUIRED');
    return await this.prepareInternal(operation, kind, transaction, this.continuity);
  }
  private async prepareInternal(operation: string, kind: ReleaseKind, transaction: SignableTransaction,
    continuity: UserOperationContinuity | null, assertOwned?: () => void): Promise<PreparedTransaction> {
    if (this.busy) throw new Error('SIGNER_BUSY');
    if (this.intentAttempted) throw new Error('USER_OPERATION_UNRESOLVED');
    if (admittedLedgers.has(this.ledger)) throw new Error('USER_OPERATION_UNRESOLVED');
    this.busy = true;
    try {
      if (!/^[a-z0-9-]{1,64}$/.test(operation) || !['deployment', 'funding', 'positive', 'negative'].includes(kind) ||
          this.ledger.snapshot().some((entry) => entry.operation === operation)) throw new Error('INVALID_RELEASE_OPERATION');
      const publicTx = parsePublicTransaction({ chainId: transaction.chainId, sender: transaction.sender, to: transaction.to,
        nonce: transaction.nonce, value: transaction.value, gasLimit: transaction.gasLimit, pricing: transaction.pricing });
      const data = transaction.data;
      if (!/^0x(?:[0-9a-f]{2})*$/.test(data)) throw new Error('INVALID_TRANSACTION_DATA');
      if (publicTx.chainId !== this.caps.chainId || publicTx.sender !== this.caps.sender ||
          publicTx.to === null && (!this.caps.allowDeployment || kind !== 'deployment') ||
          publicTx.to !== null && !this.caps.allowedRecipients.includes(publicTx.to) || kind === 'deployment' && publicTx.to !== null) throw new Error('SIGNER_SCOPE_MISMATCH');
      const reservationWei = transactionReservation(publicTx, this.caps);
      this.ledger.assertCanPrepare(publicTx);
       const balance = await this.dependencies.readBalance(publicTx.sender);
       assertOwned?.();
       if (balance < BigInt(publicTx.value) + reservationWei) throw new Error('SIGNER_INSUFFICIENT_BALANCE');
       if (this.ledger.snapshot().some((entry) => entry.operation === operation)) throw new Error('INVALID_RELEASE_OPERATION');
       this.ledger.assertCanPrepare(publicTx);
      const requested: SignableTransaction = Object.freeze({ ...publicTx, data });
      if (admittedLedgers.has(this.ledger)) throw new Error('USER_OPERATION_UNRESOLVED');
      admittedLedgers.add(this.ledger);
      if (continuity !== null) {
        // A failed user write may have committed. Never infer that signing is safe to retry.
        this.intentAttempted = true;
        await continuity.persistIntent(operation, kind, requested, reservationWei);
        assertOwned?.();
        this.ledger.assertCanPrepare(publicTx);
      }
      const raw = await this.dependencies.sign(requested);
      assertOwned?.();
      if (!/^0x(?:[0-9a-f]{2})+$/.test(raw)) throw new Error('INVALID_SIGNED_TRANSACTION');
      const inspected = await this.dependencies.inspectSigned(raw);
      assertOwned?.();
      const actual = inspected.transaction;
      const actualPublic = parsePublicTransaction({ chainId: actual.chainId, sender: actual.sender, to: actual.to,
        nonce: actual.nonce, value: actual.value, gasLimit: actual.gasLimit, pricing: actual.pricing });
      const hash = inspected.hash;
      if (JSON.stringify(actualPublic) !== JSON.stringify(publicTx) || actual.data !== requested.data || !/^0x[0-9a-f]{64}$/.test(hash)) throw new Error('SIGNED_TRANSACTION_MISMATCH');
      this.ledger.reserve(operation, kind, publicTx, hash);
      await continuity?.persistSignedHash(operation, hash, reservationWei);
      assertOwned?.();
      admittedLedgers.delete(this.ledger);
      return Object.freeze({ raw, hash, reservationWei });
    } finally { this.busy = false; }
  }
}
