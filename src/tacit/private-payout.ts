import { makeEvmPoolZk, poolAsset, extDataHash } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { WitnessRequest, PrivateInput, PrivateOutput, PrivateZkOptions } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote, openNote, recipientOf, verifyPayment } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import type { EvmPoolKeys } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import type { ProductionHistory } from './production-core.ts';
import type { RecoveredNote } from './protected-lifecycle.ts';
import type { PayoutRequest } from '../protected/payout-desk.ts';
import type { PayoutOperation, PayoutQuote } from '../protected/payout-runtime.ts';

const ZERO = '0x0000000000000000000000000000000000000000';
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const SCALAR = 115792089237316195423570985008687907852837564279074904382605163141518161494337n;
const VMAX = 1n << 120n;
const zk = makeEvmPoolZk<PrivateZkOptions>({ poseidon(values): bigint {
  switch (values.length) {
    case 2: return poseidon2(values);
    case 3: return poseidon3(values);
    case 4: return poseidon4(values);
    case 5: return poseidon5(values);
    case 7: return poseidon7(values);
    default: throw new Error('POSEIDON_ARITY');
  }
} });

export interface PrivatePayoutExtData {
  readonly recipient: string;
  readonly extAmount: bigint;
  readonly relayer: string;
  readonly fee: bigint;
  readonly memo0: string;
  readonly memo1: string;
}
export interface PrivatePayoutBuild {
  readonly request: WitnessRequest;
  readonly quote: PayoutQuote;
  readonly extData: PrivatePayoutExtData;
  readonly publicSignals: readonly string[];
  /** Checks private payment effects only, not a public exit transfer or chain provenance. */
  verifyEffect(history: ProductionHistory): boolean;
}

export interface PrivatePaymentWithReceipt {
  readonly build: PrivatePayoutBuild;
  readonly paymentEphemeralHex: string;
  readonly recipientLeafIndex: number;
  readonly recipientLeafHex: string;
  readonly recipientMemo: string;
}

export interface PublicExitHistoryEvent {
  readonly address: string;
  readonly blockHash: string;
  readonly blockNumber: string;
  readonly transactionHash: string;
  readonly transactionIndex: string;
  readonly logIndex: string;
  readonly firstIndex: bigint;
  readonly newRoot: bigint;
  readonly data: string;
  readonly topics: readonly string[];
}

// Requires events retained by the canonical history reader, not caller-asserted effects.
export function verifyPublicExitHistory(
  history: ProductionHistory & { readonly transacts: readonly PublicExitHistoryEvent[] },
  event: PublicExitHistoryEvent, witnessLeaves: readonly bigint[],
): boolean {
  try {
    const canonical = snapshotHistory(history);
    const quantity = /^0x(?:0|[1-9a-f][0-9a-f]*)$/;
    if (event.blockHash !== canonical.tipHash || !/^0x[0-9a-f]{40}$/.test(event.address) ||
        !/^0x[0-9a-f]{64}$/.test(event.transactionHash) ||
        ![event.blockNumber, event.transactionIndex, event.logIndex].every((value) => quantity.test(value)) ||
        typeof event.firstIndex !== 'bigint' || event.firstIndex < BigInt(witnessLeaves.length) ||
        event.firstIndex > BigInt(canonical.leaves.length) || event.firstIndex % 2n !== 0n ||
        event.firstIndex > 2n ** 32n || typeof event.newRoot !== 'bigint' ||
        event.newRoot < 0n || event.newRoot >= FIELD || witnessLeaves.length % 2 !== 0 ||
        witnessLeaves.some((leaf, index) => canonical.leaves[index] !== leaf) ||
        !/^0x[0-9a-f]+$/.test(event.data) || event.data.length < 642 ||
        event.topics.length !== 3 || event.topics.some((topic) => !/^0x[0-9a-f]{64}$/.test(topic))) return false;
    const body = event.data.slice(2);
    if (BigInt('0x' + body.slice(0, 64)) !== 0n || BigInt('0x' + body.slice(64, 128)) !== 0n ||
        BigInt('0x' + body.slice(128, 192)) !== event.firstIndex ||
        BigInt('0x' + body.slice(192, 256)) !== event.newRoot) return false;
    const matches = history.transacts.filter((item) => item.blockHash === event.blockHash &&
      item.blockNumber === event.blockNumber && item.transactionIndex === event.transactionIndex &&
      item.logIndex === event.logIndex);
    const retained = matches[0];
    if (matches.length !== 1 || retained === undefined || retained.address !== event.address ||
        retained.transactionHash !== event.transactionHash || retained.firstIndex !== event.firstIndex ||
        retained.newRoot !== event.newRoot || retained.data !== event.data ||
        retained.topics.length !== event.topics.length ||
        retained.topics.some((topic, index) => topic !== event.topics[index])) return false;
    // Zero-output exits leave the event-time head unchanged, even before later inserts in the block.
    return zk.tree(canonical.leaves.slice(0, Number(event.firstIndex))).root === event.newRoot;
  } catch { return false; }
}

function hex(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (byte): string => byte.toString(16).padStart(2, '0')).join('');
}
function snapshotHistory(history: ProductionHistory): ProductionHistory {
  const copy = { leaves: [...history.leaves], tipHash: history.tipHash, spent: new Set(history.spent),
    outputs: history.outputs.map((output) => ({ ...output })),
    transacts: Object.freeze(history.transacts.map((event) => Object.freeze({ ...event, topics: Object.freeze([...event.topics]) }))) };
  if (!/^0x[0-9a-fA-F]{64}$/.test(copy.tipHash) || copy.leaves.length % 2 !== 0 ||
      copy.leaves.some((leaf) => typeof leaf !== 'bigint' || leaf < 0n || leaf >= FIELD) ||
      copy.outputs.length !== copy.leaves.length) throw new Error('PRIVATE_HISTORY');
  const indices = new Set<number>();
  for (const output of copy.outputs) {
    if (!Number.isSafeInteger(output.index) || output.index < 0 || indices.has(output.index) ||
        copy.leaves[output.index] !== output.leaf || !/^0x(?:[0-9a-fA-F]{2})*$/.test(output.memo)) throw new Error('PRIVATE_HISTORY');
    indices.add(output.index);
  }
  for (const nf of copy.spent) if (!/^[1-9][0-9]*$/.test(nf) || BigInt(nf) >= FIELD) throw new Error('PRIVATE_HISTORY');
  return copy;
}

// Preparation only: no identity creation, storage, signer, network or authority installation.
export class ProductionPrivateWallet {
  readonly #keys: EvmPoolKeys;
  readonly #usedEphemeral = new Set<bigint>();

  constructor(identity: Uint8Array) {
    if (!(identity instanceof Uint8Array) || identity.length !== 32) throw new Error('PRIVATE_IDENTITY');
    this.#keys = evmPoolKeys(zk, new Uint8Array(identity));
  }
  address(): string { return this.#keys.address; }
  open(output: ProductionHistory['outputs'][number], asset: bigint): RecoveredNote | null {
    const item = { ...output, asset };
    if (!Number.isSafeInteger(item.index) || item.index < 0 || item.index >= 2 ** 32 ||
        typeof asset !== 'bigint' || asset < 0n || asset >= FIELD || typeof item.leaf !== 'bigint' ||
        item.leaf <= 0n || item.leaf >= FIELD || !/^0x[0-9a-fA-F]{130}$/.test(item.memo)) return null;
    const note = openNote(zk, this.#keys, item);
    return note === null ? null : { value: note.v, nullifier: zk.nullifier(note.nk, item.leaf, item.index) };
  }
  private ephemeral(): bigint {
    for (;;) {
      let scalar = 0n;
      for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(32))) scalar = scalar * 256n + BigInt(byte);
      if (scalar > 0n && scalar < SCALAR && !this.#usedEphemeral.has(scalar)) {
        this.#usedEphemeral.add(scalar);
        return scalar;
      }
    }
  }
  build(history: ProductionHistory, request: PayoutRequest, operation: PayoutOperation, pool: string, feeWei: bigint,
    chainId: bigint = 97n, token: string = ZERO, relayer: string = ZERO): PrivatePayoutBuild {
    return this.#buildInternal(history, request, operation, pool, feeWei, chainId, token, relayer).build;
  }
  buildPaymentWithReceipt(history: ProductionHistory, request: PayoutRequest, pool: string, feeWei: bigint,
    chainId: bigint = 97n, token: string = ZERO, relayer: string = ZERO): PrivatePaymentWithReceipt {
    const out = this.#buildInternal(history, request, 'payment', pool, feeWei, chainId, token, relayer);
    return Object.freeze({
      build: out.build,
      paymentEphemeralHex: '0x' + out.paymentE.toString(16).padStart(64, '0'),
      recipientLeafIndex: out.recipientLeafIndex,
      recipientLeafHex: '0x' + out.recipientLeaf.toString(16).padStart(64, '0'),
      recipientMemo: out.recipientMemo,
    });
  }
  #buildInternal(history: ProductionHistory, request: PayoutRequest, operation: PayoutOperation, pool: string, feeWei: bigint,
    chainId: bigint = 97n, token: string = ZERO, relayer: string = ZERO): {
      readonly build: PrivatePayoutBuild;
      readonly paymentE: bigint;
      readonly recipientLeafIndex: number;
      readonly recipientLeaf: bigint;
      readonly recipientMemo: string;
    } {
    if (chainId !== 97n && chainId !== 1337n) throw new Error('PRIVATE_REQUEST');
    history = snapshotHistory(history);
    request = { recipient: request.recipient, amount: request.amount, amountWei: request.amountWei };
    if (!/^0x[0-9a-fA-F]{40}$/.test(pool) || BigInt(pool) === 0n || !/^0x[0-9a-fA-F]{40}$/.test(token) ||
        !/^0x[0-9a-fA-F]{40}$/.test(relayer) ||
        operation !== 'payment' && operation !== 'exit' || typeof feeWei !== 'bigint' || feeWei < 0n || feeWei >= VMAX ||
        typeof request.amountWei !== 'bigint' || request.amountWei <= 0n || request.amountWei >= VMAX ||
        !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/.test(request.amount) || request.amount.length > 56) throw new Error('PRIVATE_REQUEST');
    const [whole, fraction = ''] = request.amount.split('.');
    if (BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, '0')) !== request.amountWei) throw new Error('PRIVATE_REQUEST');
    // A fee without an explicitly qualified non-zero relayer would revert in TacitEvmPool.
    if (feeWei !== 0n && BigInt(relayer) === 0n) throw new Error('PRIVATE_RELAYER_REQUIRED');
    if (operation === 'payment') {
      if (!request.recipient.startsWith('bp1') || request.recipient.trim() !== request.recipient) throw new Error('PRIVATE_RECIPIENT');
      recipientOf(this.#keys, request.recipient);
    } else if (!/^0x[0-9a-fA-F]{40}$/.test(request.recipient) || BigInt(request.recipient) === 0n) throw new Error('PRIVATE_RECIPIENT');
    const asset = poolAsset({ chainId, pool, token });
    const owned: (PrivateInput & { readonly nf: bigint })[] = [];
    const nullifiers = new Set<string>();
    for (const output of history.outputs) {
      const recovered = this.open(output, asset);
      if (recovered === null || history.spent.has(recovered.nullifier.toString())) continue;
      if (nullifiers.has(recovered.nullifier.toString())) throw new Error('PRIVATE_DUPLICATE');
      nullifiers.add(recovered.nullifier.toString());
      const note = openNote(zk, this.#keys, { ...output, asset });
      if (note === null) throw new Error('PRIVATE_NOTE');
      owned.push({ v: note.v, rho: note.rho, sk: note.sk, nk: note.nk, index: output.index, nf: recovered.nullifier });
    }
    const walletBalance = owned.reduce((sum, note): bigint => sum + note.v, 0n);
    const need = request.amountWei + feeWei;
    if (walletBalance < need) throw new Error('PRIVATE_INSUFFICIENT');
    owned.sort((left, right): number => left.v === right.v ? left.index - right.index : left.v > right.v ? -1 : 1);
    if (operation === 'exit' && (owned.length > 2 || walletBalance !== need)) throw new Error('PRIVATE_FULL_EXIT');
    const selected = operation === 'exit' ? owned : owned.slice(0, owned[0] && owned[0].v >= need ? 1 : 2);
    const balanceWei = selected.reduce((sum, note): bigint => sum + note.v, 0n);
    if (balanceWei < need) throw new Error('PRIVATE_MAX2');
    const changeWei = balanceWei - need;
    const outputs: (PrivateOutput | null)[] = [null, null];
    const memos = ['0x', '0x'];
    let paymentE = 0n;
    if (operation === 'payment') {
      paymentE = this.ephemeral();
      const note = sealNote(zk, { to: recipientOf(this.#keys, request.recipient), value: request.amountWei, asset, e: paymentE });
      outputs[0] = { v: note.v, npk: note.npk, rho: note.rho };
      memos[0] = hex(note.memo);
    }
    if (changeWei > 0n) {
      const note = sealNote(zk, { to: this.#keys, value: changeWei, asset, e: this.ephemeral() });
      outputs[1] = { v: note.v, npk: note.npk, rho: note.rho };
      memos[1] = hex(note.memo);
    }
    const extData = Object.freeze({ recipient: operation === 'exit' ? request.recipient : ZERO,
      extAmount: operation === 'exit' ? -request.amountWei : 0n, relayer: feeWei > 0n ? relayer : ZERO, fee: feeWei, memo0: memos[0], memo1: memos[1] });
    const witnessRequest: WitnessRequest = { asset, leaves: [...history.leaves],
      inputs: [selected[0] ? { ...selected[0] } : null, selected[1] ? { ...selected[1] } : null], outputs,
      extAmount: extData.extAmount, fee: feeWei, extDataHash: extDataHash({ chainId, pool, ...extData }) };
    const built = zk.buildWitness(witnessRequest);
    const signals = Object.freeze([...built.publicSignals]);
    const expected = outputs.map((output, slot) => ({ index: history.leaves.length + slot,
      leaf: output === null ? 0n : zk.leafOf(asset, output.v, output.npk, output.rho), memo: memos[slot] }));
    const build: PrivatePayoutBuild = Object.freeze({
      get request(): WitnessRequest { return structuredClone(witnessRequest); },
      quote: Object.freeze({ balanceWei, feeWei, changeWei }), extData, publicSignals: signals,
      verifyEffect: (canonical: ProductionHistory): boolean => {
        if (operation !== 'payment') return false;
        try {
          canonical = snapshotHistory(canonical);
          if (history.leaves.some((leaf, index) => canonical.leaves[index] !== leaf) ||
              selected.some((note) => !canonical.spent.has(note.nf.toString()))) return false;
          for (const output of expected) {
            if (canonical.leaves[output.index] !== output.leaf || !canonical.outputs.some((item) =>
                item.index === output.index && item.leaf === output.leaf && item.memo === output.memo)) return false;
          }
          const payment = expected[0];
          return payment !== undefined && verifyPayment(zk, this.#keys, { to: request.recipient, e: paymentE,
            memo: payment.memo, leaf: payment.leaf, asset }) === request.amountWei;
        } catch { return false; }
      },
    });
    return {
      build,
      paymentE,
      recipientLeafIndex: expected[0]?.index ?? history.leaves.length,
      recipientLeaf: expected[0]?.leaf ?? 0n,
      recipientMemo: expected[0]?.memo ?? '0x',
    };
  }
}
