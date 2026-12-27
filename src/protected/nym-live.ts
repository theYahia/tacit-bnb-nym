// Explicit live Nym mixnet transport factory for authorized BSC Testnet (chain 97)
// probes, 3-flow routing benchmarks, and live BSC97+Nym demos. Dynamically imports
// @nymproject/mix-fetch only when connect() is invoked so initial page paint stays
// lightweight (<40 KB) instead of eagerly downloading the ~18 MB WASM SDK bundle.

import { createProtectedTransport } from './transport.ts';
import type { ProtectedTransport } from './transport.ts';

type MixFetchSdk = typeof import('@nymproject/mix-fetch');

export interface LiveNymOptions {
  readonly connectTimeoutMs?: number;
  readonly iprAttemptTimeoutMs?: number;
  readonly iprMaxAttempts?: number;
}

export interface LiveNymTransport extends ProtectedTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  tunnelState(): Promise<unknown>;
}

export function createLiveNymTransport(options: LiveNymOptions = {}): LiveNymTransport {
  const connectTimeoutMs = options.connectTimeoutMs ?? 60000;
  const iprAttemptTimeoutMs = options.iprAttemptTimeoutMs ?? 15000;
  const iprMaxAttempts = options.iprMaxAttempts ?? 2;
  let sdk: MixFetchSdk | null = null;
  let connected = false;

  async function loadSdk(): Promise<MixFetchSdk> {
    sdk ??= await import('@nymproject/mix-fetch');
    return sdk;
  }

  async function connect(): Promise<void> {
    if (connected) return;
    const loaded = await loadSdk();
    await loaded.setupMixTunnel({
      forceTls: true,
      disableCoverTraffic: false,
      disablePoissonTraffic: false,
      connectTimeoutMs,
      iprAttemptTimeoutMs,
      iprMaxAttempts,
      debug: false,
    });
    connected = true;
  }

  const inner = createProtectedTransport({
    setup: connect,
    disconnect: async (): Promise<void> => {
      connected = false;
      if (sdk !== null) await sdk.disconnectMixTunnel();
    },
    ready: async (): Promise<boolean> => sdk !== null && (await sdk.getTunnelState()).state === 'ready',
    send: async (url: string, init: RequestInit): Promise<Response> => {
      const loaded = await loadSdk();
      return await loaded.mixFetch(url, init);
    },
  });

  return {
    connect,
    rpc: inner.rpc.bind(inner),
    echo: inner.echo.bind(inner),
    state: inner.state.bind(inner),
    disconnect: async (): Promise<void> => {
      connected = false;
      if (sdk !== null) await sdk.disconnectMixTunnel().catch((): void => {});
    },
    tunnelState: async (): Promise<unknown> => sdk === null ? { state: 'idle' } : await sdk.getTunnelState(),
  };
}
