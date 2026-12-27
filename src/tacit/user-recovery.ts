import { parsePublicTransaction } from './release-ledger.ts';
import { parseBroadcastState } from './journal.ts';
import type { BroadcastState } from './broadcast.ts';
import type { SignableTransaction } from './signer.ts';
import { extDataHash, poolAsset, makeEvmPoolZk } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

export interface RecoveryOutput { readonly leaf: string; readonly memo: string }
interface RecoveryDescriptor {
  readonly recipient: string; readonly amountWei: string; readonly changeWei: string;
  readonly sourceLeaves: readonly string[]; readonly outputs: readonly RecoveryOutput[];
  readonly inputNullifiers: readonly string[];
}
export type RecoveryExpectation =
  | (RecoveryDescriptor & { readonly type: 'payment' })
  | (RecoveryDescriptor & { readonly type: 'exit' });
export type RecoveryStage =
  | { readonly type: 'intent' }
  | { readonly type: 'signed'; readonly hash: string; readonly reservationWei: string }
  | { readonly type: 'mined'; readonly state: Extract<BroadcastState, { readonly status: 'confirmed' | 'reverted' }> };
interface RecoveryRecordBody {
  readonly chainId: '97'; readonly pool: string;
  readonly runtimeHash: string; readonly artifactHash: string;
  readonly operation: string; readonly kind: 'payment' | 'exit';
  readonly transaction: SignableTransaction; readonly publicSignals: readonly string[];
  readonly expectation: RecoveryExpectation; readonly stage: RecoveryStage;
}
export interface RecoveryScope {
  readonly chainId: '97'; readonly pool: string;
  readonly runtimeHash: string; readonly artifactHash: string;
  readonly applicationReleaseHash: string; readonly executionPolicyHash: string;
}
export interface LegacyRecoveryRecord extends RecoveryRecordBody { readonly version: 1 }
export interface BoundRecoveryRecord extends RecoveryRecordBody, RecoveryScope { readonly version: 2 }
export type RecoveryRecord = LegacyRecoveryRecord | BoundRecoveryRecord;

const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const UINT256 = 1n << 256n;
const VMAX = 1n << 120n;
const ZERO = '0x0000000000000000000000000000000000000000';
const MAX_RECORD_BYTES = 1024 * 1024;
const ITERATIONS = 210000;
const encoder = new TextEncoder();
const AAD = encoder.encode('PPD-UR/1:PBKDF2-SHA256:210000:AES-256-GCM');
const tree = makeEvmPoolZk({ poseidon: poseidon2 }).tree;

function invalid(): never { throw new Error('INVALID_RECOVERY_RECORD'); }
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
function quantity(value: unknown, limit: bigint = UINT256): string {
  if (typeof value !== 'string' || value.length > 78 || !/^(?:0|[1-9][0-9]*)$/.test(value) || BigInt(value) >= limit) invalid();
  return value;
}
function hash(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value) || BigInt(value) === 0n) invalid();
  return value;
}
function address(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{40}$/.test(value) || value === ZERO) invalid();
  return value;
}
function list<T>(value: unknown, max: number, parse: (item: unknown) => T): readonly T[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max ||
      Reflect.ownKeys(value).length !== value.length + 1) invalid();
  const items: T[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) invalid();
    items.push(parse(descriptor.value));
  }
  return Object.freeze(items);
}
function paymentRecipient(value: unknown): string {
  const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  if (typeof value !== 'string' || value.length !== 165 || !value.startsWith('bp1')) invalid();
  const words = Array.from(value.slice(3), (char) => alphabet.indexOf(char));
  if (words.some((word) => word < 0) || (words[155] & 15) !== 0) invalid();
  let checksum = 1;
  for (const word of [3, 3, 0, 2, 16, ...words]) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ word;
    for (const [index, generator] of [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].entries()) {
      if ((top >>> index) & 1) checksum ^= generator;
    }
  }
  if ((checksum >>> 0) !== 0x2bc830a3) invalid();
  return value;
}
function word(value: bigint): string { return BigInt.asUintN(256, value).toString(16).padStart(64, '0'); }
function memoBody(memo: string): string {
  return word(BigInt((memo.length - 2) / 2)) + memo.slice(2).padEnd(Math.ceil((memo.length - 2) / 64) * 64, '0');
}

// This authenticates retained intent consistency, not deployment, proof, receipt or finality.
export function parseRecoveryRecord(value: unknown): RecoveryRecord {
  if (typeof value === 'string') {
    if (value.length > MAX_RECORD_BYTES || encoder.encode(value).length > MAX_RECORD_BYTES) invalid();
    value = JSON.parse(value);
  }
  const version = typeof value === 'object' && value !== null ? Object.getOwnPropertyDescriptor(value, 'version')?.value : undefined;
  const fields = object(value, ['version', 'chainId', 'pool', 'runtimeHash', 'artifactHash', 'operation', 'kind',
    'transaction', 'publicSignals', 'expectation', 'stage', ...(version === 2 ? ['applicationReleaseHash', 'executionPolicyHash'] : [])]);
  if (fields.version !== 1 && fields.version !== 2 || fields.chainId !== '97' || fields.kind !== 'payment' && fields.kind !== 'exit' ||
      typeof fields.operation !== 'string' || !/^[a-z0-9-]{1,64}$/.test(fields.operation)) invalid();
  const pool = address(fields.pool);
  const tx = object(fields.transaction, ['chainId', 'sender', 'to', 'nonce', 'value', 'gasLimit', 'pricing', 'data']);
  for (const key of ['chainId', 'nonce', 'value', 'gasLimit']) quantity(tx[key]);
  address(tx.sender);
  const tag = object(tx.pricing, typeof tx.pricing === 'object' && tx.pricing !== null &&
    Object.getOwnPropertyDescriptor(tx.pricing, 'type')?.value === 'legacy' ? ['type', 'gasPrice'] : ['type', 'maxFeePerGas', 'maxPriorityFeePerGas']);
  for (const key of Object.keys(tag).filter((key) => key !== 'type')) quantity(tag[key]);
  const publicTx = parsePublicTransaction({ chainId: tx.chainId, sender: tx.sender, to: tx.to, nonce: tx.nonce,
    value: tx.value, gasLimit: tx.gasLimit, pricing: tag });
  if (publicTx.chainId !== '97' || publicTx.to !== pool || publicTx.value !== '0' || typeof tx.data !== 'string' ||
      tx.data.length > 32770 || !/^0xabca2b04(?:[0-9a-f]{2})+$/.test(tx.data)) invalid();
  const transaction = Object.freeze({ ...publicTx, data: tx.data });
  const price = BigInt(publicTx.pricing.type === 'legacy' ? publicTx.pricing.gasPrice : publicTx.pricing.maxFeePerGas);
  const reservationWei = BigInt(publicTx.gasLimit) * price;
  if (price === 0n || reservationWei >= UINT256) invalid();
  const signals = list(fields.publicSignals, 11, (item) => quantity(item, FIELD));
  if (signals.length !== 11) invalid();
  const descriptor = object(fields.expectation, ['type', 'recipient', 'amountWei', 'changeWei', 'sourceLeaves', 'outputs', 'inputNullifiers']);
  if (descriptor.type !== fields.kind) invalid();
  const recipient = fields.kind === 'payment' ? paymentRecipient(descriptor.recipient) : address(descriptor.recipient);
  if (recipient === pool) invalid();
  const amountWei = quantity(descriptor.amountWei, VMAX);
  const changeWei = quantity(descriptor.changeWei, VMAX);
  if (amountWei === '0') invalid();
  const sourceLeaves = list(descriptor.sourceLeaves, 4096, (item) => quantity(item, FIELD));
  const inputNullifiers = list(descriptor.inputNullifiers, 2, (item) => quantity(item, FIELD));
  const outputs = list(descriptor.outputs, 2, (item): RecoveryOutput => {
    const output = object(item, ['leaf', 'memo']);
    const leaf = quantity(output.leaf, FIELD);
    if (typeof output.memo !== 'string' || (leaf === '0' ? output.memo !== '0x' : !/^0x[0-9a-f]{130}$/.test(output.memo))) invalid();
    return Object.freeze({ leaf, memo: output.memo });
  });
  if (sourceLeaves.length === 0 || sourceLeaves.length % 2 !== 0 || signals[3] !== String(sourceLeaves.length) || inputNullifiers.length !== 2 ||
      inputNullifiers.every((nf) => nf === '0') || inputNullifiers[0] !== '0' && inputNullifiers[0] === inputNullifiers[1] ||
      outputs.length !== 2 || inputNullifiers.some((nf, index) => nf !== signals[7 + index]) ||
      outputs.some((output, index) => output.leaf !== signals[9 + index])) invalid();
  const leaves = sourceLeaves.map(BigInt);
  const sourceRoot = tree(leaves).root.toString();
  const outputRoot = fields.kind === 'payment' ? tree([...leaves, ...outputs.map((output) => BigInt(output.leaf))]).root.toString() : sourceRoot;
  if (signals[0] !== sourceRoot || signals[1] !== sourceRoot || signals[2] !== outputRoot) invalid();
  const extAmount = fields.kind === 'exit' ? -BigInt(amountWei) : 0n;
  if (signals[4] !== ((extAmount + FIELD) % FIELD).toString() || fields.kind === 'exit' &&
      (changeWei !== '0' || outputs.some((output) => output.leaf !== '0')) || fields.kind === 'payment' &&
      (outputs[0].leaf === '0' || (outputs[1].leaf === '0') !== (changeWei === '0'))) invalid();
  const ext = { recipient: fields.kind === 'exit' ? recipient : ZERO, extAmount, relayer: ZERO, fee: 0n,
    memo0: outputs[0].memo, memo1: outputs[1].memo };
  if (signals[6] !== poolAsset({ chainId: 97n, pool, token: ZERO }).toString() ||
      signals[5] !== extDataHash({ chainId: 97n, pool, ...ext }).toString()) invalid();
  const first = memoBody(ext.memo0);
  const second = memoBody(ext.memo1);
  const suffix = signals.map((signal) => word(BigInt(signal))).join('') + word(BigInt(ext.recipient)) + word(extAmount) +
    word(0n) + word(0n) + word(800n) + word(800n + BigInt(first.length / 2)) + first + second;
  if (transaction.data.slice(10 + 8 * 64) !== suffix || transaction.data.length !== 10 + 8 * 64 + suffix.length) invalid();
  const stageTag = typeof fields.stage === 'object' && fields.stage !== null ? Object.getOwnPropertyDescriptor(fields.stage, 'type')?.value : undefined;
  let stage: RecoveryStage;
  if (stageTag === 'intent') { object(fields.stage, ['type']); stage = Object.freeze({ type: 'intent' }); }
  else if (stageTag === 'signed') {
    const signed = object(fields.stage, ['type', 'hash', 'reservationWei']);
    if (quantity(signed.reservationWei) !== reservationWei.toString()) invalid();
    stage = Object.freeze({ type: 'signed', hash: hash(signed.hash), reservationWei: reservationWei.toString() });
  } else if (stageTag === 'mined') {
    const mined = object(fields.stage, ['type', 'state']);
    const stateFields = object(mined.state, ['status', 'hash', 'reservationWei', 'blockHash', 'blockNumber', 'feeWei']);
    hash(stateFields.hash); hash(stateFields.blockHash); quantity(stateFields.reservationWei); quantity(stateFields.feeWei);
    if (typeof stateFields.blockNumber !== 'string' || stateFields.blockNumber.length > 66) invalid();
    const state = parseBroadcastState(stateFields);
    if (state.status !== 'confirmed' && state.status !== 'reverted' || state.reservationWei !== reservationWei.toString()) invalid();
    stage = Object.freeze({ type: 'mined', state });
  } else invalid();
  const expectation: RecoveryExpectation = Object.freeze({ type: fields.kind, recipient, amountWei, changeWei,
    sourceLeaves, outputs, inputNullifiers });
  const body: RecoveryRecordBody = { chainId: '97', pool, runtimeHash: hash(fields.runtimeHash),
    artifactHash: hash(fields.artifactHash), operation: fields.operation, kind: fields.kind, transaction,
    publicSignals: signals, expectation, stage };
  const record: RecoveryRecord = fields.version === 1 ? Object.freeze({ version: 1, ...body }) :
    Object.freeze({ version: 2, ...body, applicationReleaseHash: hash(fields.applicationReleaseHash),
      executionPolicyHash: hash(fields.executionPolicyHash) });
  if (encoder.encode(JSON.stringify(record)).length > MAX_RECORD_BYTES) invalid();
  return record;
}

// Scope identities come from accepted qualification; equality does not establish finality.
export function assertRecoveryScope(record: RecoveryRecord, expected: RecoveryScope): asserts record is BoundRecoveryRecord {
  const snapshot = parseRecoveryRecord(record);
  if (snapshot.version !== 2) throw new Error('RECOVERY_SCOPE_MISMATCH');
  const scope = object(expected, ['chainId', 'pool', 'runtimeHash', 'artifactHash', 'applicationReleaseHash', 'executionPolicyHash']);
  if (scope.chainId !== '97' || snapshot.chainId !== scope.chainId || snapshot.pool !== address(scope.pool) ||
      snapshot.runtimeHash !== hash(scope.runtimeHash) || snapshot.artifactHash !== hash(scope.artifactHash) ||
      snapshot.applicationReleaseHash !== hash(scope.applicationReleaseHash) || snapshot.executionPolicyHash !== hash(scope.executionPolicyHash)) {
    throw new Error('RECOVERY_SCOPE_MISMATCH');
  }
}

type RecoveryBytes = ReturnType<typeof encoder.encode>;
function passphraseBytes(passphrase: string): RecoveryBytes {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 1024) throw new Error('INVALID_RECOVERY_PASSPHRASE');
  return encoder.encode(passphrase);
}
function hex(bytes: Uint8Array): string { return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''); }
function unhex(value: unknown, min: number, max: number): RecoveryBytes {
  if (typeof value !== 'string' || value.length < min * 2 || value.length > max * 2 || !/^(?:[0-9a-f]{2})+$/.test(value)) {
    throw new Error('INVALID_RECOVERY_ENVELOPE');
  }
  return Uint8Array.from(value.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}
async function key(password: RecoveryBytes, salt: RecoveryBytes): Promise<CryptoKey> {
  try {
    const material = await globalThis.crypto.subtle.importKey('raw', password, 'PBKDF2', false, ['deriveKey']);
    return await globalThis.crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally { password.fill(0); }
}

export async function encryptRecoveryRecord(record: RecoveryRecord, passphrase: string): Promise<string> {
  const snapshot = parseRecoveryRecord(record);
  const password = passphraseBytes(passphrase);
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(snapshot));
  try {
    const derived = await key(password, salt);
    const ciphertext = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD, tagLength: 128 }, derived, plaintext);
    return JSON.stringify({ v: 1, kdf: 'PBKDF2-SHA256', iterations: ITERATIONS, salt: hex(salt), iv: hex(iv), ciphertext: hex(new Uint8Array(ciphertext)) });
  } finally { plaintext.fill(0); password.fill(0); }
}

export async function decryptRecoveryRecord(encoded: string, passphrase: string): Promise<RecoveryRecord> {
  if (typeof encoded !== 'string' || encoded.length > 2 * (MAX_RECORD_BYTES + 16) + 512) throw new Error('INVALID_RECOVERY_ENVELOPE');
  const envelope = object(JSON.parse(encoded), ['v', 'kdf', 'iterations', 'salt', 'iv', 'ciphertext']);
  if (envelope.v !== 1 || envelope.kdf !== 'PBKDF2-SHA256' || envelope.iterations !== ITERATIONS) throw new Error('INVALID_RECOVERY_ENVELOPE');
  const salt = unhex(envelope.salt, 16, 16);
  const iv = unhex(envelope.iv, 12, 12);
  const ciphertext = unhex(envelope.ciphertext, 17, MAX_RECORD_BYTES + 16);
  const derived = await key(passphraseBytes(passphrase), salt);
  let plaintext: RecoveryBytes;
  try {
    plaintext = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: AAD, tagLength: 128 }, derived, ciphertext));
  } catch { throw new Error('RECOVERY_DECRYPTION_FAILED'); }
  try { return parseRecoveryRecord(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); }
  finally { plaintext.fill(0); }
}
