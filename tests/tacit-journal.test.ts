import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SingleBroadcast } from '../src/tacit/broadcast.ts';
import { PublicBroadcastJournal, SessionStorageAuthority, parseBroadcastState } from '../src/tacit/journal.ts';
import type { PublicJournalStorage } from '../src/tacit/journal.ts';

const scope = { chainId: '1337', pool: `0x${'a'.repeat(40)}`, operation: 'exit' };
const hash = `0x${'b'.repeat(64)}`;
const pending = { status: 'unknown', hash, reservationWei: '10' } satisfies ReturnType<typeof parseBroadcastState>;
function storage(): PublicJournalStorage {
  const records = new Map<string, string>();
  return { getItem: (key) => records.get(key) ?? null, setItem: (key, value) => { records.set(key, value); } };
}

test('public journal survives reconstruction and reconciles without a second broadcast', async () => {
  const disk = storage();
  const first = new PublicBroadcastJournal(disk, scope);
  let sends = 0;
  const deps = { hashSigned: () => hash, persist: async () => {}, sendRaw: async () => { sends++; throw new Error('LOST_RESPONSE'); },
    readReceipt: async () => ({ transactionHash: hash, status: '0x1', blockHash: hash, blockNumber: '0x1', gasUsed: '0x2', effectiveGasPrice: '0x3', logs: [] }),
    readBlockHash: async () => hash };
  await assert.rejects(new SingleBroadcast({ ...deps, persist: async (state) => await first.persist(state) }).broadcast('0x1234', 10n), /LOST_RESPONSE/);
  const restored = new PublicBroadcastJournal(disk, scope);
  assert.deepEqual(restored.snapshot(), pending);
  const controller = new SingleBroadcast({ ...deps, persist: async (state) => await restored.persist(state) }, restored.snapshot());
  await assert.rejects(controller.broadcast('0x1234', 10n), /BLOCKED/);
  assert.equal((await controller.reconcile()).status, 'confirmed');
  assert.equal(new PublicBroadcastJournal(disk, scope).snapshot().status, 'confirmed');
  assert.equal(sends, 1);
  assert.ok(!disk.getItem(first.key)?.includes('1234'));
});

test('conflicting journal instance cannot overwrite a reserved operation', async () => {
  const disk = storage();
  const a = new PublicBroadcastJournal(disk, scope);
  const b = new PublicBroadcastJournal(disk, scope);
  await a.persist(pending);
  await assert.rejects(b.persist(pending), /CONFLICT/);
  await assert.rejects(a.persist({ ...pending, hash: `0x${'c'.repeat(64)}` }), /TRANSITION/);
  await assert.rejects(a.persist({ status: 'idle' }), /TRANSITION/);
});

test('failed durable write prevents sending', async () => {
  const journal = new PublicBroadcastJournal({ getItem: () => null, setItem: () => { throw new Error('QUOTA'); } }, scope);
  let sends = 0;
  const controller = new SingleBroadcast({ hashSigned: () => hash, persist: async (state) => await journal.persist(state),
    sendRaw: async () => { sends++; return hash; }, readReceipt: async () => null, readBlockHash: async () => null });
  await assert.rejects(controller.broadcast('0x12', 10n), /QUOTA/);
  assert.equal(sends, 0);
});

test('public schema rejects secret or extra fields and malformed statuses', () => {
  for (const value of [{ ...pending, raw: '0x12' }, { ...pending, key: 'secret' }, { ...pending, witness: {} },
    { status: 'arbitrary', hash, reservationWei: '10' }, { ...pending, reservationWei: '0' }, null]) {
    assert.throws(() => parseBroadcastState(value), /INVALID_BROADCAST/);
  }
});

test('corrupt or foreign journal never becomes idle', () => {
  const disk = storage();
  const key = new PublicBroadcastJournal(disk, scope).key;
  for (const encoded of ['{', 'null', JSON.stringify({ version: 1, ...scope, state: { status: 'idle' } }),
    JSON.stringify({ version: 1, ...scope, chainId: '97', state: pending }),
    JSON.stringify({ version: 1, ...scope, state: pending, key: 'secret' })]) {
    disk.setItem(key, encoded);
    assert.throws(() => new PublicBroadcastJournal(disk, scope));
  }
});

test('silently lost storage write fails closed', async () => {
  const journal = new PublicBroadcastJournal({ getItem: () => null, setItem: () => {} }, scope);
  await assert.rejects(journal.persist(pending), /WRITE_UNCONFIRMED/);
});

test('scope serialization does not copy caller extras', async () => {
  const disk = storage();
  const journal = new PublicBroadcastJournal(disk, { ...scope, ...{ key: 'secret', witness: {} } });
  await journal.persist(pending);
  assert.ok(!disk.getItem(journal.key)?.includes('secret'));
  assert.ok(!disk.getItem(journal.key)?.includes('witness'));
});

test('reorg invalidation is durable and never resets the operation', async () => {
  const disk = storage();
  const journal = new PublicBroadcastJournal(disk, scope);
  await journal.persist(pending);
  await journal.persist({ ...pending, status: 'confirmed', blockHash: hash, blockNumber: '0x1', feeWei: '6' });
  const restored = new PublicBroadcastJournal(disk, scope);
  const controller = new SingleBroadcast({ hashSigned: () => hash, persist: async (state) => await restored.persist(state),
    sendRaw: async () => { throw new Error('MUST_NOT_SEND'); }, readReceipt: async () => null, readBlockHash: async () => null }, restored.snapshot());
  await assert.rejects(controller.reconcile(), /RECEIPT_REORG/);
  assert.deepEqual(new PublicBroadcastJournal(disk, scope).snapshot(), pending);
  await assert.rejects(controller.broadcast('0x12', 10n), /BLOCKED/);
});

test('finalized public receipt cannot silently change without reorg invalidation', async () => {
  const journal = new PublicBroadcastJournal(storage(), scope);
  await journal.persist(pending);
  const confirmed = { ...pending, status: 'confirmed', blockHash: hash, blockNumber: '0x1', feeWei: '6' } satisfies ReturnType<typeof parseBroadcastState>;
  await journal.persist(confirmed);
  await assert.rejects(journal.persist({ ...confirmed, status: 'reverted' }), /JOURNAL_TRANSITION_BLOCKED/);
  assert.deepEqual(journal.snapshot(), confirmed);
});

test('guarded journal rejects lost exclusive ownership and evicted public records', async () => {
  const disk = storage(); const anchors = new Map<string, string>(); let exclusive = true;
  const guard = { assertExclusive: (): void => { if (!exclusive) throw new Error('UNSUPPORTED_CROSS_TAB'); },
    readAnchor: (key: string): string | null => anchors.get(key) ?? null, writeAnchor: (key: string, value: string): void => { anchors.set(key, value); } };
  const journal = new PublicBroadcastJournal(disk, scope, guard); await journal.persist(pending);
  exclusive = false; assert.throws(() => journal.snapshot(), /CROSS_TAB/); exclusive = true;
  const empty = { getItem: (): null => null, setItem: (): void => {} };
  assert.throws(() => new PublicBroadcastJournal(empty, scope, guard), /EVICTION/);
});

test('session authority excludes competing owners and revokes stale leases without resetting anchors', async () => {
  const authority = new SessionStorageAuthority(); const disk = storage(); const first = authority.acquire();
  const journal = new PublicBroadcastJournal(disk, scope, first.guard); await journal.persist(pending);
  assert.throws(() => authority.acquire(), /UNAVAILABLE/);
  first.release(); assert.throws(() => journal.snapshot(), /LOST/);
  const next = authority.acquire();
  assert.deepEqual(new PublicBroadcastJournal(disk, scope, next.guard).snapshot(), pending);
  assert.throws(() => new PublicBroadcastJournal(storage(), scope, next.guard), /EVICTION/);
  authority.close(); assert.throws(() => next.guard.assertExclusive(), /LOST/);
  assert.throws(() => authority.acquire(), /UNAVAILABLE/);
});

test('new session authority refuses old public records rather than claiming crash support', async () => {
  const disk = storage(); const authority = new SessionStorageAuthority();
  await new PublicBroadcastJournal(disk, scope, authority.acquire().guard).persist(pending);
  authority.close();
  assert.throws(() => new PublicBroadcastJournal(disk, scope, new SessionStorageAuthority().acquire().guard), /ROLLBACK/);
});
