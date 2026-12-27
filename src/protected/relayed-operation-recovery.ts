import { parseBroadcastState } from '../tacit/journal.ts';
import type { BroadcastState } from '../tacit/broadcast.ts';
import { parseRelayedSpendPayload, serializeRelayedSpendBinding } from './submission-owners.ts';
import type { RelayedOperationRecord, RelayedSpendPayload, RelayedSpendStage } from './submission-owners.ts';
import type { PayoutOperation } from './payout-runtime.ts';
import { sha256 } from '../../vendor/tacit/dapp/vendor/tacit-deps.min.js';

// Strict, self-contained recovery format for the accepted noncustodial relayer
// submission owner. It is deliberately separate from `src/tacit/user-recovery.ts`,
// which retains the shipped PPD-UR/1 v1/v2 records for the legacy local signer.
// A version-3 record only ever describes a relayed spend; it must never acquire
// private identity keys, notes, witness data, or raw signed bytes. The record does
// not re-sign or resubmit: a lost or unknown response reconciles the same
// operation and payload digest only.

const encoder = new TextEncoder();
const AAD = encoder.encode('PPD-R/3:PBKDF2-SHA256:210000:AES-256-GCM');
const ITERATIONS = 210000;
const MAX_RECORD_BYTES = 1024 * 1024;
const OP = /^[a-z0-9-]{1,64}$/;
const HEX64 = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const PROTOCOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const ZERO_HASH = '0x0000000000000000000000000000000000000000000000000000000000000000';

function invalid(): never { throw new Error('INVALID_RELAYED_OPERATION_RECORD'); }

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) invalid();
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || own.some((key) => typeof key !== 'string' || !keys.includes(key))) invalid();
  const fields: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) invalid();
    fields[key] = descriptor.value;
  }
  return fields;
}

function quantity(value: unknown, limit: bigint): string {
  if (typeof value !== 'string' || value.length > 78 || !/^(?:0|[1-9][0-9]*)$/.test(value) || BigInt(value) >= limit) invalid();
  return value;
}

function address(value: unknown): string {
  if (typeof value !== 'string' || !ADDRESS.test(value) || value === ZERO_ADDRESS) invalid();
  return value;
}

function hash(value: unknown): string {
  if (typeof value !== 'string' || !HEX64.test(value) || value === ZERO_HASH) invalid();
  return value;
}

function digest(value: unknown): string {
  if (typeof value !== 'string' || !DIGEST.test(value)) invalid();
  return value;
}

function sha256Hex(bytes: Uint8Array): string {
  return Array.from(sha256(bytes), (byte): string => byte.toString(16).padStart(2, '0')).join('');
}

// The relayer's idempotency key on the proof-bound fields, rendered as a plain
// 64-hex digest. Two records with the same operation id must carry the same
// digest; a differing digest is a different intent and must be refused, never
// silently reproved or resubmitted.
export function relayedOperationPayloadDigest(payload: RelayedSpendPayload): string {
  const binding = serializeRelayedSpendBinding(payload);
  return sha256Hex(encoder.encode(binding));
}

type MinedBroadcastState = Extract<BroadcastState, { readonly status: 'confirmed' | 'reverted' }>;

function parseStage(value: unknown, payload: RelayedSpendPayload): RelayedSpendStage {
  const expected = relayedOperationPayloadDigest(payload);
  const tag = typeof value === 'object' && value !== null ? Object.getOwnPropertyDescriptor(value, 'type')?.value : undefined;
  if (tag === 'prepared') {
    const fields = object(value, ['type', 'digest']);
    if (digest(fields.digest) !== expected) invalid();
    return Object.freeze({ type: 'prepared', digest: expected });
  }
  if (tag === 'submitted') {
    const fields = object(value, ['type', 'digest', 'hash']);
    if (digest(fields.digest) !== expected) invalid();
    const txHash = fields.hash === null ? null : hash(fields.hash);
    return Object.freeze({ type: 'submitted', digest: expected, hash: txHash });
  }
  if (tag === 'mined') {
    const fields = object(value, ['type', 'digest', 'hash', 'state']);
    if (digest(fields.digest) !== expected) invalid();
    const txHash = hash(fields.hash);
    const state = parseBroadcastState(fields.state);
    if (state.status !== 'confirmed' && state.status !== 'reverted') invalid();
    if (state.hash !== txHash) invalid();
    return Object.freeze({ type: 'mined', digest: expected, hash: txHash, state: state as MinedBroadcastState });
  }
  invalid();
}

export function parseRelayedOperationRecord(value: unknown): RelayedOperationRecord {
  if (typeof value === 'string') {
    if (value.length > MAX_RECORD_BYTES || encoder.encode(value).length > MAX_RECORD_BYTES) invalid();
    value = JSON.parse(value);
  }
  const fields = object(value, ['version', 'protocolVersion', 'chainId', 'pool', 'operation', 'kind',
    'applicationReleaseHash', 'payload', 'stage']);
  if (fields.version !== 3 || fields.chainId !== '97' || fields.kind !== 'payment' && fields.kind !== 'exit') invalid();
  const kind: PayoutOperation = fields.kind;
  if (typeof fields.protocolVersion !== 'string' || !PROTOCOL.test(fields.protocolVersion)) invalid();
  if (typeof fields.operation !== 'string' || !OP.test(fields.operation)) invalid();
  const pool = address(fields.pool);
  const applicationReleaseHash = hash(fields.applicationReleaseHash);
  const payload = parseRelayedSpendPayload(fields.payload);
  if (payload.kind !== kind || payload.chainId !== '97' || payload.pool !== pool) invalid();
  const stage = parseStage(fields.stage, payload);
  const record = Object.freeze({ version: 3 as const, protocolVersion: fields.protocolVersion, chainId: '97' as const,
    pool, operation: fields.operation, kind, applicationReleaseHash, payload, stage });
  if (encoder.encode(JSON.stringify(record)).length > MAX_RECORD_BYTES) invalid();
  return record;
}

// Canonical, stable serialization used for exact readback. It parses first, so a
// mutated or foreign object can never serialize into an accepted record.
export function serializeRelayedOperationRecord(record: RelayedOperationRecord): string {
  return JSON.stringify(parseRelayedOperationRecord(record));
}

export function relayedRecordFingerprint(record: RelayedOperationRecord): string {
  return sha256Hex(encoder.encode(serializeRelayedOperationRecord(record)));
}

export interface RelayedReconciliationKey {
  readonly operation: string;
  readonly digest: string;
}

// A lost or unknown submission reconciles the same operation and payload digest
// only. Any mismatch is refused outright; there is never an automatic re-sign,
// replacement, or duplicate payment.
export function assertRelayedReconciliation(record: RelayedOperationRecord, expected: RelayedReconciliationKey): void {
  const parsed = parseRelayedOperationRecord(record);
  if (!OP.test(expected.operation) || expected.operation !== parsed.operation || digest(expected.digest) !== parsed.stage.digest) {
    throw new Error('RELAYED_RECONCILIATION_IDENTITY_MISMATCH');
  }
}

// ---------------- encryption / decryption (version-3 envelope) ----------------

type RecoveryBytes = ReturnType<typeof encoder.encode>;

function passphraseBytes(passphrase: string): RecoveryBytes {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 1024) throw new Error('INVALID_RELAYED_RECOVERY_PASSPHRASE');
  return encoder.encode(passphrase);
}
function hex(bytes: Uint8Array): string { return Array.from(bytes, (byte): string => byte.toString(16).padStart(2, '0')).join(''); }
function unhex(value: unknown, min: number, max: number): RecoveryBytes {
  if (typeof value !== 'string' || value.length < min * 2 || value.length > max * 2 || !/^(?:[0-9a-f]{2})+$/.test(value)) {
    throw new Error('INVALID_RELAYED_RECOVERY_ENVELOPE');
  }
  return Uint8Array.from(value.match(/../g) ?? [], (pair): number => Number.parseInt(pair, 16));
}
async function deriveKey(password: RecoveryBytes, salt: RecoveryBytes): Promise<CryptoKey> {
  try {
    const material = await globalThis.crypto.subtle.importKey('raw', password, 'PBKDF2', false, ['deriveKey']);
    return await globalThis.crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally { password.fill(0); }
}

export async function encryptRelayedOperationRecord(record: RelayedOperationRecord, passphrase: string): Promise<string> {
  const snapshot = parseRelayedOperationRecord(record);
  const password = passphraseBytes(passphrase);
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(snapshot));
  try {
    const derived = await deriveKey(password, salt);
    const ciphertext = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD, tagLength: 128 }, derived, plaintext);
    return JSON.stringify({ v: 3, kdf: 'PBKDF2-SHA256', iterations: ITERATIONS, salt: hex(salt), iv: hex(iv), ciphertext: hex(new Uint8Array(ciphertext)) });
  } finally { plaintext.fill(0); password.fill(0); }
}

export async function decryptRelayedOperationRecord(encoded: string, passphrase: string): Promise<RelayedOperationRecord> {
  if (typeof encoded !== 'string' || encoded.length > 2 * (MAX_RECORD_BYTES + 16) + 512) throw new Error('INVALID_RELAYED_RECOVERY_ENVELOPE');
  const envelope = object(JSON.parse(encoded), ['v', 'kdf', 'iterations', 'salt', 'iv', 'ciphertext']);
  if (envelope.v !== 3 || envelope.kdf !== 'PBKDF2-SHA256' || envelope.iterations !== ITERATIONS) throw new Error('INVALID_RELAYED_RECOVERY_ENVELOPE');
  const salt = unhex(envelope.salt, 16, 16);
  const iv = unhex(envelope.iv, 12, 12);
  const ciphertext = unhex(envelope.ciphertext, 17, MAX_RECORD_BYTES + 16);
  const derived = await deriveKey(passphraseBytes(passphrase), salt);
  let plaintext: RecoveryBytes;
  try {
    plaintext = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: AAD, tagLength: 128 }, derived, ciphertext));
  } catch { throw new Error('RELAYED_RECOVERY_DECRYPTION_FAILED'); }
  try { return parseRelayedOperationRecord(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); }
  finally { plaintext.fill(0); }
}
