import type { BroadcastState } from './broadcast.ts';

export interface JournalScope {
  readonly chainId: string;
  readonly pool: string;
  readonly operation: string;
}

export interface PublicJournalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface PublicStorageGuard {
  // The host must hold exclusive ownership for the entire signing/send lifecycle.
  assertExclusive(): void;
  readAnchor(key: string): string | null;
  writeAnchor(key: string, encoded: string): void;
}

// Single trusted runtime only: anchors survive lease handoff, not process death.
export class SessionStorageAuthority {
  private readonly anchors = new Map<string, string>();
  private owner: object | null = null;
  private closed = false;

  acquire(): { readonly guard: PublicStorageGuard; readonly release: () => void } {
    if (this.closed || this.owner !== null) throw new Error('SESSION_OWNERSHIP_UNAVAILABLE');
    const owner = {};
    this.owner = owner;
    const assertExclusive = (): void => {
      if (this.closed || this.owner !== owner) throw new Error('SESSION_OWNERSHIP_LOST');
    };
    return Object.freeze({ guard: Object.freeze({ assertExclusive,
      readAnchor: (key: string): string | null => { assertExclusive(); return this.anchors.get(key) ?? null; },
      writeAnchor: (key: string, encoded: string): void => { assertExclusive(); this.anchors.set(key, encoded); } }),
      release: (): void => { assertExclusive(); this.owner = null; } });
  }

  close(): void { this.closed = true; this.owner = null; }
}

export function requireSupportedStorage(storage: PublicJournalStorage, guard: PublicStorageGuard, key: string): void {
  guard.assertExclusive();
  if (storage.getItem(key) !== guard.readAnchor(key)) throw new Error('STORAGE_ROLLBACK_OR_EVICTION');
}

const HASH = /^0x[0-9a-f]{64}$/;
const POSITIVE = /^[1-9][0-9]*$/;

export function parseBroadcastState(value: unknown): BroadcastState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('INVALID_BROADCAST_JOURNAL');
  const fields = Object.fromEntries(Object.entries(value));
  const status: unknown = fields.status;
  const expected = status === 'idle' ? ['status'] : status === 'unknown' ? ['status', 'hash', 'reservationWei'] :
    status === 'confirmed' || status === 'reverted' ? ['status', 'hash', 'reservationWei', 'blockHash', 'blockNumber', 'feeWei'] : [];
  if (!expected.length || Object.keys(fields).length !== expected.length || expected.some((key) => !(key in fields))) throw new Error('INVALID_BROADCAST_JOURNAL');
  if (status === 'idle') return Object.freeze({ status });
  const hash: unknown = fields.hash;
  const reservationWei: unknown = fields.reservationWei;
  if (typeof hash !== 'string' || !HASH.test(hash) || typeof reservationWei !== 'string' || !POSITIVE.test(reservationWei)) throw new Error('INVALID_BROADCAST_JOURNAL');
  if (status === 'unknown') return Object.freeze({ status, hash, reservationWei });
  const blockHash: unknown = fields.blockHash;
  const blockNumber: unknown = fields.blockNumber;
  const feeWei: unknown = fields.feeWei;
  if ((status !== 'confirmed' && status !== 'reverted') || typeof blockHash !== 'string' || !HASH.test(blockHash) ||
      typeof blockNumber !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(blockNumber) ||
      typeof feeWei !== 'string' || !POSITIVE.test(feeWei) || BigInt(feeWei) > BigInt(reservationWei)) throw new Error('INVALID_BROADCAST_JOURNAL');
  return Object.freeze({ status, hash, reservationWei, blockHash, blockNumber, feeWei });
}

// This stores only public reconciliation data, never a signer, witness or signed bytes.
export class PublicBroadcastJournal {
  readonly key: string;
  private readonly storage: PublicJournalStorage;
  private readonly scope: JournalScope;
  private previous: string | null;
  private state: BroadcastState;
  private readonly guard: PublicStorageGuard | undefined;

  constructor(storage: PublicJournalStorage, scope: JournalScope, guard?: PublicStorageGuard) {
    if (!POSITIVE.test(scope.chainId) || !/^0x[0-9a-f]{40}$/.test(scope.pool) || !/^[a-z0-9-]{1,64}$/.test(scope.operation)) throw new Error('INVALID_JOURNAL_SCOPE');
    this.storage = storage;
    this.scope = Object.freeze({ chainId: scope.chainId, pool: scope.pool, operation: scope.operation });
    this.key = `tacit-public-v1:${scope.chainId}:${scope.pool}:${scope.operation}`;
    this.guard = guard;
    if (guard) requireSupportedStorage(storage, guard, this.key);
    this.previous = storage.getItem(this.key);
    this.state = { status: 'idle' };
    if (this.previous !== null) {
      const value: unknown = JSON.parse(this.previous);
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('INVALID_BROADCAST_JOURNAL');
      const fields = Object.fromEntries(Object.entries(value));
      if (Object.keys(fields).sort().join(',') !== 'chainId,operation,pool,state,version' || fields.version !== 1 ||
          fields.chainId !== scope.chainId || fields.pool !== scope.pool || fields.operation !== scope.operation) throw new Error('INVALID_BROADCAST_JOURNAL');
      this.state = parseBroadcastState(fields.state);
      if (this.state.status === 'idle') throw new Error('INVALID_BROADCAST_JOURNAL');
    }
  }

  snapshot(): BroadcastState {
    if (this.guard) requireSupportedStorage(this.storage, this.guard, this.key);
    if (this.storage.getItem(this.key) !== this.previous) throw new Error('JOURNAL_CONFLICT');
    return this.state;
  }

  async persist(value: BroadcastState): Promise<void> {
    const state = parseBroadcastState(value);
    if (state.status === 'idle' || this.state.status !== 'idle' &&
        (state.hash !== this.state.hash || state.reservationWei !== this.state.reservationWei)) throw new Error('JOURNAL_TRANSITION_BLOCKED');
    if (this.state.status !== 'idle' && this.state.status !== 'unknown' && state.status !== 'unknown' &&
        JSON.stringify(state) !== JSON.stringify(this.state)) throw new Error('JOURNAL_TRANSITION_BLOCKED');
    if (this.guard) requireSupportedStorage(this.storage, this.guard, this.key);
    if (this.storage.getItem(this.key) !== this.previous) throw new Error('JOURNAL_CONFLICT');
    const encoded = JSON.stringify({ version: 1, ...this.scope, state });
    this.storage.setItem(this.key, encoded);
    if (this.storage.getItem(this.key) !== encoded) throw new Error('JOURNAL_WRITE_UNCONFIRMED');
    if (this.guard) {
      this.guard.writeAnchor(this.key, encoded);
      requireSupportedStorage(this.storage, this.guard, this.key);
    }
    this.previous = encoded;
    this.state = state;
  }
}
