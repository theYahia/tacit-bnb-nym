import { validateMinedReceipt } from '../bnb/safety.ts';
import { parseBroadcastState } from './journal.ts';

export type BroadcastState =
  | { readonly status: 'idle' }
  | { readonly status: 'unknown'; readonly hash: string; readonly reservationWei: string }
  | { readonly status: 'confirmed' | 'reverted'; readonly hash: string; readonly reservationWei: string;
      readonly blockHash: string; readonly blockNumber: string; readonly feeWei: string };

export interface BroadcastDependencies {
  readonly hashSigned: (raw: string) => string;
  readonly persist: (state: BroadcastState) => Promise<void>;
  readonly sendRaw: (raw: string) => Promise<unknown>;
  readonly readReceipt: (hash: string) => Promise<unknown>;
  readonly readBlockHash: (number: string) => Promise<unknown>;
  readonly validateReceipt?: (receipt: Readonly<Record<string, unknown>>) => void;
  readonly assertCanSend?: () => void;
  readonly validateEffect?: (state: Extract<BroadcastState, { readonly status: 'confirmed' | 'reverted' }>) => Promise<void>;
}

const HASH = /^0x[0-9a-f]{64}$/;

export class SingleBroadcast {
  private state: BroadcastState;
  private busy = false;
  private readonly dependencies: BroadcastDependencies;

  constructor(dependencies: BroadcastDependencies, restored: BroadcastState = { status: 'idle' }) {
    this.dependencies = dependencies;
    this.state = parseBroadcastState(restored);
  }

  snapshot(): BroadcastState { return this.state; }

  async broadcast(raw: string, reservationWei: bigint): Promise<BroadcastState> {
    if (this.busy || this.state.status !== 'idle') throw new Error('BROADCAST_BLOCKED');
    if (!/^0x(?:[0-9a-f]{2})+$/.test(raw) || reservationWei <= 0n) throw new Error('INVALID_SIGNED_TRANSACTION');
    const hash = this.dependencies.hashSigned(raw);
    if (!HASH.test(hash)) throw new Error('INVALID_TRANSACTION_HASH');
    this.busy = true;
    this.state = Object.freeze({ status: 'unknown', hash, reservationWei: reservationWei.toString() });
    try {
      // Persist the local signed-byte hash before the sole send; a crash never permits retry.
      await this.dependencies.persist(this.state);
      this.dependencies.assertCanSend?.();
      const returned = await this.dependencies.sendRaw(raw);
      if (returned !== hash) throw new Error('BROADCAST_HASH_MISMATCH');
      return this.state;
    } finally { this.busy = false; }
  }

  async reconcile(): Promise<BroadcastState> {
    if (this.busy || this.state.status === 'idle') throw new Error('RECONCILIATION_BLOCKED');
    this.busy = true;
    const previous = this.state;
    try {
      const value = await this.dependencies.readReceipt(previous.hash);
      if (value === null) {
        if (previous.status !== 'unknown') {
          this.state = Object.freeze({ status: 'unknown', hash: previous.hash, reservationWei: previous.reservationWei });
          await this.dependencies.persist(this.state);
          throw new Error('RECEIPT_REORG');
        }
        return this.state;
      }
      const receipt = validateMinedReceipt(value, previous.hash);
      if (await this.dependencies.readBlockHash(String(receipt.blockNumber)) !== receipt.blockHash) throw new Error('RECEIPT_REORG');
      this.dependencies.validateReceipt?.(receipt);
      const fee = BigInt(String(receipt.gasUsed)) * BigInt(String(receipt.effectiveGasPrice));
      if (fee > BigInt(previous.reservationWei)) throw new Error('FEE_EXCEEDS_RESERVATION');
      const mined: BroadcastState = Object.freeze({ status: receipt.status === '0x1' ? 'confirmed' : 'reverted',
        hash: previous.hash, reservationWei: previous.reservationWei, blockHash: String(receipt.blockHash),
        blockNumber: String(receipt.blockNumber), feeWei: fee.toString() });
      if (previous.status !== 'unknown' && JSON.stringify(previous) !== JSON.stringify(mined)) throw new Error('RECEIPT_CHANGED');
      await this.dependencies.validateEffect?.(mined);
      this.state = mined;
      await this.dependencies.persist(this.state);
      return this.state;
    } catch (error) {
      this.state = Object.freeze({ status: 'unknown', hash: previous.hash, reservationWei: previous.reservationWei });
      await this.dependencies.persist(this.state);
      throw error;
    } finally { this.busy = false; }
  }
}
