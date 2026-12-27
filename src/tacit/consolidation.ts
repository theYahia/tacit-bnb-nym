import { poolAsset, extDataHash } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { ProductionHistory } from './production-core.ts';
import type { ProductionPrivateWallet, PrivatePayoutBuild } from './private-payout.ts';
import type { ProtectedRecovery } from './protected-lifecycle.ts';
import { parseRecoveryRecord, assertRecoveryScope } from './user-recovery.ts';
import type { RecoveryRecord, RecoveryScope } from './user-recovery.ts';
import { createRecoveredPayout } from '../protected/recovered-payout.ts';
import type { RecoveryReader } from '../protected/recovered-payout.ts';

const ZERO = '0x0000000000000000000000000000000000000000';
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const VMAX = 1n << 120n;
type Wallet = Pick<ProductionPrivateWallet, 'address' | 'open' | 'build'>;
type Note = ProtectedRecovery['notes'][number];

export interface ConsolidationLimits {
  readonly maxNotes: number;
  readonly maxSteps: number;
  readonly maxValueWei: bigint;
  readonly gasLimit: bigint;
  readonly maxGasPriceWei: bigint;
  readonly maxTotalGasWei: bigint;
}
export interface ConsolidationStep {
  readonly number: number;
  readonly pool: string;
  readonly recipient: string;
  readonly tipHash: string;
  readonly leaves: readonly bigint[];
  readonly notes: readonly Note[];
  readonly inputs: readonly Note[];
  readonly valueWei: bigint;
  readonly publicSignals: readonly string[];
  readonly memo0: string;
  readonly memo1: string;
  readonly gasLimit: bigint;
  readonly maxGasPriceWei: bigint;
  readonly reservationWei: bigint;
}
interface Progress {
  readonly completed: number;
  readonly reservedWei: bigint;
  readonly anchor: ConsolidationStep | null;
  readonly recoveryAnchor?: RecoveryRecord;
}
export type ConsolidationRecord =
  | (Progress & { readonly status: 'ready' | 'complete' })
  | (Progress & { readonly status: 'unknown'; readonly step: ConsolidationStep; readonly approval: string; readonly recovery?: RecoveryRecord });
export type ConsolidationResolution =
  | { readonly status: 'pending' | 'reverted' }
  | { readonly status: 'confirmed'; readonly history: ProductionHistory; readonly gasUsed: bigint; readonly gasPriceWei: bigint };
export interface ConsolidationDependencies {
  /** Must supply fresh, canonical history through the qualified protected lifecycle. */
  readonly history: () => Promise<ProductionHistory>;
  readonly estimateGas: (build: PrivatePayoutBuild) => Promise<bigint>;
  readonly approve: (exactManifest: string) => Promise<string>;
  /** Must durably record before acknowledging; failure prevents submission. */
  readonly record: (state: ConsolidationRecord) => Promise<void>;
  /** External adapter must bind proof/transaction bytes to this exact build and manifest. */
  readonly submitOnce: (build: PrivatePayoutBuild, step: ConsolidationStep, exactManifest: string) => Promise<void>;
  /** Must bind the recorded attempt to a confirmed canonical receipt and receipt-block history. */
  readonly reconcile: (step: ConsolidationStep, exactManifest: string) => Promise<ConsolidationResolution>;
  /** Omission retains only the legacy synthetic controller contract, not qualified transaction recovery. */
  readonly qualified?: QualifiedConsolidationAdapter;
}

interface QualifiedConsolidationBinding {
  readonly expectedScope: RecoveryScope;
  readonly reader: RecoveryReader;
  readonly operation: (step: ConsolidationStep, exactManifest: string) => string;
}
export interface LegacyQualifiedConsolidationAdapter extends QualifiedConsolidationBinding {
  /** Legacy fixture seam only. Preparation must not send. */
  readonly prepare: (build: PrivatePayoutBuild, step: ConsolidationStep, exactManifest: string) => Promise<RecoveryRecord>;
  readonly sendOnce: (record: RecoveryRecord, step: ConsolidationStep, exactManifest: string) => Promise<void>;
}
export interface AtomicQualifiedConsolidationAdapter extends QualifiedConsolidationBinding {
  /** Hold admission through signing, awaited exact retention, and the common sole-send path. */
  readonly execute: (build: PrivatePayoutBuild, step: ConsolidationStep, exactManifest: string,
    retainSigned: (record: RecoveryRecord) => Promise<void>) => Promise<void>;
}
export type QualifiedConsolidationAdapter = LegacyQualifiedConsolidationAdapter | AtomicQualifiedConsolidationAdapter;

export interface ConsolidationRecoveryInput {
  readonly step: ConsolidationStep;
  readonly record: unknown;
  readonly expectedScope: RecoveryScope;
  readonly expectedOperation: string;
  readonly recipient: string;
  readonly limits: ConsolidationLimits;
  readonly reader: RecoveryReader;
}

// Binding and read-only recovery only. Qualification is explicitly injected, never inferred from a callback.
export function createConsolidationRecovery(input: ConsolidationRecoveryInput): {
  readonly record: RecoveryRecord;
  readonly snapshot: ReturnType<typeof createRecoveredPayout>['snapshot'];
  readonly reconcile: () => Promise<ConsolidationResolution>;
} {
  const step = freezeStep(input.step);
  validateStep(step, input.expectedScope.pool, input.recipient, input.limits);
  const record = parseRecoveryRecord(input.record);
  assertRecoveryScope(record, input.expectedScope);
  const expected = record.expectation;
  const price = BigInt(record.transaction.pricing.type === 'legacy' ? record.transaction.pricing.gasPrice : record.transaction.pricing.maxFeePerGas);
  if (record.operation !== input.expectedOperation || record.kind !== 'payment' || expected.type !== 'payment' ||
      expected.recipient !== step.recipient || expected.amountWei !== step.valueWei.toString() || expected.changeWei !== '0' ||
      JSON.stringify(record.publicSignals) !== JSON.stringify(step.publicSignals) ||
      JSON.stringify(expected.sourceLeaves) !== JSON.stringify(step.leaves.map(String)) ||
      JSON.stringify(expected.inputNullifiers) !== JSON.stringify(step.inputs.map((note) => note.nullifier.toString())) ||
      JSON.stringify(expected.outputs) !== JSON.stringify([{ leaf: step.publicSignals[9], memo: step.memo0 }, { leaf: '0', memo: step.memo1 }]) ||
      BigInt(record.transaction.gasLimit) !== step.gasLimit || price !== step.maxGasPriceWei ||
      step.reservationWei !== BigInt(record.transaction.gasLimit) * price) throw new Error('CONSOLIDATION_RECOVERY_BINDING');
  const reader = Object.freeze({ qualify: input.reader.qualify.bind(input.reader),
    readTransaction: input.reader.readTransaction.bind(input.reader), readBlockHash: input.reader.readBlockHash.bind(input.reader),
    readReceipt: input.reader.readReceipt.bind(input.reader), readHistory: input.reader.readHistory.bind(input.reader) });
  let history: ProductionHistory | null = null;
  let receipt: unknown;
  let busy = false;
  const recovered = createRecoveredPayout(record, {
    qualify: reader.qualify.bind(reader), readTransaction: reader.readTransaction.bind(reader),
    readBlockHash: reader.readBlockHash.bind(reader),
    readReceipt: async (hash): Promise<unknown> => { receipt = structuredClone(await reader.readReceipt(hash)); return receipt; },
    readHistory: async (block): Promise<ProductionHistory> => { history = structuredClone(await reader.readHistory(block)); return history; },
  }, input.expectedScope);
  return Object.freeze({ record, snapshot: recovered.snapshot, reconcile: async (): Promise<ConsolidationResolution> => {
    if (busy) throw new Error('CONSOLIDATION_BLOCKED');
    busy = true;
    try {
    history = null; receipt = undefined;
    const state = await recovered.reconcile();
    if (state.status === 'unknown') return Object.freeze({ status: 'pending' });
    if (state.status === 'reverted') return Object.freeze({ status: 'reverted' });
    if (state.status !== 'confirmed' || history === null || typeof receipt !== 'object' || receipt === null)
      throw new Error('CONSOLIDATION_RECOVERY_EFFECT');
    return Object.freeze({ status: 'confirmed', history, gasUsed: BigInt(String(Reflect.get(receipt, 'gasUsed'))),
      gasPriceWei: BigInt(String(Reflect.get(receipt, 'effectiveGasPrice'))) });
    } finally { busy = false; }
  } });
}

export function consolidationManifest(step: ConsolidationStep): string {
  return JSON.stringify(step, (_key: string, value: unknown): unknown => typeof value === 'bigint' ? value.toString() : value);
}

function freezeStep(step: ConsolidationStep): ConsolidationStep {
  return Object.freeze({ ...step, leaves: Object.freeze([...step.leaves]),
    notes: Object.freeze(step.notes.map((note) => Object.freeze({ ...note }))),
    inputs: Object.freeze(step.inputs.map((note) => Object.freeze({ ...note }))),
    publicSignals: Object.freeze([...step.publicSignals]) });
}

function recover(wallet: Wallet, history: ProductionHistory, pool: string): readonly Note[] {
  const asset = poolAsset({ chainId: 97n, pool, token: ZERO });
  if (!/^0x[0-9a-fA-F]{64}$/.test(history.tipHash) || history.leaves.length % 2 !== 0 ||
      history.leaves.some((leaf) => typeof leaf !== 'bigint' || leaf < 0n || leaf >= FIELD) ||
      history.outputs.length !== history.leaves.length) throw new Error('CONSOLIDATION_HISTORY');
  const indices = new Set<number>();
  const nullifiers = new Set<bigint>();
  const notes: Note[] = [];
  for (const nf of history.spent) {
    if (!/^[1-9][0-9]*$/.test(nf) || BigInt(nf) >= FIELD) throw new Error('CONSOLIDATION_HISTORY');
  }
  for (const output of history.outputs) {
    if (!Number.isSafeInteger(output.index) || output.index < 0 || indices.has(output.index) ||
        history.leaves[output.index] !== output.leaf) throw new Error('CONSOLIDATION_HISTORY');
    indices.add(output.index);
    const opened = wallet.open({ ...output }, asset);
    if (opened === null || output.leaf === 0n) continue;
    if (typeof opened.value !== 'bigint' || opened.value <= 0n || opened.value >= VMAX ||
        typeof opened.nullifier !== 'bigint' || opened.nullifier <= 0n || opened.nullifier >= FIELD ||
        nullifiers.has(opened.nullifier)) throw new Error('CONSOLIDATION_NOTE');
    nullifiers.add(opened.nullifier);
    if (!history.spent.has(opened.nullifier.toString())) notes.push(Object.freeze({ ...opened, index: output.index, leaf: output.leaf }));
  }
  return Object.freeze(notes.sort((left, right): number => left.value === right.value ? left.index - right.index : left.value > right.value ? -1 : 1));
}

function validateStep(step: ConsolidationStep, pool: string, recipient: string, limits: ConsolidationLimits): void {
  if (step.pool !== pool || step.recipient !== recipient || !Number.isSafeInteger(step.number) || step.number < 1 ||
      step.number > limits.maxSteps || !/^0x[0-9a-fA-F]{64}$/.test(step.tipHash) ||
      step.notes.length <= 2 || step.notes.length > limits.maxNotes || step.inputs.length !== 2 ||
      step.leaves.length % 2 !== 0 || step.leaves.some((leaf) => typeof leaf !== 'bigint' || leaf < 0n || leaf >= FIELD) ||
      step.gasLimit !== limits.gasLimit || step.maxGasPriceWei !== limits.maxGasPriceWei ||
      step.reservationWei !== limits.gasLimit * limits.maxGasPriceWei ||
      step.publicSignals.length !== 11 || step.publicSignals.some((signal) => !/^(?:0|[1-9][0-9]*)$/.test(signal) || BigInt(signal) >= FIELD) ||
      !/^0x[0-9a-fA-F]{130}$/.test(step.memo0) || step.memo1 !== '0x' || step.publicSignals[10] !== '0' ||
      step.publicSignals[9] === '0') throw new Error('CONSOLIDATION_STEP');
  const hash = extDataHash({ chainId: 97n, pool, recipient: ZERO, extAmount: 0n,
    relayer: ZERO, fee: 0n, memo0: step.memo0, memo1: step.memo1 });
  if (step.publicSignals[3] !== step.leaves.length.toString() || step.publicSignals[4] !== '0' ||
      step.publicSignals[5] !== hash.toString() ||
      step.publicSignals[6] !== poolAsset({ chainId: 97n, pool, token: ZERO }).toString()) throw new Error('CONSOLIDATION_STEP');
  const indices = new Set<number>();
  const nfs = new Set<bigint>();
  for (const note of step.notes) {
    if (!Number.isSafeInteger(note.index) || note.index < 0 || step.leaves[note.index] !== note.leaf ||
        note.leaf <= 0n || typeof note.value !== 'bigint' || note.value <= 0n || note.value >= VMAX ||
        typeof note.nullifier !== 'bigint' || note.nullifier <= 0n || note.nullifier >= FIELD ||
        indices.has(note.index) || nfs.has(note.nullifier)) throw new Error('CONSOLIDATION_STEP');
    indices.add(note.index); nfs.add(note.nullifier);
  }
  if (step.inputs.some((note, index) => {
    const expected = step.notes[index];
    return expected === undefined || consolidationManifestNote(note) !== consolidationManifestNote(expected) ||
      step.publicSignals[7 + index] !== note.nullifier.toString();
  }) || step.valueWei !== step.inputs.reduce((sum, note): bigint => sum + note.value, 0n) ||
      step.valueWei >= VMAX || step.notes.reduce((sum, note): bigint => sum + note.value, 0n) > limits.maxValueWei) throw new Error('CONSOLIDATION_STEP');
}

function consolidationManifestNote(note: Note): string {
  return `${note.index}:${note.leaf}:${note.value}:${note.nullifier}`;
}

function matchesInput(input: unknown, note: Note | undefined): boolean {
  return typeof input === 'object' && input !== null && note !== undefined &&
    Reflect.get(input, 'index') === note.index && Reflect.get(input, 'v') === note.value;
}

function effect(wallet: Wallet, history: ProductionHistory, step: ConsolidationStep): boolean {
  const notes = recover(wallet, history, step.pool);
  if (step.leaves.some((leaf, index) => history.leaves[index] !== leaf) ||
      step.inputs.some((note) => !history.spent.has(note.nullifier.toString()))) return false;
  for (let slot = 0; slot < 2; slot++) {
    const index = step.leaves.length + slot;
    const leaf = BigInt(step.publicSignals[9 + slot]);
    if (history.leaves[index] !== leaf || !history.outputs.some((output) => output.index === index &&
        output.leaf === leaf && output.memo === (slot === 0 ? step.memo0 : step.memo1))) return false;
  }
  const merged = notes.find((note) => note.index === step.leaves.length);
  const remaining = step.notes.filter((note) => !step.inputs.some((input) => input.nullifier === note.nullifier));
  return merged?.value === step.valueWei && merged.leaf === BigInt(step.publicSignals[9]) &&
    notes.length === step.notes.length - 1 && remaining.every((note) => notes.some((item) =>
      consolidationManifestNote(item) === consolidationManifestNote(note))) &&
    notes.reduce((sum, note): bigint => sum + note.value, 0n) === step.notes.reduce((sum, note): bigint => sum + note.value, 0n);
}

// One explicit call per step. No loop, signer, key creation, network, automatic retry or persistence backend.
export class SequentialSelfConsolidation {
  private state: ConsolidationRecord;
  private busy = false;
  private readonly wallet: Wallet;
  private readonly pool: string;
  private readonly recipient: string;
  private readonly limits: ConsolidationLimits;
  private readonly dependencies: ConsolidationDependencies;
  private recovery: ReturnType<typeof createConsolidationRecovery> | null = null;

  constructor(wallet: Wallet, pool: string, limits: ConsolidationLimits, dependencies: ConsolidationDependencies,
    restored: ConsolidationRecord = { status: 'ready', completed: 0, reservedWei: 0n, anchor: null }) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(pool) || BigInt(pool) === 0n ||
        !Number.isSafeInteger(limits.maxNotes) || limits.maxNotes < 3 ||
        !Number.isSafeInteger(limits.maxSteps) || limits.maxSteps < 1 ||
        [limits.maxValueWei, limits.gasLimit, limits.maxGasPriceWei, limits.maxTotalGasWei].some((value) => typeof value !== 'bigint' || value <= 0n) ||
        limits.maxValueWei >= VMAX) throw new Error('CONSOLIDATION_LIMITS');
    this.wallet = wallet; this.pool = pool; this.recipient = wallet.address();
    this.limits = Object.freeze({ ...limits });
    this.dependencies = Object.freeze({ ...dependencies, ...(dependencies.qualified === undefined ? {} : {
      qualified: Object.freeze({ ...dependencies.qualified, expectedScope: Object.freeze({ ...dependencies.qualified.expectedScope }) }),
    }) });
    let copy = structuredClone(restored);
    if (!['ready', 'complete', 'unknown'].includes(copy.status) || !Number.isSafeInteger(copy.completed) ||
        copy.completed < 0 || copy.completed > limits.maxSteps || typeof copy.reservedWei !== 'bigint' ||
        copy.reservedWei !== BigInt(copy.completed + (copy.status === 'unknown' ? 1 : 0)) * limits.gasLimit * limits.maxGasPriceWei ||
        copy.reservedWei > limits.maxTotalGasWei || (copy.completed === 0) !== (copy.anchor === null)) throw new Error('CONSOLIDATION_RECORD');
    if (copy.anchor !== null) {
      validateStep(copy.anchor, pool, this.recipient, limits);
      if (copy.anchor.number !== copy.completed) throw new Error('CONSOLIDATION_RECORD');
      if (this.dependencies.qualified !== undefined && copy.recoveryAnchor === undefined)
        throw new Error('CONSOLIDATION_QUALIFIED_ANCHOR_REQUIRED');
    }
    if (copy.recoveryAnchor !== undefined) {
      if (copy.anchor === null) throw new Error('CONSOLIDATION_RECORD');
      copy = { ...copy, recoveryAnchor: this.bindRecovery(copy.anchor, copy.recoveryAnchor).record };
    }
    if (copy.status === 'unknown') {
      validateStep(copy.step, pool, this.recipient, limits);
      if (copy.step.number !== copy.completed + 1 || copy.approval !== consolidationManifest(copy.step)) throw new Error('CONSOLIDATION_RECORD');
      if (copy.recovery !== undefined) {
        this.recovery = this.bindRecovery(copy.step, copy.recovery);
        copy = { ...copy, recovery: this.recovery.record };
      }
      this.state = Object.freeze({ ...copy, anchor: copy.anchor === null ? null : freezeStep(copy.anchor), step: freezeStep(copy.step) });
    } else this.state = Object.freeze({ ...copy, anchor: copy.anchor === null ? null : freezeStep(copy.anchor) });
  }

  snapshot(): ConsolidationRecord { return this.state; }

  private bindRecovery(step: ConsolidationStep, record: RecoveryRecord): ReturnType<typeof createConsolidationRecovery> {
    const adapter = this.dependencies.qualified;
    if (adapter === undefined) throw new Error('CONSOLIDATION_QUALIFIED_ADAPTER_REQUIRED');
    return createConsolidationRecovery({ step, record, expectedScope: adapter.expectedScope,
      expectedOperation: adapter.operation(step, consolidationManifest(step)), recipient: this.recipient,
      limits: this.limits, reader: adapter.reader });
  }

  async next(): Promise<ConsolidationRecord> {
    if (this.busy || this.state.status !== 'ready') throw new Error('CONSOLIDATION_BLOCKED');
    this.busy = true;
    try {
      if (this.state.recoveryAnchor !== undefined && this.state.anchor !== null &&
          (await this.bindRecovery(this.state.anchor, this.state.recoveryAnchor).reconcile()).status !== 'confirmed')
        throw new Error('CONSOLIDATION_REORG');
      const history = structuredClone(await this.dependencies.history());
      if (this.state.anchor !== null && !effect(this.wallet, history, this.state.anchor)) throw new Error('CONSOLIDATION_REORG');
      const notes = recover(this.wallet, history, this.pool);
      if (notes.length <= 2) {
        const complete: ConsolidationRecord = Object.freeze({ ...this.state, status: 'complete' });
        await this.dependencies.record(complete); this.state = complete; return this.state;
      }
      const reservationWei = this.limits.gasLimit * this.limits.maxGasPriceWei;
      if (notes.length > this.limits.maxNotes || notes.length - 2 > this.limits.maxSteps - this.state.completed ||
          notes.reduce((sum, note): bigint => sum + note.value, 0n) > this.limits.maxValueWei ||
          this.state.reservedWei + BigInt(notes.length - 2) * reservationWei > this.limits.maxTotalGasWei) throw new Error('CONSOLIDATION_BUDGET');
      const inputs = notes.slice(0, 2);
      const valueWei = inputs.reduce((sum, note): bigint => sum + note.value, 0n);
      const amount = `${valueWei / 10n ** 18n}.${(valueWei % 10n ** 18n).toString().padStart(18, '0')}`;
      const build = this.wallet.build(structuredClone(history), { recipient: this.recipient, amount, amountWei: valueWei }, 'payment', this.pool, 0n);
      const request = build.request;
      const output = request.outputs[0];
      const asset = poolAsset({ chainId: 97n, pool: this.pool, token: ZERO });
      const hash = extDataHash({ chainId: 97n, pool: this.pool, ...build.extData });
      if (build.quote.balanceWei !== valueWei || build.quote.changeWei !== 0n || build.quote.feeWei !== 0n ||
          build.extData.extAmount !== 0n || build.extData.fee !== 0n || build.extData.recipient !== ZERO ||
          build.extData.relayer !== ZERO || request.extAmount !== 0n || request.fee !== 0n ||
          request.asset !== asset || request.extDataHash !== hash || build.publicSignals[4] !== '0' ||
          build.publicSignals[5] !== hash.toString() || build.publicSignals[6] !== asset.toString() ||
          build.publicSignals[3] !== history.leaves.length.toString() ||
          typeof output !== 'object' || output === null || Reflect.get(output, 'v') !== valueWei ||
          request.outputs.length !== 2 || request.outputs[1] !== null || request.inputs.length !== 2 ||
          request.inputs.some((input, index) => !matchesInput(input, inputs[index])) ||
          request.leaves.length !== history.leaves.length ||
          request.leaves.some((leaf, index) => leaf !== history.leaves[index])) throw new Error('CONSOLIDATION_BUILD');
      const gas = await this.dependencies.estimateGas(build);
      if (typeof gas !== 'bigint' || gas <= 0n || gas > this.limits.gasLimit) throw new Error('CONSOLIDATION_GAS');
      const step = freezeStep({ number: this.state.completed + 1, pool: this.pool, recipient: this.recipient,
        tipHash: history.tipHash, leaves: history.leaves, notes, inputs, valueWei, publicSignals: build.publicSignals,
        memo0: build.extData.memo0, memo1: build.extData.memo1, gasLimit: this.limits.gasLimit,
        maxGasPriceWei: this.limits.maxGasPriceWei, reservationWei });
      validateStep(step, this.pool, this.recipient, this.limits);
      const manifest = consolidationManifest(step);
      if (await this.dependencies.approve(manifest) !== manifest) throw new Error('CONSOLIDATION_APPROVAL');
      const fresh = structuredClone(await this.dependencies.history());
      const freshNotes = recover(this.wallet, fresh, this.pool);
      if (fresh.tipHash !== step.tipHash || fresh.leaves.length !== step.leaves.length ||
          step.leaves.some((leaf, index) => fresh.leaves[index] !== leaf) ||
          freshNotes.length !== notes.length || freshNotes.some((note, index) =>
            consolidationManifestNote(note) !== consolidationManifestNote(notes[index]))) throw new Error('CONSOLIDATION_STALE');
      this.state = Object.freeze({ ...this.state, status: 'unknown', step, approval: manifest,
        reservedWei: this.state.reservedWei + reservationWei });
      this.recovery = null;
      await this.dependencies.record(this.state);
      const adapter = this.dependencies.qualified;
      if (adapter === undefined) await this.dependencies.submitOnce(build, step, manifest);
      else {
        let retained = false;
        const retainSigned = async (record: RecoveryRecord): Promise<void> => {
          if (retained) throw new Error('CONSOLIDATION_SIGNED_RECORD_ALREADY_RETAINED');
          retained = true;
          const recovery = this.bindRecovery(step, record);
          if (recovery.record.stage.type !== 'signed') throw new Error('CONSOLIDATION_SIGNED_STAGE_REQUIRED');
          this.recovery = recovery;
          this.state = Object.freeze({ ...this.state, recovery: this.recovery.record });
          await this.dependencies.record(this.state);
        };
        if ('execute' in adapter) {
          await adapter.execute(build, step, manifest, retainSigned);
          if (!retained) throw new Error('CONSOLIDATION_SIGNED_STAGE_REQUIRED');
        } else {
          await retainSigned(await adapter.prepare(build, step, manifest));
          const state = this.state;
          if (state.status !== 'unknown' || state.recovery === undefined) throw new Error('CONSOLIDATION_SIGNED_STAGE_REQUIRED');
          await adapter.sendOnce(state.recovery, step, manifest);
        }
      }
      return this.state;
    } finally { this.busy = false; }
  }

  async reconcile(): Promise<ConsolidationRecord> {
    if (this.busy || this.state.status !== 'unknown') throw new Error('CONSOLIDATION_BLOCKED');
    this.busy = true;
    try {
      if (this.dependencies.qualified !== undefined && this.recovery === null)
        throw new Error('RECOVERY_TRANSACTION_IDENTITY_UNKNOWN');
      const resolution = this.recovery === null ? await this.dependencies.reconcile(this.state.step, this.state.approval) :
        await this.recovery.reconcile();
      if (resolution.status !== 'confirmed') return this.state;
      const history = structuredClone(resolution.history);
      if (typeof resolution.gasUsed !== 'bigint' || resolution.gasUsed <= 0n || resolution.gasUsed > this.state.step.gasLimit ||
          typeof resolution.gasPriceWei !== 'bigint' || resolution.gasPriceWei < 0n || resolution.gasPriceWei > this.state.step.maxGasPriceWei ||
          !effect(this.wallet, history, this.state.step)) throw new Error('CONSOLIDATION_EFFECT');
      const ready: ConsolidationRecord = Object.freeze({ status: this.state.step.notes.length - 1 <= 2 ? 'complete' : 'ready',
        completed: this.state.step.number, reservedWei: this.state.reservedWei, anchor: this.state.step,
        ...(this.state.recovery === undefined ? {} : { recoveryAnchor: this.state.recovery }) });
      await this.dependencies.record(ready); this.state = ready; return this.state;
    } finally { this.busy = false; }
  }
}
