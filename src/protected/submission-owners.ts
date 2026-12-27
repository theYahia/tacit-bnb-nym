import type { BroadcastState } from '../tacit/broadcast.ts';
import type { PayoutOperation } from './payout-runtime.ts';

// A historical universal local signer broadcast every operation kind. The accepted
// architecture assigns exactly one submission owner per kind: the user's Rabby
// extension owns public deposits, and a separate noncustodial testnet relayer owns
// private sends and withdrawals. The browser prepares intent and proof, but never
// broadcasts either kind; these are type contracts and pure invariants, not live
// signing or transport implementations.

export type RelayedSpendStatus =
  | 'accepted' | 'queued' | 'simulated' | 'signed' | 'submission-unknown'
  | 'pending' | 'mined' | 'confirmed' | 'rejected' | 'failed';

export const RELAYED_SPEND_STATUSES: readonly RelayedSpendStatus[] = Object.freeze([
  'accepted', 'queued', 'simulated', 'signed', 'submission-unknown',
  'pending', 'mined', 'confirmed', 'rejected', 'failed',
]);

const RELAYED_SPEND_NEXT: Readonly<Record<RelayedSpendStatus, readonly RelayedSpendStatus[]>> = {
  accepted: Object.freeze(['queued', 'rejected']),
  queued: Object.freeze(['simulated', 'rejected', 'failed']),
  simulated: Object.freeze(['signed', 'rejected', 'failed']),
  signed: Object.freeze(['submission-unknown']),
  'submission-unknown': Object.freeze(['pending', 'mined', 'failed']),
  pending: Object.freeze(['mined', 'failed']),
  mined: Object.freeze(['confirmed', 'failed']),
  confirmed: Object.freeze([]),
  rejected: Object.freeze([]),
  failed: Object.freeze([]),
};

// ---------------- public deposit (Rabby extension owns broadcast) ----------------

export interface PublicDepositIntent {
  readonly version: 1;
  readonly chainId: '97';
  readonly pool: string;
  readonly amountWei: string;
  readonly depositor: string;
  readonly expectedNonce: string;
  readonly recordedAtBlock: string;
}

export type PublicDepositState =
  | { readonly status: 'idle' }
  | { readonly status: 'awaiting-signature'; readonly intent: PublicDepositIntent }
  | { readonly status: 'submitted'; readonly hash: string | null }
  | { readonly status: 'mined'; readonly hash: string; readonly blockHash: string;
      readonly blockNumber: string; readonly success: boolean }
  | { readonly status: 'refused' | 'wrong-network' | 'wrong-account' };

export interface PublicDepositAdapter {
  readonly chainId: '97';
  readonly pool: string;
  captureIntent(amountWei: bigint): Promise<PublicDepositIntent>;
  submit(intent: PublicDepositIntent): Promise<PublicDepositState>;
  reconcile(hash: string): Promise<PublicDepositState>;
}

// ---------------- relayed spend (noncustodial relayer owns broadcast) ----------------

export interface RelayedSpendPayload {
  readonly version: 1;
  readonly kind: PayoutOperation;
  readonly chainId: '97';
  readonly pool: string;
  readonly recipient: string;
  readonly amountWei: string;
  readonly feeWei: string;
  readonly extDataHash: string;
  readonly publicSignals: readonly string[];
  readonly calldata: string;
  readonly expiration: string;
}

export interface RelayedSpendState {
  readonly operation: string;
  readonly status: RelayedSpendStatus;
  readonly digest: string;
  readonly hash: string | null;
}

export interface RelayedSpendCapabilities {
  readonly version: 1;
  readonly chainId: '97';
  readonly pool: string;
  readonly allowedKinds: readonly PayoutOperation[];
}

export interface RelayedSpendAdapter {
  health(): Promise<RelayedSpendCapabilities>;
  submit(payload: RelayedSpendPayload): Promise<RelayedSpendState>;
  status(operation: string): Promise<RelayedSpendState>;
}

// ---------------- relayed operation recovery record (version 3) ----------------

export type RelayedSpendStage =
  | { readonly type: 'prepared'; readonly digest: string }
  | { readonly type: 'submitted'; readonly digest: string; readonly hash: string | null }
  | { readonly type: 'mined'; readonly digest: string; readonly hash: string;
      readonly state: Extract<BroadcastState, { readonly status: 'confirmed' | 'reverted' }> };

// New record version is additive and does not reinterpret the shipped v1/v2
// PPD-UR/1 recovery records, which describe the legacy local signer.
export interface RelayedOperationRecord {
  readonly version: 3;
  readonly protocolVersion: string;
  readonly chainId: '97';
  readonly pool: string;
  readonly operation: string;
  readonly kind: PayoutOperation;
  readonly applicationReleaseHash: string;
  readonly payload: RelayedSpendPayload;
  readonly stage: RelayedSpendStage;
}

// ---------------- pure invariants ----------------

export function relayedSpendCanTransition(from: RelayedSpendStatus, to: RelayedSpendStatus): boolean {
  return RELAYED_SPEND_NEXT[from].includes(to);
}

export function relayedSpendTerminal(status: RelayedSpendStatus): boolean {
  return RELAYED_SPEND_NEXT[status].length === 0;
}

// Canonical, stable serialization of the proof-bound fields only. The relayer keys
// its idempotency digest on this string: same payload returns existing state,
// different payload is refused. No secrets or raw signed bytes are part of it.
export function serializeRelayedSpendBinding(payload: RelayedSpendPayload): string {
  const parsed = parseRelayedSpendPayload(payload);
  return JSON.stringify({
    version: parsed.version, kind: parsed.kind, chainId: parsed.chainId, pool: parsed.pool,
    recipient: parsed.recipient, amountWei: parsed.amountWei, feeWei: parsed.feeWei,
    extDataHash: parsed.extDataHash, publicSignals: parsed.publicSignals, calldata: parsed.calldata,
    expiration: parsed.expiration,
  });
}

const QUANTITY = /^(?:0|[1-9][0-9]*)$/;
const FIELD_MODULUS = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const UINT256 = 1n << 256n;

function fail(): never { throw new Error('INVALID_RELAYED_SPEND_PAYLOAD'); }
function hex(value: unknown, min: number, max: number): string {
  if (typeof value !== 'string' || !/^0x(?:[0-9a-f]{2})*$/.test(value) || value.length < min * 2 + 2 ||
      value.length > max * 2 + 2) fail();
  return value;
}
function decimal(value: unknown, limit: bigint): string {
  if (typeof value !== 'string' || value.length > 78 || !QUANTITY.test(value) || BigInt(value) >= limit) fail();
  return value;
}
function rawFields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail();
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || own.some((key) => typeof key !== 'string' || !keys.includes(key))) fail();
  const fields: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) fail();
    fields[key] = descriptor.value;
  }
  return fields;
}
function signals(value: unknown): readonly string[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length !== 11 ||
      Reflect.ownKeys(value).length !== value.length + 1) fail();
  const items: string[] = [];
  for (let index = 0; index < 11; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) fail();
    items.push(decimal(descriptor.value, FIELD_MODULUS));
  }
  return Object.freeze(items);
}

export function parseRelayedSpendPayload(value: unknown): RelayedSpendPayload {
  const record = rawFields(value, ['version', 'kind', 'chainId', 'pool', 'recipient', 'amountWei', 'feeWei',
    'extDataHash', 'publicSignals', 'calldata', 'expiration']);
  if (record.version !== 1 || record.chainId !== '97') fail();
  if (record.kind !== 'payment' && record.kind !== 'exit') fail();
  const kind: PayoutOperation = record.kind;
  const pool = hex(record.pool, 20, 20);
  const recipient = kind === 'payment'
    ? (typeof record.recipient === 'string' && record.recipient.startsWith('bp1') ? record.recipient : fail())
    : hex(record.recipient, 20, 20);
  const amountWei = decimal(record.amountWei, 1n << 120n);
  if (amountWei === '0') fail();
  const feeWei = decimal(record.feeWei, 1n << 120n);
  const extDataHash = hex(record.extDataHash, 32, 32);
  const publicSignals = signals(record.publicSignals);
  const calldata = hex(record.calldata, 5, 32770);
  if (!calldata.startsWith('0xabca2b04')) fail();
  const expiration = decimal(record.expiration, UINT256);
  return Object.freeze({ version: 1, kind, chainId: '97', pool, recipient, amountWei, feeWei,
    extDataHash, publicSignals, calldata, expiration });
}
