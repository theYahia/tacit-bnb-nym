import { SdkIsolation } from './sdk-isolation.ts';
import type { OwnedSdkWorker } from './sdk-isolation.ts';
import { validateSdkConfiguration } from './sdk-runtime.ts';

export const TESTNET_RPC: string = 'https://bsc-testnet-rpc.publicnode.com';
export const TESTNET_RPC_ALTERNATE: string = 'https://data-seed-prebsc-1-s1.bnbchain.org:8545';
export const TESTNET_RPCS: readonly string[] = Object.freeze([TESTNET_RPC, TESTNET_RPC_ALTERNATE]);
export const OPBNB_TESTNET_RPC: string = 'https://opbnb-testnet-rpc.bnbchain.org';
export const OPBNB_TESTNET_RPCS: readonly string[] = Object.freeze([OPBNB_TESTNET_RPC]);
export type BnbNetworkId = 'bsc-testnet' | 'opbnb-testnet';
export const NETWORK_CONFIGS: Readonly<Record<BnbNetworkId, { readonly chainIdHex: '0x61' | '0x15eb'; readonly chainIdDecimal: 97 | 5611; readonly rpcs: readonly string[] }>> = Object.freeze({
  'bsc-testnet': Object.freeze({ chainIdHex: '0x61', chainIdDecimal: 97, rpcs: TESTNET_RPCS }),
  'opbnb-testnet': Object.freeze({ chainIdHex: '0x15eb', chainIdDecimal: 5611, rpcs: OPBNB_TESTNET_RPCS }),
});
export const TESTNET_ECHO: string = 'https://api64.ipify.org';
export const SDK_CLEANUP_DEADLINE_MS: number = 5000;
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type RpcMethod = 'eth_chainId' | 'eth_blockNumber' | 'eth_getBlockByNumber' | 'eth_getLogs' | 'eth_getBalance' | 'eth_getCode' | 'eth_call' | 'eth_getTransactionCount' | 'eth_estimateGas' | 'eth_gasPrice' | 'eth_getTransactionReceipt' | 'eth_getTransactionByHash' | 'eth_sendRawTransaction';
export interface ProtectedTransport {
  rpc(method: RpcMethod, params: readonly JsonValue[], signal?: AbortSignal): Promise<unknown>;
  echo(): Promise<string>;
  state(): 'idle' | 'connecting' | 'ready' | 'failed';
}
export interface OwnedProtectedTransport extends ProtectedTransport {
  close(): Promise<void>;
  terminate(): void;
}
interface TunnelDependencies {
  readonly setup: () => Promise<void>;
  readonly disconnect: () => Promise<void>;
  readonly ready: () => Promise<boolean>;
  readonly send: (url: string, init: RequestInit) => Promise<Response>;
  readonly rpcUrl?: string | (() => string);
  readonly expectedChainId?: string;
  readonly preserveTunnelOnHttpStatus?: boolean;
  readonly setupTimeoutMs?: number;
}

export class RpcCallError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data: unknown) {
    super(message);
    this.name = 'RpcCallError';
    this.code = code;
    this.data = data;
  }
}

export class RpcEndpointError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'RpcEndpointError';
    this.status = status;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createProtectedTransport(dependencies: TunnelDependencies): ProtectedTransport {
  let state: ReturnType<ProtectedTransport['state']> = 'idle';
  let startup: Promise<void> | undefined;
  let id = 0;
  let owned = false;
  let cleanup: Promise<void> | undefined;
  let cleanupFailure: { readonly error: unknown } | undefined;
  const lifetime = new AbortController();
  function stop(): Promise<void> | undefined {
    if (!owned) return;
    cleanup ??= (async (): Promise<void> => {
      const deadline = Promise.withResolvers<never>();
      const timer = setTimeout((): void => { deadline.reject(new Error('SDK cleanup deadline exceeded; physical termination unconfirmed')); }, SDK_CLEANUP_DEADLINE_MS);
      try { await Promise.race([dependencies.disconnect(), deadline.promise]); }
      catch (error: unknown) { cleanupFailure = { error }; }
      finally { clearTimeout(timer); }
    })();
    return cleanup;
  }
  function fail(reason: unknown): void {
    state = 'failed';
    // The SDK singleton belongs to this transport; failure invalidates every caller.
    lifetime.abort(reason);
    void stop();
  }
  function check(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (state === 'failed') throw new Error('Protected transport failed; reload required');
  }
  const expectedChain = dependencies.expectedChainId ?? '0x61';
  const wrongChainMessage = expectedChain === '0x61' ? 'BSC testnet 97 required' : `Expected BNB chain ${expectedChain}`;
  async function sendRpc(method: RpcMethod, params: readonly JsonValue[], signal: AbortSignal): Promise<unknown> {
    check(signal);
    const requestId = ++id;
    const rpcEndpoint = typeof dependencies.rpcUrl === 'function'
      ? dependencies.rpcUrl()
      : (dependencies.rpcUrl ?? TESTNET_RPC);
    const response = await dependencies.send(rpcEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }), redirect: 'error', credentials: 'omit', cache: 'no-store', signal });
    check(signal);
    if (!response.ok) {
      if (dependencies.preserveTunnelOnHttpStatus && state === 'ready' && (response.status === 403 || response.status === 429 || response.status >= 500)) {
        throw new RpcEndpointError(response.status, `Protected RPC endpoint HTTP ${response.status}`);
      }
      throw new Error('Protected RPC HTTP failure');
    }
    const value: unknown = await response.json();
    check(signal);
    if (!object(value) || value.jsonrpc !== '2.0' || value.id !== requestId) throw new Error('Invalid protected RPC response');
    if ('error' in value) {
      if ('result' in value || !object(value.error) || typeof value.error.code !== 'number' || !Number.isInteger(value.error.code) || typeof value.error.message !== 'string') throw new Error('Invalid protected RPC error');
      throw new RpcCallError(value.error.code, value.error.message, value.error.data);
    }
    if (!('result' in value)) throw new Error('Invalid protected RPC response');
    return value.result;
  }
  async function start(signal: AbortSignal): Promise<void> {
    check(signal);
    state = 'connecting';
    try {
      owned = true;
      try { await dependencies.setup(); }
      finally {
        if (lifetime.signal.aborted) {
          // Setup may acquire resources after the first disconnect has completed.
          await cleanup;
          cleanup = undefined;
          await stop();
        }
      }
      check(signal);
      const ready = await dependencies.ready();
      check(signal);
      if (!ready) throw new Error('Tunnel not ready');
      if (await sendRpc('eth_chainId', [], signal) !== expectedChain) throw new Error(wrongChainMessage);
      check(signal);
      state = 'ready';
    } catch (error: unknown) {
      fail(error);
      throw error;
    }
  }
  async function ensure(signal: AbortSignal): Promise<void> {
    check(signal);
    startup ??= start(signal);
    await startup;
    check(signal);
    if (state !== 'ready') throw new Error('Tunnel not ready');
    const ready = await dependencies.ready();
    check(signal);
    if (!ready) throw new Error('Tunnel not ready');
  }
  async function run<T>(work: (signal: AbortSignal) => Promise<T>, callerSignal?: AbortSignal): Promise<T> {
    check(callerSignal);
    const timeoutMs = state === 'ready' ? 30000 : (dependencies.setupTimeoutMs ?? 30000);
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs), ...(callerSignal ? [callerSignal] : [])]);
    const cancelled = Promise.withResolvers<never>();
    const onAbort = (): void => { fail(signal.reason); cancelled.reject(signal.reason); };
    try {
      check(signal);
      signal.addEventListener('abort', onAbort, { once: true });
      return await Promise.race([work(signal), cancelled.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  async function failed(error: unknown): Promise<never> {
    fail(error);
    await stop();
    if (cleanupFailure) throw new AggregateError([error, cleanupFailure.error], 'Protected transport failed and SDK cleanup failed; reload required');
    throw error;
  }
  return {
    state: (): ReturnType<ProtectedTransport['state']> => state,
    async rpc(method, params, signal): Promise<unknown> {
      try {
        return await run(async (activeSignal): Promise<unknown> => {
          await ensure(activeSignal);
          const result = await sendRpc(method, params, activeSignal);
          check(activeSignal);
          if (method === 'eth_chainId' && result !== expectedChain) throw new Error(wrongChainMessage);
          return result;
        }, signal);
      } catch (error: unknown) {
        if (error instanceof RpcEndpointError && state === 'ready' && method !== 'eth_chainId' && method !== 'eth_sendRawTransaction') throw error;
        if (!(error instanceof RpcCallError) || state !== 'ready' || method === 'eth_chainId') return await failed(error);
        throw error;
      }
    },
    async echo(): Promise<string> {
      try {
        return await run(async (signal): Promise<string> => {
          await ensure(signal);
          const response = await dependencies.send(`${TESTNET_ECHO}/?format=json&nonce=${crypto.randomUUID()}`, { redirect: 'error', credentials: 'omit', cache: 'no-store', signal });
          check(signal);
          if (!response.ok) throw new Error('Protected echo HTTP failure');
          const value: unknown = await response.json();
          check(signal);
          if (!object(value) || typeof value.ip !== 'string' || !/^[0-9a-fA-F:.]{1,45}$/.test(value.ip)) throw new Error('Invalid echo response');
          return value.ip;
        });
      } catch (error: unknown) { return await failed(error); }
    },
  };
}

// This factory is a transport mechanism, not acceptance of its configuration or signing scope.
export function createOwnedProtectedTransport(configuration: unknown, createWorker: () => OwnedSdkWorker): OwnedProtectedTransport {
  let isolation: SdkIsolation | null = null;
  let closed = false;
  const lifetime = new AbortController();
  let queue: Promise<void> = Promise.resolve();
  const request = async (message: unknown, signal: AbortSignal = lifetime.signal): Promise<unknown> => {
    const prior = queue;
    const next = Promise.withResolvers<void>();
    queue = next.promise;
    try {
      await prior;
      signal.throwIfAborted();
      if (closed || isolation === null) throw new Error('PROTECTED_SDK_UNAVAILABLE');
      return await isolation.request(message, AbortSignal.any([signal, lifetime.signal]), 30000);
    } finally { next.resolve(); }
  };
  const terminate = (): void => {
    closed = true;
    lifetime.abort(new Error('PROTECTED_SDK_CLOSED'));
    isolation?.dispose();
  };
  const disconnect = async (): Promise<void> => {
    try {
      if (!closed && isolation !== null && !isolation.resources.snapshot().disposed) {
        await isolation.request({ type: 'disconnect' }, lifetime.signal, SDK_CLEANUP_DEADLINE_MS);
      }
    } finally { terminate(); }
  };
  const transport = createProtectedTransport({
    setup: async (): Promise<void> => {
      if (closed) throw new Error('PROTECTED_SDK_CLOSED');
      if (configuration === null) throw new Error('PROTECTED_LIVE_SCOPE_NOT_INSTALLED');
      const config = validateSdkConfiguration(configuration);
      isolation = new SdkIsolation(createWorker());
      if (await request({ type: 'setup', config }) !== true) throw new Error('PROTECTED_SDK_SETUP');
    },
    ready: async (): Promise<boolean> => await request({ type: 'ready' }) === true,
    send: async (url, init): Promise<Response> => {
      if (init.method !== undefined && init.method !== 'POST') throw new Error('PROTECTED_SDK_METHOD');
      if (init.body !== undefined && typeof init.body !== 'string') throw new Error('PROTECTED_SDK_BODY');
      const signal = init.signal ?? lifetime.signal;
      const value = await request({ type: 'send', url, method: init.method ?? 'GET', body: init.body ?? null }, signal);
      if (!object(value) || Object.keys(value).length !== 2 || !Number.isInteger(value.status) ||
        typeof value.status !== 'number' || value.status < 200 || value.status > 599 ||
        typeof value.body !== 'string' || new TextEncoder().encode(value.body).length > 2097152) throw new Error('PROTECTED_SDK_RESPONSE');
      return new Response(value.body, { status: value.status });
    },
    disconnect,
  });
  return {
    state: (): ReturnType<ProtectedTransport['state']> => closed ? 'failed' : transport.state(),
    async rpc(method, params, signal): Promise<unknown> {
      if (closed) throw new Error('PROTECTED_SDK_CLOSED');
      return await transport.rpc(method, params, signal);
    },
    async echo(): Promise<string> {
      if (closed) throw new Error('PROTECTED_SDK_CLOSED');
      return await transport.echo();
    },
    close: disconnect,
    terminate,
  };
}

export const protectedTransport: OwnedProtectedTransport = createOwnedProtectedTransport(null,
  (): OwnedSdkWorker => new Worker(new URL('./sdk-worker.ts', import.meta.url), { type: 'module' }));

export async function rpc(method: RpcMethod, params: readonly JsonValue[], signal?: AbortSignal): Promise<unknown> {
  return await protectedTransport.rpc(method, params, signal);
}
