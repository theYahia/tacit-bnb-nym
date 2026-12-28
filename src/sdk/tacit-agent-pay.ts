// Anonymous Agent-to-Agent (A2A) Private P2P Payment SDK for BNB Chain + Nym Mixnet.
// Enables autonomous AI agents and wallets to invoice, pay privately (bp1 -> bp1),
// decrypt incoming shielded notes, and verify cryptographic proof-of-payment receipts
// (verifyPayment) with zero public 0x identity linkage and zero direct RPC leaks.
//
// Zero Node-only imports: runs identically in browser workers, Node CLI, and MCP servers.

import { makeEvmPoolZk, poolAsset } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivateZkOptions } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote, verifyPayment } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { BSC97_POOL_CHECKPOINT } from '../bsc97/pool-checkpoint.ts';
import { BSC97_BEP20_CHECKPOINT } from '../bsc97/bep20-checkpoint.ts';
import { encryptIdentityEnvelope } from '../tacit/identity-envelope.ts';
import { ProductionPrivateWallet } from '../tacit/private-payout.ts';
import type { PrivatePayoutBuild } from '../tacit/private-payout.ts';
import type { ProductionHistory } from '../tacit/production-core.ts';

const ZERO = '0x0000000000000000000000000000000000000000';
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const SCALAR = 115792089237316195423570985008687907852837564279074904382605163141518161494337n;
const VMAX = 1n << 120n;

export type AgentAssetSymbol = 'tBNB' | 'tUSD';

export interface AgentPoolProfile {
  readonly symbol: AgentAssetSymbol;
  readonly chainId: 97;
  readonly pool: string;
  readonly token: string;
}

export const AGENT_POOL_PROFILES: Readonly<Record<AgentAssetSymbol, AgentPoolProfile>> = Object.freeze({
  tBNB: Object.freeze({
    symbol: 'tBNB',
    chainId: 97,
    pool: BSC97_POOL_CHECKPOINT.pool,
    token: ZERO,
  }),
  tUSD: Object.freeze({
    symbol: 'tUSD',
    chainId: 97,
    pool: BSC97_BEP20_CHECKPOINT.pool,
    token: BSC97_BEP20_CHECKPOINT.bep20Contract,
  }),
});

export interface TacitPayInvoice {
  readonly schema: 'tacit-pay/1';
  readonly invoiceId: string;
  readonly chainId: 97;
  readonly assetSymbol: AgentAssetSymbol;
  readonly pool: string;
  readonly token: string;
  readonly to: string;
  readonly amount: string;
  readonly amountWei: string;
  readonly memo: string;
  readonly createdAt: string;
}

export interface PrivatePaymentReceipt {
  readonly schema: 'tacit-receipt/1';
  readonly chainId: 97;
  readonly pool: string;
  readonly token: string;
  readonly assetSymbol: AgentAssetSymbol;
  readonly to: string;
  readonly amountWei: string;
  readonly leafIndex: number;
  readonly leaf: string;
  readonly memo: string;
  readonly ephemeralKeyHex: string;
  readonly invoiceId?: string;
  readonly txHash?: string;
  readonly createdAt: string;
}

export interface ReceiptVerificationResult {
  readonly valid: boolean;
  readonly unlocked: boolean;
  readonly verifiedAmountWei: string | null;
  readonly assetSymbol: AgentAssetSymbol;
  readonly recipient: string;
  readonly inCanonicalHistory: boolean | null;
  readonly reason?: string;
}

export interface AgentInboxSummary {
  readonly balanceWei: bigint;
  readonly unspentNotes: number;
  readonly notes: readonly {
    readonly index: number;
    readonly valueWei: bigint;
    readonly nullifier: string;
  }[];
}

export interface AgentStealthWallet {
  readonly address: string;
  readonly wallet: ProductionPrivateWallet;
  exportEnvelope(passphrase: string): Promise<string>;
  createInvoice(input: {
    readonly assetSymbol?: AgentAssetSymbol;
    readonly amount: string;
    readonly memo?: string;
    readonly invoiceId?: string;
  }): { readonly invoice: TacitPayInvoice; readonly uri: string };
  scanInbox(history: ProductionHistory, assetSymbol: AgentAssetSymbol): AgentInboxSummary;
  preparePrivatePayment(input: {
    readonly history: ProductionHistory;
    readonly invoice: TacitPayInvoice;
    readonly relayer?: string;
    readonly feeWei?: bigint;
  }): { readonly build: PrivatePayoutBuild; readonly receipt: PrivatePaymentReceipt };
  openIncomingReceipt(receipt: PrivatePaymentReceipt): {
    readonly owned: boolean;
    readonly valueWei: bigint | null;
    readonly nullifier: string | null;
  };
}

const zk = makeEvmPoolZk<PrivateZkOptions>({
  poseidon(values): bigint {
    switch (values.length) {
      case 2: return poseidon2(values);
      case 3: return poseidon3(values);
      case 4: return poseidon4(values);
      case 5: return poseidon5(values);
      case 7: return poseidon7(values);
      default: throw new Error('POSEIDON_ARITY');
    }
  },
});

const DECODER_SEED = new Uint8Array(32).fill(7);
const DECODER_KEYS = evmPoolKeys(zk, DECODER_SEED);

function hexOf(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomScalar(): bigint {
  for (;;) {
    let scalar = 0n;
    for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(32))) {
      scalar = scalar * 256n + BigInt(byte);
    }
    if (scalar > 0n && scalar < SCALAR) return scalar;
  }
}

function randomId(prefix: string): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6));
  return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function formatTokenAmount(weiInput: bigint | string, symbol: string): string {
  const wei = typeof weiInput === 'bigint' ? weiInput : BigInt(weiInput);
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, '0').slice(0, 6);
  return `${whole}.${frac} ${symbol}`;
}

export function parseTokenAmount(raw: string): { readonly amount: string; readonly amountWei: bigint } {
  if (typeof raw !== 'string') throw new Error('AGENT_PAY_INVALID_AMOUNT');
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/.test(trimmed)) {
    throw new Error('AGENT_PAY_INVALID_AMOUNT');
  }
  const [whole, frac = ''] = trimmed.split('.');
  const amountWei = BigInt(whole) * 10n ** 18n + BigInt(frac.padEnd(18, '0'));
  if (amountWei <= 0n) throw new Error('AGENT_PAY_ZERO_AMOUNT');
  if (amountWei >= VMAX) throw new Error('AGENT_PAY_AMOUNT_OVERFLOW');
  return { amount: trimmed, amountWei };
}

export function encodeTacitPayUri(invoice: TacitPayInvoice): string {
  const params = new URLSearchParams();
  params.set('chain', String(invoice.chainId));
  params.set('asset', invoice.assetSymbol.toLowerCase());
  params.set('to', invoice.to);
  params.set('amount', invoice.amount);
  params.set('id', invoice.invoiceId);
  if (invoice.memo) params.set('memo', invoice.memo);
  return `tacit://pay?${params.toString()}`;
}

export function parseTacitPayUri(raw: string): TacitPayInvoice {
  if (typeof raw !== 'string') throw new Error('AGENT_PAY_INVALID_URI');
  const trimmed = raw.trim();
  if (!trimmed.startsWith('tacit://pay?')) {
    throw new Error('AGENT_PAY_INVALID_URI');
  }
  const query = trimmed.slice('tacit://pay?'.length);
  if (query.includes('#')) throw new Error('AGENT_PAY_INVALID_URI');
  const params = new URLSearchParams(query);
  const seenKeys = new Set<string>();
  for (const [key] of params) {
    if (seenKeys.has(key)) throw new Error('AGENT_PAY_DUPLICATE_PARAM');
    seenKeys.add(key);
  }
  const chainRaw = params.get('chain') ?? '97';
  if (chainRaw !== '97') throw new Error('AGENT_PAY_UNSUPPORTED_CHAIN');
  const assetRaw = (params.get('asset') ?? 'tusd').toLowerCase();
  const assetSymbol: AgentAssetSymbol = assetRaw === 'tbnb' ? 'tBNB' : assetRaw === 'tusd' ? 'tUSD' : (() => {
    throw new Error('AGENT_PAY_UNSUPPORTED_ASSET');
  })();
  const to = (params.get('to') ?? '').trim();
  if (!to.startsWith('bp1') || to.length < 100 || to.length > 220) {
    throw new Error('AGENT_PAY_INVALID_RECIPIENT');
  }
  // Cryptographically validate bech32 bp1 stealth address
  DECODER_KEYS.pool.decodeAddress(to);
  const { amount, amountWei } = parseTokenAmount(params.get('amount') ?? '');
  const memo = (params.get('memo') ?? '').slice(0, 120);
  const rawId = (params.get('id') ?? '').trim();
  const invoiceId = (rawId.length > 0 ? rawId : randomId('inv')).slice(0, 64);
  const profile = AGENT_POOL_PROFILES[assetSymbol];
  return Object.freeze({
    schema: 'tacit-pay/1',
    invoiceId,
    chainId: 97,
    assetSymbol,
    pool: profile.pool,
    token: profile.token,
    to,
    amount,
    amountWei: amountWei.toString(),
    memo,
    createdAt: new Date().toISOString(),
  });
}

export function createAgentWallet(seed?: Uint8Array): AgentStealthWallet {
  const bytes = new Uint8Array(new ArrayBuffer(32));
  if (seed !== undefined) {
    if (seed.length !== 32) throw new Error('AGENT_IDENTITY_SEED_LENGTH');
    bytes.set(seed);
  } else {
    globalThis.crypto.getRandomValues(bytes);
  }
  const wallet = new ProductionPrivateWallet(bytes);
  const address = wallet.address();

  const instance: AgentStealthWallet = {
    address,
    wallet,
    async exportEnvelope(passphrase: string): Promise<string> {
      return encryptIdentityEnvelope(new Uint8Array(bytes), passphrase);
    },
    createInvoice(input): { readonly invoice: TacitPayInvoice; readonly uri: string } {
      const assetSymbol: AgentAssetSymbol = input.assetSymbol ?? 'tUSD';
      const profile = AGENT_POOL_PROFILES[assetSymbol];
      const { amount, amountWei } = parseTokenAmount(input.amount);
      const invoice: TacitPayInvoice = Object.freeze({
        schema: 'tacit-pay/1',
        invoiceId: (input.invoiceId ?? randomId('inv')).slice(0, 64),
        chainId: 97,
        assetSymbol,
        pool: profile.pool,
        token: profile.token,
        to: address,
        amount,
        amountWei: amountWei.toString(),
        memo: (input.memo ?? 'agent-p2p-service').slice(0, 120),
        createdAt: new Date().toISOString(),
      });
      return { invoice, uri: encodeTacitPayUri(invoice) };
    },
    scanInbox(history: ProductionHistory, assetSymbol: AgentAssetSymbol): AgentInboxSummary {
      const profile = AGENT_POOL_PROFILES[assetSymbol];
      const asset = poolAsset({ chainId: 97n, pool: profile.pool, token: profile.token });
      let balanceWei = 0n;
      const notes: { readonly index: number; readonly valueWei: bigint; readonly nullifier: string }[] = [];
      for (const output of history.outputs) {
        const opened = wallet.open(output, asset);
        if (opened !== null && !history.spent.has(opened.nullifier.toString())) {
          balanceWei += opened.value;
          notes.push({
            index: output.index,
            valueWei: opened.value,
            nullifier: opened.nullifier.toString(),
          });
        }
      }
      return Object.freeze({ balanceWei, unspentNotes: notes.length, notes: Object.freeze(notes) });
    },
    preparePrivatePayment(input): { readonly build: PrivatePayoutBuild; readonly receipt: PrivatePaymentReceipt } {
      const { history, invoice } = input;
      const relayer = input.relayer ?? ZERO;
      const feeWei = input.feeWei ?? 0n;
      const amountWei = BigInt(invoice.amountWei);
      const built = wallet.buildPaymentWithReceipt(
        history,
        { recipient: invoice.to, amount: invoice.amount, amountWei },
        invoice.pool,
        feeWei,
        BigInt(invoice.chainId),
        invoice.token,
        relayer,
      );
      const receipt: PrivatePaymentReceipt = Object.freeze({
        schema: 'tacit-receipt/1',
        chainId: 97,
        pool: invoice.pool,
        token: invoice.token,
        assetSymbol: invoice.assetSymbol,
        to: invoice.to,
        amountWei: invoice.amountWei,
        leafIndex: built.recipientLeafIndex,
        leaf: built.recipientLeafHex,
        memo: built.recipientMemo,
        ephemeralKeyHex: built.paymentEphemeralHex,
        invoiceId: invoice.invoiceId,
        createdAt: new Date().toISOString(),
      });
      return { build: built.build, receipt };
    },
    openIncomingReceipt(receipt: PrivatePaymentReceipt): {
      readonly owned: boolean;
      readonly valueWei: bigint | null;
      readonly nullifier: string | null;
    } {
      if (typeof receipt !== 'object' || receipt === null || Array.isArray(receipt)) {
        return { owned: false, valueWei: null, nullifier: null };
      }
      if (receipt.chainId !== 97) return { owned: false, valueWei: null, nullifier: null };
      const profile = receipt.assetSymbol === 'tBNB' || receipt.assetSymbol === 'tUSD'
        ? AGENT_POOL_PROFILES[receipt.assetSymbol]
        : null;
      if (
        profile === null
        || typeof receipt.pool !== 'string'
        || typeof receipt.token !== 'string'
        || receipt.pool.toLowerCase() !== profile.pool.toLowerCase()
        || receipt.token.toLowerCase() !== profile.token.toLowerCase()
        || typeof receipt.leafIndex !== 'number'
        || !Number.isSafeInteger(receipt.leafIndex)
        || receipt.leafIndex < 0
        || receipt.leafIndex >= 2 ** 32
        || typeof receipt.leaf !== 'string'
        || !/^0x[0-9a-fA-F]{64}$/.test(receipt.leaf)
        || typeof receipt.memo !== 'string'
        || !/^0x[0-9a-fA-F]{130}$/.test(receipt.memo)
      ) {
        return { owned: false, valueWei: null, nullifier: null };
      }
      try {
        const asset = poolAsset({ chainId: 97n, pool: profile.pool, token: profile.token });
        const opened = wallet.open(
          { index: receipt.leafIndex, leaf: BigInt(receipt.leaf), memo: receipt.memo },
          asset,
        );
        if (opened === null) return { owned: false, valueWei: null, nullifier: null };
        return { owned: true, valueWei: opened.value, nullifier: opened.nullifier.toString() };
      } catch {
        return { owned: false, valueWei: null, nullifier: null };
      }
    },
  };
  return Object.freeze(instance);
}

export function verifyPrivateReceipt(
  receipt: PrivatePaymentReceipt,
  history?: ProductionHistory,
): ReceiptVerificationResult {
  const safeAsset: AgentAssetSymbol = (
    typeof receipt === 'object'
    && receipt !== null
    && !Array.isArray(receipt)
    && (receipt.assetSymbol === 'tBNB' || receipt.assetSymbol === 'tUSD')
  )
    ? receipt.assetSymbol
    : 'tUSD';
  const safeRecipient = typeof receipt === 'object' && receipt !== null && !Array.isArray(receipt) && typeof receipt.to === 'string'
    ? receipt.to
    : '';
  const baseFail = (reason: string, inCanonicalHistory: boolean | null = null): ReceiptVerificationResult =>
    Object.freeze({
      valid: false,
      unlocked: false,
      verifiedAmountWei: null,
      assetSymbol: safeAsset,
      recipient: safeRecipient,
      inCanonicalHistory,
      reason,
    });

  if (typeof receipt !== 'object' || receipt === null || Array.isArray(receipt)) return baseFail('INVALID_RECEIPT');
  if (receipt.schema !== 'tacit-receipt/1') return baseFail('INVALID_SCHEMA');
  if (receipt.chainId !== 97) return baseFail('UNSUPPORTED_CHAIN');
  if (receipt.assetSymbol !== 'tBNB' && receipt.assetSymbol !== 'tUSD') return baseFail('UNSUPPORTED_ASSET');
  const profile = AGENT_POOL_PROFILES[receipt.assetSymbol];
  if (
    typeof receipt.pool !== 'string'
    || typeof receipt.token !== 'string'
    || receipt.pool.toLowerCase() !== profile.pool.toLowerCase()
    || receipt.token.toLowerCase() !== profile.token.toLowerCase()
  ) {
    return baseFail('POOL_OR_TOKEN_MISMATCH');
  }
  if (
    typeof receipt.leafIndex !== 'number'
    || !Number.isSafeInteger(receipt.leafIndex)
    || receipt.leafIndex < 0
    || receipt.leafIndex >= 2 ** 32
  ) {
    return baseFail('INVALID_LEAF_INDEX');
  }
  if (typeof receipt.ephemeralKeyHex !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(receipt.ephemeralKeyHex)) {
    return baseFail('INVALID_EPHEMERAL_KEY');
  }
  const ephemeralScalar = BigInt(receipt.ephemeralKeyHex);
  if (ephemeralScalar <= 0n || ephemeralScalar >= SCALAR) return baseFail('INVALID_EPHEMERAL_KEY');
  if (typeof receipt.leaf !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(receipt.leaf)) return baseFail('INVALID_LEAF');
  const leafBig = BigInt(receipt.leaf);
  if (leafBig <= 0n || leafBig >= FIELD) return baseFail('INVALID_LEAF');
  if (typeof receipt.memo !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(receipt.memo)) return baseFail('INVALID_MEMO');
  if (typeof receipt.to !== 'string' || !receipt.to.startsWith('bp1') || receipt.to.length < 100 || receipt.to.length > 220) {
    return baseFail('INVALID_RECIPIENT');
  }
  if (typeof receipt.amountWei !== 'string' || !/^[1-9][0-9]*$/.test(receipt.amountWei)) {
    return baseFail('INVALID_AMOUNT');
  }
  const expectedAmount = BigInt(receipt.amountWei);
  if (expectedAmount <= 0n || expectedAmount >= VMAX) return baseFail('INVALID_AMOUNT');

  let verifiedValue: bigint | null = null;
  try {
    const asset = poolAsset({ chainId: 97n, pool: profile.pool, token: profile.token });
    verifiedValue = verifyPayment(zk, DECODER_KEYS, {
      to: receipt.to,
      e: ephemeralScalar,
      memo: receipt.memo,
      leaf: leafBig,
      asset,
    });
  } catch {
    return baseFail('CRYPTO_VERIFY_FAILED');
  }

  if (verifiedValue === null || verifiedValue !== expectedAmount) {
    return baseFail('PAYMENT_AMOUNT_OR_PROOF_MISMATCH');
  }

  let inCanonicalHistory: boolean | null = null;
  if (history !== undefined) {
    const matched = history.outputs.some(
      (out) => out.index === receipt.leafIndex
        && out.leaf === leafBig
        && out.memo.toLowerCase() === receipt.memo.toLowerCase(),
    );
    inCanonicalHistory = matched;
    if (!matched) return baseFail('LEAF_NOT_FOUND_IN_CANONICAL_HISTORY', false);
  }

  return Object.freeze({
    valid: true,
    unlocked: true,
    verifiedAmountWei: verifiedValue.toString(),
    assetSymbol: receipt.assetSymbol,
    recipient: receipt.to,
    inCanonicalHistory,
  });
}

// Creates a cryptographically valid Poseidon Merkle pool state containing one unspent
// deposit note for `buyerWallet`, allowing zero-tBNB real Groth16 BN254 bp1 -> bp1
// demonstrations in the browser playground and offline agent tests.
export function createDemoAgentPoolState(
  buyerWallet: AgentStealthWallet,
  initialBalanceWei: bigint,
  assetSymbol: AgentAssetSymbol = 'tUSD',
): { readonly history: ProductionHistory; readonly depositLeafHex: string; readonly depositMemo: string } {
  const profile = AGENT_POOL_PROFILES[assetSymbol];
  const asset = poolAsset({ chainId: 97n, pool: profile.pool, token: profile.token });
  const decoded = DECODER_KEYS.pool.decodeAddress(buyerWallet.address);
  const note = sealNote(zk, {
    to: { V: decoded.V, A: decoded.A, N: decoded.N },
    value: initialBalanceWei,
    asset,
    e: randomScalar(),
  });
  const memoHex = hexOf(note.memo);
  const leaves: readonly bigint[] = [note.leaf, 0n];
  const history: ProductionHistory = {
    leaves,
    tipHash: '0x' + '11'.repeat(32),
    spent: new Set<string>(),
    outputs: [
      { index: 0, leaf: note.leaf, memo: memoHex },
      { index: 1, leaf: 0n, memo: '0x' },
    ],
    transacts: [],
  };
  return {
    history,
    depositLeafHex: '0x' + note.leaf.toString(16).padStart(64, '0'),
    depositMemo: memoHex,
  };
}

// Applies a locally verified Groth16 bp1 -> bp1 build to an in-memory demo history so
// both sender (private change) and receiver (encrypted payment note) can scan balances.
export function applySettledPaymentToHistory(
  history: ProductionHistory,
  build: PrivatePayoutBuild,
  publicSignals: readonly string[],
): ProductionHistory {
  const baseIdx = history.leaves.length;
  const outLeaf0 = BigInt(publicSignals[9]);
  const outLeaf1 = BigInt(publicSignals[10]);
  const nf0 = BigInt(publicSignals[7]);
  const nf1 = BigInt(publicSignals[8]);
  const spent = new Set(history.spent);
  if (nf0 !== 0n) spent.add(nf0.toString());
  if (nf1 !== 0n) spent.add(nf1.toString());
  return {
    leaves: [...history.leaves, outLeaf0, outLeaf1],
    tipHash: '0x' + BigInt(publicSignals[2]).toString(16).padStart(64, '0'),
    spent,
    outputs: [
      ...history.outputs,
      { index: baseIdx, leaf: outLeaf0, memo: build.extData.memo0 },
      { index: baseIdx + 1, leaf: outLeaf1, memo: build.extData.memo1 },
    ],
    transacts: history.transacts,
  };
}
