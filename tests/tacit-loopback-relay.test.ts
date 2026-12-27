import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLoopbackRelay, inMemoryLoopbackStore, loopbackRelayDigest, serializeLoopbackBinding } from '../src/protected/loopback-relay.ts';
import type { LoopbackRelayPayload, LoopbackRelayRecord, LoopbackRelayStore, LoopbackRelaySigner, LoopbackRelayChain } from '../src/protected/loopback-relay.ts';

const POOL = '0x' + '11'.repeat(20);
const OWNER = '0x' + '99'.repeat(20);
const RECIPIENT = '0x' + '56'.repeat(20);
const HASH = '0x' + '44'.repeat(32);

function word(value: bigint): string { return value.toString(16).padStart(64, '0'); }
// Reconstructs a calldata whose fixed transact head binds exactly to the payload,
// so the relay's calldata-binding assertion accepts it. The proof limbs are zero
// (the relay does not validate zk points); publicSignals/recipient/amount/fee are
// embedded exactly as the payload carries them.
function boundCalldata(kind: 'payment' | 'exit', recipient: string, amountWei: string, feeWei: string,
  publicSignals: readonly string[]): string {
  const limbs = '0'.repeat(8 * 64);
  const signals = publicSignals.map((signal) => word(BigInt(signal))).join('');
  const recipientWord = kind === 'payment' ? '0'.repeat(64) : '0'.repeat(24) + recipient.slice(2);
  const extAmountWord = kind === 'payment' ? word(0n) : word((1n << 256n) - BigInt(amountWei));
  const relayerWord = word(0n);
  const feeWord = word(BigInt(feeWei));
  return '0xabca2b04' + limbs + signals + recipientWord + extAmountWord + relayerWord + feeWord + word(800n) + word(832n);
}

function payment(overrides: Partial<LoopbackRelayPayload> = {}): LoopbackRelayPayload {
  const base = {
    kind: 'payment' as const, pool: POOL, recipient: 'bp1' + 'q'.repeat(156), amountWei: '700', feeWei: '0',
    extDataHash: '0x' + '22'.repeat(32), publicSignals: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'],
    expiration: '999',
  };
  const merged = { ...base, ...overrides };
  return { ...merged, calldata: boundCalldata(merged.kind, merged.recipient, merged.amountWei, merged.feeWei, merged.publicSignals) };
}

function exit(overrides: Partial<LoopbackRelayPayload> = {}): LoopbackRelayPayload {
  return payment({ ...overrides, kind: 'exit', recipient: RECIPIENT, publicSignals: ['1', '2', '3', '4', '5', '6', '7', '8', '0', '0', '0'] });
}

interface ChainOpts {
  readonly chainId?: string;
  readonly submit?: (raw: string) => string | null;
  readonly receipt?: (hash: string) => ({ readonly status: 'confirmed' | 'reverted' | 'pending' | 'unknown' } | null);
}
function makeChain(opts: ChainOpts = {}): LoopbackRelayChain & { nonces: bigint[]; submits: string[] } {
  const nonces: bigint[] = [];
  const submits: string[] = [];
  let counter = 0n;
  const chain: LoopbackRelayChain & { nonces: bigint[]; submits: string[] } = {
    nonces, submits,
    async chainId(): Promise<string> { return opts.chainId ?? '0x539'; },
    async nextNonce(): Promise<bigint> { nonces.push(counter); return counter++; },
    async submit(raw: string): Promise<string | null> { submits.push(raw); return opts.submit ? opts.submit(raw) : HASH; },
    async receipt(hash: string): Promise<{ status: 'confirmed' | 'reverted' | 'pending' | 'unknown' } | null> {
      return opts.receipt ? opts.receipt(hash) : null;
    },
  };
  return chain;
}

function makeSigner(): LoopbackRelaySigner & { calls: bigint[] } {
  const calls: bigint[] = [];
  return {
    calls,
    async sign(input: { readonly nonce: bigint; readonly calldata: string }): Promise<string> {
      calls.push(input.nonce);
      return '0x' + input.nonce.toString(16).padStart(2, '0') + input.calldata.slice(2);
    },
  };
}

function makeStore(): LoopbackRelayStore & { size(): number; puts: LoopbackRelayRecord[] } {
  const map = new Map<string, LoopbackRelayRecord>();
  const puts: LoopbackRelayRecord[] = [];
  return {
    puts,
    get(id: string): LoopbackRelayRecord | null { return map.get(id) ?? null; },
    put(entry: LoopbackRelayRecord): void { map.set(entry.id, entry); puts.push(entry); },
    size(): number { return map.size; },
  };
}

test('binding digest is stable and changes with every proof-bound field', async (): Promise<void> => {
  const digest = await loopbackRelayDigest(payment());
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, await loopbackRelayDigest(payment()));
  const variants: LoopbackRelayPayload[] = [
    { ...payment(), recipient: 'bp1' + 'p'.repeat(156) },
    { ...payment(), amountWei: '701' },
    { ...payment(), feeWei: '1' },
    { ...payment(), extDataHash: '0x' + '33'.repeat(32) },
    { ...payment(), publicSignals: ['2', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'] },
    { ...payment(), calldata: '0xabca2b04' + 'cd'.repeat(64) },
    { ...payment(), expiration: '1000' },
  ];
  for (const variant of variants) assert.notEqual(await loopbackRelayDigest(variant), digest);
  assert.equal(serializeLoopbackBinding(payment()), serializeLoopbackBinding(payment()));
});

test('id + digest are persisted before acknowledgment and idempotent across retries', async (): Promise<void> => {
  const store = makeStore();
  const chain = makeChain();
  const signer = makeSigner();
  const relay = createLoopbackRelay({ store, chain, signer, nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  const payload = payment();
  const first = await relay.submit('op-1', payload);
  assert.equal(first.status, 'pending');
  assert.equal(first.hash, HASH);
  const persisted = store.get('op-1');
  assert.ok(persisted !== null);
  assert.equal(persisted.digest, first.digest);
  assert.equal(persisted.acknowledged, true);
  // Retry with the same id and digest returns the existing state without re-signing.
  const again = await relay.submit('op-1', payload);
  assert.equal(again.status, 'pending');
  assert.equal(again.hash, first.hash);
  assert.equal(signer.calls.length, 1);
  assert.equal(chain.submits.length, 1);
});

test('same id with a different digest is refused, never silently re-proved', async (): Promise<void> => {
  const relay = createLoopbackRelay({ store: makeStore(), chain: makeChain({ chainId: '0x539' }), signer: makeSigner(), nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  await relay.submit('op-1', payment());
  await assert.rejects(relay.submit('op-1', payment({ amountWei: '701' })), (error: unknown): boolean =>
    error instanceof Error && error.message === 'LOOPBACK_DIGEST_MISMATCH');
});

test('nonce ownership is serialized across concurrent submissions', async (): Promise<void> => {
  const store = makeStore();
  const chain = makeChain();
  const relay = createLoopbackRelay({ store, chain, signer: makeSigner(), nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  await Promise.all([relay.submit('op-a', payment({ amountWei: '700' })), relay.submit('op-b', payment({ amountWei: '701' }))]);
  const a = store.get('op-a');
  const b = store.get('op-b');
  assert.ok(a !== null && b !== null);
  assert.notEqual(a.nonce, b.nonce);
  assert.equal(chain.nonces.length, 2);
  assert.deepEqual([...chain.nonces].sort((x, y): number => (x < y ? -1 : x > y ? 1 : 0)), [0n, 1n]);
});

test('a lost response enters submission-unknown and reconciliation never resends', async (): Promise<void> => {
  const store = makeStore();
  const chain = makeChain({ submit: (): string | null => null });
  const signer = makeSigner();
  const relay = createLoopbackRelay({ store, chain, signer, nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  const result = await relay.submit('op-1', payment());
  assert.equal(result.status, 'submission-unknown');
  assert.equal(result.hash, null);
  assert.equal(signer.calls.length, 1);
  // Reconciliation has no hash to look up and must not sign or submit again.
  const reconciled = await relay.reconcile('op-1');
  assert.equal(reconciled.status, 'submission-unknown');
  assert.equal(reconciled.hash, null);
  assert.equal(signer.calls.length, 1);
  assert.equal(chain.submits.length, 1);
});

test('reconciliation reads the canonical chain only and never resubmits', async (): Promise<void> => {
  const store = makeStore();
  const chain = makeChain({ receipt: (): { status: 'pending' } => ({ status: 'pending' }) });
  const signer = makeSigner();
  const relay = createLoopbackRelay({ store, chain, signer, nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  await relay.submit('op-1', payment());
  assert.equal((await relay.reconcile('op-1')).status, 'pending');
  assert.equal(signer.calls.length, 1);
  assert.equal(chain.submits.length, 1);
});

test('reconciliation settles mined transactions to confirmed or failed from the receipt', async (): Promise<void> => {
  const store = makeStore();
  let outcome: 'confirmed' | 'reverted' = 'confirmed';
  const relay = createLoopbackRelay({
    store, chain: makeChain({ receipt: (): { status: 'confirmed' | 'reverted' } => ({ status: outcome }) }),
    signer: makeSigner(), nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1',
  });
  await relay.submit('op-1', payment());
  assert.equal((await relay.reconcile('op-1')).status, 'confirmed');
  outcome = 'reverted';
  await relay.submit('op-2', payment({ amountWei: '701' }));
  assert.equal((await relay.reconcile('op-2')).status, 'failed');
});

test('wrong chain, foreign pool and non-loopback binding are refused before any submit', async (): Promise<void> => {
  const chain = makeChain({ chainId: '0x61' });
  const signer = makeSigner();
  const relay = createLoopbackRelay({ store: makeStore(), chain, signer, nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  await assert.rejects(relay.submit('op-1', payment()), (error: unknown): boolean =>
    error instanceof Error && error.message === 'LOOPBACK_CHAIN_REQUIRED');
  assert.equal(signer.calls.length, 0);
  const relay2 = createLoopbackRelay({ store: makeStore(), chain: makeChain(), signer: makeSigner(), nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  await assert.rejects(relay2.submit('op-1', payment({ pool: '0x' + 'aa'.repeat(20) })), (error: unknown): boolean =>
    error instanceof Error && error.message === 'LOOPBACK_POOL_MISMATCH');
  assert.throws((): void => { createLoopbackRelay({ store: makeStore(), chain: makeChain(), signer: makeSigner(), nonceOwner: OWNER, pool: POOL, bindHost: '0.0.0.0' }); }, /INVALID_LOOPBACK_BINDING/);
  assert.throws((): void => { createLoopbackRelay({ store: makeStore(), chain: makeChain(), signer: makeSigner(), nonceOwner: 'not-an-address', pool: POOL, bindHost: '127.0.0.1' }); }, /INVALID_LOOPBACK_NONCE_OWNER/);
});

test('malformed payloads are rejected before persistence or signing', async (): Promise<void> => {
  const store = makeStore();
  const signer = makeSigner();
  const relay = createLoopbackRelay({ store, chain: makeChain(), signer, nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  const cases: LoopbackRelayPayload[] = [
    { ...payment(), amountWei: '0' },
    { ...payment(), calldata: '0xdeadbeef' },
    { ...payment(), pool: '0x' + '00'.repeat(20) },
    { ...payment(), publicSignals: ['1'] },
    { ...payment(), recipient: RECIPIENT },
  ];
  for (const value of cases) {
    await assert.rejects(relay.submit('op-x', value), (error: unknown): boolean =>
      error instanceof Error && error.message === 'INVALID_LOOPBACK_PAYLOAD');
  }
  assert.equal(signer.calls.length, 0);
  assert.equal(store.size(), 0);
});

test('in-memory store is a bounded map keyed by operation id', (): void => {
  const store = inMemoryLoopbackStore();
  assert.equal(store.size(), 0);
  assert.equal(store.get('any'), null);
});

test('unknown operation id is refused for status and reconciliation', async (): Promise<void> => {
  const relay = createLoopbackRelay({ store: makeStore(), chain: makeChain(), signer: makeSigner(), nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  await assert.rejects(relay.status('nope'), (error: unknown): boolean =>
    error instanceof Error && error.message === 'LOOPBACK_OPERATION_UNKNOWN');
  await assert.rejects(relay.reconcile('nope'), (error: unknown): boolean =>
    error instanceof Error && error.message === 'LOOPBACK_OPERATION_UNKNOWN');
});

test('a confirmed operation is never re-signed or re-submitted on retry', async (): Promise<void> => {
  const store = makeStore();
  const signer = makeSigner();
  const relay = createLoopbackRelay({
    store, chain: makeChain({ receipt: (): { status: 'confirmed' } => ({ status: 'confirmed' }) }),
    signer, nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1',
  });
  const payload = payment();
  await relay.submit('op-1', payload);
  assert.equal((await relay.reconcile('op-1')).status, 'confirmed');
  const retry = await relay.submit('op-1', payload);
  assert.equal(retry.status, 'confirmed');
  assert.equal(signer.calls.length, 1);
});

test('exit payload binds the EVM recipient word without the 0x prefix and submits', async (): Promise<void> => {
  const store = makeStore();
  const chain = makeChain();
  const signer = makeSigner();
  const relay = createLoopbackRelay({ store, chain, signer, nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  const payload = exit();
  const result = await relay.submit('exit-1', payload);
  assert.equal(result.status, 'pending');
  assert.equal(signer.calls.length, 1);
  assert.equal(chain.submits.length, 1);
  // A payload whose calldata embeds a different recipient than the proof-bound field.
  const altered = { ...exit(), calldata: boundCalldata('exit', '0x' + '78'.repeat(20), '700', '0', exit().publicSignals) };
  await assert.rejects(relay.submit('exit-2', altered), (error: unknown): boolean =>
    error instanceof Error && error.message === 'LOOPBACK_CALLDATA_BINDING_MISMATCH');
});

test('exit payload accepts EIP-55 mixed-case EVM addresses and binds canonically to lowercase calldata', async (): Promise<void> => {
  const checksummed = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
  const base = exit();
  const payload: LoopbackRelayPayload = {
    ...base,
    recipient: checksummed,
    calldata: boundCalldata('exit', checksummed.toLowerCase(), base.amountWei, base.feeWei, base.publicSignals),
  };
  const relay = createLoopbackRelay({ store: makeStore(), chain: makeChain(), signer: makeSigner(), nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  const result = await relay.submit('exit-eip55', payload);
  assert.equal(result.status, 'pending');
});
