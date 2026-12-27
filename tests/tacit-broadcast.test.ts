import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SingleBroadcast } from '../src/tacit/broadcast.ts';
import type { BroadcastDependencies, BroadcastState } from '../src/tacit/broadcast.ts';

const hash = `0x${'a'.repeat(64)}`;
const blockHash = `0x${'b'.repeat(64)}`;
const receipt = { transactionHash: hash, status: '0x1', blockHash, blockNumber: '0x1', gasUsed: '0x2', effectiveGasPrice: '0x3', logs: [] };
function setup(overrides: Partial<BroadcastDependencies> = {}): {
  journal: SingleBroadcast; events: string[]; saved: BroadcastState[];
} {
  const events: string[] = [];
  const saved: BroadcastState[] = [];
  const journal = new SingleBroadcast({ hashSigned: () => hash,
    persist: async (state) => { events.push('persist'); saved.push(state); },
    sendRaw: async () => { events.push('send'); return hash; },
    readReceipt: async () => receipt, readBlockHash: async () => blockHash, ...overrides });
  return { journal, events, saved };
}

test('signed-byte hash is persisted before the sole send without storing raw bytes', async () => {
  const { journal, events, saved } = setup();
  await journal.broadcast('0x1234', 10n);
  assert.deepEqual(events, ['persist', 'send']);
  assert.deepEqual(saved, [{ status: 'unknown', hash, reservationWei: '10' }]);
  await assert.rejects(journal.broadcast('0x1234', 10n), /BROADCAST_BLOCKED/);
  assert.deepEqual(events, ['persist', 'send']);
});

test('persistence failure blocks sending and retries', async () => {
  let sent = 0;
  const { journal } = setup({ persist: async () => { throw new Error('DISK'); }, sendRaw: async () => { sent++; return hash; } });
  await assert.rejects(journal.broadcast('0x12', 10n), /DISK/);
  await assert.rejects(journal.broadcast('0x12', 10n), /BLOCKED/);
  assert.equal(sent, 0);
});

test('timeout after accepted send remains unknown and only reconciles', async () => {
  let sent = 0;
  const { journal } = setup({ sendRaw: async () => { sent++; throw new Error('TIMEOUT'); } });
  await assert.rejects(journal.broadcast('0x12', 10n), /TIMEOUT/);
  assert.equal(journal.snapshot().status, 'unknown');
  assert.equal((await journal.reconcile()).status, 'confirmed');
  assert.equal(sent, 1);
  await assert.rejects(journal.broadcast('0x12', 10n), /BLOCKED/);
});

test('wrong RPC transaction hash remains unknown', async () => {
  const { journal } = setup({ sendRaw: async () => `0x${'c'.repeat(64)}` });
  await assert.rejects(journal.broadcast('0x12', 10n), /HASH_MISMATCH/);
  assert.equal(journal.snapshot().status, 'unknown');
});

test('crash-restored unknown journal cannot send or fabricate confirmation', async () => {
  const journal = new SingleBroadcast({ ...setupDependencies(), readReceipt: async () => null }, { status: 'unknown', hash, reservationWei: '10' });
  await assert.rejects(journal.broadcast('0x12', 10n), /BLOCKED/);
  assert.equal((await journal.reconcile()).status, 'unknown');
});

function setupDependencies(): BroadcastDependencies {
  return { hashSigned: () => hash, persist: async () => {}, sendRaw: async () => hash,
    readReceipt: async () => receipt, readBlockHash: async () => blockHash };
}

test('reverted receipt accounts actual fees and permanently blocks sends', async () => {
  const { journal } = setup({ readReceipt: async () => ({ ...receipt, status: '0x0' }) });
  await journal.broadcast('0x12', 10n);
  assert.deepEqual(await journal.reconcile(), { status: 'reverted', hash, reservationWei: '10', blockHash, blockNumber: '0x1', feeWei: '6' });
  await assert.rejects(journal.broadcast('0x12', 10n), /BLOCKED/);
});

for (const [name, override, message] of [
  ['malformed receipt', { readReceipt: async () => ({ ...receipt, gasUsed: '0x0' }) }, /malformed/],
  ['foreign receipt', { readReceipt: async () => ({ ...receipt, transactionHash: blockHash }) }, /malformed/],
  ['noncanonical receipt', { readBlockHash: async () => hash }, /REORG/],
  ['fee overflow', { readReceipt: async () => ({ ...receipt, gasUsed: '0xff' }) }, /RESERVATION/],
] satisfies readonly [string, Partial<BroadcastDependencies>, RegExp][]) {
  test(`${name} fails closed`, async () => {
    const { journal } = setup(override);
    await journal.broadcast('0x12', 10n);
    await assert.rejects(journal.reconcile(), message);
    assert.equal(journal.snapshot().status, 'unknown');
  });
}

test('confirmed receipt disappearance invalidates persisted confirmation', async () => {
  let missing = false;
  const { journal, saved } = setup({ readReceipt: async () => missing ? null : receipt });
  await journal.broadcast('0x12', 10n);
  await journal.reconcile(); missing = true;
  await assert.rejects(journal.reconcile(), /REORG/);
  assert.equal(journal.snapshot().status, 'unknown');
  assert.equal(saved.at(-1)?.status, 'unknown');
});

test('concurrent broadcast is blocked before a second send', async () => {
  const { journal, events } = setup();
  const first = journal.broadcast('0x12', 10n);
  await assert.rejects(journal.broadcast('0x12', 10n), /BLOCKED/);
  await first;
  assert.deepEqual(events, ['persist', 'send']);
});

test('invalid raw bytes and restored journal are rejected', async () => {
  const { journal } = setup();
  await assert.rejects(journal.broadcast('0x1', 10n), /INVALID_SIGNED/);
  await assert.rejects(journal.broadcast('0x12', 0n), /INVALID_SIGNED/);
  assert.throws(() => new SingleBroadcast(setupDependencies(), { status: 'unknown', hash: '0x12', reservationWei: '10' }), /INVALID_BROADCAST/);
});

test('restored journal rejects unexpected fields rather than retaining secret data', () => {
  assert.throws(() => new SingleBroadcast(setupDependencies(), { status: 'unknown', hash, reservationWei: '10', ...{ raw: '0x1234' } }), /INVALID_BROADCAST/);
  assert.throws(() => new SingleBroadcast(setupDependencies(), { status: 'idle', ...{ key: 'private' } }), /INVALID_BROADCAST/);
});

test('release receipt validation fails closed before confirmation and no resend', async () => {
  const { journal, events } = setup({ validateReceipt: () => { throw new Error('RELEASE_RECEIPT_MISMATCH'); } });
  await journal.broadcast('0x12', 10n);
  await assert.rejects(journal.reconcile(), /RELEASE_RECEIPT_MISMATCH/);
  assert.equal(journal.snapshot().status, 'unknown');
  await assert.rejects(journal.broadcast('0x12', 10n), /BLOCKED/);
  assert.equal(events.filter((event) => event === 'send').length, 1);
});

test('lost storage ownership after persistence prevents send and leaves reservation blocked', async () => {
  const { journal, events } = setup({ assertCanSend: () => { throw new Error('EXCLUSIVE_OWNERSHIP_LOST'); } });
  await assert.rejects(journal.broadcast('0x12', 10n), /OWNERSHIP/);
  assert.deepEqual(events, ['persist']);
  await assert.rejects(journal.broadcast('0x12', 10n), /BLOCKED/);
});
