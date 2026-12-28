import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNymBnbProvider, Eip1193ProviderError } from '../src/sdk/nym-bnb-provider.ts';
import type { LiveNymOptions, LiveNymTransport } from '../src/protected/nym-live.ts';
import { OPBNB_TESTNET_RPC, RpcCallError, RpcEndpointError, TESTNET_RPC, TESTNET_RPC_ALTERNATE } from '../src/protected/transport.ts';

function fakeTransport(
  opts: LiveNymOptions,
  handler: (method: string, params: readonly unknown[], rpcUrl: string) => Promise<unknown>,
): LiveNymTransport {
  let state: 'idle' | 'connecting' | 'ready' | 'failed' = 'idle';
  let rpcUrl = opts.rpcUrl ?? TESTNET_RPC;
  let host = new URL(rpcUrl).host;
  return {
    state: () => state,
    rpcUrl: () => rpcUrl,
    setRpcUrl: (next: string) => { rpcUrl = next; host = new URL(next).host; },
    tunnelState: async () => ({ state }),
    async connect(): Promise<void> {
      state = 'connecting';
      const cid = await handler('eth_chainId', [], rpcUrl);
      if (cid !== '0x61') { state = 'failed'; throw new Error('BSC testnet 97 required'); }
      state = 'ready';
    },
    async disconnect(): Promise<void> { state = 'failed'; },
    async echo(): Promise<string> { return '198.51.100.77'; },
    async rpc(method, params): Promise<unknown> {
      if (state === 'failed') throw new Error('Protected transport failed; reload required');
      try {
        const res = await handler(method, params, rpcUrl);
        opts.onTelemetry?.({ id: 1, method, rpcHost: host, route: 'nym-mixnet', durationMs: 12, status: 'ok', timestamp: new Date().toISOString() });
        return res;
      } catch (error) {
        if (!(error instanceof RpcCallError)) state = 'failed';
        opts.onTelemetry?.({ id: 1, method, rpcHost: host, route: 'nym-mixnet', durationMs: 12, status: 'error', timestamp: new Date().toISOString() });
        throw error;
      }
    },
  };
}

test('EIP-1193 Nym BNB provider routes allowlisted reads and rejects extension wallet methods', async () => {
  const telemetry: string[] = [];
  const provider = createNymBnbProvider({
    onTelemetry: (entry) => telemetry.push(`${entry.method}:${entry.route}:${entry.status}`),
    createTransport: (opts) => fakeTransport(opts, async (method) => {
      if (method === 'eth_chainId') return '0x61';
      if (method === 'eth_blockNumber') return '0x8ff921b';
      throw new Error('UNEXPECTED_' + method);
    }),
  });

  assert.equal(provider.isNymMixnet, true);
  assert.equal(provider.chainId, '0x61');
  assert.equal(await provider.request({ method: 'eth_blockNumber' }), '0x8ff921b');
  assert.equal(provider.state(), 'ready');
  assert.ok(telemetry.includes('eth_blockNumber:nym-mixnet:ok'));

  for (const blocked of ['eth_accounts', 'eth_requestAccounts', 'eth_sendTransaction', 'wallet_switchEthereumChain']) {
    await assert.rejects(
      provider.request({ method: blocked }),
      (err: unknown) => err instanceof Eip1193ProviderError && err.code === 4200,
    );
  }
});

test('EIP-1193 provider fails over across allowlisted BSC97 RPCs strictly via Nym for reads, never retries sendRawTransaction', async () => {
  const failovers: { from: string; to: string; route: string }[] = [];
  const seenUrls: string[] = [];
  const provider = createNymBnbProvider({
    rpcEndpoints: [TESTNET_RPC, TESTNET_RPC_ALTERNATE],
    createTransport: (opts) => fakeTransport(opts, async (method, _params, rpcUrl) => {
      seenUrls.push(`${method}@${rpcUrl}`);
      if (method === 'eth_chainId') return '0x61';
      if (method === 'eth_gasPrice' && rpcUrl === TESTNET_RPC) throw new Error('PRIMARY_503');
      if (method === 'eth_gasPrice' && rpcUrl === TESTNET_RPC_ALTERNATE) return '0x3b9aca00';
      if (method === 'eth_sendRawTransaction') throw new Error('TIMEOUT_UNCERTAIN');
      return '0x0';
    }),
  });
  provider.on('rpcFailover', (info) => failovers.push(info as { from: string; to: string; route: string }));

  const gasPrice = await provider.request({ method: 'eth_gasPrice' });
  assert.equal(gasPrice, '0x3b9aca00');
  assert.equal(provider.activeRpcUrl(), TESTNET_RPC_ALTERNATE);
  assert.equal(failovers.length, 1);
  assert.equal(failovers[0].route, 'nym-mixnet');

  // Create a fresh 2-endpoint provider and verify eth_sendRawTransaction NEVER auto-fails-over / resends
  const sendAttempts: string[] = [];
  const sendProvider = createNymBnbProvider({
    rpcEndpoints: [TESTNET_RPC, TESTNET_RPC_ALTERNATE],
    createTransport: (opts) => fakeTransport(opts, async (method, _params, rpcUrl) => {
      if (method === 'eth_chainId') return '0x61';
      if (method === 'eth_sendRawTransaction') { sendAttempts.push(rpcUrl); throw new Error('UNCERTAIN_BROADCAST'); }
      return '0x0';
    }),
  });
  await assert.rejects(sendProvider.request({ method: 'eth_sendRawTransaction', params: ['0x0102'] }), Eip1193ProviderError);
  assert.deepEqual(sendAttempts, [TESTNET_RPC]);
  assert.equal(sendProvider.state(), 'failed');
});

test('EIP-1193 provider preserves JSON-RPC execution reverts without latching transport failed', async () => {
  const provider = createNymBnbProvider({
    createTransport: (opts) => fakeTransport(opts, async (method) => {
      if (method === 'eth_chainId') return '0x61';
      if (method === 'eth_call') throw new RpcCallError(3, 'execution reverted: AlreadyNullified()', '0xabcd');
      return '0x1';
    }),
  });
  await assert.rejects(
    provider.request({ method: 'eth_call', params: [{ to: '0x' + '11'.repeat(20), data: '0x8f7dcfa3' }, 'latest'] }),
    (err: unknown) => err instanceof Eip1193ProviderError && err.code === 3 && err.data === '0xabcd',
  );
  assert.equal(provider.state(), 'ready');
});

test('EIP-1193 provider reuses live WASM singleton via setRpcUrl() on HTTP 503 failover without calling setup twice', async () => {
  let connectCount = 0;
  let disconnectCount = 0;
  const provider = createNymBnbProvider({
    rpcEndpoints: [TESTNET_RPC, TESTNET_RPC_ALTERNATE],
    createTransport: (opts) => {
      let state: 'idle' | 'connecting' | 'ready' | 'failed' = 'idle';
      let currentUrl = opts.rpcUrl ?? TESTNET_RPC;
      return {
        state: () => state,
        rpcUrl: () => currentUrl,
        setRpcUrl: (next: string) => { currentUrl = next; },
        tunnelState: async () => ({ state }),
        async connect(): Promise<void> {
          connectCount++;
          if (connectCount > 1) throw new Error('tunnel already initialised; setupMixTunnel can only be called once');
          state = 'ready';
        },
        async disconnect(): Promise<void> { disconnectCount++; state = 'failed'; },
        async echo(): Promise<string> { return '198.51.100.77'; },
        async rpc(method): Promise<unknown> {
          if (method === 'eth_chainId') return '0x61';
          if (method === 'eth_blockNumber' && currentUrl === TESTNET_RPC) {
            throw new RpcEndpointError(503, 'Protected RPC endpoint HTTP 503');
          }
          if (method === 'eth_blockNumber' && currentUrl === TESTNET_RPC_ALTERNATE) return '0x9000001';
          return '0x0';
        },
      };
    },
  });

  assert.equal(await provider.request({ method: 'eth_blockNumber' }), '0x9000001');
  assert.equal(connectCount, 1, 'must NOT call setupMixTunnel a second time on live-tunnel RPC failover');
  assert.equal(disconnectCount, 0, 'must keep live Nym WASM tunnel alive across endpoint switch');
  assert.equal(provider.activeRpcUrl(), TESTNET_RPC_ALTERNATE);
  assert.equal(provider.state(), 'ready');
});

test('EIP-1193 provider supports opBNB Testnet (chain 0x15eb) strictly over allowlisted Nym RPC', async () => {
  const provider = createNymBnbProvider({
    network: 'opbnb-testnet',
    createTransport: (opts) => {
      assert.equal(opts.network, 'opbnb-testnet');
      assert.equal(opts.rpcUrl, OPBNB_TESTNET_RPC);
      let state: 'idle' | 'ready' | 'failed' = 'idle';
      return {
        state: () => state,
        rpcUrl: () => OPBNB_TESTNET_RPC,
        setRpcUrl: () => {},
        tunnelState: async () => ({ state }),
        async connect(): Promise<void> { state = 'ready'; },
        async disconnect(): Promise<void> { state = 'failed'; },
        async echo(): Promise<string> { return '198.51.100.77'; },
        async rpc(method): Promise<unknown> {
          if (method === 'eth_chainId') return '0x15eb';
          if (method === 'eth_blockNumber') return '0x2a';
          return '0x0';
        },
      };
    },
  });
  assert.equal(provider.network, 'opbnb-testnet');
  assert.equal(provider.chainId, '0x15eb');
  assert.equal(provider.activeRpcUrl(), OPBNB_TESTNET_RPC);
  assert.equal(await provider.request({ method: 'eth_blockNumber' }), '0x2a');
});
