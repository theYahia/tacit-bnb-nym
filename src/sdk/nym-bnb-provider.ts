// Reusable EIP-1193 fail-closed BNB Smart Chain (chain 97) Provider routed
// 100% through the Nym mixnet. Drop-in compatible with viem (`custom(provider)`)
// and ethers (`new BrowserProvider(provider)`), supporting dual BSC97 RPC
// failover strictly through Nym with zero clearnet fallback and zero
// browser-extension wallet RPC leaks.

import { createLiveNymTransport, validateTestnetRpcUrl } from '../protected/nym-live.ts';
import type { LiveNymOptions, LiveNymTransport, NymRpcTelemetry } from '../protected/nym-live.ts';
import { NETWORK_CONFIGS, RpcCallError, TESTNET_RPC, TESTNET_RPC_ALTERNATE } from '../protected/transport.ts';
import type { BnbNetworkId, JsonValue, RpcMethod } from '../protected/transport.ts';

const ALLOWED_METHODS: ReadonlySet<string> = new Set<RpcMethod>([
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getLogs',
  'eth_getBalance',
  'eth_getCode',
  'eth_call',
  'eth_getTransactionCount',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_getTransactionReceipt',
  'eth_getTransactionByHash',
  'eth_sendRawTransaction',
]);

export interface Eip1193RequestArguments {
  readonly method: string;
  readonly params?: readonly unknown[];
}

export interface Eip1193Provider {
  request(args: Eip1193RequestArguments): Promise<unknown>;
  on(event: NymProviderEvent, listener: (...args: unknown[]) => void): void;
  removeListener(event: NymProviderEvent, listener: (...args: unknown[]) => void): void;
}

export type NymProviderEvent = 'connect' | 'disconnect' | 'chainChanged' | 'telemetry' | 'rpcFailover';

export interface NymBnbProvider extends Eip1193Provider {
  readonly isNymMixnet: true;
  readonly network: BnbNetworkId;
  readonly chainId: '0x61' | '0x15eb';
  activeRpcUrl(): string;
  state(): 'idle' | 'connecting' | 'ready' | 'failed';
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface NymBnbProviderOptions {
  readonly network?: BnbNetworkId;
  readonly rpcEndpoints?: readonly string[];
  readonly connectTimeoutMs?: number;
  readonly iprAttemptTimeoutMs?: number;
  readonly iprMaxAttempts?: number;
  readonly onTelemetry?: (entry: NymRpcTelemetry) => void;
  /** Injectable factory for unit tests; defaults to real createLiveNymTransport. */
  readonly createTransport?: (opts: LiveNymOptions) => LiveNymTransport;
}

export class Eip1193ProviderError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'Eip1193ProviderError';
    this.code = code;
    this.data = data;
  }
}

function isRpcMethod(method: string): method is RpcMethod {
  return ALLOWED_METHODS.has(method);
}

export function createNymBnbProvider(options: NymBnbProviderOptions = {}): NymBnbProvider {
  const network: BnbNetworkId = options.network ?? 'bsc-testnet';
  const netCfg = NETWORK_CONFIGS[network];
  const defaultEndpoints = network === 'bsc-testnet' ? [TESTNET_RPC, TESTNET_RPC_ALTERNATE] : netCfg.rpcs;
  const endpoints = (options.rpcEndpoints ?? defaultEndpoints).map((u) => validateTestnetRpcUrl(u, network));
  if (endpoints.length === 0) throw new Error('NYM_PROVIDER_NO_ENDPOINTS');
  const factory = options.createTransport ?? createLiveNymTransport;
  const listeners = new Map<NymProviderEvent, Set<(...args: unknown[]) => void>>();

  let endpointIndex = 0;
  let transport: LiveNymTransport | null = null;
  let closed = false;

  function emit(event: NymProviderEvent, ...args: unknown[]): void {
    const bucket = listeners.get(event);
    if (!bucket) return;
    for (const fn of [...bucket]) {
      try { fn(...args); } catch { /* listener errors must not break transport */ }
    }
  }

  function makeTransport(rpcUrl: string): LiveNymTransport {
    return factory({
      network,
      rpcUrl,
      preserveTunnelOnHttpStatus: endpoints.length > 1,
      connectTimeoutMs: options.connectTimeoutMs,
      iprAttemptTimeoutMs: options.iprAttemptTimeoutMs,
      iprMaxAttempts: options.iprMaxAttempts,
      onTelemetry: (entry): void => {
        options.onTelemetry?.(entry);
        emit('telemetry', entry);
      },
    });
  }

  async function ensureTransport(): Promise<LiveNymTransport> {
    if (closed) throw new Eip1193ProviderError(4900, 'Nym BNB provider disconnected; reconnect required');
    if (transport !== null && transport.state() === 'ready') return transport;
    if (transport !== null && transport.state() === 'failed') {
      throw new Eip1193ProviderError(4900, 'Nym transport latched failed (fail-closed, zero clearnet fallback)');
    }
    transport ??= makeTransport(endpoints[endpointIndex]);
    await transport.connect();
    emit('connect', { chainId: netCfg.chainIdHex, rpcUrl: endpoints[endpointIndex] });
    return transport;
  }

  async function request(args: Eip1193RequestArguments): Promise<unknown> {
    if (typeof args !== 'object' || args === null || typeof args.method !== 'string') {
      throw new Eip1193ProviderError(-32600, 'Invalid EIP-1193 request object');
    }
    const { method } = args;
    if (!isRpcMethod(method)) {
      throw new Eip1193ProviderError(
        4200,
        `Method ${method} is blocked by Nym fail-closed policy. Sign transactions offline (EIP-155) and submit via eth_sendRawTransaction.`,
      );
    }
    const params = (args.params ?? []) as readonly JsonValue[];

    try {
      const active = await ensureTransport();
      return await active.rpc(method, params);
    } catch (firstError) {
      // Preserve on-chain JSON-RPC revert errors without triggering failover.
      if (firstError instanceof RpcCallError) {
        throw new Eip1193ProviderError(firstError.code, firstError.message, firstError.data);
      }
      // If a secondary allowlisted RPC endpoint is configured, fail over STRICTLY over Nym
      // (never clearnet) for idempotent read methods only (never auto-retry eth_sendRawTransaction!).
      const canFailover = !closed && method !== 'eth_sendRawTransaction' && endpointIndex + 1 < endpoints.length;
      if (!canFailover) {
        emit('disconnect', { code: 4900, message: firstError instanceof Error ? firstError.message : 'NYM_DISCONNECTED' });
        throw firstError instanceof Eip1193ProviderError
          ? firstError
          : new Eip1193ProviderError(4900, firstError instanceof Error ? firstError.message : 'NYM_RPC_FAILED');
      }
      const previous = endpoints[endpointIndex];
      endpointIndex++;
      const nextRpc = endpoints[endpointIndex];
      emit('rpcFailover', { from: previous, to: nextRpc, route: 'nym-mixnet' });
      // IMPORTANT: @nymproject/mix-fetch WASM allows setupMixTunnel() once per module instance.
      // When the live Nym tunnel is still ready, switch the target RPC in-place via setRpcUrl()
      // instead of disconnecting and re-initializing WASM.
      if (transport !== null && transport.state() === 'ready') {
        transport.setRpcUrl(nextRpc);
      } else {
        if (transport !== null) await transport.disconnect().catch((): void => {});
        transport = makeTransport(nextRpc);
      }
      try {
        if (transport.state() !== 'ready') await transport.connect();
        return await transport.rpc(method, params);
      } catch (secondError) {
        if (secondError instanceof RpcCallError) {
          throw new Eip1193ProviderError(secondError.code, secondError.message, secondError.data);
        }
        emit('disconnect', { code: 4900, message: secondError instanceof Error ? secondError.message : 'NYM_FAILOVER_FAILED' });
        throw new Eip1193ProviderError(4900, secondError instanceof Error ? secondError.message : 'NYM_FAILOVER_FAILED');
      }
    }
  }

  return {
    isNymMixnet: true,
    network,
    chainId: netCfg.chainIdHex,
    activeRpcUrl: (): string => endpoints[endpointIndex],
    state: (): 'idle' | 'connecting' | 'ready' | 'failed' => (closed ? 'failed' : transport?.state() ?? 'idle'),
    async connect(): Promise<void> {
      closed = false;
      await ensureTransport();
    },
    async disconnect(): Promise<void> {
      closed = true;
      const active = transport;
      transport = null;
      if (active !== null) await active.disconnect();
      emit('disconnect', { code: 4900, message: 'Disconnected by caller' });
    },
    request,
    on(event, listener): void {
      let bucket = listeners.get(event);
      if (!bucket) { bucket = new Set(); listeners.set(event, bucket); }
      bucket.add(listener);
    },
    removeListener(event, listener): void {
      listeners.get(event)?.delete(listener);
    },
  };
}
