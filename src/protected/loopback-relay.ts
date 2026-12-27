// A typed, loopback-only relayer that owns submission of private spends and
// withdrawals to a disposable Anvil chain1337 (0x539). The browser prepares the
// proof-bound payload and never talks to Anvil RPC/accounts; this module is the
// sole private-operation submitter. It is a test adapter, not a production
// relayer: no shipped key, no non-loopback binding, no recovery of a dropped
// operation by re-signing. Same operation id + same payload digest returns the
// existing state; a different digest for the same id is refused; an unknown or
// lost response enters reconciliation-only and is never replaced or resent.

export type LoopbackRelayStatus =
  | 'accepted' | 'queued' | 'simulated' | 'signed' | 'submission-unknown'
  | 'pending' | 'mined' | 'confirmed' | 'rejected' | 'failed';

const TRANSITIONS: Readonly<Record<LoopbackRelayStatus, readonly LoopbackRelayStatus[]>> = Object.freeze({
  accepted: Object.freeze(['queued', 'rejected'] as const),
  queued: Object.freeze(['simulated', 'rejected', 'failed'] as const),
  simulated: Object.freeze(['signed', 'rejected', 'failed'] as const),
  signed: Object.freeze(['submission-unknown'] as const),
  'submission-unknown': Object.freeze(['pending', 'mined', 'failed'] as const),
  pending: Object.freeze(['mined', 'failed'] as const),
  mined: Object.freeze(['confirmed', 'failed'] as const),
  confirmed: Object.freeze([] as const),
  rejected: Object.freeze([] as const),
  failed: Object.freeze([] as const),
});

const TERMINAL: ReadonlySet<LoopbackRelayStatus> = new Set(['confirmed', 'rejected', 'failed']);
const encoder = new TextEncoder();
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-f]{64}$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const DIGEST = /^[0-9a-f]{64}$/;
const ID = /^[a-z0-9-]{1,64}$/;
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const UINT256 = 1n << 256n;
const VMAX = 1n << 120n;
const ZERO = '0x' + '00'.repeat(20);

export interface LoopbackRelayPayload {
  readonly kind: 'payment' | 'exit';
  readonly pool: string;
  readonly recipient: string;
  readonly amountWei: string;
  readonly feeWei: string;
  readonly extDataHash: string;
  readonly publicSignals: readonly string[];
  readonly calldata: string;
  readonly expiration: string;
}

export interface LoopbackRelayRecord {
  readonly id: string;
  readonly digest: string;
  readonly chainId: '1337';
  readonly payload: LoopbackRelayPayload;
  readonly status: LoopbackRelayStatus;
  readonly hash: string | null;
  readonly nonceOwner: string;
  readonly nonce: string | null;
  readonly acknowledged: boolean;
}

export interface LoopbackRelayStore {
  get(id: string): LoopbackRelayRecord | null;
  put(record: LoopbackRelayRecord): void;
}

export interface LoopbackRelaySigner {
  // Produces the signed raw transaction for the relay gas account. The relay is
  // the only caller; the browser never receives this capability.
  sign(input: { readonly nonce: bigint; readonly calldata: string }): Promise<string>;
}

export interface LoopbackRelayChain {
  chainId(): Promise<string>;
  nextNonce(owner: string): Promise<bigint>;
  submit(raw: string): Promise<string | null>;
  receipt(hash: string): Promise<{ readonly status: 'confirmed' | 'reverted' | 'pending' | 'unknown' } | null>;
}

export interface LoopbackRelayDependencies {
  readonly store: LoopbackRelayStore;
  readonly chain: LoopbackRelayChain;
  readonly signer: LoopbackRelaySigner;
  readonly nonceOwner: string;
  readonly pool: string;
  readonly bindHost: string;
}

export interface LoopbackRelaySubmitResult {
  readonly id: string;
  readonly status: LoopbackRelayStatus;
  readonly hash: string | null;
  readonly digest: string;
}

export interface LoopbackRelayQueryResult {
  readonly status: LoopbackRelayStatus;
  readonly hash: string | null;
}

function fail(message: string): never { throw new Error(message); }

const PAYLOAD_KEYS = ['kind', 'pool', 'recipient', 'amountWei', 'feeWei', 'extDataHash', 'publicSignals', 'calldata', 'expiration'] as const;

function payloadFields(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) fail('INVALID_LOOPBACK_PAYLOAD');
  const prototype = Object.getPrototypeOf(payload);
  if (prototype !== Object.prototype && prototype !== null) fail('INVALID_LOOPBACK_PAYLOAD');
  const own = Reflect.ownKeys(payload);
  if (own.length !== PAYLOAD_KEYS.length || own.some((key): boolean => typeof key !== 'string' || !(PAYLOAD_KEYS as readonly string[]).includes(key))) fail('INVALID_LOOPBACK_PAYLOAD');
  const fields: Record<string, unknown> = {};
  for (const key of PAYLOAD_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(payload, key);
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) fail('INVALID_LOOPBACK_PAYLOAD');
    fields[key] = descriptor.value;
  }
  return fields;
}

function validatePayload(payload: unknown): LoopbackRelayPayload {
  const fields = payloadFields(payload);
  if (fields.kind !== 'payment' && fields.kind !== 'exit') fail('INVALID_LOOPBACK_PAYLOAD');
  const kind: 'payment' | 'exit' = fields.kind;
  if (typeof fields.pool !== 'string' || !ADDRESS.test(fields.pool) || fields.pool.toLowerCase() === ZERO) fail('INVALID_LOOPBACK_PAYLOAD');
  const pool = fields.pool.toLowerCase();
  if (typeof fields.recipient !== 'string') fail('INVALID_LOOPBACK_PAYLOAD');
  const recipientOk = kind === 'payment'
    ? fields.recipient.startsWith('bp1')
    : (ADDRESS.test(fields.recipient) && fields.recipient.toLowerCase() !== ZERO);
  if (!recipientOk) fail('INVALID_LOOPBACK_PAYLOAD');
  const recipient = kind === 'payment' ? fields.recipient : fields.recipient.toLowerCase();
  const amountWei = typeof fields.amountWei === 'string' && fields.amountWei.length <= 78 && DECIMAL.test(fields.amountWei) && BigInt(fields.amountWei) < VMAX ? fields.amountWei : fail('INVALID_LOOPBACK_PAYLOAD');
  if (amountWei === '0') fail('INVALID_LOOPBACK_PAYLOAD');
  const feeWei = typeof fields.feeWei === 'string' && fields.feeWei.length <= 78 && DECIMAL.test(fields.feeWei) && BigInt(fields.feeWei) < VMAX ? fields.feeWei : fail('INVALID_LOOPBACK_PAYLOAD');
  if (typeof fields.extDataHash !== 'string' || !HASH.test(fields.extDataHash)) fail('INVALID_LOOPBACK_PAYLOAD');
  if (!Array.isArray(fields.publicSignals) || fields.publicSignals.length !== 11) fail('INVALID_LOOPBACK_PAYLOAD');
  const publicSignals = Object.freeze(fields.publicSignals.map((value: unknown): string => {
    if (typeof value !== 'string' || value.length > 78 || !DECIMAL.test(value) || BigInt(value) >= FIELD) fail('INVALID_LOOPBACK_PAYLOAD');
    return value;
  }));
  if (typeof fields.calldata !== 'string' || !/^0x(?:[0-9a-f]{2})+$/.test(fields.calldata) ||
      fields.calldata.length < 12 || fields.calldata.length > 32772 || !fields.calldata.startsWith('0xabca2b04')) fail('INVALID_LOOPBACK_PAYLOAD');
  if (typeof fields.expiration !== 'string' || fields.expiration.length > 78 || !DECIMAL.test(fields.expiration) || BigInt(fields.expiration) >= UINT256) fail('INVALID_LOOPBACK_PAYLOAD');
  return Object.freeze({ kind, pool, recipient, amountWei, feeWei,
    extDataHash: fields.extDataHash, publicSignals, calldata: fields.calldata, expiration: fields.expiration });
}

export function serializeLoopbackBinding(payload: LoopbackRelayPayload): string {
  const parsed = validatePayload(payload);
  return JSON.stringify({ kind: parsed.kind, pool: parsed.pool, recipient: parsed.recipient, amountWei: parsed.amountWei,
    feeWei: parsed.feeWei, extDataHash: parsed.extDataHash, publicSignals: parsed.publicSignals, calldata: parsed.calldata,
    expiration: parsed.expiration });
}

// The relayer must bind the accepted public intent/digest to the exact submitted
// calldata, not merely validate each field independently: an altered
// proof-bound recipient, amount, fee or calldata must be refused before any
// signature or submission. This reconstructs the fixed transact head from the
// payload and compares it word-for-word against the calldata.
//
// transact(uint256[2],uint256[2][2],uint256[2],uint256[11],address,int256,address,uint256,bytes,bytes)
// layout after the 4-byte selector `abca2b04`:
//   words 0..7   : proof limbs (pA[2], pB[2][2] G2-reordered, pC[2])
//   words 8..18  : 11 public signals
//   word 19      : calldata recipient — zero for payment, the EVM withdrawal
//                  recipient for exit
//   word 20      : extAmount (int256, two's-complement) — 0 for payment,
//                  -amountWei for exit
//   word 21      : relayer (zero)
//   word 22      : fee (uint256)
export function assertLoopbackCalldataBinding(payload: LoopbackRelayPayload): void {
  const parsed = validatePayload(payload);
  const calldata = parsed.calldata;
  if (!calldata.startsWith('0xabca2b04')) fail('INVALID_LOOPBACK_CALLDATA');
  const body = calldata.slice(10);
  const headBytes = 25 * 64;
  if (body.length < headBytes) fail('INVALID_LOOPBACK_CALLDATA');
  const quantity = (offset: number): string => {
    const slice = body.slice(offset * 64, (offset + 1) * 64);
    if (!/^[0-9a-f]{64}$/.test(slice)) fail('INVALID_LOOPBACK_CALLDATA');
    return BigInt('0x' + slice).toString();
  };
  for (let index = 0; index < 11; index++) {
    if (quantity(8 + index) !== parsed.publicSignals[index]) fail('LOOPBACK_CALLDATA_BINDING_MISMATCH');
  }
  const recipientWord = body.slice(19 * 64, 20 * 64);
  if (parsed.kind === 'payment') {
    if (recipientWord !== '0'.repeat(64)) fail('LOOPBACK_CALLDATA_BINDING_MISMATCH');
  } else {
    if (recipientWord !== '0'.repeat(24) + parsed.recipient.slice(2)) fail('LOOPBACK_CALLDATA_BINDING_MISMATCH');
  }
  const extAmountWord = quantity(20);
  const expectedExtAmount = parsed.kind === 'payment' ? '0' : ((UINT256 - BigInt(parsed.amountWei)) % UINT256).toString();
  if (extAmountWord !== expectedExtAmount) fail('LOOPBACK_CALLDATA_BINDING_MISMATCH');
  if (quantity(21) !== '0') fail('LOOPBACK_CALLDATA_BINDING_MISMATCH');
  if (quantity(22) !== parsed.feeWei) fail('LOOPBACK_CALLDATA_BINDING_MISMATCH');
  // Dynamic tail head: the first bytes-offset word must point past the fixed head.
  if (quantity(23) !== '800') fail('LOOPBACK_CALLDATA_BINDING_MISMATCH');
  if (!/^[0-9a-f]{64}$/.test(body.slice(24 * 64, 25 * 64))) fail('LOOPBACK_CALLDATA_BINDING_MISMATCH');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte: number): string => byte.toString(16).padStart(2, '0')).join('');
}

export function loopbackRelayDigest(payload: LoopbackRelayPayload): Promise<string> {
  return sha256Hex(serializeLoopbackBinding(payload));
}

export interface LoopbackRelay {
  readonly chainId: '1337';
  readonly nonceOwner: string;
  capabilities(): { readonly chainId: '1337'; readonly pool: string; readonly bound: string };
  submit(id: string, payload: LoopbackRelayPayload): Promise<LoopbackRelaySubmitResult>;
  status(id: string): Promise<LoopbackRelayQueryResult>;
  reconcile(id: string): Promise<LoopbackRelayQueryResult>;
}

export function createLoopbackRelay(dependencies: LoopbackRelayDependencies): LoopbackRelay {
  if (!ADDRESS.test(dependencies.nonceOwner)) fail('INVALID_LOOPBACK_NONCE_OWNER');
  if (!ADDRESS.test(dependencies.pool) || dependencies.pool.toLowerCase() === ZERO) fail('INVALID_LOOPBACK_POOL');
  const host = dependencies.bindHost;
  if (host !== '127.0.0.1' && host !== 'localhost') fail('INVALID_LOOPBACK_BINDING');
  const pool = dependencies.pool.toLowerCase();

  // Serialize nonce reservation per owner within the relay process.
  const nonceQueues = new Map<string, Promise<void>>();
  function withNonceOwner<T>(work: () => Promise<T>): Promise<T> {
    const prior = nonceQueues.get(dependencies.nonceOwner) ?? Promise.resolve();
    const next = prior.then((): Promise<T> => work());
    nonceQueues.set(dependencies.nonceOwner, next.then((): void => {}, (): void => {}));
    return next;
  }

  async function requireChain(): Promise<void> {
    if (await dependencies.chain.chainId() !== '0x539') fail('LOOPBACK_CHAIN_REQUIRED');
  }

  async function submit(id: string, payload: LoopbackRelayPayload): Promise<LoopbackRelaySubmitResult> {
    if (!ID.test(id)) fail('INVALID_LOOPBACK_OPERATION_ID');
    const parsed = validatePayload(payload);
    if (parsed.pool !== pool) fail('LOOPBACK_POOL_MISMATCH');
    await requireChain();
    // The accepted public intent/digest is bound to the exact submitted calldata,
    // never merely validated field-by-field: an altered proof-bound recipient,
    // amount, fee or calldata is refused before any signature or broadcast.
    assertLoopbackCalldataBinding(parsed);
    const digest = await loopbackRelayDigest(parsed);
    const existing = dependencies.store.get(id);
    if (existing !== null) {
      if (existing.digest !== digest) fail('LOOPBACK_DIGEST_MISMATCH');
      return { id, status: existing.status, hash: existing.hash, digest };
    }
    const snapshot: LoopbackRelayRecord = Object.freeze({
      id, digest, chainId: '1337' as const, payload: parsed, status: 'accepted', hash: null,
      nonceOwner: dependencies.nonceOwner, nonce: null, acknowledged: false,
    });
    // Persist id + digest before any acknowledgment or broadcast can be observed.
    dependencies.store.put(snapshot);
    return await withNonceOwner(async (): Promise<LoopbackRelaySubmitResult> => {
      const nonce = await dependencies.chain.nextNonce(dependencies.nonceOwner);
      const raw = await dependencies.signer.sign({ nonce, calldata: parsed.calldata });
      const persisted: LoopbackRelayRecord = Object.freeze({ ...snapshot, status: 'signed', nonce: nonce.toString() });
      dependencies.store.put(persisted);
      const hash = await dependencies.chain.submit(raw);
      if (hash === null) {
        const unknown: LoopbackRelayRecord = Object.freeze({ ...persisted, status: 'submission-unknown', acknowledged: true });
        dependencies.store.put(unknown);
        return { id, status: 'submission-unknown' as const, hash: null, digest };
      }
      const acked: LoopbackRelayRecord = Object.freeze({ ...persisted, status: 'pending', hash, acknowledged: true });
      dependencies.store.put(acked);
      return { id, status: 'pending' as const, hash, digest };
    });
  }

  async function read(id: string): Promise<LoopbackRelayRecord | null> {
    if (!ID.test(id)) fail('INVALID_LOOPBACK_OPERATION_ID');
    return dependencies.store.get(id);
  }

  async function status(id: string): Promise<LoopbackRelayQueryResult> {
    const current = await read(id);
    if (current === null) fail('LOOPBACK_OPERATION_UNKNOWN');
    return { status: current.status, hash: current.hash };
  }

  async function reconcile(id: string): Promise<LoopbackRelayQueryResult> {
    const current = await read(id);
    if (current === null) fail('LOOPBACK_OPERATION_UNKNOWN');
    if (TERMINAL.has(current.status)) return { status: current.status, hash: current.hash };
    // Reconciliation only reads the canonical chain; it never signs or resubmits.
    if (current.hash === null) return { status: current.status, hash: null };
    const receipt = await dependencies.chain.receipt(current.hash);
    if (receipt === null || receipt.status === 'unknown') return { status: current.status, hash: current.hash };
    if (receipt.status === 'pending') {
      const pending: LoopbackRelayRecord = Object.freeze({ ...current, status: 'pending' });
      dependencies.store.put(pending);
      return { status: 'pending', hash: current.hash };
    }
    if (receipt.status === 'confirmed') {
      const confirmed: LoopbackRelayRecord = Object.freeze({ ...current, status: 'confirmed' });
      dependencies.store.put(confirmed);
      return { status: 'confirmed', hash: current.hash };
    }
    const reverted: LoopbackRelayRecord = Object.freeze({ ...current, status: 'failed' });
    dependencies.store.put(reverted);
    return { status: 'failed', hash: current.hash };
  }

  return {
    chainId: '1337' as const,
    nonceOwner: dependencies.nonceOwner,
    capabilities(): { readonly chainId: '1337'; readonly pool: string; readonly bound: string } {
      return { chainId: '1337', pool, bound: host };
    },
    submit,
    status,
    reconcile,
  };
}

export function inMemoryLoopbackStore(): LoopbackRelayStore & { size(): number } {
  const map = new Map<string, LoopbackRelayRecord>();
  return {
    get(id: string): LoopbackRelayRecord | null { return map.get(id) ?? null; },
    put(recordEntry: LoopbackRelayRecord): void { map.set(recordEntry.id, recordEntry); },
    size(): number { return map.size; },
  };
}
