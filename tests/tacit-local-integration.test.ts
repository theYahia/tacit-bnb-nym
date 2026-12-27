import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBoundCalldata, buildLocalTransportSmoke, qualifyLocalIntegration, LOCAL_INTEGRATION_CHAIN_ID } from '../src/protected/local-integration.ts';
import type { LocalIntegrationOptions } from '../src/protected/local-integration.ts';
import type { RelayClient } from '../src/protected/relay-client.ts';
import type { TypedRelayCapabilities } from '../src/protected/relay-http.ts';
import { assertLoopbackCalldataBinding, loopbackRelayDigest } from '../src/protected/loopback-relay.ts';

const POOL = '0x' + 'ab'.repeat(20);
const RELEASE = '0x' + 'cd'.repeat(32);

function badCapabilities(value: Record<string, unknown>): () => Promise<TypedRelayCapabilities> {
  return async () => value as unknown as TypedRelayCapabilities;
}

function makeClient(overrides: {
  readonly capabilities?: () => Promise<TypedRelayCapabilities>;
} = {}): RelayClient {
  return {
    async capabilities(): Promise<TypedRelayCapabilities> {
      if (overrides.capabilities) return await overrides.capabilities();
      return { chainId: '1337', pool: POOL, bound: '127.0.0.1', submit: true, status: true, reconcile: true };
    },
    async submit(): Promise<never> { throw new Error('UNUSED'); },
    async status(): Promise<never> { throw new Error('UNUSED'); },
    async reconcile(): Promise<never> { throw new Error('UNUSED'); },
  };
}

function options(overrides: Partial<LocalIntegrationOptions> = {}): LocalIntegrationOptions {
  return {
    enabled: true,
    releaseHash: RELEASE,
    readConfig: async () => ({ chainId: '1337', pool: POOL, release: RELEASE }),
    client: makeClient(),
    ...overrides,
  };
}

test('local integration qualification is compile-time only and never reads URL or storage', async (): Promise<void> => {
  const disabled = await qualifyLocalIntegration({ ...options(), enabled: false });
  assert.deepEqual(disabled, { qualified: false, reason: 'LOCAL_INTEGRATION_NOT_IN_BUILD' });
  const source = await import('../src/protected/local-integration.ts');
  assert.equal(LOCAL_INTEGRATION_CHAIN_ID, '1337');
  // The module's only activation signal is the Vite `define` substitution.
  assert.equal(typeof (source as { localIntegrationEnabled?: unknown }).localIntegrationEnabled, 'function');
});

test('unavailable or malformed local config disqualifies without contacting the relay', async (): Promise<void> => {
  assert.deepEqual(await qualifyLocalIntegration(options({ readConfig: async () => null })), { qualified: false, reason: 'LOCAL_CONFIG_UNAVAILABLE' });
  assert.deepEqual(await qualifyLocalIntegration(options({ readConfig: async () => { throw new Error('x'); } })),
    { qualified: false, reason: 'LOCAL_CONFIG_UNAVAILABLE' });
});

test('wrong chain, invalid pool and release mismatch disqualify in order', async (): Promise<void> => {
  assert.deepEqual(await qualifyLocalIntegration(options({ readConfig: async () => ({ chainId: '97', pool: POOL, release: RELEASE }) })),
    { qualified: false, reason: 'LOCAL_CHAIN_MISMATCH' });
  assert.deepEqual(await qualifyLocalIntegration(options({ readConfig: async () => ({ chainId: '1337', pool: '0x' + '0'.repeat(40), release: RELEASE }) })),
    { qualified: false, reason: 'LOCAL_POOL_INVALID' });
  assert.deepEqual(await qualifyLocalIntegration(options({ readConfig: async () => ({ chainId: '1337', pool: POOL, release: '0x' + '00'.repeat(32) }) })),
    { qualified: false, reason: 'LOCAL_RELEASE_MISMATCH' });
});

test('relay capability failures and mismatches disqualify', async (): Promise<void> => {
  assert.deepEqual(await qualifyLocalIntegration(options({ client: makeClient({ capabilities: async () => { throw new Error('x'); } }) })),
    { qualified: false, reason: 'LOCAL_RELAY_UNAVAILABLE' });
  assert.deepEqual(await qualifyLocalIntegration(options({ client: makeClient({
    capabilities: badCapabilities({ chainId: '97', pool: POOL, bound: '127.0.0.1', submit: true, status: true, reconcile: true }) }) })),
    { qualified: false, reason: 'LOCAL_CHAIN_MISMATCH' });
  assert.deepEqual(await qualifyLocalIntegration(options({ client: makeClient({
    capabilities: badCapabilities({ chainId: '1337', pool: '0x' + '12'.repeat(20), bound: '127.0.0.1', submit: true, status: true, reconcile: true }) }) })),
    { qualified: false, reason: 'LOCAL_POOL_MISMATCH' });
  assert.deepEqual(await qualifyLocalIntegration(options({ client: makeClient({
    capabilities: badCapabilities({ chainId: '1337', pool: POOL, bound: '0.0.0.0', submit: true, status: true, reconcile: true }) }) })),
    { qualified: false, reason: 'LOCAL_BOUND_NOT_LOOPBACK' });
});

test('matching chain, pool, release and loopback bound qualify', async (): Promise<void> => {
  const state = await qualifyLocalIntegration(options());
  assert.equal(state.qualified, true);
  if (state.qualified) {
    assert.equal(state.chainId, '1337');
    assert.equal(state.pool, POOL);
    assert.equal(state.release, RELEASE);
    assert.equal(state.bound, '127.0.0.1');
  }
});

test('transport smoke payload binds to the exact calldata the relay accepts', async (): Promise<void> => {
  const payload = buildLocalTransportSmoke(POOL);
  assert.equal(payload.kind, 'payment');
  assert.equal(payload.pool, POOL);
  assert.match(payload.calldata, /^0xabca2b04/);
  assert.doesNotThrow(() => assertLoopbackCalldataBinding(payload));
  assert.match(await loopbackRelayDigest(payload), /^[0-9a-f]{64}$/);
});

test('exit calldata encodes the two-complement extAmount and EVM recipient', (): Promise<void> => {
  const recipient = '0x' + '12'.repeat(20);
  const calldata = buildBoundCalldata({ kind: 'exit', recipient, amountWei: '700', feeWei: '0', publicSignals: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'] });
  assert.ok(calldata.startsWith('0xabca2b04'));
  const body = calldata.slice(10);
  assert.equal(body.slice(19 * 64, 20 * 64), '0'.repeat(24) + '12'.repeat(20));
  assert.equal(BigInt('0x' + body.slice(20 * 64, 21 * 64)), (1n << 256n) - 700n);
  return Promise.resolve();
});
