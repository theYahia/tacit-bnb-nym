import { SequentialSelfConsolidation, consolidationManifest, createConsolidationRecovery } from '../tacit/consolidation.ts';
import type { ConsolidationLimits, ConsolidationRecord, ConsolidationStep } from '../tacit/consolidation.ts';
import type { ProductionPrivateWallet, PrivatePayoutBuild, PublicExitHistoryEvent } from '../tacit/private-payout.ts';
import type { ProductionHistory } from '../tacit/production-core.ts';
import { assertRecoveryScope, parseRecoveryRecord } from '../tacit/user-recovery.ts';
import type { RecoveryRecord, RecoveryScope } from '../tacit/user-recovery.ts';
import type { RecoveryReader } from './recovered-payout.ts';
import type { PayoutRequest } from './payout-desk.ts';
import { poolAsset } from '../../vendor/tacit/dapp/evm-pool-zk.js';

export const LOCAL_CONSOLIDATION_LIMITS: ConsolidationLimits = Object.freeze({ maxNotes: 6, maxSteps: 4,
  maxValueWei: 10000n, gasLimit: 100n, maxGasPriceWei: 2n, maxTotalGasWei: 1000n });
export interface ConsolidationCheckpoint {
  readonly step: ConsolidationStep;
  readonly recovery: RecoveryRecord;
  readonly history: ProductionHistory;
}
export interface ConsolidationSequence {
  readonly format: 'PPD-CS/1';
  readonly scope: RecoveryScope;
  readonly limits: ConsolidationLimits;
  readonly history: ProductionHistory;
  readonly checkpoints: readonly ConsolidationCheckpoint[];
  readonly released: number;
  readonly state: ConsolidationRecord;
  readonly sequenceId?: string;
  readonly startNonce?: string;
}
export interface LocalConsolidationContext {
  readonly scope: RecoveryScope;
  readonly wallet: Pick<ProductionPrivateWallet, 'address' | 'open' | 'build'>;
  readonly recoveryReader: RecoveryReader;
  history(): Promise<ProductionHistory>;
  execute(build: PrivatePayoutBuild, operation: string, nonce: string,
    retainSigned: (record: RecoveryRecord) => Promise<void>): Promise<RecoveryRecord>;
  release(record: RecoveryRecord): Promise<void>;
  terminal(record: RecoveryRecord): Promise<boolean>;
  admissionGeneration(): Promise<string>;
}
export interface LocalConsolidationHooks {
  approve(manifest: string): Promise<string>;
  /** Explicit user file encryption/readback hook; no browser storage or automatic acknowledgement. */
  record(sequence: ConsolidationSequence): Promise<void>;
}

const MAX_BYTES = 1024 * 1024;
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const encoder = new TextEncoder();
function fail(): never { throw new Error('INVALID_CONSOLIDATION_SEQUENCE'); }
function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null ||
      Reflect.ownKeys(value).length !== keys.length || Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !keys.includes(key))) fail();
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) fail();
    result[key] = descriptor.value;
  }
  return result;
}
function text(value: unknown, pattern: RegExp): string { if (typeof value !== 'string' || !pattern.test(value)) fail(); return value; }
function integer(value: unknown, max: number): number { if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) fail(); return value; }
function quantity(value: unknown): bigint {
  const string = typeof value === 'bigint' ? value.toString() : text(value, /^(?:0|[1-9][0-9]{0,77})$/);
  const result = BigInt(string); if (result < 0n || result >= FIELD) fail(); return result;
}
function list<T>(value: unknown, max: number, parse: (value: unknown) => T): readonly T[] {
  if (!Array.isArray(value) || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) fail();
  return Object.freeze(Array.from(value, parse));
}
const HASH = /^0x[0-9a-f]{64}$/;
const HEX = /^0x(?:[0-9a-f]{2})*$/;
const BLOCK = /^0x(?:0|[1-9a-f][0-9a-f]*)$/;
function parseHistory(value: unknown): ProductionHistory {
  const object = fields(value, ['leaves', 'tipHash', 'spent', 'outputs', 'transacts']);
  const leaves = list(object.leaves, 4096, quantity);
  const outputs = list(object.outputs, 4096, (value) => {
    const item = fields(value, ['leaf', 'index', 'memo']);
    return Object.freeze({ leaf: quantity(item.leaf), index: integer(item.index, 4095), memo: text(item.memo, HEX) });
  });
  const spent = list(object.spent instanceof Set ? [...object.spent] : object.spent, 4096, (value) => {
    const result = quantity(value); if (result === 0n) fail(); return result.toString();
  });
  const transacts = list(object.transacts, 2048, (value): PublicExitHistoryEvent => {
    const item = fields(value, ['address', 'blockHash', 'blockNumber', 'transactionHash', 'transactionIndex', 'logIndex', 'firstIndex', 'newRoot', 'data', 'topics']);
    return Object.freeze({ address: text(item.address, /^0x[0-9a-f]{40}$/), blockHash: text(item.blockHash, HASH),
      blockNumber: text(item.blockNumber, BLOCK), transactionHash: text(item.transactionHash, HASH),
      transactionIndex: text(item.transactionIndex, BLOCK), logIndex: text(item.logIndex, BLOCK),
      firstIndex: quantity(item.firstIndex), newRoot: quantity(item.newRoot), data: text(item.data, HEX), topics: list(item.topics, 3, (value) => text(value, HASH)) });
  });
  if (leaves.length % 2 !== 0 || outputs.length !== leaves.length || new Set(outputs.map((item) => item.index)).size !== outputs.length ||
      outputs.some((item) => leaves[item.index] !== item.leaf) || new Set(spent).size !== spent.length) fail();
  return Object.freeze({ leaves, outputs, spent: new Set(spent), tipHash: text(object.tipHash, HASH), transacts });
}
function canonicalHistory(history: ProductionHistory): ProductionHistory {
  return parseHistory({ ...history, transacts: history.transacts.map((event) => ({ address: event.address,
    blockHash: event.blockHash, blockNumber: event.blockNumber, transactionHash: event.transactionHash,
    transactionIndex: event.transactionIndex, logIndex: event.logIndex, firstIndex: event.firstIndex,
    newRoot: event.newRoot, data: event.data, topics: event.topics })) });
}
function parseStep(value: unknown): ConsolidationStep {
  const item = fields(value, ['number', 'pool', 'recipient', 'tipHash', 'leaves', 'notes', 'inputs', 'valueWei', 'publicSignals', 'memo0', 'memo1', 'gasLimit', 'maxGasPriceWei', 'reservationWei']);
  const notes = (value: unknown): ConsolidationStep['notes'] => list(value, 6, (value) => {
    const note = fields(value, ['value', 'nullifier', 'index', 'leaf']);
    return Object.freeze({ value: quantity(note.value), nullifier: quantity(note.nullifier), index: integer(note.index, 4095), leaf: quantity(note.leaf) });
  });
  return Object.freeze({ number: integer(item.number, 4), pool: text(item.pool, /^0x[0-9a-f]{40}$/), recipient: text(item.recipient, /^bp1[0-9a-z]+$/),
    tipHash: text(item.tipHash, HASH), leaves: list(item.leaves, 4096, quantity), notes: notes(item.notes), inputs: notes(item.inputs),
    valueWei: quantity(item.valueWei), publicSignals: list(item.publicSignals, 11, (value) => text(value, /^(?:0|[1-9][0-9]{0,77})$/)),
    memo0: text(item.memo0, /^0x[0-9a-f]{130}$/), memo1: text(item.memo1, /^0x$/), gasLimit: quantity(item.gasLimit),
    maxGasPriceWei: quantity(item.maxGasPriceWei), reservationWei: quantity(item.reservationWei) });
}
function parseState(value: unknown): ConsolidationRecord {
  if (typeof value !== 'object' || value === null) fail();
  const status = Object.getOwnPropertyDescriptor(value, 'status')?.value;
  const hasAnchor = Object.hasOwn(value, 'recoveryAnchor');
  const hasRecovery = Object.hasOwn(value, 'recovery');
  const item = fields(value, ['status', 'completed', 'reservedWei', 'anchor', ...(hasAnchor ? ['recoveryAnchor'] : []),
    ...(status === 'unknown' ? ['step', 'approval', ...(hasRecovery ? ['recovery'] : [])] : [])]);
  const progress = { completed: integer(item.completed, 4), reservedWei: quantity(item.reservedWei),
    anchor: item.anchor === null ? null : parseStep(item.anchor), ...(hasAnchor ? { recoveryAnchor: parseRecoveryRecord(item.recoveryAnchor) } : {}) };
  if (status === 'unknown') return Object.freeze({ ...progress, status, step: parseStep(item.step),
    approval: text(item.approval, /^[\s\S]{1,1000000}$/), ...(hasRecovery ? { recovery: parseRecoveryRecord(item.recovery) } : {}) });
  if (status !== 'ready' && status !== 'complete') fail();
  return Object.freeze({ ...progress, status });
}
export function parseConsolidationSequence(input: unknown, expectedScope: RecoveryScope): ConsolidationSequence {
  if (typeof input === 'string') { if (encoder.encode(input).length > MAX_BYTES) fail(); input = JSON.parse(input); }
  const hasIdentity = typeof input === 'object' && input !== null && (Object.hasOwn(input, 'sequenceId') || Object.hasOwn(input, 'startNonce'));
  const item = fields(input, ['format', 'scope', 'limits', 'history', 'checkpoints', 'released', 'state', ...(hasIdentity ? ['sequenceId', 'startNonce'] : [])]);
  const identity = hasIdentity ? { sequenceId: text(item.sequenceId, /^cs-(?:0|[1-9][0-9]?)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    startNonce: text(item.startNonce, /^(?:0|[1-9][0-9]?)$/) } : null;
  if (identity !== null && (BigInt(identity.startNonce) >= 64n || !identity.sequenceId.startsWith(`cs-${identity.startNonce}-`))) fail();
  const scope = fields(item.scope, ['chainId', 'pool', 'runtimeHash', 'artifactHash', 'applicationReleaseHash', 'executionPolicyHash']);
  if (item.format !== 'PPD-CS/1' || Object.entries(expectedScope).some(([key, value]) => scope[key] !== value)) fail();
  const limits = fields(item.limits, ['maxNotes', 'maxSteps', 'maxValueWei', 'gasLimit', 'maxGasPriceWei', 'maxTotalGasWei']);
  const parsedLimits = !hasIdentity && quantity(limits.maxTotalGasWei) === 800n ? Object.freeze({ ...LOCAL_CONSOLIDATION_LIMITS, maxTotalGasWei: 800n }) : LOCAL_CONSOLIDATION_LIMITS;
  if (Object.entries(parsedLimits).some(([key, value]) =>
      typeof value === 'bigint' ? quantity(limits[key]) !== value : limits[key] !== value)) fail();
  const state = parseState(item.state);
  const checkpoints = list(item.checkpoints, 4, (value): ConsolidationCheckpoint => {
    const checkpoint = fields(value, ['step', 'recovery', 'history']);
    const recovery = parseRecoveryRecord(checkpoint.recovery); assertRecoveryScope(recovery, expectedScope);
    return Object.freeze({ step: parseStep(checkpoint.step), recovery, history: parseHistory(checkpoint.history) });
  });
  const released = integer(item.released, 4);
  if (checkpoints.length !== state.completed || released > state.completed || checkpoints.some((checkpoint, index) => checkpoint.step.number !== index + 1) ||
      state.anchor !== null && consolidationManifest(state.anchor) !== consolidationManifest(checkpoints.at(-1)?.step ?? state.anchor)) fail();
  const last = checkpoints.at(-1);
  if (last !== undefined && JSON.stringify(last.recovery) !== JSON.stringify(state.recoveryAnchor) ||
      state.status === 'unknown' && state.step.number !== state.completed + 1 ||
      state.reservedWei !== BigInt(state.completed + (state.status === 'unknown' ? 1 : 0)) * 200n || state.reservedWei > 800n) fail();
  for (const recovery of [state.recoveryAnchor, ...(state.status === 'unknown' ? [state.recovery] : [])])
    if (recovery !== undefined) assertRecoveryScope(recovery, expectedScope);
  for (const [step, recovery] of [...checkpoints.map((checkpoint): readonly [ConsolidationStep, RecoveryRecord] => [checkpoint.step, checkpoint.recovery]),
      ...(state.status === 'unknown' && state.recovery !== undefined ? [[state.step, state.recovery] satisfies readonly [ConsolidationStep, RecoveryRecord]] : [])]) {
    if (recovery.operation !== (identity !== null ? `${identity.sequenceId}-${step.number}` : `consolidation-${step.number}`) ||
        recovery.transaction.nonce !== (BigInt(identity?.startNonce ?? '0') + BigInt(step.number - 1)).toString()) fail();
  }
  return Object.freeze({ format: 'PPD-CS/1', ...identity, scope: Object.freeze({ ...expectedScope }), limits: parsedLimits,
    history: parseHistory(item.history), checkpoints, released, state });
}
export function serializeConsolidationSequence(sequence: ConsolidationSequence): string {
  const result = JSON.stringify(sequence, (_key, value: unknown): unknown => typeof value === 'bigint' ? value.toString() : value instanceof Set ? [...value] : value);
  if (encoder.encode(result).length > MAX_BYTES) fail();
  return JSON.stringify(parseConsolidationSequence(result, sequence.scope), (_key, value: unknown): unknown =>
    typeof value === 'bigint' ? value.toString() : value instanceof Set ? [...value] : value);
}

const AAD = encoder.encode('PPD-CS/1:PBKDF2-SHA256:210000:AES-256-GCM');
function hex(value: Uint8Array): string { return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join(''); }
function bytes(value: unknown, min: number, max: number): Uint8Array<ArrayBuffer> {
  const string = text(value, /^(?:[0-9a-f]{2})+$/); if (string.length < min * 2 || string.length > max * 2) fail();
  return Uint8Array.from(string.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}
async function encryptionKey(passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 1024) throw new Error('INVALID_RECOVERY_PASSPHRASE');
  const password = encoder.encode(passphrase);
  try {
    const material = await crypto.subtle.importKey('raw', password, 'PBKDF2', false, ['deriveKey']);
    return await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 210000 }, material,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally { password.fill(0); }
}
export async function encryptConsolidationSequence(sequence: ConsolidationSequence, passphrase: string): Promise<string> {
  const plaintext = encoder.encode(serializeConsolidationSequence(sequence));
  const salt = crypto.getRandomValues(new Uint8Array(16)); const iv = crypto.getRandomValues(new Uint8Array(12));
  try {
    const key = await encryptionKey(passphrase, salt);
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, plaintext);
    return JSON.stringify({ format: 'PPD-CS/1', kdf: 'PBKDF2-SHA256', iterations: 210000, salt: hex(salt), iv: hex(iv), ciphertext: hex(new Uint8Array(ciphertext)) });
  } finally { plaintext.fill(0); }
}
export async function decryptConsolidationSequence(encoded: string, passphrase: string, expectedScope: RecoveryScope): Promise<ConsolidationSequence> {
  if (typeof encoded !== 'string' || encoded.length > 2 * MAX_BYTES + 1024) fail();
  const envelope = fields(JSON.parse(encoded), ['format', 'kdf', 'iterations', 'salt', 'iv', 'ciphertext']);
  if (envelope.format !== 'PPD-CS/1' || envelope.kdf !== 'PBKDF2-SHA256' || envelope.iterations !== 210000) fail();
  const key = await encryptionKey(passphrase, bytes(envelope.salt, 16, 16));
  let plaintext: Uint8Array<ArrayBuffer>;
  try { plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(envelope.iv, 12, 12), additionalData: AAD }, key,
    bytes(envelope.ciphertext, 17, MAX_BYTES + 16))); } catch { throw new Error('CONSOLIDATION_DECRYPTION_FAILED'); }
  try { return parseConsolidationSequence(new TextDecoder('utf-8', { fatal: true }).decode(plaintext), expectedScope); }
  finally { plaintext.fill(0); }
}

export async function createLocalConsolidation(context: LocalConsolidationContext, hooks: LocalConsolidationHooks, restored?: ConsolidationSequence): Promise<{
  readonly controller: SequentialSelfConsolidation;
  readonly snapshot: () => ConsolidationSequence;
  readonly next: () => Promise<ConsolidationSequence>;
  readonly reconcile: () => Promise<ConsolidationSequence>;
  readonly release: () => Promise<ConsolidationSequence>;
  readonly fullExitRequest: (recipient: string) => Promise<PayoutRequest>;
  readonly fullExitBinding: () => { readonly operationId: string; readonly nonce: string };
}> {
  const startNonce = restored === undefined ? await context.admissionGeneration() : restored.startNonce ?? '0';
  let sequence: ConsolidationSequence = restored === undefined ? Object.freeze({ format: 'PPD-CS/1', scope: context.scope,
    sequenceId: `cs-${startNonce}-${crypto.randomUUID()}`, startNonce,
    limits: LOCAL_CONSOLIDATION_LIMITS, history: canonicalHistory(await context.history()), checkpoints: Object.freeze([]), released: 0,
    state: Object.freeze({ status: 'ready', completed: 0, reservedWei: 0n, anchor: null }) }) : parseConsolidationSequence(restored, context.scope);
  let readHistory = sequence.history;
  const reader: RecoveryReader = { ...context.recoveryReader,
    qualify: context.recoveryReader.qualify.bind(context.recoveryReader), readReceipt: context.recoveryReader.readReceipt.bind(context.recoveryReader),
    readTransaction: context.recoveryReader.readTransaction.bind(context.recoveryReader), readBlockHash: context.recoveryReader.readBlockHash.bind(context.recoveryReader),
    async readHistory(block): Promise<ProductionHistory> {
      const history = await context.recoveryReader.readHistory(block);
      readHistory = canonicalHistory(history);
      return readHistory;
    } };
  const operation = (step: ConsolidationStep): string => sequence.sequenceId === undefined ? 'consolidation-' + step.number : `${sequence.sequenceId}-${step.number}`;
  for (const checkpoint of sequence.checkpoints) createConsolidationRecovery({ step: checkpoint.step, record: checkpoint.recovery,
    expectedScope: context.scope, expectedOperation: operation(checkpoint.step), recipient: context.wallet.address(), limits: sequence.limits, reader });
  const controller = new SequentialSelfConsolidation(context.wallet, context.scope.pool, sequence.limits, {
    history: context.history.bind(context), estimateGas: async (): Promise<bigint> => 90n, approve: hooks.approve.bind(hooks),
    async record(state): Promise<void> {
      let checkpoints = sequence.checkpoints;
      if (state.completed > sequence.state.completed) {
        if (state.anchor === null || state.recoveryAnchor === undefined) fail();
        checkpoints = Object.freeze([...checkpoints, Object.freeze({ step: state.anchor, recovery: state.recoveryAnchor, history: readHistory })]);
      }
      const candidate = Object.freeze({ ...sequence, state, checkpoints, history: state.completed > sequence.state.completed ? readHistory : sequence.history });
      await hooks.record(parseConsolidationSequence(candidate, context.scope)); sequence = candidate;
    },
    submitOnce: async (): Promise<never> => { throw new Error('CONSOLIDATION_LEGACY_SEND_FORBIDDEN'); },
    reconcile: async (): Promise<never> => { throw new Error('CONSOLIDATION_LEGACY_RECOVERY_FORBIDDEN'); },
    qualified: { expectedScope: context.scope, reader, operation,
      async execute(build, step, _manifest, retainSigned): Promise<void> { await context.execute(build, operation(step), (BigInt(startNonce) + BigInt(step.number - 1)).toString(), retainSigned); } },
  }, sequence.state);
  let busy = false;
  const run = async (action: () => Promise<unknown>): Promise<ConsolidationSequence> => {
    if (busy) throw new Error('CONSOLIDATION_BLOCKED'); busy = true;
    try { await action(); return snapshot(); } finally { busy = false; }
  };
  const snapshot = (): ConsolidationSequence => parseConsolidationSequence({ ...sequence, state: controller.snapshot() }, context.scope);
  const assertRouteBudget = async (): Promise<void> => {
    const history = await context.history();
    const asset = poolAsset({ chainId: 97n, pool: context.scope.pool, token: '0x0000000000000000000000000000000000000000' });
    const notes = history.outputs.flatMap((output) => {
      const note = context.wallet.open(output, asset);
      return note === null || history.spent.has(note.nullifier.toString()) ? [] : [note];
    });
    const state = controller.snapshot(); const remaining = Math.max(0, notes.length - 2) + 1;
    if (notes.length > 6 || state.completed + remaining > 5 || state.reservedWei + BigInt(remaining) * 200n > sequence.limits.maxTotalGasWei ||
        BigInt(startNonce) + BigInt(state.completed + remaining) > 64n) throw new Error('CONSOLIDATION_ROUTE_BUDGET');
  };
  const recoverRelease = async (explicit: boolean): Promise<void> => {
    const state = controller.snapshot();
    if (state.status === 'unknown' || state.anchor === null || state.recoveryAnchor === undefined || sequence.released === state.completed)
      throw new Error('CONSOLIDATION_RELEASE_BLOCKED');
    const recovery = createConsolidationRecovery({ step: state.anchor, record: state.recoveryAnchor, expectedScope: context.scope,
      expectedOperation: operation(state.anchor), recipient: context.wallet.address(), limits: sequence.limits, reader });
    if ((await recovery.reconcile()).status !== 'confirmed') throw new Error('CONSOLIDATION_REORG');
    if (!await context.terminal(state.recoveryAnchor)) {
      if (!explicit) throw new Error('CONSOLIDATION_EXPLICIT_RELEASE_REQUIRED');
      await context.release(state.recoveryAnchor);
    }
    const candidate = Object.freeze({ ...sequence, released: state.completed });
    await hooks.record(parseConsolidationSequence(candidate, context.scope)); sequence = candidate;
  };
  return Object.freeze({ controller, snapshot,
    fullExitBinding: (): { readonly operationId: string; readonly nonce: string } => {
      const state = controller.snapshot();
      if (busy || state.status !== 'complete' || sequence.released !== state.completed || state.completed + 1 > 5 ||
          state.reservedWei + 200n > sequence.limits.maxTotalGasWei) throw new Error('CONSOLIDATION_FULL_EXIT_BUDGET');
      return Object.freeze({ operationId: sequence.sequenceId === undefined ? 'full-exit' : `${sequence.sequenceId}-exit`,
        nonce: (BigInt(startNonce) + BigInt(state.completed)).toString() });
    },
    next: async (): Promise<ConsolidationSequence> => await run(async (): Promise<void> => {
      if (sequence.released !== controller.snapshot().completed) throw new Error('CONSOLIDATION_EXPLICIT_RELEASE_REQUIRED');
      await assertRouteBudget(); await controller.next(); }),
    reconcile: async (): Promise<ConsolidationSequence> => await run(async (): Promise<void> => {
      if (controller.snapshot().status === 'unknown') await controller.reconcile();
      else await recoverRelease(false);
    }),
    release: async (): Promise<ConsolidationSequence> => await run(async (): Promise<void> => { await recoverRelease(true); }),
    fullExitRequest: async (recipient: string): Promise<PayoutRequest> => {
      if (busy || controller.snapshot().status !== 'complete' || sequence.released !== controller.snapshot().completed) throw new Error('CONSOLIDATION_FULL_EXIT_BLOCKED');
      busy = true;
      try {
      const state = controller.snapshot();
      if (state.completed + 1 > 5 || state.reservedWei + 200n > sequence.limits.maxTotalGasWei) throw new Error('CONSOLIDATION_FULL_EXIT_BUDGET');
      if (state.anchor !== null && state.recoveryAnchor !== undefined && (await createConsolidationRecovery({ step: state.anchor,
        record: state.recoveryAnchor, expectedScope: context.scope, expectedOperation: operation(state.anchor),
        recipient: context.wallet.address(), limits: LOCAL_CONSOLIDATION_LIMITS, reader }).reconcile()).status !== 'confirmed')
        throw new Error('CONSOLIDATION_REORG');
      const history = await context.history();
      const asset = poolAsset({ chainId: 97n, pool: context.scope.pool, token: '0x0000000000000000000000000000000000000000' });
      const notes = history.outputs.flatMap((output) => { const note = context.wallet.open(output, asset); return note === null || history.spent.has(note.nullifier.toString()) ? [] : [note]; });
      const amountWei = notes.reduce((sum, note) => sum + note.value, 0n);
      if (notes.length > 2 || amountWei <= 0n || amountWei > LOCAL_CONSOLIDATION_LIMITS.maxValueWei ||
          state.anchor !== null && amountWei !== state.anchor.notes.reduce((sum, note) => sum + note.value, 0n))
        throw new Error('CONSOLIDATION_FULL_EXIT_BLOCKED');
      return Object.freeze({ recipient, amountWei, amount: `${amountWei / 10n ** 18n}.${(amountWei % 10n ** 18n).toString().padStart(18, '0')}` });
      } finally { busy = false; }
    },
  });
}
