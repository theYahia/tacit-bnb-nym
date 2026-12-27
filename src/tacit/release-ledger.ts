import { SingleBroadcast } from './broadcast.ts';
import type { BroadcastState } from './broadcast.ts';
import { validateMinedReceipt } from '../bnb/safety.ts';
import { parseBroadcastState, requireSupportedStorage, SessionStorageAuthority } from './journal.ts';
import type { PublicJournalStorage, PublicStorageGuard } from './journal.ts';

export type ReleaseKind = 'deployment' | 'funding' | 'positive' | 'negative';
export interface ReleaseScope { readonly chainId: string; readonly pool: string; readonly release: string }
export interface ReleaseCaps {
  readonly maxGas: bigint; readonly maxGasPrice: bigint; readonly maxValue: bigint; readonly maxFee: bigint;
  readonly totalFee: bigint; readonly totalValue: bigint; readonly maxTransactions: number;
}
export type TransactionPricing =
  | { readonly type: 'legacy'; readonly gasPrice: string }
  | { readonly type: 'eip1559'; readonly maxFeePerGas: string; readonly maxPriorityFeePerGas: string };
export interface PublicTransaction {
  readonly chainId: string; readonly sender: string; readonly to: string | null; readonly nonce: string;
  readonly value: string; readonly gasLimit: string; readonly pricing: TransactionPricing;
}
export interface ReleaseEntry {
  readonly operation: string; readonly kind: ReleaseKind; readonly transaction: PublicTransaction;
  readonly state: Exclude<BroadcastState, { readonly status: 'idle' }>;
}
export interface ReleaseTotals {
  readonly spentFeeWei: bigint; readonly reservedFeeWei: bigint; readonly sentValueWei: bigint; readonly reservedValueWei: bigint;
}
export interface BalanceObservation { readonly address: string; readonly beforeWei: bigint; readonly afterWei: bigint }
export interface PublicOperationResult {
  readonly entry: ReleaseEntry;
  readonly depositedWei: string;
  readonly withdrawnWei: string;
}
export interface PublicReplayResult {
  readonly operations: readonly PublicOperationResult[];
  readonly totals: Readonly<Record<keyof ReleaseTotals, string>>;
  readonly poolAccounting: { readonly depositedWei: string; readonly withdrawnWei: string; readonly netWei: string };
  readonly conservation: true;
}
const ADDRESS = /^0x[0-9a-f]{40}$/;
const ID = /^[a-z0-9-]{1,64}$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('INVALID_RELEASE_RECORD');
  const fields = Object.fromEntries(Object.entries(value));
  if (Object.keys(fields).sort().join(',') !== [...keys].sort().join(',')) throw new Error('INVALID_RELEASE_RECORD');
  return fields;
}
function decimal(value: unknown): string {
  if (typeof value !== 'string' || !DECIMAL.test(value)) throw new Error('INVALID_RELEASE_QUANTITY');
  return value;
}
function address(value: unknown): string {
  if (typeof value !== 'string' || !ADDRESS.test(value)) throw new Error('INVALID_RELEASE_ADDRESS');
  return value;
}
export function parsePublicTransaction(value: unknown): PublicTransaction {
  const fields = object(value, ['chainId', 'sender', 'to', 'nonce', 'value', 'gasLimit', 'pricing']);
  if (typeof fields.pricing !== 'object' || fields.pricing === null) throw new Error('INVALID_RELEASE_PRICING');
  const tag: unknown = Reflect.get(fields.pricing, 'type');
  let pricing: TransactionPricing;
  if (tag === 'legacy') {
    const fee = object(fields.pricing, ['type', 'gasPrice']);
    pricing = Object.freeze({ type: tag, gasPrice: decimal(fee.gasPrice) });
  } else if (tag === 'eip1559') {
    const fee = object(fields.pricing, ['type', 'maxFeePerGas', 'maxPriorityFeePerGas']);
    pricing = Object.freeze({ type: tag, maxFeePerGas: decimal(fee.maxFeePerGas), maxPriorityFeePerGas: decimal(fee.maxPriorityFeePerGas) });
    if (BigInt(pricing.maxPriorityFeePerGas) > BigInt(pricing.maxFeePerGas)) throw new Error('INVALID_RELEASE_PRICING');
  } else throw new Error('INVALID_RELEASE_PRICING');
  const tx = Object.freeze({ chainId: decimal(fields.chainId), sender: address(fields.sender),
    to: fields.to === null ? null : address(fields.to), nonce: decimal(fields.nonce), value: decimal(fields.value), gasLimit: decimal(fields.gasLimit), pricing });
  if (tx.chainId === '0' || tx.gasLimit === '0') throw new Error('INVALID_RELEASE_QUANTITY');
  return tx;
}
export function transactionReservation(transaction: PublicTransaction, caps: ReleaseCaps): bigint {
  const tx = parsePublicTransaction(transaction);
  const price = BigInt(tx.pricing.type === 'legacy' ? tx.pricing.gasPrice : tx.pricing.maxFeePerGas);
  const gas = BigInt(tx.gasLimit);
  const fee = gas * price;
  if (price <= 0n || gas > caps.maxGas || price > caps.maxGasPrice || BigInt(tx.value) > caps.maxValue || fee > caps.maxFee) throw new Error('TRANSACTION_CAP_EXCEEDED');
  return fee;
}

export class PublicReleaseLedger {
  readonly key: string;
  private readonly storage: PublicJournalStorage;
  private readonly guard: PublicStorageGuard;
  private readonly scope: ReleaseScope;
  private readonly caps: ReleaseCaps;
  private previous: string | null;
  private entries: readonly ReleaseEntry[] = Object.freeze([]);

  constructor(storage: PublicJournalStorage, scope: ReleaseScope, caps: ReleaseCaps, guard: PublicStorageGuard) {
    if (!guard) throw new Error('UNSUPPORTED_STORAGE_THREAT_MODEL');
    if (!/^[1-9][0-9]*$/.test(scope.chainId) || !ADDRESS.test(scope.pool) || !ID.test(scope.release)) throw new Error('INVALID_RELEASE_SCOPE');
    if ([caps.maxGas, caps.maxGasPrice, caps.maxFee, caps.totalFee].some((cap) => cap <= 0n) || caps.maxValue < 0n || caps.totalValue < 0n ||
        !Number.isSafeInteger(caps.maxTransactions) || caps.maxTransactions <= 0) throw new Error('INVALID_RELEASE_CAPS');
    this.storage = storage; this.guard = guard;
    this.scope = Object.freeze({ chainId: scope.chainId, pool: scope.pool, release: scope.release });
    this.caps = Object.freeze({ maxGas: caps.maxGas, maxGasPrice: caps.maxGasPrice, maxValue: caps.maxValue, maxFee: caps.maxFee,
      totalFee: caps.totalFee, totalValue: caps.totalValue, maxTransactions: caps.maxTransactions });
    this.key = `tacit-release-v1:${scope.chainId}:${scope.pool}:${scope.release}`;
    requireSupportedStorage(storage, guard, this.key);
    this.previous = storage.getItem(this.key);
    if (this.previous !== null) {
      const record = object(JSON.parse(this.previous), ['version', 'scope', 'caps', 'entries']);
      if (record.version !== 1 || JSON.stringify(record.scope) !== JSON.stringify(this.scope) || JSON.stringify(record.caps) !== JSON.stringify(this.encodedCaps()) || !Array.isArray(record.entries)) throw new Error('INVALID_RELEASE_RECORD');
      this.entries = Object.freeze(record.entries.map((value: unknown): ReleaseEntry => {
        const fields = object(value, ['operation', 'kind', 'transaction', 'state']);
        if (typeof fields.operation !== 'string' || !ID.test(fields.operation) ||
            fields.kind !== 'deployment' && fields.kind !== 'funding' && fields.kind !== 'positive' && fields.kind !== 'negative') throw new Error('INVALID_RELEASE_RECORD');
        const transaction = parsePublicTransaction(fields.transaction);
        if ((fields.kind === 'deployment') !== (transaction.to === null)) throw new Error('RELEASE_KIND_MISMATCH');
        const state = parseBroadcastState(fields.state);
        if (state.status === 'idle' || state.reservationWei !== transactionReservation(transaction, this.caps).toString() || transaction.chainId !== this.scope.chainId) throw new Error('INVALID_RELEASE_RECORD');
        return Object.freeze({ operation: fields.operation, kind: fields.kind, transaction, state });
      }));
      this.validateEntries();
    }
  }
  private encodedCaps(): Record<string, string | number> {
    return { maxGas: this.caps.maxGas.toString(), maxGasPrice: this.caps.maxGasPrice.toString(), maxValue: this.caps.maxValue.toString(),
      maxFee: this.caps.maxFee.toString(), totalFee: this.caps.totalFee.toString(), totalValue: this.caps.totalValue.toString(), maxTransactions: this.caps.maxTransactions };
  }
  private checkStorage(): void {
    requireSupportedStorage(this.storage, this.guard, this.key);
    if (this.storage.getItem(this.key) !== this.previous) throw new Error('RELEASE_CONFLICT');
  }
  snapshot(): readonly ReleaseEntry[] { this.checkStorage(); return this.entries; }
  totals(): ReleaseTotals {
    this.checkStorage();
    let spentFeeWei = 0n; let reservedFeeWei = 0n; let sentValueWei = 0n; let reservedValueWei = 0n;
    for (const entry of this.entries) {
      if (entry.state.status === 'unknown') { reservedFeeWei += BigInt(entry.state.reservationWei); reservedValueWei += BigInt(entry.transaction.value); }
      else { spentFeeWei += BigInt(entry.state.feeWei); if (entry.state.status === 'confirmed') sentValueWei += BigInt(entry.transaction.value); }
    }
    return Object.freeze({ spentFeeWei, reservedFeeWei, sentValueWei, reservedValueWei });
  }
  private validateEntries(): void {
    if (this.entries.length > this.caps.maxTransactions || new Set(this.entries.map((entry) => entry.operation)).size !== this.entries.length ||
        new Set(this.entries.map((entry) => entry.state.hash)).size !== this.entries.length ||
        new Set(this.entries.map((entry) => `${entry.transaction.sender}:${entry.transaction.nonce}`)).size !== this.entries.length) throw new Error('RELEASE_DUPLICATE_OR_LIMIT');
    // Reorgs restore the full reservation, including a reverted transaction's value.
    const fees = this.entries.reduce((sum, entry) => sum + BigInt(entry.state.reservationWei), 0n);
    const values = this.entries.reduce((sum, entry) => sum + BigInt(entry.transaction.value), 0n);
    if (fees > this.caps.totalFee || values > this.caps.totalValue) throw new Error('RELEASE_CAP_EXCEEDED');
  }
  assertCanPrepare(transaction: PublicTransaction): void {
    this.checkStorage();
    const tx = parsePublicTransaction(transaction);
    const fee = transactionReservation(tx, this.caps);
    if (tx.chainId !== this.scope.chainId) throw new Error('RELEASE_CHAIN_MISMATCH');
    if (this.entries.some((entry) => entry.state.status === 'unknown' || entry.state.status === 'reverted' && entry.kind !== 'negative' || entry.state.status === 'confirmed' && entry.kind === 'negative')) throw new Error('RELEASE_UNRECONCILED_OR_FAILED');
    if (this.entries.length >= this.caps.maxTransactions || this.entries.some((entry) => entry.transaction.sender === tx.sender && entry.transaction.nonce === tx.nonce)) throw new Error('RELEASE_DUPLICATE_OR_LIMIT');
    if (this.entries.reduce((sum, entry) => sum + BigInt(entry.state.reservationWei), fee) > this.caps.totalFee ||
        this.entries.reduce((sum, entry) => sum + BigInt(entry.transaction.value), BigInt(tx.value)) > this.caps.totalValue) throw new Error('RELEASE_CAP_EXCEEDED');
  }
  reserve(operation: string, kind: ReleaseKind, transaction: PublicTransaction, hash: string): ReleaseEntry {
    const tx = parsePublicTransaction(transaction);
    this.assertCanPrepare(tx);
    if (!ID.test(operation) || !['deployment', 'funding', 'positive', 'negative'].includes(kind) || this.entries.some((entry) => entry.operation === operation || entry.state.hash === hash)) throw new Error('INVALID_RELEASE_OPERATION');
    if ((kind === 'deployment') !== (tx.to === null)) throw new Error('RELEASE_KIND_MISMATCH');
    const state = parseBroadcastState({ status: 'unknown', hash, reservationWei: transactionReservation(tx, this.caps).toString() });
    if (state.status === 'idle') throw new Error('INVALID_RELEASE_RECORD');
    const entry: ReleaseEntry = Object.freeze({ operation, kind, transaction: tx, state });
    this.commit(Object.freeze([...this.entries, entry]));
    return entry;
  }
  validateReceipt(operation: string, value: unknown): void {
    this.checkStorage();
    const entry = this.entries.find((candidate) => candidate.operation === operation);
    if (!entry) throw new Error('INVALID_RELEASE_OPERATION');
    const receipt = validateMinedReceipt(value, entry.state.hash);
    const price = BigInt(entry.transaction.pricing.type === 'legacy' ? entry.transaction.pricing.gasPrice : entry.transaction.pricing.maxFeePerGas);
    if (receipt.from !== entry.transaction.sender || receipt.to !== entry.transaction.to ||
        BigInt(String(receipt.gasUsed)) > BigInt(entry.transaction.gasLimit) || BigInt(String(receipt.effectiveGasPrice)) > price) throw new Error('RELEASE_RECEIPT_MISMATCH');
  }
  async persist(operation: string, value: BroadcastState): Promise<void> {
    this.checkStorage();
    const state = parseBroadcastState(value);
    const previous = this.entries.find((entry) => entry.operation === operation);
    if (!previous || state.status === 'idle' || state.hash !== previous.state.hash || state.reservationWei !== previous.state.reservationWei ||
        previous.state.status !== 'unknown' && state.status !== 'unknown' && JSON.stringify(previous.state) !== JSON.stringify(state)) throw new Error('RELEASE_TRANSITION_BLOCKED');
    this.commit(Object.freeze(this.entries.map((entry) => entry === previous ? Object.freeze({ ...entry, state }) : entry)));
  }
  private commit(entries: readonly ReleaseEntry[]): void {
    this.checkStorage();
    const encoded = JSON.stringify({ version: 1, scope: this.scope, caps: this.encodedCaps(), entries });
    // A crash between record and independent anchor is quarantined, never treated as idle.
    this.storage.setItem(this.key, encoded);
    if (this.storage.getItem(this.key) !== encoded) throw new Error('RELEASE_WRITE_UNCONFIRMED');
    this.guard.writeAnchor(this.key, encoded);
    requireSupportedStorage(this.storage, this.guard, this.key);
    this.previous = encoded; this.entries = entries;
  }
  async reconcilePublicOperation(value: unknown): Promise<PublicOperationResult> {
    this.checkStorage();
    const fields = object(value, ['operation', 'kind', 'hash', 'transaction', 'receipt', 'canonicalBlockHash', 'effect', 'balances']);
    if (typeof fields.operation !== 'string' || !ID.test(fields.operation) ||
        fields.kind !== 'deployment' && fields.kind !== 'funding' && fields.kind !== 'positive' && fields.kind !== 'negative') throw new Error('INVALID_RELEASE_OPERATION');
    const operation = fields.operation;
    const transaction = parsePublicTransaction(fields.transaction);
    const receiptFields = object(fields.receipt, ['transactionHash', 'status', 'blockHash', 'blockNumber', 'gasUsed', 'effectiveGasPrice', 'from', 'to', 'logs']);
    if (!Array.isArray(receiptFields.logs) || receiptFields.logs.length !== 0) throw new Error('INVALID_PUBLIC_RECEIPT');
    const receipt = validateMinedReceipt(receiptFields, String(fields.hash));
    const effectTag = typeof fields.effect === 'object' && fields.effect !== null ? Reflect.get(fields.effect, 'type') : undefined;
    let withdrawnWei = 0n;
    const deltas: Record<string, bigint> = {};
    if (effectTag === 'withdrawal') {
      const effect = object(fields.effect, ['type', 'recipient', 'amountWei']);
      const recipient = address(effect.recipient);
      withdrawnWei = BigInt(decimal(effect.amountWei));
      if (withdrawnWei <= 0n || transaction.to !== this.scope.pool || transaction.value !== '0' || fields.kind !== 'positive' || recipient === this.scope.pool) throw new Error('INVALID_PUBLIC_WITHDRAWAL');
      deltas[this.scope.pool] = -withdrawnWei; deltas[recipient] = withdrawnWei;
    } else if (effectTag === 'none') object(fields.effect, ['type']);
    else throw new Error('INVALID_PUBLIC_EFFECT');
    if (!Array.isArray(fields.balances) || fields.balances.length === 0) throw new Error('RELEASE_BALANCE_COVERAGE_INCOMPLETE');
    const balances = Array.from(fields.balances, (balance: unknown): BalanceObservation => {
      const observation = object(balance, ['address', 'beforeWei', 'afterWei']);
      return { address: address(observation.address), beforeWei: BigInt(decimal(observation.beforeWei)), afterWei: BigInt(decimal(observation.afterWei)) };
    });
    let entry = this.entries.find((candidate) => candidate.operation === operation);
    if (!entry) entry = this.reserve(operation, fields.kind, transaction, String(fields.hash));
    if (entry.kind !== fields.kind || entry.state.hash !== fields.hash || JSON.stringify(entry.transaction) !== JSON.stringify(transaction)) throw new Error('RELEASE_PUBLIC_INPUT_MISMATCH');
    const reserved = entry;
    const controller = new SingleBroadcast({ hashSigned: (): string => { throw new Error('REPLAY_SEND_FORBIDDEN'); },
      sendRaw: async (): Promise<never> => { throw new Error('REPLAY_SEND_FORBIDDEN'); },
      persist: async (state): Promise<void> => await this.persist(operation, state),
      readReceipt: async (): Promise<unknown> => receipt,
      readBlockHash: async (): Promise<unknown> => fields.canonicalBlockHash,
      validateReceipt: (mined): void => {
        this.validateReceipt(operation, mined);
        if ((mined.status === '0x0') !== (fields.kind === 'negative')) throw new Error('RELEASE_UNEXPECTED_STATUS');
        const state = parseBroadcastState({ status: mined.status === '0x1' ? 'confirmed' : 'reverted', hash: reserved.state.hash,
          reservationWei: reserved.state.reservationWei, blockHash: mined.blockHash, blockNumber: mined.blockNumber,
          feeWei: (BigInt(String(mined.gasUsed)) * BigInt(String(mined.effectiveGasPrice))).toString() });
        if (state.status === 'idle') throw new Error('INVALID_RELEASE_RECORD');
        this.assertEntryConservation(balances, deltas, [Object.freeze({ ...reserved, state })]);
      } }, entry.state);
    await controller.reconcile();
    const reconciled = this.entries.find((candidate) => candidate.operation === operation);
    if (!reconciled) throw new Error('INVALID_RELEASE_OPERATION');
    return Object.freeze({ entry: reconciled, depositedWei: transaction.to === this.scope.pool && receipt.status === '0x1' ? transaction.value : '0', withdrawnWei: withdrawnWei.toString() });
  }
  assertConservation(observations: readonly BalanceObservation[], additionalDeltas: Readonly<Record<string, bigint>> = {}): void {
    this.checkStorage();
    this.assertEntryConservation(observations, additionalDeltas, this.entries);
  }
  private assertEntryConservation(observations: readonly BalanceObservation[], additionalDeltas: Readonly<Record<string, bigint>>, entries: readonly ReleaseEntry[]): void {
    if (entries.some((entry) => entry.state.status === 'unknown')) throw new Error('RELEASE_BALANCE_UNKNOWN');
    const deltas = new Map<string, bigint>();
    for (const [account, delta] of Object.entries(additionalDeltas)) { address(account); deltas.set(account, delta); }
    if ([...deltas.values()].reduce((sum, delta) => sum + delta, 0n) !== 0n) throw new Error('RELEASE_VALUE_NOT_CONSERVED');
    for (const entry of entries) {
      const state = entry.state;
      if (state.status === 'unknown') throw new Error('RELEASE_BALANCE_UNKNOWN');
      const value = state.status === 'confirmed' ? BigInt(entry.transaction.value) : 0n;
      deltas.set(entry.transaction.sender, (deltas.get(entry.transaction.sender) ?? 0n) - BigInt(state.feeWei) - value);
      if (value > 0n) {
        if (entry.transaction.to === null) throw new Error('DEPLOYMENT_VALUE_RECIPIENT_REQUIRED');
        deltas.set(entry.transaction.to, (deltas.get(entry.transaction.to) ?? 0n) + value);
      }
    }
    const seen = new Set<string>();
    for (const observation of observations) {
      if (!observation || typeof observation.beforeWei !== 'bigint' || typeof observation.afterWei !== 'bigint') throw new Error('RELEASE_BALANCE_MISMATCH');
      address(observation.address);
      if (seen.has(observation.address) || observation.beforeWei < 0n || observation.afterWei < 0n ||
          observation.afterWei - observation.beforeWei !== (deltas.get(observation.address) ?? 0n)) throw new Error('RELEASE_BALANCE_MISMATCH');
      seen.add(observation.address);
    }
    if ([...deltas.keys()].some((account) => !seen.has(account))) throw new Error('RELEASE_BALANCE_COVERAGE_INCOMPLETE');
  }
}

// Offline public evidence only. A new session here never authorizes production signing.
export async function replayPublicRelease(value: unknown): Promise<PublicReplayResult> {
  const input = object(value, ['schema', 'scope', 'caps', 'operations']);
  if (input.schema !== 1 || !Array.isArray(input.operations) || input.operations.length === 0) throw new Error('INVALID_PUBLIC_REPLAY');
  const scope = object(input.scope, ['chainId', 'pool', 'release']);
  if (typeof scope.release !== 'string') throw new Error('INVALID_RELEASE_SCOPE');
  const caps = object(input.caps, ['maxGas', 'maxGasPrice', 'maxValue', 'maxFee', 'totalFee', 'totalValue', 'maxTransactions']);
  if (typeof caps.maxTransactions !== 'number') throw new Error('INVALID_RELEASE_CAPS');
  const authority = new SessionStorageAuthority(); const lease = authority.acquire(); const records = new Map<string, string>();
  const ledger = new PublicReleaseLedger({ getItem: (key): string | null => records.get(key) ?? null, setItem: (key, encoded): void => { records.set(key, encoded); } },
    { chainId: decimal(scope.chainId), pool: address(scope.pool), release: scope.release },
    { maxGas: BigInt(decimal(caps.maxGas)), maxGasPrice: BigInt(decimal(caps.maxGasPrice)), maxValue: BigInt(decimal(caps.maxValue)), maxFee: BigInt(decimal(caps.maxFee)),
      totalFee: BigInt(decimal(caps.totalFee)), totalValue: BigInt(decimal(caps.totalValue)), maxTransactions: caps.maxTransactions }, lease.guard);
  const operations: PublicOperationResult[] = [];
  const seen = new Set<string>();
  const lastBalances = new Map<string, string>();
  try {
    for (const operation of input.operations) {
      const fields = object(operation, ['operation', 'kind', 'hash', 'transaction', 'receipt', 'canonicalBlockHash', 'effect', 'balances']);
      if (typeof fields.operation !== 'string' || seen.has(fields.operation)) throw new Error('RELEASE_DUPLICATE_OR_LIMIT');
      seen.add(fields.operation);
      if (!Array.isArray(fields.balances)) throw new Error('RELEASE_BALANCE_COVERAGE_INCOMPLETE');
      const balances = Array.from(fields.balances, (observation: unknown) => {
        const balance = object(observation, ['address', 'beforeWei', 'afterWei']);
        return Object.freeze({ address: address(balance.address), beforeWei: decimal(balance.beforeWei), afterWei: decimal(balance.afterWei) });
      });
      for (const balance of balances) {
        if (lastBalances.has(balance.address) && lastBalances.get(balance.address) !== balance.beforeWei) throw new Error('RELEASE_BALANCE_GAP');
      }
      operations.push(await ledger.reconcilePublicOperation({ ...fields, balances }));
      for (const balance of balances) lastBalances.set(balance.address, balance.afterWei);
    }
    const totals = ledger.totals();
    const depositedWei = operations.reduce((sum, operation) => sum + BigInt(operation.depositedWei), 0n);
    const withdrawnWei = operations.reduce((sum, operation) => sum + BigInt(operation.withdrawnWei), 0n);
    return Object.freeze({ operations: Object.freeze(operations), conservation: true,
      totals: Object.freeze({ spentFeeWei: totals.spentFeeWei.toString(), reservedFeeWei: totals.reservedFeeWei.toString(), sentValueWei: totals.sentValueWei.toString(), reservedValueWei: totals.reservedValueWei.toString() }),
      poolAccounting: Object.freeze({ depositedWei: depositedWei.toString(), withdrawnWei: withdrawnWei.toString(), netWei: (depositedWei - withdrawnWei).toString() }) });
  } finally { authority.close(); }
}
