import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createLoopbackRelay, inMemoryLoopbackStore, loopbackRelayDigest } from '../src/protected/loopback-relay.ts';
import type { LoopbackRelay, LoopbackRelayPayload, LoopbackRelayStore, LoopbackRelaySigner, LoopbackRelayChain } from '../src/protected/loopback-relay.ts';
import { createRelayHttpHandler, RELAY_ID_PATTERN } from '../src/protected/relay-http.ts';
import { createRelayClient } from '../src/protected/relay-client.ts';
import type { RelayClient } from '../src/protected/relay-client.ts';

const POOL = '0x' + '11'.repeat(20);
const OWNER = '0x' + '99'.repeat(20);
const HASH = '0x' + '44'.repeat(32);

function word(value: bigint): string { return value.toString(16).padStart(64, '0'); }
function boundCalldata(kind: 'payment' | 'exit', recipient: string, amountWei: string, feeWei: string,
  publicSignals: readonly string[]): string {
  const limbs = '0'.repeat(8 * 64);
  const signals = publicSignals.map((signal) => word(BigInt(signal))).join('');
  const recipientWord = kind === 'payment' ? '0'.repeat(64) : '0'.repeat(24) + recipient;
  const extAmountWord = kind === 'payment' ? word(0n) : word((1n << 256n) - BigInt(amountWei));
  return '0xabca2b04' + limbs + signals + recipientWord + extAmountWord + word(0n) + word(BigInt(feeWei)) + word(800n) + word(832n);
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

interface ChainOpts {
  readonly chainId?: string;
  readonly submit?: (raw: string) => string | null;
  readonly receipt?: (hash: string) => ({ readonly status: 'confirmed' | 'reverted' | 'pending' | 'unknown' } | null);
}
function makeChain(opts: ChainOpts = {}): LoopbackRelayChain & { submits: string[]; nonces: bigint[] } {
  const submits: string[] = [];
  const nonces: bigint[] = [];
  let counter = 0n;
  return {
    submits, nonces,
    async chainId(): Promise<string> { return opts.chainId ?? '0x539'; },
    async nextNonce(): Promise<bigint> { nonces.push(counter); return counter++; },
    async submit(raw: string): Promise<string | null> { submits.push(raw); return opts.submit ? opts.submit(raw) : HASH; },
    async receipt(hash: string): Promise<{ status: 'confirmed' | 'reverted' | 'pending' | 'unknown' } | null> {
      return opts.receipt ? opts.receipt(hash) : null;
    },
  };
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

interface ServerFixture {
  readonly client: RelayClient;
  readonly relay: LoopbackRelay;
  readonly store: LoopbackRelayStore & { size(): number };
  readonly signer: ReturnType<typeof makeSigner>;
  readonly chain: ReturnType<typeof makeChain>;
  readonly close: () => Promise<void>;
  readonly url: string;
}

async function server(overrides: { chain?: ChainOpts } = {}): Promise<ServerFixture> {
  const store = inMemoryLoopbackStore();
  const chain = makeChain(overrides.chain);
  const signer = makeSigner();
  const relay = createLoopbackRelay({ store, chain, signer, nonceOwner: OWNER, pool: POOL, bindHost: '127.0.0.1' });
  const http = createServer(createRelayHttpHandler({ relay }));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    client: createRelayClient({
      async post(path, body): Promise<unknown> {
        const response = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!response.ok) throw new Error('RELAY_HTTP_FAILURE');
        return await response.json();
      },
      async get(path): Promise<unknown> {
        const response = await fetch(url + path, { method: 'GET' });
        if (!response.ok) throw new Error('RELAY_HTTP_FAILURE');
        return await response.json();
      },
    }),
    relay, store, signer, chain,
    close: async (): Promise<void> => { http.closeAllConnections(); await new Promise<void>((resolve) => http.close(() => resolve())); },
    url,
  };
}

test('typed relay HTTP exposes capabilities and returns no raw or secret fields', async (): Promise<void> => {
  const f = await server();
  try {
    const capabilities = await f.client.capabilities();
    assert.deepEqual(capabilities, { chainId: '1337', pool: POOL, bound: '127.0.0.1', submit: true, status: true, reconcile: true });
  } finally { await f.close(); }
});

test('typed relay HTTP submit returns sanitized id/status/hash/digest only', async (): Promise<void> => {
  const f = await server();
  try {
    const result = await f.client.submit('op-1', payment());
    assert.equal(result.id, 'op-1');
    assert.equal(result.status, 'pending');
    assert.equal(result.hash, HASH);
    assert.equal(result.digest, await loopbackRelayDigest(payment()));
    assert.deepEqual(Object.keys(result).sort(), ['digest', 'hash', 'id', 'status']);
  } finally { await f.close(); }
});

test('typed relay cannot sign or submit without an immutable id and proof-bound payload', async (): Promise<void> => {
  const f = await server();
  try {
    assert.equal(RELAY_ID_PATTERN.test('op-1'), true);
    // The client surface has no sign/rawSubmit entry points; proof-bound payload is the only input.
    const client: unknown = f.client;
    for (const key of ['sign', 'rawSubmit', 'submitRaw', 'sendRaw']) assert.equal(key in (client as object), false);
  } finally { await f.close(); }
});

test('idempotent submit over HTTP reuses state without re-signing and doubled id is refused', async (): Promise<void> => {
  const f = await server();
  try {
    await f.client.submit('op-1', payment());
    const again = await f.client.submit('op-1', payment());
    assert.equal(again.status, 'pending');
    assert.equal(f.signer.calls.length, 1);
    assert.equal(f.chain.submits.length, 1);
    // A differing digest for the same id is refused over HTTP.
    await assert.rejects(f.client.submit('op-1', payment({ amountWei: '701' })), /RELAY_HTTP_FAILURE/);
    assert.equal(f.signer.calls.length, 1);
    assert.equal(f.chain.submits.length, 1);
  } finally { await f.close(); }
});

test('typed relay status and reconcile over HTTP settle without resend', async (): Promise<void> => {
  const f = await server({ chain: { receipt: (): { status: 'confirmed' } => ({ status: 'confirmed' }) } });
  try {
    await f.client.submit('op-1', payment());
    const status = await f.client.status('op-1');
    assert.equal(status.hash, HASH);
    const reconciled = await f.client.reconcile('op-1');
    assert.equal(reconciled.status, 'confirmed');
    assert.equal(reconciled.hash, HASH);
    assert.equal(f.signer.calls.length, 1);
    assert.equal(f.chain.submits.length, 1);
  } finally { await f.close(); }
});

test('unknown operation id, malformed body and foreign id are refused with sanitized errors', async (): Promise<void> => {
  const f = await server();
  try {
    await assert.rejects(f.client.status('nope'), /RELAY_HTTP_FAILURE/);
    await assert.rejects(f.client.reconcile('nope'), /RELAY_HTTP_FAILURE/);
    const base = f.url;
    const malformed = await fetch(base + '/relay/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'not-json' });
    assert.equal(malformed.status, 400);
    const wrongMethod = await fetch(base + '/relay/capabilities', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(wrongMethod.status, 400);
    const oversize = await fetch(base + '/relay/reconcile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'x'.repeat(65) }) });
    assert.equal(oversize.status, 400);
  } finally { await f.close(); }
});
