import { makeEvmPoolZk, poolAsset } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivateZkOptions, WitnessRequest } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { ProductionPrivateWallet } from '../tacit/private-payout.ts';
import type { PrivatePayoutBuild } from '../tacit/private-payout.ts';
import type { ProductionHistory } from '../tacit/production-core.ts';
import { ControlledSigner } from '../tacit/signer.ts';
import type { ControlledBroadcastDependencies } from '../tacit/signer.ts';
import { PublicReleaseLedger } from '../tacit/release-ledger.ts';
import { SessionStorageAuthority } from '../tacit/journal.ts';
import { SigningAdmission } from '../tacit/signing-admission.ts';
import type { SigningAdmissionEnvironment, SigningAdmissionOperationContext, SigningAdmissionSuccessEvidence } from '../tacit/signing-admission.ts';
import { OperationBackup } from '../tacit/operation-backup.ts';
import type { BackupReadback } from '../tacit/operation-backup.ts';
import { assertRecoveryScope, decryptRecoveryRecord, parseRecoveryRecord } from '../tacit/user-recovery.ts';
import type { RecoveryRecord, RecoveryScope } from '../tacit/user-recovery.ts';
import type { WorkerProof } from '../tacit/proof-worker.ts';
import { createRecoveredPayout, verifyRecoveredEffect } from './recovered-payout.ts';
import type { RecoveryReader } from './recovered-payout.ts';
import { PAYOUT_TRANSACT_TOPIC, payoutCalldata, ProductionPayoutPreparation } from './production-payout.ts';
import type { PayoutExecutionBinding } from './production-payout.ts';
import type { PayoutRuntimeAdapter, RecoveredPayout } from './payout-runtime.ts';
import type { protectedTacit } from './tacit.ts';
import { encodeSyntheticTransaction, inspectSyntheticTransaction, syntheticDescriptorHash } from './local-synthetic-signing.ts';

const ZERO = '0x' + '00'.repeat(20);
const POOL = '0x' + '12'.repeat(20);
const SENDER = '0x' + 'aa'.repeat(20);
const IDENTITY = new Uint8Array(32).fill(11);
const zk = makeEvmPoolZk<PrivateZkOptions>({ poseidon(values): bigint {
  switch (values.length) {
    case 2: return poseidon2(values);
    case 3: return poseidon3(values);
    case 4: return poseidon4(values);
    case 5: return poseidon5(values);
    case 7: return poseidon7(values);
    default: throw new Error('SYNTHETIC_POSEIDON_ARITY');
  }
} });

export const LOCAL_SYNTHETIC_POLICY = Object.freeze({ label: 'LOCAL_SYNTHETIC_ROUTE/2', units: 'MODEL_UNITS',
  chain: 'deterministic-record-fixture-not-RPC', signing: 'reversible-public-model-bytes-not-Ethereum-signature',
  proof: 'zero-worker-wire-NOT-VALID-GROTH16', finality: 'exact-effects-and-explicit-synthetic-finalized-anchor',
  release: 'explicit-qualified-success-only-tombstone', maxNotes: 6, maxSteps: 4, maxValue: '10000',
  gasLimit: '100', maxGasPrice: '2', maxTotalGas: '1000', maxTransactions: 5,
  maxPassSigns: 64, maxPassSends: 64, maxPassGas: (64 * 200).toString(), unknown: 'no-resend-no-release' });
export const LOCAL_SYNTHETIC_MANIFEST = Object.freeze({ label: 'LOCAL_SYNTHETIC_SOURCE_INPUT_MANIFEST/1',
  identityKind: 'labelled-source-input-descriptor-NOT-self-hash-or-bundle-attestation',
  inputs: ['src/protected/local-synthetic.ts', 'src/protected/local-synthetic-signing.ts',
    'src/protected/production-payout.ts', 'src/tacit/private-payout.ts', 'src/tacit/signer.ts',
    'src/tacit/operation-backup.ts', 'src/tacit/signing-admission.ts'], policy: LOCAL_SYNTHETIC_POLICY });

export type LocalSyntheticFault = 'success' | 'lost-response' | 'pending' | 'unknown' | 'reorg' | 'wrong-event' | 'wrong-hash' | 'cancel';
export interface LocalSyntheticCounts {
  readonly signs: number; readonly inspections: number; readonly sends: number; readonly releases: number;
  readonly proofs: number; readonly receiptReads: number; readonly historyReads: number;
}
export interface LocalSyntheticOptions {
  readonly saveSigned: (record: RecoveryRecord) => Promise<BackupReadback>;
  readonly saveIntent?: (record: RecoveryRecord) => Promise<BackupReadback>;
  readonly applicationReleaseHash?: string;
  readonly noteValues?: readonly bigint[];
  readonly history?: ProductionHistory;
  readonly environment?: SigningAdmissionEnvironment;
}
export interface LocalSyntheticContext {
  readonly label: 'LOCAL_SYNTHETIC/1'; readonly scope: RecoveryScope; readonly wallet: ProductionPrivateWallet;
  readonly walletAddress: string; readonly senderAddress: string; readonly recipientAddress: string;
  readonly defaultAmount: string; readonly defaultBalanceWei: bigint; readonly recoveryReader: RecoveryReader;
  createAdapter(operationId?: string, nonce?: string): PayoutRuntimeAdapter;
  reader(record?: RecoveryRecord): RecoveryReader;
  recover(record: RecoveryRecord): RecoveredPayout;
  history(): Promise<ProductionHistory>;
  execute(build: PrivatePayoutBuild, operationId: string, nonce: string,
    retainSigned: (record: RecoveryRecord) => Promise<void>): Promise<RecoveryRecord>;
  release(record: RecoveryRecord): Promise<void>;
  terminal(record: RecoveryRecord): Promise<boolean>;
  admissionGeneration(): Promise<string>;
  counts(): LocalSyntheticCounts;
  setFault(fault: LocalSyntheticFault): void;
  dispose(): void;
}

function word(value: bigint): string { return BigInt.asUintN(256, value).toString(16).padStart(64, '0'); }
function memo(value: string): string {
  return word(BigInt((value.length - 2) / 2)) + value.slice(2).padEnd(Math.ceil((value.length - 2) / 64) * 64, '0');
}
function stageHash(record: RecoveryRecord): string {
  if (record.stage.type === 'intent') throw new Error('SYNTHETIC_SIGNED_RECORD_REQUIRED');
  return record.stage.type === 'signed' ? record.stage.hash : record.stage.state.hash;
}
function fixture(record: RecoveryRecord) {
  const hash = stageHash(record);
  if (inspectSyntheticTransaction(encodeSyntheticTransaction(record.transaction)).hash !== hash) throw new Error('SYNTHETIC_RECORD_HASH_MISMATCH');
  const blockNumber = '0x' + (BigInt(record.transaction.nonce) + 1n).toString(16);
  const blockHash = syntheticDescriptorHash({ label: 'LOCAL_SYNTHETIC_RECEIPT_BLOCK/1', hash, blockNumber });
  const finalizedBlockNumber = '0x' + (BigInt(blockNumber) + 1n).toString(16);
  const finalizedBlockHash = syntheticDescriptorHash({ label: 'LOCAL_SYNTHETIC_FINALIZED_ANCHOR/1', blockHash, finalizedBlockNumber });
  const expectation = record.expectation;
  const first = memo(expectation.outputs[0]?.memo ?? '0x');
  const second = memo(expectation.outputs[1]?.memo ?? '0x');
  const firstIndex = BigInt(expectation.sourceLeaves.length);
  const newRoot = BigInt(record.publicSignals[2] ?? '-1');
  const topics = [PAYOUT_TRANSACT_TOPIC, ...expectation.inputNullifiers.map((nf): string => '0x' + word(BigInt(nf)))];
  const data = '0x' + expectation.outputs.map((output): string => word(BigInt(output.leaf))).join('') + word(firstIndex) + word(newRoot) +
    word(record.kind === 'exit' ? BigInt(expectation.recipient) : 0n) + word(record.kind === 'exit' ? -BigInt(expectation.amountWei) : 0n) +
    word(0n) + word(0n) + word(320n) + word(320n + BigInt(first.length / 2)) + first + second;
  const log = { address: record.pool, removed: false, transactionHash: hash, blockHash, blockNumber,
    transactionIndex: '0x0', logIndex: '0x0', topics, data };
  const receipt = { transactionHash: hash, status: '0x1', blockHash, blockNumber, gasUsed: '0x3', effectiveGasPrice: '0x2',
    from: record.transaction.sender, to: record.pool, transactionIndex: '0x0', logs: [log] };
  const quantity = (value: string): string => '0x' + BigInt(value).toString(16);
  const tx = record.transaction;
  const transaction = { hash, blockHash, blockNumber, transactionIndex: '0x0', type: tx.pricing.type === 'legacy' ? '0x0' : '0x2',
    chainId: '0x61', from: tx.sender, to: tx.to, nonce: quantity(tx.nonce), value: quantity(tx.value), gas: quantity(tx.gasLimit), input: tx.data,
    ...Object.fromEntries(Object.entries(tx.pricing).filter(([key]): boolean => key !== 'type').map(([key, value]): [string, string] => [key, quantity(value)])) };
  const source = expectation.sourceLeaves.map(BigInt);
  const inserted = record.kind === 'payment' ? expectation.outputs.map((output, slot) => ({
    leaf: BigInt(output.leaf), memo: output.memo, index: source.length + slot })) : [];
  const history: ProductionHistory = { leaves: [...source, ...inserted.map((output): bigint => output.leaf)],
    outputs: [...source.map((leaf, index) => ({ leaf, index, memo: '0x' })), ...inserted],
    spent: new Set(expectation.inputNullifiers.filter((nf): boolean => nf !== '0')), tipHash: blockHash,
    transacts: [{ ...log, firstIndex, newRoot }] };
  return { hash, receipt, transaction, history, blockNumber, blockHash, finalizedBlockNumber, finalizedBlockHash };
}

class OperationAdmission extends SigningAdmission {
  private activeContext: SigningAdmissionOperationContext | null = null;
  private readonly operation: string;
  private readonly nonce: string;
  private readonly expected: RecoveryScope;
  constructor(environment: SigningAdmissionEnvironment, policy: ConstructorParameters<typeof SigningAdmission>[1],
    operation: string, nonce: string, expected: RecoveryScope) {
    super(environment, policy); this.operation = operation; this.nonce = nonce; this.expected = expected;
  }
  override async run<T>(namespace: string, callback: (assertOwned: () => void) => Promise<T>): Promise<T> {
    return await this.runOperation(namespace, { operation: this.operation, nonce: this.nonce, scope: this.expected }, async (context): Promise<T> => {
      if (context.generation !== this.nonce || BigInt(context.generation) >= 64n) throw new Error('SYNTHETIC_GENERATION_BUDGET');
      const route = syntheticRoute(this.operation);
      const prior = context.history.filter((entry) => syntheticRoute(entry.operation) === route);
      if (prior.length >= 5 || prior.length * 200 + 200 > 1000) throw new Error('SYNTHETIC_ROUTE_BUDGET');
      if (route !== 'unscoped') {
        const start = /^cs-([0-9]+)-/.exec(route)?.[1];
        if (start === undefined || BigInt(this.nonce) - BigInt(start) !== BigInt(prior.length)) throw new Error('SYNTHETIC_ROUTE_NONCE');
      }
      this.activeContext = context;
      try { return await callback(context.assertOwned); } finally { this.activeContext = null; }
    });
  }
  bindHash(hash: string): void {
    if (this.activeContext === null) throw new Error('SYNTHETIC_ADMISSION_NOT_ACTIVE');
    this.activeContext.bindSignedHash(hash);
  }
}

function syntheticRoute(operation: string): string {
  const match = /^(cs-[0-9]+-[0-9a-f-]{36})-(?:[1-4]|exit)$/.exec(operation);
  return match?.[1] ?? 'unscoped';
}

export async function createLocalSyntheticContext(options: LocalSyntheticOptions): Promise<LocalSyntheticContext> {
  if (typeof options.saveSigned !== 'function') throw new Error('SYNTHETIC_USER_WRITER_REQUIRED');
  const scope: RecoveryScope = Object.freeze({ chainId: '97', pool: POOL,
    runtimeHash: syntheticDescriptorHash({ label: 'LOCAL_SYNTHETIC_RUNTIME/1', chain: LOCAL_SYNTHETIC_POLICY.chain }),
    artifactHash: syntheticDescriptorHash({ label: 'LOCAL_SYNTHETIC_PROOF/1', wire: '256-zero-bytes', validProof: false }),
    applicationReleaseHash: options.applicationReleaseHash ?? syntheticDescriptorHash(LOCAL_SYNTHETIC_MANIFEST),
    executionPolicyHash: syntheticDescriptorHash(LOCAL_SYNTHETIC_POLICY) });
  if (!/^0x[0-9a-f]{64}$/.test(scope.applicationReleaseHash)) throw new Error('SYNTHETIC_APPLICATION_IDENTITY');
  const wallet = new ProductionPrivateWallet(IDENTITY);
  const recipient = new ProductionPrivateWallet(new Uint8Array(32).fill(22));
  const values = [...(options.noteValues ?? [600n, 500n])];
  if (values.length === 0 || values.length > 6 || values.some((value): boolean => typeof value !== 'bigint' || value <= 0n) ||
      values.reduce((sum, value): bigint => sum + value, 0n) > 10000n) throw new Error('SYNTHETIC_NOTE_CAP');
  const asset = poolAsset({ chainId: 97n, pool: POOL, token: ZERO });
  const keys = evmPoolKeys(zk, IDENTITY);
  const initial: ProductionHistory = { leaves: [], outputs: [], spent: new Set(),
    tipHash: syntheticDescriptorHash({ label: 'LOCAL_SYNTHETIC_GENESIS/1', values: values.map(String) }), transacts: [] };
  const leaves: bigint[] = []; const outputs: ProductionHistory['outputs'][number][] = [];
  for (const [index, value] of values.entries()) {
    const note = sealNote(zk, { to: keys, value, asset, e: BigInt(100 + index) });
    leaves.push(note.leaf, 0n);
    outputs.push({ leaf: note.leaf, index: index * 2, memo: '0x' + Array.from(note.memo, (byte): string => byte.toString(16).padStart(2, '0')).join('') },
      { leaf: 0n, index: index * 2 + 1, memo: '0x' });
  }
  let currentHistory = structuredClone(options.history ?? { ...initial, leaves, outputs });
  let fault: LocalSyntheticFault = 'success'; let disposed = false;
  const counts = { signs: 0, inspections: 0, sends: 0, releases: 0, proofs: 0, receiptReads: 0, historyReads: 0 };
  const assertActive = (): void => { if (disposed || fault === 'cancel') throw new Error('SYNTHETIC_CANCELLED'); };
  let environment = options.environment;
  if (environment === undefined) {
    if (typeof window === 'undefined') throw new Error('SYNTHETIC_ADMISSION_ENVIRONMENT_REQUIRED');
    environment = { locks: window.navigator.locks ?? null, storage: window.localStorage };
  }
  const selectedEnvironment = environment;
  const namespace = `97:${SENDER}`;
  const qualifyScope = async (expected: RecoveryScope): Promise<void> => {
    assertActive();
    if (JSON.stringify(expected) !== JSON.stringify(scope)) throw new Error('SYNTHETIC_SCOPE_MISMATCH');
  };
  const recordReader = (input?: RecoveryRecord): RecoveryReader => {
    let record = input === undefined ? null : parseRecoveryRecord(input);
    const exact = (): ReturnType<typeof fixture> => {
      assertActive(); if (record === null) throw new Error('SYNTHETIC_READER_RECORD_REQUIRED'); return fixture(record);
    };
    return Object.freeze({
      async qualify(value: RecoveryRecord): Promise<void> { await qualifyScope(scope); assertRecoveryScope(value, scope);
        if (input !== undefined && record !== null && JSON.stringify(record) !== JSON.stringify(parseRecoveryRecord(value))) throw new Error('SYNTHETIC_READER_BINDING');
        record = parseRecoveryRecord(value); fixture(record); },
      async readReceipt(hash: string): Promise<unknown> { counts.receiptReads++; const f = exact();
        if (hash !== f.hash) throw new Error('SYNTHETIC_READER_HASH');
        if (fault === 'unknown' || fault === 'pending') return null;
        return fault === 'wrong-event' ? { ...f.receipt, logs: [] } : structuredClone(f.receipt); },
      async readTransaction(hash: string): Promise<unknown> { const f = exact(); if (hash !== f.hash) throw new Error('SYNTHETIC_READER_HASH'); return structuredClone(f.transaction); },
      async readBlockHash(number: string): Promise<unknown> { const f = exact();
        if (fault === 'reorg') return initial.tipHash;
        return number === f.blockNumber ? f.blockHash : number === f.finalizedBlockNumber ? f.finalizedBlockHash : null; },
      async readHistory(block: { readonly number: string; readonly hash: string }): Promise<ProductionHistory> { counts.historyReads++; const f = exact();
        if (block.hash !== f.blockHash || block.number !== f.blockNumber) throw new Error('SYNTHETIC_HISTORY_ANCHOR');
        const history = structuredClone(f.history);
        if (fault === 'wrong-event') return { ...history, transacts: [] };
        const retainedHistory = { ...history, outputs: history.outputs.map((output) => {
          const retained = currentHistory.outputs.find((item): boolean => item.index === output.index && item.leaf === output.leaf);
          return output.memo === '0x' && retained !== undefined ? retained : output;
        }), spent: new Set([...currentHistory.spent, ...history.spent]) };
        if (record !== null && fault !== 'reorg' && retainedHistory.leaves.length >= currentHistory.leaves.length &&
            currentHistory.leaves.every((leaf, index): boolean => retainedHistory.leaves[index] === leaf) &&
            verifyRecoveredEffect(record, { status: 'confirmed', hash: f.hash, blockHash: f.blockHash, blockNumber: f.blockNumber,
              reservationWei: (BigInt(record.transaction.gasLimit) * 2n).toString(), feeWei: '6' }, f.receipt, retainedHistory)) {
          currentHistory = structuredClone(retainedHistory);
        }
        return retainedHistory; },
    });
  };
  let releaseRecord: RecoveryRecord | null = null;
  const policy = { scope, async qualifySuccess(binding: import('../tacit/signing-admission.ts').SigningAdmissionReleaseBinding,
    evidence: SigningAdmissionSuccessEvidence): Promise<SigningAdmissionSuccessEvidence | null> {
    const record = releaseRecord; if (record === null) return null;
    assertRecoveryScope(record, scope); const f = fixture(record);
    if (record.operation !== binding.operation || record.transaction.nonce !== binding.nonce || f.hash !== binding.hash) return null;
    const reader = recordReader(record); const recovered = createRecoveredPayout(record, reader, scope);
    const state = await recovered.reconcile();
    if (state.status !== 'confirmed' || !verifyRecoveredEffect(record, state, await reader.readReceipt(f.hash), await reader.readHistory({ number: f.blockNumber, hash: f.blockHash })) ||
        await reader.readBlockHash(f.finalizedBlockNumber) !== f.finalizedBlockHash || await reader.readBlockHash(f.blockNumber) !== f.blockHash) return null;
    const expected: SigningAdmissionSuccessEvidence = { ...binding, status: 'success', receiptBlockNumber: BigInt(f.blockNumber).toString(),
      receiptBlockHash: f.blockHash, finalizedBlockNumber: BigInt(f.finalizedBlockNumber).toString(), finalizedBlockHash: f.finalizedBlockHash };
    return JSON.stringify(expected) === JSON.stringify(evidence) ? expected : null;
  } };
  const releaseAdmission = new SigningAdmission(selectedEnvironment, policy);
  const authorities: SessionStorageAuthority[] = [];
  const adapters: PayoutRuntimeAdapter[] = [];
  const used = new Set<string>();
  const usedNonces = new Set<string>();
  const binding = (operationId: string, nonce: string, retainSigned?: (record: RecoveryRecord) => Promise<void>): PayoutExecutionBinding => {
    assertActive();
    if (!/^[a-z0-9-]{1,64}$/.test(operationId) || !/^(?:0|[1-9][0-9]*)$/.test(nonce) || BigInt(nonce) >= 64n ||
        used.size >= 64 || [...used].filter((id) => syntheticRoute(id) === syntheticRoute(operationId)).length >= 5 ||
        used.has(operationId) || usedNonces.has(nonce)) throw new Error('SYNTHETIC_OPERATION_CAP_OR_DUPLICATE');
    used.add(operationId); usedNonces.add(nonce);
    const authority = new SessionStorageAuthority(); authorities.push(authority);
    const lease = authority.acquire(); const records = new Map<string, string>();
    const caps = { chainId: '97', sender: SENDER, allowedRecipients: [POOL], allowDeployment: false,
      maxGas: 100n, maxGasPrice: 2n, maxValue: 10000n, maxFee: 200n, totalFee: 1000n, totalValue: 10000n, maxTransactions: 5 };
    const ledger = new PublicReleaseLedger({ getItem: (key): string | null => records.get(key) ?? null,
      setItem: (key, value): void => { records.set(key, value); } }, { chainId: '97', pool: POOL, release: operationId }, caps, lease.guard);
    const admission = new OperationAdmission(selectedEnvironment, policy, operationId, nonce, scope);
    let signedRecord: RecoveryRecord | null = null;
    const signer = new ControlledSigner({ async readBalance(): Promise<bigint> { assertActive(); return 10000n; },
      async sign(transaction): Promise<string> { assertActive(); counts.signs++; return encodeSyntheticTransaction(transaction); },
      async inspectSigned(raw) { assertActive(); counts.inspections++; return inspectSyntheticTransaction(raw); } }, caps, ledger);
    const dependencies: ControlledBroadcastDependencies = {
      hashSigned(raw): string { return inspectSyntheticTransaction(raw).hash; },
      async sendRaw(raw): Promise<string> { assertActive(); const inspected = inspectSyntheticTransaction(raw);
        if (signedRecord === null || inspected.hash !== stageHash(signedRecord) || JSON.stringify(inspected.transaction) !== JSON.stringify(signedRecord.transaction)) throw new Error('SYNTHETIC_SEND_BINDING');
        counts.sends++; const f = fixture(signedRecord);
        // Preserve authentic source memos/spent history; exact-record reload uses only supplied record effects.
        currentHistory = { ...f.history, outputs: [...currentHistory.outputs, ...f.history.outputs.slice(signedRecord.expectation.sourceLeaves.length)],
          spent: new Set([...currentHistory.spent, ...f.history.spent]) };
        if (fault === 'lost-response') throw new Error('SYNTHETIC_LOST_RESPONSE');
        return fault === 'wrong-hash' ? initial.tipHash : inspected.hash;
      },
      async readReceipt(hash): Promise<unknown> { if (signedRecord === null) throw new Error('SYNTHETIC_SIGNED_RECORD_REQUIRED'); return await recordReader(signedRecord).readReceipt(hash); },
      async readBlockHash(number): Promise<unknown> { if (signedRecord === null) throw new Error('SYNTHETIC_SIGNED_RECORD_REQUIRED'); return await recordReader(signedRecord).readBlockHash(number); },
    };
    return { signer, operationId, admission, recoveryScope: scope, qualifyScope,
      transaction: { chainId: '97', sender: SENDER, to: POOL, nonce, value: '0', gasLimit: '100', pricing: { type: 'legacy', gasPrice: '2' } }, dependencies,
      async saveSigned(record): Promise<BackupReadback> {
        assertActive(); fixture(record); admission.bindHash(stageHash(record)); signedRecord = record;
        const readback = await options.saveSigned(record); assertActive();
        // Validate exact possession before sequence persistence, all inside the admission lock.
        if (readback.userConfirmedIndependentBackup !== true || JSON.stringify(await decryptRecoveryRecord(readback.ciphertext, readback.passphrase)) !== JSON.stringify(record)) throw new Error('SYNTHETIC_SIGNED_READBACK');
        await retainSigned?.(record); assertActive(); return readback;
      },
      async readEffect(state) { if (signedRecord === null) throw new Error('SYNTHETIC_SIGNED_RECORD_REQUIRED');
        const reader = recordReader(signedRecord); const history = await reader.readHistory({ number: state.blockNumber, hash: state.blockHash });
        const receipt = await reader.readReceipt(state.hash);
        if (!verifyRecoveredEffect(signedRecord, state, receipt, history)) throw new Error('SYNTHETIC_EVENT_EFFECT_UNVERIFIED');
        return { history, publicExit: { receipt, transaction: await reader.readTransaction(state.hash) } }; },
    };
  };
  const proof = async (request: WitnessRequest): Promise<WorkerProof> => {
    assertActive(); counts.proofs++; return { wire: new Uint8Array(256), publicSignals: zk.buildWitness(request).publicSignals };
  };
  const api: typeof protectedTacit = {
    signing: 'LOCAL_SYNTHETIC/1 NOT LIVE', async authenticate(): Promise<void> { assertActive(); }, cancel(): void {}, status(): 'idle' { return 'idle'; },
    async history(): Promise<ProductionHistory> { assertActive(); return structuredClone(currentHistory); },
    async recover(_config, open) { assertActive(); const notes = currentHistory.outputs.flatMap((output) => {
      const note = open(output); return note === null || currentHistory.spent.has(note.nullifier.toString()) ? [] : [{ ...note, index: output.index, leaf: output.leaf }]; });
      return { notes, balance: notes.reduce((sum, note): bigint => sum + note.value, 0n), tipHash: currentHistory.tipHash, signing: 'blocked' }; },
    async preparePayment(_config, builder): Promise<WorkerProof> { return await proof(builder(structuredClone(currentHistory))); },
    async prepareExit(_config, builder): Promise<WorkerProof> { return await proof(builder(structuredClone(currentHistory))); },
    async prove(_pool, request): Promise<WorkerProof> { return await proof(request); },
  };
  const config = { pool: POOL, feeWei: 0n, fromBlock: '0x0', headSelector: '0x12345678', transactTopic: PAYOUT_TRANSACT_TOPIC };
  const context: LocalSyntheticContext = {
    label: 'LOCAL_SYNTHETIC/1', scope, wallet, walletAddress: wallet.address(), senderAddress: SENDER, recipientAddress: recipient.address(),
    defaultAmount: '0.0000000000000007', defaultBalanceWei: values.reduce((sum, value): bigint => sum + value, 0n), recoveryReader: recordReader(),
    createAdapter(operationId = 'payment-0', nonce = '0'): PayoutRuntimeAdapter {
      const adapter = new ProductionPayoutPreparation(api, wallet, config, binding(operationId, nonce)); adapters.push(adapter); return adapter;
    },
    reader: recordReader,
    recover(record): RecoveredPayout { assertRecoveryScope(record, scope); return createRecoveredPayout(record, recordReader(record), scope); },
    async admissionGeneration(): Promise<string> {
      assertActive(); const result = await releaseAdmission.readOperationResult(namespace);
      if (result.status === 'unresolved') throw new Error('SIGNING_ADMISSION_UNRESOLVED');
      return result.generation;
    },
    async terminal(record): Promise<boolean> {
      assertActive(); assertRecoveryScope(record, scope); const f = fixture(record);
      const terminal = await releaseAdmission.readTerminalOperation(namespace, { operation: record.operation,
        nonce: record.transaction.nonce, scope, generation: record.transaction.nonce, hash: f.hash });
      if (terminal === null) return false;
      const reader = recordReader(record); const recovered = createRecoveredPayout(record, reader, scope);
      if ((await recovered.reconcile()).status !== 'confirmed' || terminal.receiptBlockHash !== f.blockHash ||
          terminal.receiptBlockNumber !== BigInt(f.blockNumber).toString() || terminal.finalizedBlockHash !== f.finalizedBlockHash ||
          terminal.finalizedBlockNumber !== BigInt(f.finalizedBlockNumber).toString() ||
          await reader.readBlockHash(f.finalizedBlockNumber) !== f.finalizedBlockHash) throw new Error('SYNTHETIC_TERMINAL_REORG');
      return true;
    },
    async history(): Promise<ProductionHistory> { assertActive(); return structuredClone(currentHistory); },
    async execute(build, operationId, nonce, retainSigned): Promise<RecoveryRecord> {
      if (build.extData.extAmount !== 0n || build.quote.changeWei !== 0n || build.quote.balanceWei > 10000n ||
          build.request.leaves.some((leaf, index): boolean => currentHistory.leaves[index] !== leaf) || build.request.leaves.length !== currentHistory.leaves.length) throw new Error('SYNTHETIC_CONSOLIDATION_BUILD');
      const execution = binding(operationId, nonce, retainSigned);
      const transaction = { ...execution.transaction, data: payoutCalldata(POOL, build, await proof(build.request)) };
      const record = parseRecoveryRecord({ version: 2, ...scope, operation: operationId, kind: 'payment', transaction,
        publicSignals: build.publicSignals, expectation: { type: 'payment', recipient: wallet.address(), amountWei: build.quote.balanceWei.toString(),
          changeWei: '0', sourceLeaves: build.request.leaves.map(String), outputs: build.publicSignals.slice(9, 11).map((leaf, slot) => ({ leaf,
            memo: slot === 0 ? build.extData.memo0 : build.extData.memo1 })), inputNullifiers: build.publicSignals.slice(7, 9) }, stage: { type: 'intent' } });
      const backup = new OperationBackup(record, execution.saveSigned);
      await backup.acknowledge(await (options.saveIntent ?? options.saveSigned)(record)); assertActive();
      if (execution.admission === undefined) throw new Error('SYNTHETIC_ADMISSION_REQUIRED');
      execution.signer.bindOperationContinuity(operationId, backup, execution.admission);
      await execution.signer.broadcast(operationId, 'positive', transaction, execution.dependencies);
      return backup.record();
    },
    async release(record): Promise<void> {
      assertActive(); assertRecoveryScope(record, scope); const f = fixture(record);
      const retained = await releaseAdmission.readOperation(namespace);
      if (retained === null || retained.operation !== record.operation || retained.nonce !== record.transaction.nonce || retained.hash !== f.hash) throw new Error('SYNTHETIC_RELEASE_BINDING');
      if (releaseRecord !== null) throw new Error('SYNTHETIC_RELEASE_BUSY');
      releaseRecord = parseRecoveryRecord(record);
      try { await releaseAdmission.releaseOperation(namespace, retained, { ...retained, status: 'success',
        receiptBlockNumber: BigInt(f.blockNumber).toString(), receiptBlockHash: f.blockHash,
        finalizedBlockNumber: BigInt(f.finalizedBlockNumber).toString(), finalizedBlockHash: f.finalizedBlockHash }); counts.releases++; }
      finally { releaseRecord = null; }
    },
    counts(): LocalSyntheticCounts { return Object.freeze({ ...counts }); },
    setFault(value): void { if (!['success', 'lost-response', 'pending', 'unknown', 'reorg', 'wrong-event', 'wrong-hash', 'cancel'].includes(value)) throw new Error('SYNTHETIC_FAULT'); fault = value; },
    dispose(): void { if (disposed) return; disposed = true; for (const adapter of adapters) adapter.cancel(); for (const authority of authorities) authority.close(); },
  };
  return Object.freeze(context);
}

export const createLocalSynthetic: typeof createLocalSyntheticContext = createLocalSyntheticContext;
