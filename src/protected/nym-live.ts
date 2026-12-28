// Explicit live Nym mixnet transport factory for authorized BSC Testnet (chain 97)
// probes, 3-flow routing benchmarks, EIP-1193 provider, payout agent, and live
// BSC97+Nym demos. Dynamically imports @nymproject/mix-fetch only when connect()
// is invoked so initial page paint stays lightweight (<40 KB) instead of eagerly
// downloading the ~18 MB WASM SDK bundle.

import { createProtectedTransport, NETWORK_CONFIGS, TESTNET_RPC, TESTNET_RPCS } from './transport.ts';
import type { BnbNetworkId, JsonValue, ProtectedTransport, RpcMethod } from './transport.ts';

type MixFetchSdk = typeof import('@nymproject/mix-fetch');

export interface NymRpcTelemetry {
  readonly id: number;
  readonly method: RpcMethod | 'ip_echo';
  readonly rpcHost: string;
  readonly route: 'nym-mixnet';
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
  readonly timestamp: string;
}

export interface LiveNymOptions {
  readonly network?: BnbNetworkId;
  readonly rpcUrl?: string;
  readonly preserveTunnelOnHttpStatus?: boolean;
  readonly connectTimeoutMs?: number;
  readonly iprAttemptTimeoutMs?: number;
  readonly iprMaxAttempts?: number;
  readonly setupMaxAttempts?: number;
  readonly setupRetryDelayMs?: number;
  readonly onSetupRetry?: (info: { readonly attempt: number; readonly maxAttempts: number; readonly reason: string }) => void;
  readonly onTelemetry?: (entry: NymRpcTelemetry) => void;
}

export interface LiveNymTransport extends ProtectedTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  tunnelState(): Promise<unknown>;
  rpcUrl(): string;
  setRpcUrl(url: string): void;
}

export function validateTestnetRpcUrl(url: string, network: BnbNetworkId = 'bsc-testnet'): string {
  const allowed = network === 'bsc-testnet' ? TESTNET_RPCS : NETWORK_CONFIGS[network].rpcs;
  if (!allowed.includes(url)) {
    throw new Error(network === 'bsc-testnet' ? 'UNSUPPORTED_BSC97_RPC_ENDPOINT' : 'UNSUPPORTED_BNB_RPC_ENDPOINT');
  }
  return url;
}

export function isTransientTopologyError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (
    msg.includes('already initialised')
    || msg.includes('already initialized')
    || msg.includes('direct_transport_blocked')
    || msg.includes('unsupported_')
  ) {
    return false;
  }
  return (
    msg.includes('network topology')
    || msg.includes('mixing layers')
    || msg.includes('no valid mixnodes')
    || msg.includes('no gateways')
    || msg.includes('failed to retrieve')
    || msg.includes('timed out')
    || msg.includes('ipr')
    || msg.includes('websocket')
    || msg.includes('connection closed')
    || msg.includes('disconnected')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createLiveNymTransport(options: LiveNymOptions = {}): LiveNymTransport {
  const network: BnbNetworkId = options.network ?? 'bsc-testnet';
  const netCfg = NETWORK_CONFIGS[network];
  let rpcEndpoint = validateTestnetRpcUrl(options.rpcUrl ?? (network === 'bsc-testnet' ? TESTNET_RPC : netCfg.rpcs[0]), network);
  let rpcHost = new URL(rpcEndpoint).host;
  const connectTimeoutMs = options.connectTimeoutMs ?? 60_000;
  const iprAttemptTimeoutMs = options.iprAttemptTimeoutMs ?? 25_000;
  const iprMaxAttempts = options.iprMaxAttempts ?? 3;
  const setupMaxAttempts = Math.max(1, options.setupMaxAttempts ?? 3);
  const setupRetryDelayMs = Math.max(250, options.setupRetryDelayMs ?? 3_000);
  let sdk: MixFetchSdk | null = null;
  let setupPromise: Promise<void> | null = null;
  let setupDone = false;
  let telemetryId = 0;

  async function loadSdk(): Promise<MixFetchSdk> {
    sdk ??= await import('@nymproject/mix-fetch');
    return sdk;
  }

  async function setupTunnel(): Promise<void> {
    if (setupDone) return;
    setupPromise ??= (async (): Promise<void> => {
      const loaded = await loadSdk();
      // @nymproject/mix-fetch WASM allows setupMixTunnel() once per module instance once ready.
      const existing = await loaded.getTunnelState().catch((): { state: string } => ({ state: 'idle' }));
      if (existing.state === 'ready') {
        setupDone = true;
        return;
      }
      let lastError: unknown;
      for (let attempt = 1; attempt <= setupMaxAttempts; attempt++) {
        try {
          await loaded.setupMixTunnel({
            forceTls: true,
            disableCoverTraffic: false,
            disablePoissonTraffic: false,
            connectTimeoutMs,
            iprAttemptTimeoutMs,
            iprMaxAttempts,
            debug: false,
          });
          setupDone = true;
          return;
        } catch (error) {
          lastError = error;
          if (attempt >= setupMaxAttempts || !isTransientTopologyError(error)) throw error;
          const reason = error instanceof Error ? error.message : String(error);
          options.onSetupRetry?.({ attempt: attempt + 1, maxAttempts: setupMaxAttempts, reason });
          await sleep(setupRetryDelayMs * attempt);
        }
      }
      throw lastError;
    })();
    try {
      await setupPromise;
    } catch (error) {
      setupPromise = null;
      setupDone = false;
      throw error;
    }
  }

  const inner = createProtectedTransport({
    rpcUrl: (): string => rpcEndpoint,
    expectedChainId: netCfg.chainIdHex,
    preserveTunnelOnHttpStatus: options.preserveTunnelOnHttpStatus ?? false,
    setupTimeoutMs: Math.max(120_000, connectTimeoutMs * setupMaxAttempts),
    setup: setupTunnel,
    disconnect: async (): Promise<void> => {
      const wasReady = setupDone;
      setupDone = false;
      setupPromise = null;
      // Only tear down the WASM singleton if setup actually reached ready; tearing down
      // after a failed cold start would prevent retrying inside the same page session.
      if (sdk !== null && wasReady) await sdk.disconnectMixTunnel();
    },
    ready: async (): Promise<boolean> => sdk !== null && (await sdk.getTunnelState()).state === 'ready',
    send: async (url: string, init: RequestInit): Promise<Response> => {
      const loaded = await loadSdk();
      return await loaded.mixFetch(url, init);
    },
  });

  function emit(method: RpcMethod | 'ip_echo', host: string, startedAt: number, status: 'ok' | 'error'): void {
    options.onTelemetry?.({
      id: ++telemetryId,
      method,
      rpcHost: host,
      route: 'nym-mixnet',
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
      status,
      timestamp: new Date().toISOString(),
    });
  }

  async function connect(): Promise<void> {
    // Route connect() through inner.rpc('eth_chainId') so state() accurately moves
    // idle -> connecting -> ready (or latches failed) and verifies chain 0x61 once.
    if (inner.state() === 'ready') return;
    await rpc('eth_chainId', []);
  }

  async function rpc(method: RpcMethod, params: readonly JsonValue[], signal?: AbortSignal): Promise<unknown> {
    const t0 = performance.now();
    try {
      const res = await inner.rpc(method, params, signal);
      emit(method, rpcHost, t0, 'ok');
      return res;
    } catch (error) {
      emit(method, rpcHost, t0, 'error');
      throw error;
    }
  }

  async function echo(): Promise<string> {
    const t0 = performance.now();
    try {
      const ip = await inner.echo();
      emit('ip_echo', 'api64.ipify.org', t0, 'ok');
      return ip;
    } catch (error) {
      emit('ip_echo', 'api64.ipify.org', t0, 'error');
      throw error;
    }
  }

  return {
    connect,
    rpc,
    echo,
    state: inner.state.bind(inner),
    rpcUrl: (): string => rpcEndpoint,
    setRpcUrl: (url: string): void => {
      rpcEndpoint = validateTestnetRpcUrl(url, network);
      rpcHost = new URL(rpcEndpoint).host;
    },
    disconnect: async (): Promise<void> => {
      setupDone = false;
      setupPromise = null;
      if (sdk !== null) await sdk.disconnectMixTunnel().catch((): void => {});
    },
    tunnelState: async (): Promise<unknown> => (sdk === null ? { state: 'idle' } : await sdk.getTunnelState()),
  };
}
