// Explicit live Nym mixnet transport factory for authorized BSC Testnet (chain 97)
// probes, 3-flow routing benchmarks, and live BSC97+Nym demos. Kept separate from
// transport.ts so the default protectedTransport remains fail-closed (null config)
// and the main bundle graph stays free of @nymproject/mix-fetch unless explicitly
// imported by an authorized live entrypoint.

import { disconnectMixTunnel, getTunnelState, mixFetch, setupMixTunnel } from '@nymproject/mix-fetch';
import { createProtectedTransport } from './transport.ts';
import type { ProtectedTransport } from './transport.ts';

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
  let connected = false;
  async function connect(): Promise<void> {
    if (connected) return;
    await setupMixTunnel({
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
      await disconnectMixTunnel();
    },
    ready: async (): Promise<boolean> => (await getTunnelState()).state === 'ready',
    send: mixFetch,
  });
  return {
    connect,
    rpc: inner.rpc.bind(inner),
    echo: inner.echo.bind(inner),
    state: inner.state.bind(inner),
    disconnect: async (): Promise<void> => { connected = false; await disconnectMixTunnel().catch((): void => {}); },
    tunnelState: async (): Promise<unknown> => await getTunnelState(),
  };
}
