import { parseBroadcastState } from '../tacit/journal.ts';
import type { BroadcastState } from '../tacit/broadcast.ts';
import type { PayoutRequest } from './payout-desk.ts';
import { validatePayoutRequest } from './payout-desk.ts';
import { parseRecoveryRecord } from '../tacit/user-recovery.ts';
import type { RecoveryRecord } from '../tacit/user-recovery.ts';
import type { OperationBackup } from '../tacit/operation-backup.ts';

export type PayoutOperation = 'payment' | 'exit';
export interface PayoutQuote {
  readonly balanceWei: bigint;
  readonly feeWei: bigint;
  readonly changeWei: bigint;
}
export interface PreparedPayout {
  readonly operationBackup?: OperationBackup;
  readonly recoveryRecord?: RecoveryRecord;
  readonly executable?: false;
  readonly quote: PayoutQuote;
  broadcast(): Promise<BroadcastState>;
  snapshot(): BroadcastState;
  reconcile(): Promise<BroadcastState>;
}
export interface RecoveredPayout {
  snapshot(): Exclude<BroadcastState, { readonly status: 'idle' }>;
  reconcile(): Promise<Exclude<BroadcastState, { readonly status: 'idle' }>>;
}
export interface PayoutRuntimeAdapter {
  prepare(request: PayoutRequest, operation: PayoutOperation): Promise<PreparedPayout>;
  recover(): Promise<bigint>;
  cancel(): void;
}
export type PayoutRuntimeState =
  | { readonly status: 'idle' }
  | { readonly status: 'preparing'; readonly request: PayoutRequest; readonly operation: PayoutOperation }
  | { readonly status: 'review'; readonly request: PayoutRequest; readonly operation: PayoutOperation; readonly quote: PayoutQuote; readonly signing: 'blocked' | 'available' }
  | { readonly status: 'unknown'; readonly hash: string | null }
  | { readonly status: 'confirmed' | 'reverted'; readonly receipt: Exclude<BroadcastState, { readonly status: 'idle' | 'unknown' }> }
  | { readonly status: 'recovering' }
  | { readonly status: 'recovered'; readonly balanceWei: bigint }
  | { readonly status: 'blocked' | 'cancelled' };

// Only an independently qualified, accepted adapter may supply signing and continuity.
// This module installs none; its state machine does not qualify an adapter or a receipt.
export class PayoutRuntime {
  private readonly adapter: PayoutRuntimeAdapter | null;
  private current: PayoutRuntimeState = Object.freeze({ status: 'idle' });
  private prepared: PreparedPayout | null = null;
  private recovered: RecoveredPayout | null = null;
  private recoveryReservation: string | null = null;
  private recoveryTerminal: Extract<BroadcastState, { readonly status: 'confirmed' | 'reverted' }> | null = null;
  private generation = 0;
  private busy = false;
  private committed = false;

  constructor(adapter: PayoutRuntimeAdapter | null = null) {
    this.adapter = adapter === null ? null : Object.freeze({
      prepare: adapter.prepare.bind(adapter), recover: adapter.recover.bind(adapter), cancel: adapter.cancel.bind(adapter),
    });
  }
  state(): PayoutRuntimeState { return this.current; }
  recoveryRecord(): RecoveryRecord | null {
    return this.prepared?.recoveryRecord === undefined ? null : parseRecoveryRecord(this.prepared.recoveryRecord);
  }
  operationBackup(): OperationBackup | null { return this.prepared?.operationBackup ?? null; }
  restoreReconciliation(recovery: RecoveredPayout | null): void {
    if (this.busy || this.committed || this.prepared !== null) throw new Error('PAYOUT_RESTORE_BLOCKED');
    // Missing or corrupt user state is uncertainty, never permission for a new operation.
    this.committed = true;
    this.current = Object.freeze({ status: 'unknown', hash: null });
    if (recovery === null) return;
    this.attachReconciliation(recovery);
  }
  attachReconciliation(recovery: RecoveredPayout): void {
    if (this.busy || !this.committed || this.prepared !== null || this.recovered !== null ||
      this.current.status !== 'unknown' || this.current.hash !== null) throw new Error('PAYOUT_RESTORE_BLOCKED');
    const snapshot = recovery.snapshot.bind(recovery);
    const reconcile = recovery.reconcile.bind(recovery);
    const state = parseBroadcastState(snapshot());
    if (state.status === 'idle') throw new Error('PAYOUT_RESTORE_IDLE_REFUSED');
    this.recovered = Object.freeze({ snapshot, reconcile });
    this.recoveryReservation = state.reservationWei;
    this.recoveryTerminal = state.status === 'unknown' ? null : state;
    this.current = Object.freeze({ status: 'unknown', hash: state.hash });
  }
  private assertAvailable(): PayoutRuntimeAdapter {
    if (this.busy || this.committed) throw new Error('PAYOUT_UNRECONCILED_OR_BUSY');
    if (this.adapter === null) {
      this.current = Object.freeze({ status: 'blocked' });
      throw new Error('PAYOUT_AUTHORITY_UNAVAILABLE');
    }
    return this.adapter;
  }
  async prepare(request: PayoutRequest, operation: PayoutOperation): Promise<void> {
    const adapter = this.assertAvailable();
    if (this.prepared !== null) throw new Error('PAYOUT_REVIEW_PENDING');
    const validation = validatePayoutRequest(request.recipient, request.amount, operation);
    if (operation !== 'payment' && operation !== 'exit' || !validation.ok || validation.request.amountWei !== request.amountWei)
      throw new Error('PAYOUT_REQUEST_INVALID');
    const snapshot = validation.request;
    const generation = ++this.generation;
    let candidate: PreparedPayout | null = null;
    this.busy = true;
    this.current = Object.freeze({ status: 'preparing', request: snapshot, operation });
    try {
      const prepared = await adapter.prepare(snapshot, operation);
      candidate = prepared;
      if (generation !== this.generation) throw new Error('PAYOUT_CANCELLED');
      const quote = Object.freeze({ balanceWei: prepared.quote.balanceWei, feeWei: prepared.quote.feeWei, changeWei: prepared.quote.changeWei });
      if ([quote.balanceWei, quote.feeWei, quote.changeWei].some((value) => typeof value !== 'bigint' || value < 0n) ||
          quote.balanceWei !== snapshot.amountWei + quote.feeWei + quote.changeWei || operation === 'exit' && quote.changeWei !== 0n)
        throw new Error('PAYOUT_CONSERVATION');
      if (parseBroadcastState(prepared.snapshot()).status !== 'idle') {
        this.committed = true;
        throw new Error('PAYOUT_PREMATURE_BROADCAST');
      }
      const recoveryRecord = prepared.recoveryRecord === undefined ? undefined : parseRecoveryRecord(prepared.recoveryRecord);
      if (recoveryRecord !== undefined && (recoveryRecord.kind !== operation || recoveryRecord.stage.type !== 'intent' ||
          recoveryRecord.expectation.recipient !== snapshot.recipient || recoveryRecord.expectation.amountWei !== snapshot.amountWei.toString() ||
          recoveryRecord.expectation.changeWei !== quote.changeWei.toString())) throw new Error('PAYOUT_RECOVERY_REVIEW_BINDING');
      if (prepared.operationBackup !== undefined && (recoveryRecord === undefined ||
          JSON.stringify(prepared.operationBackup.record()) !== JSON.stringify(recoveryRecord))) throw new Error('PAYOUT_BACKUP_BINDING');
      this.prepared = Object.freeze({ executable: prepared.executable, recoveryRecord, operationBackup: prepared.operationBackup, quote, broadcast: prepared.broadcast.bind(prepared),
        snapshot: prepared.snapshot.bind(prepared), reconcile: prepared.reconcile.bind(prepared) });
      this.current = Object.freeze({ status: 'review', request: snapshot, operation, quote, signing: prepared.executable === false ? 'blocked' : 'available' });
    } catch (error) {
      if (candidate !== null) {
        try {
          this.prepared = Object.freeze({ quote: candidate.quote, broadcast: candidate.broadcast.bind(candidate),
            snapshot: candidate.snapshot.bind(candidate), reconcile: candidate.reconcile.bind(candidate) });
          const state = parseBroadcastState(candidate.snapshot());
          if (state.status !== 'idle') {
            this.committed = true;
            this.prepared = Object.freeze({ quote: candidate.quote, broadcast: candidate.broadcast.bind(candidate),
              snapshot: candidate.snapshot.bind(candidate), reconcile: candidate.reconcile.bind(candidate) });
            this.current = Object.freeze({ status: 'unknown', hash: state.hash });
          }
        } catch {
          this.committed = true;
          this.current = Object.freeze({ status: 'unknown', hash: null });
        }
      }
      if (!this.committed && generation === this.generation) this.current = Object.freeze({ status: 'blocked' });
      if (!this.committed) this.prepared = null;
      throw error;
    } finally { this.busy = false; }
  }
  async execute(): Promise<void> {
    if (this.busy || this.committed || this.current.status !== 'review' || this.prepared === null || this.prepared.executable === false)
      throw new Error('PAYOUT_EXECUTION_BLOCKED');
    const prepared = this.prepared;
    this.busy = true;
    // Fence all new operations before handing control to signing, including thrown calls.
    this.committed = true;
    this.current = Object.freeze({ status: 'unknown', hash: null });
    try {
      const state = parseBroadcastState(await prepared.broadcast());
      if (state.status !== 'idle') this.current = Object.freeze({ status: 'unknown', hash: state.hash });
      if (state.status !== 'unknown') throw new Error('PAYOUT_BROADCAST_STATE');
    } finally {
      try {
        const state = parseBroadcastState(prepared.snapshot());
        if (state.status === 'idle' || this.current.status === 'unknown' && this.current.hash !== null && this.current.hash !== state.hash)
          throw new Error('PAYOUT_BROADCAST_IDENTITY');
        this.current = Object.freeze({ status: 'unknown', hash: state.hash });
      } finally { this.busy = false; }
    }
  }
  async reconcile(): Promise<void> {
    const operation = this.recovered ?? this.prepared;
    if (this.busy || !this.committed || operation === null) throw new Error('PAYOUT_RECONCILIATION_BLOCKED');
    this.busy = true;
    const previous = this.current;
    try {
      const state = parseBroadcastState(await operation.reconcile());
      if (state.status === 'idle' || previous.status === 'unknown' && previous.hash !== null && state.hash !== previous.hash ||
          this.recoveryReservation !== null && state.reservationWei !== this.recoveryReservation ||
          this.recovered !== null && state.status !== 'unknown' && this.recoveryTerminal !== null &&
            JSON.stringify(state) !== JSON.stringify(this.recoveryTerminal) ||
          (previous.status === 'confirmed' || previous.status === 'reverted') && (state.hash !== previous.receipt.hash ||
            state.status !== 'unknown' && JSON.stringify(state) !== JSON.stringify(previous.receipt)))
        throw new Error('PAYOUT_RECEIPT_IDENTITY');
      if (this.recovered !== null) this.recoveryTerminal = state.status === 'unknown' ? null : state;
      this.current = state.status === 'unknown' ? Object.freeze({ status: 'unknown', hash: state.hash }) :
        Object.freeze({ status: state.status, receipt: state });
    } catch (error) {
      const hash = previous.status === 'unknown' ? previous.hash :
        previous.status === 'confirmed' || previous.status === 'reverted' ? previous.receipt.hash : null;
      this.current = Object.freeze({ status: 'unknown', hash });
      throw error;
    } finally { this.busy = false; }
  }
  async recover(): Promise<void> {
    const adapter = this.assertAvailable();
    if (this.prepared !== null) throw new Error('PAYOUT_REVIEW_PENDING');
    const generation = ++this.generation;
    this.busy = true;
    this.current = Object.freeze({ status: 'recovering' });
    try {
      const balanceWei = await adapter.recover();
      if (generation !== this.generation) throw new Error('PAYOUT_CANCELLED');
      if (typeof balanceWei !== 'bigint' || balanceWei < 0n) throw new Error('PAYOUT_RECOVERY_INVALID');
      this.current = Object.freeze({ status: 'recovered', balanceWei });
    } catch (error) {
      if (generation === this.generation) this.current = Object.freeze({ status: 'blocked' });
      throw error;
    } finally { this.busy = false; }
  }
  cancel(): void {
    this.generation++;
    this.prepared?.operationBackup?.invalidate();
    if (!this.committed) {
      this.prepared = null;
      this.current = Object.freeze({ status: 'cancelled' });
    }
    this.adapter?.cancel();
  }
}
