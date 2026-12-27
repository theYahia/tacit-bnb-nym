// Browser-side local lifecycle for the LOCAL_INTEGRATION build: parameterized
// chain1337 (0x539) using the existing production wallet, canonical history and
// proof worker, plus the typed loopback relay. The browser never obtains Anvil
// RPC or accounts, never signs and never sees raw signed bytes: the relay owns
// private-operation signing, and a separately identified local test submitter
// owns the public deposit. The identity key lives only in this module's memory
// and is exported exclusively as the accepted encrypted identity envelope.

import { makeEvmPoolZk, poolAsset, extDataHash } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivateZkOptions, WitnessRequest } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote, openNote } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import type { EvmPoolKeys } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { encryptIdentityEnvelope, decryptIdentityEnvelope } from '../tacit/identity-envelope.ts';
import { ProductionTacitCore } from '../tacit/production-core.ts';
import type { ProductionHistory } from '../tacit/production-core.ts';
import { ProtectedTacitLifecycle } from '../tacit/protected-lifecycle.ts';
import type { ProtectedHistoryConfig } from '../tacit/protected-lifecycle.ts';
import { ProductionPrivateWallet } from '../tacit/private-payout.ts';
import type { PrivatePayoutBuild } from '../tacit/private-payout.ts';
import type { WorkerProof } from '../tacit/proof-worker.ts';
import { payoutCalldata } from './production-payout.ts';
import { verifyPublicExitHistory } from '../tacit/private-payout.ts';
import type { LoopbackRelayPayload } from './loopback-relay.ts';
import type { RelayClient } from './relay-client.ts';
import { validatePayoutRequest } from './payout-desk.ts';
import type { ProtectedTransport } from './transport.ts';

const ZERO = '0x' + '00'.repeat(20);
const SCALAR = 115792089237316195423570985008687907852837564279074904382605163141518161494337n;
const CHAIN_ID = '1337' as const;
const CHAIN_BIGINT = 1337n;
const LOCAL_VALUE_MAX = 10n ** 18n;
const TERMINAL = new Set(['confirmed', 'failed', 'rejected']);

export type LocalWeiParseResult =
  | { readonly ok: true; readonly amount: bigint }
  | { readonly ok: false; readonly reason: string };

export function parseLocalWeiAmount(raw: string): LocalWeiParseResult {
  const value = raw.trim();
  if (!/^[1-9][0-9]*$/.test(value)) {
    return { ok: false, reason: 'Enter a positive whole number of wei (e.g. 1000) without decimals, signs or leading zeros.' };
  }
  const amount = BigInt(value);
  if (amount > LOCAL_VALUE_MAX) {
    return { ok: false, reason: 'Amount exceeds the local test ceiling of ' + LOCAL_VALUE_MAX.toString() + ' wei.' };
  }
  return { ok: true, amount };
}

const zk = makeEvmPoolZk<PrivateZkOptions>({ poseidon(values): bigint {
  switch (values.length) {
    case 2: return poseidon2(values);
    case 3: return poseidon3(values);
    case 4: return poseidon4(values);
    case 5: return poseidon5(values);
    case 7: return poseidon7(values);
    default: throw new Error('LOCAL_POSEIDON_ARITY');
  }
} });

export interface LocalRuntimeConfig {
  readonly chainId: '1337';
  readonly pool: string;
  readonly release: string;
  readonly fromBlock: string;
  readonly headSelector: string;
  readonly transactTopic: string;
}

export interface LocalReconcileResult {
  readonly status: string;
  readonly hash: string | null;
}

export interface LocalLifecycle {
  readonly config: LocalRuntimeConfig;
  address(): string | null;
  balance(): Promise<bigint>;
  enroll(): Promise<string>;
  backup(passphrase: string): Promise<string>;
  restore(envelope: string, passphrase: string): Promise<string>;
  deposit(amountWei: bigint): Promise<{ readonly hash: string; readonly balance: bigint }>;
  pay(recipient: string, amountWei: bigint): Promise<{ readonly hash: string; readonly changeWei: bigint }>;
  withdraw(recipient: string, amountWei: bigint): Promise<{ readonly hash: string }>;
  reconcileLast(): Promise<LocalReconcileResult>;
  dispose(): void;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hex(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (byte): string => byte.toString(16).padStart(2, '0')).join('');
}

function decimalOf(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const fraction = wei % 10n ** 18n;
  if (fraction === 0n) return whole.toString();
  return `${whole}.${fraction.toString().padStart(18, '0').replace(/0+$/, '')}`;
}

function ephemeral(): bigint {
  for (;;) {
    let scalar = 0n;
    for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(32))) scalar = scalar * 256n + BigInt(byte);
    if (scalar > 0n && scalar < SCALAR) return scalar;
  }
}

function parseRuntimeConfig(value: unknown): LocalRuntimeConfig | null {
  if (!object(value)) return null;
  const { chainId, pool, release, fromBlock, headSelector, transactTopic } = value;
  if (chainId !== '1337' || typeof pool !== 'string' || !/^0x[0-9a-f]{40}$/.test(pool) ||
    typeof release !== 'string' || !/^0x[0-9a-f]{64}$/.test(release) ||
    typeof fromBlock !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(fromBlock) ||
    typeof headSelector !== 'string' || !/^0x[0-9a-f]{8}$/.test(headSelector) ||
    typeof transactTopic !== 'string' || !/^0x[0-9a-f]{64}$/.test(transactTopic)) return null;
  return Object.freeze({ chainId: '1337', pool: pool.toLowerCase(), release, fromBlock, headSelector, transactTopic });
}

// Allowlisted, same-origin canonical history read. The launcher refuses every
// method/parameter outside eth_chainId / eth_getBlockByNumber / eth_getLogs
// (pool-scoped) / eth_call (pool head only); this is not an arbitrary RPC proxy.
let rpcId = 0;
async function localRpc(method: string, params: readonly unknown[], signal: AbortSignal): Promise<unknown> {
  const id = ++rpcId;
  const response = await fetch('/local/history', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), redirect: 'error', credentials: 'omit', cache: 'no-store', signal });
  if (!response.ok) throw new Error('LOCAL_HISTORY_FAILURE');
  const value = await response.json() as Record<string, unknown>;
  if (value.jsonrpc !== '2.0' || value.id !== id || value.error !== undefined) throw new Error('LOCAL_HISTORY_INVALID');
  return value.result;
}

const transport: ProtectedTransport = {
  async rpc(method, params, signal): Promise<unknown> {
    return await localRpc(method, params, signal ?? new AbortController().signal);
  },
  async echo(): Promise<string> { throw new Error('LOCAL_NO_ECHO'); },
  state(): 'idle' | 'connecting' | 'ready' | 'failed' { return 'ready'; },
};

function readPersistedOperation(): { readonly operationId: string } | null {
  try {
    const raw = globalThis.localStorage.getItem('tacit-local-operation-v1');
    if (raw === null) return null;
    const value = JSON.parse(raw) as unknown;
    if (!object(value) || typeof value.operationId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.operationId)) return null;
    return Object.freeze({ operationId: value.operationId });
  } catch { return null; }
}

function persistOperation(operationId: string): void {
  try { globalThis.localStorage.setItem('tacit-local-operation-v1', JSON.stringify({ operationId })); }
  catch { /* Persistence is best-effort; reload reconciliation refuses closed without it. */ }
}

// Reconstructs the deposit witness: no inputs, one note to self, extAmount > 0.
// The witness is built over the current canonical leaves (never the empty tree),
// so a deposit verifies at the pool's live root and not only on a fresh chain.
function buildDeposit(pool: string, asset: bigint, currentKeys: EvmPoolKeys, amountWei: bigint, leaves: readonly bigint[]):
  { readonly request: WitnessRequest; readonly publicSignals: readonly string[]; readonly extData: PrivatePayoutBuild['extData'] } {
  const note = sealNote(zk, { to: currentKeys, value: amountWei, asset, e: ephemeral() });
  const outputs = [{ v: note.v, npk: note.npk, rho: note.rho }, null];
  const extData = Object.freeze({ recipient: ZERO, extAmount: amountWei, relayer: ZERO, fee: 0n, memo0: hex(note.memo), memo1: '0x' });
  const request = { asset, leaves: [...leaves], inputs: [null, null], outputs, extAmount: amountWei, fee: 0n,
    extDataHash: extDataHash({ chainId: CHAIN_BIGINT, pool, ...extData }) };
  const built = zk.buildWitness(request);
  return Object.freeze({ request, publicSignals: Object.freeze([...built.publicSignals]), extData });
}

function buildPayload(pool: string, build: PrivatePayoutBuild, kind: 'payment' | 'exit', recipient: string,
  amountWei: bigint, calldata: string): LoopbackRelayPayload {
  return Object.freeze({
    kind, pool: pool.toLowerCase(), recipient: kind === 'exit' ? recipient.toLowerCase() : recipient, amountWei: amountWei.toString(), feeWei: '0',
    extDataHash: '0x' + build.request.extDataHash.toString(16).padStart(64, '0'),
    publicSignals: build.publicSignals, calldata, expiration: '0',
  });
}

export async function createLocalLifecycle(config: LocalRuntimeConfig, relay: RelayClient): Promise<LocalLifecycle> {
  const core = new ProductionTacitCore();
  const lifecycle = new ProtectedTacitLifecycle(core, transport);
  const historyConfig: ProtectedHistoryConfig = Object.freeze({
    pool: config.pool, fromBlock: config.fromBlock, headSelector: config.headSelector,
    transactTopic: config.transactTopic, poolChainId: CHAIN_ID,
  });
  const asset = poolAsset({ chainId: CHAIN_BIGINT, pool: config.pool, token: ZERO });
  let identity: Uint8Array | null = null;
  let keys: EvmPoolKeys | null = null;
  let disposed = false;
  let latestId: string | null = null;

  function check(): EvmPoolKeys {
    if (disposed) throw new Error('LOCAL_LIFECYCLE_DISPOSED');
    if (keys === null) throw new Error('LOCAL_IDENTITY_REQUIRED');
    return keys;
  }

  function resean(): Promise<ProductionHistory> {
    return lifecycle.history(historyConfig);
  }

  function ownedNotes(currentKeys: EvmPoolKeys, history: ProductionHistory): readonly { readonly v: bigint; readonly index: number; readonly leaf: bigint }[] {
    const notes: { readonly v: bigint; readonly index: number; readonly leaf: bigint }[] = [];
    for (const output of history.outputs) {
      const note = openNote(zk, currentKeys, { ...output, asset });
      if (note === null) continue;
      const nullifier = zk.nullifier(note.nk, output.leaf, output.index);
      if (!history.spent.has(nullifier.toString())) notes.push({ v: note.v, index: output.index, leaf: output.leaf });
    }
    return notes;
  }

  async function balanceOf(currentKeys: EvmPoolKeys, history: ProductionHistory): Promise<bigint> {
    return ownedNotes(currentKeys, history).reduce((sum, note): bigint => sum + note.v, 0n);
  }

  function walletOf(currentIdentity: Uint8Array): ProductionPrivateWallet {
    return new ProductionPrivateWallet(new Uint8Array(currentIdentity));
  }

  async function prepareOperation(kind: 'payment' | 'exit', recipient: string, amountWei: bigint):
    Promise<{ readonly build: PrivatePayoutBuild; readonly proof: WorkerProof; readonly calldata: string }> {
    const currentIdentity = identity;
    if (currentIdentity === null) throw new Error('LOCAL_IDENTITY_REQUIRED');
    const wallet = walletOf(currentIdentity);
    const amount = decimalOf(amountWei);
    const validation = validatePayoutRequest(recipient, amount, kind);
    if (!validation.ok) throw new Error('LOCAL_REQUEST_INVALID');
    let captured: PrivatePayoutBuild | undefined;
    const builder = (history: ProductionHistory): WitnessRequest => {
      captured = wallet.build(history, { recipient, amount: validation.request.amount, amountWei }, kind, config.pool, 0n, CHAIN_BIGINT);
      return captured.request;
    };
    const proof = kind === 'payment'
      ? await lifecycle.prepare(historyConfig, 'payment', builder, (): void => {})
      : await lifecycle.prepare(historyConfig, 'exit', builder, (): void => {});
    if (captured === undefined) throw new Error('LOCAL_BUILD_NOT_RUN');
    const calldata = payoutCalldata(config.pool, captured, proof, CHAIN_BIGINT);
    return Object.freeze({ build: captured, proof, calldata });
  }

  async function submitAndConfirm(operationId: string, payload: LoopbackRelayPayload): Promise<string> {
    const submitted = await relay.submit(operationId, payload);
    persistOperation(operationId);
    latestId = operationId;
    let hash = submitted.hash;
    let status = submitted.status;
    for (let attempt = 0; attempt < 100 && !TERMINAL.has(status); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const state = await relay.reconcile(operationId);
      status = state.status;
      hash = state.hash ?? hash;
    }
    if (status !== 'confirmed') throw new Error('LOCAL_OPERATION_NOT_CONFIRMED:' + status);
    if (hash === null) throw new Error('LOCAL_OPERATION_HASH_MISSING');
    return hash;
  }

  async function performPay(recipient: string, amountWei: bigint): Promise<{ readonly hash: string; readonly changeWei: bigint }> {
    if (amountWei <= 0n || amountWei > LOCAL_VALUE_MAX) throw new Error('LOCAL_VALUE');
    const prepared = await prepareOperation('payment', recipient, amountWei);
    const operationId = 'payment-' + globalThis.crypto.randomUUID();
    const payload = buildPayload(config.pool, prepared.build, 'payment', recipient, amountWei, prepared.calldata);
    const hash = await submitAndConfirm(operationId, payload);
    const after = await resean();
    const change = await balanceOf(check(), after);
    if (!prepared.build.verifyEffect(after)) throw new Error('LOCAL_PAYMENT_EFFECT_UNVERIFIED');
    return Object.freeze({ hash, changeWei: change });
  }

  // A full exit spends every unspent note, but the transact circuit has exactly
  // two input slots. After several deposits and payments more than two notes can
  // be held, so merge them pairwise into self notes first: each merge is an
  // ordinary private payment of the two largest notes back to the wallet with no
  // change, which reduces the note count by one without moving any value.
  async function consolidateForExit(): Promise<void> {
    for (let step = 0; step < 16; step++) {
      const history = await resean();
      const currentKeys = check();
      const notes = [...ownedNotes(currentKeys, history)];
      if (notes.length <= 2) return;
      notes.sort((left, right): number => left.v === right.v ? left.index - right.index : left.v > right.v ? -1 : 1);
      const total = notes[0].v + notes[1].v;
      if (total <= 0n || total > LOCAL_VALUE_MAX) throw new Error('LOCAL_CONSOLIDATION_VALUE');
      await performPay(currentKeys.address, total);
    }
    throw new Error('LOCAL_CONSOLIDATION_LIMIT');
  }

  return Object.freeze({
    config,
    address(): string | null { return keys === null ? null : keys.address; },
    async balance(): Promise<bigint> { return await balanceOf(check(), await resean()); },
    async enroll(): Promise<string> {
      if (identity !== null || keys !== null) throw new Error('LOCAL_ALREADY_ENROLLED');
      identity = globalThis.crypto.getRandomValues(new Uint8Array(32));
      keys = evmPoolKeys(zk, new Uint8Array(identity));
      return keys.address;
    },
    async backup(passphrase: string): Promise<string> {
      const currentIdentity = identity;
      if (currentIdentity === null) throw new Error('LOCAL_IDENTITY_REQUIRED');
      return await encryptIdentityEnvelope(new Uint8Array(currentIdentity), passphrase);
    },
    async restore(envelope: string, passphrase: string): Promise<string> {
      const restored = await decryptIdentityEnvelope(envelope, passphrase);
      identity = new Uint8Array(restored);
      keys = evmPoolKeys(zk, new Uint8Array(restored));
      latestId = null;
      return keys.address;
    },
    async deposit(amountWei: bigint): Promise<{ readonly hash: string; readonly balance: bigint }> {
      const currentKeys = check();
      if (amountWei <= 0n || amountWei > LOCAL_VALUE_MAX) throw new Error('LOCAL_VALUE');
      const history = await resean();
      const built = buildDeposit(config.pool, asset, currentKeys, amountWei, history.leaves);
      const proof = await lifecycle.prove(config.pool, built.request, (): void => {}, CHAIN_ID);
      const depositBuild: PrivatePayoutBuild = Object.freeze({
        request: Object.freeze(built.request), publicSignals: built.publicSignals,
        quote: Object.freeze({ balanceWei: amountWei, feeWei: 0n, changeWei: 0n }),
        extData: built.extData,
        verifyEffect: (): boolean => false,
      });
      const calldata = payoutCalldata(config.pool, depositBuild, proof, CHAIN_BIGINT);
      const operationId = 'deposit-' + globalThis.crypto.randomUUID();
      const extDataHash = '0x' + built.request.extDataHash.toString(16).padStart(64, '0');
      // The deposit is a public, separately identified local submitter call, not
      // the private-operation relay. Its binding is validated server-side before
      // the submitter signs a value-bearing transaction.
      const response = await fetch('/local/deposit', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: operationId, pool: config.pool, recipient: currentKeys.address,
          amountWei: amountWei.toString(), extDataHash, publicSignals: built.publicSignals, calldata }),
        redirect: 'error', credentials: 'omit', cache: 'no-store' });
      if (!response.ok) {
        let detail = 'LOCAL_DEPOSIT_REJECTED';
        try {
          const errorBody = await response.json() as Record<string, unknown>;
          if (typeof errorBody.detail === 'string') detail = errorBody.detail;
        } catch { /* keep the generic rejection reason */ }
        throw new Error(detail);
      }
      const submitted = await response.json() as Record<string, unknown>;
      if (typeof submitted.hash !== 'string') throw new Error('LOCAL_DEPOSIT_HASH_MISSING');
      latestId = operationId;
      persistOperation(operationId);
      for (let attempt = 0; attempt < 100; attempt++) {
        const history = await resean();
        const currentBalance = await balanceOf(currentKeys, history);
        if (currentBalance >= amountWei) return Object.freeze({ hash: submitted.hash as string, balance: currentBalance });
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      throw new Error('LOCAL_DEPOSIT_EFFECT_UNVERIFIED');
    },
    async pay(recipient: string, amountWei: bigint): Promise<{ readonly hash: string; readonly changeWei: bigint }> {
      return await performPay(recipient, amountWei);
    },
    async withdraw(recipient: string, amountWei: bigint): Promise<{ readonly hash: string }> {
      if (amountWei <= 0n || amountWei > LOCAL_VALUE_MAX) throw new Error('LOCAL_VALUE');
      const normalizedRecipient = recipient.toLowerCase();
      await consolidateForExit();
      const prepared = await prepareOperation('exit', normalizedRecipient, amountWei);
      const operationId = 'withdraw-' + globalThis.crypto.randomUUID();
      const payload = buildPayload(config.pool, prepared.build, 'exit', normalizedRecipient, amountWei, prepared.calldata);
      const hash = await submitAndConfirm(operationId, payload);
      const after = await resean();
      const event = after.transacts.find((item): boolean => item.transactionHash === hash);
      if (event === undefined || !verifyPublicExitHistory(after, event, prepared.build.request.leaves.map(BigInt)))
        throw new Error('LOCAL_EXIT_EFFECT_UNVERIFIED');
      return Object.freeze({ hash });
    },
    async reconcileLast(): Promise<LocalReconcileResult> {
      const persisted = readPersistedOperation();
      const operationId = latestId ?? persisted?.operationId ?? null;
      if (operationId === null) throw new Error('LOCAL_NO_OPERATION');
      const state = await relay.reconcile(operationId);
      return Object.freeze({ status: state.status, hash: state.hash });
    },
    dispose(): void {
      disposed = true;
      lifecycle.cancel();
    },
  });
}

export async function fetchLocalRuntimeConfig(): Promise<LocalRuntimeConfig | null> {
  const response = await fetch('/local/config', { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store' });
  if (!response.ok) return null;
  return parseRuntimeConfig(await response.json());
}
