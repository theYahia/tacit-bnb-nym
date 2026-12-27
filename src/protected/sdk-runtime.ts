import type { RpcMethod } from './transport.ts';

export interface SdkConfiguration {
  readonly rpc: 'https://bsc-testnet-rpc.publicnode.com';
  readonly echo: 'https://api64.ipify.org';
  readonly preferredGateway: string;
  readonly preferredIpr: string;
  readonly dohEndpoints: readonly string[];
  readonly clientId: string;
  readonly connectTimeoutMs: number;
  readonly iprAttemptTimeoutMs: number;
  readonly dnsTimeoutMs: number;
}
export interface SdkSetupOptions extends SdkConfiguration {
  readonly forceTls: true;
  readonly disableCoverTraffic: false;
  readonly disablePoissonTraffic: false;
  readonly iprMaxAttempts: 1;
  readonly debug: false;
  readonly maxRedirects: 0;
}
export type SdkRuntimeMessage =
  | { readonly type: 'setup'; readonly config: SdkConfiguration }
  | { readonly type: 'ready' }
  | { readonly type: 'send'; readonly url: string; readonly method: 'POST' | 'GET'; readonly body: string | null }
  | { readonly type: 'disconnect' };
export interface SdkRuntimeDependencies {
  setup(options: SdkSetupOptions): Promise<void>;
  ready(): Promise<boolean>;
  send(url: string, init: RequestInit): Promise<Response>;
  disconnect(): Promise<void>;
}
export interface SdkRuntime {
  request(message: unknown): Promise<unknown>;
  shutdown(): Promise<void>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Reflect.ownKeys(value).length === keys.length && keys.every((key): boolean => Object.hasOwn(value, key) && Object.getOwnPropertyDescriptor(value, key)?.get === undefined);
}
function publicId(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && /^[A-Za-z0-9._:@/-]+$/.test(value);
}
function timeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 30000;
}
export function validateSdkConfiguration(value: unknown): SdkConfiguration {
  if (!record(value) || !exact(value, ['rpc', 'echo', 'preferredGateway', 'preferredIpr', 'dohEndpoints', 'clientId', 'connectTimeoutMs', 'iprAttemptTimeoutMs', 'dnsTimeoutMs']) ||
      value.rpc !== 'https://bsc-testnet-rpc.publicnode.com' || value.echo !== 'https://api64.ipify.org' ||
      !publicId(value.preferredGateway, 256) || !publicId(value.preferredIpr, 256) || !publicId(value.clientId, 128) ||
      !timeout(value.connectTimeoutMs) || !timeout(value.iprAttemptTimeoutMs) || !timeout(value.dnsTimeoutMs) ||
      !Array.isArray(value.dohEndpoints) || value.dohEndpoints.length < 1 || value.dohEndpoints.length > 8)
    throw new Error('SDK_CONFIGURATION_INVALID');
  const dohEndpoints: string[] = [];
  for (const endpoint of value.dohEndpoints) {
    if (typeof endpoint !== 'string' || endpoint.length > 2048) throw new Error('SDK_CONFIGURATION_INVALID');
    const url = new URL(endpoint);
    // The qualified source path parses the DoH host as an IP, avoiding recursive DNS.
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || !/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) throw new Error('SDK_CONFIGURATION_INVALID');
    dohEndpoints.push(endpoint);
  }
  return Object.freeze({ rpc: value.rpc, echo: value.echo, preferredGateway: value.preferredGateway, preferredIpr: value.preferredIpr,
    dohEndpoints: Object.freeze(dohEndpoints), clientId: value.clientId, connectTimeoutMs: value.connectTimeoutMs,
    iprAttemptTimeoutMs: value.iprAttemptTimeoutMs, dnsTimeoutMs: value.dnsTimeoutMs });
}

function hex(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]*$/.test(value);
}
function address(value: unknown): boolean {
  return hex(value) && value.length === 42;
}
function block(value: unknown): boolean {
  return (hex(value) && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) ||
    value === 'latest' || value === 'earliest' || value === 'pending' || value === 'safe' || value === 'finalized';
}
function transaction(value: unknown): boolean {
  if (!record(value) || Object.keys(value).length === 0) return false;
  return Object.entries(value).every(([key, item]): boolean => {
    if (key === 'from' || key === 'to') return address(item);
    if (key === 'data' || key === 'input') return hex(item) && item.length % 2 === 0;
    return ['gas', 'gasPrice', 'value', 'nonce', 'type', 'maxFeePerGas', 'maxPriorityFeePerGas'].includes(key) && block(item) && hex(item);
  });
}
function rpcParams(method: RpcMethod, params: readonly unknown[]): boolean {
  switch (method) {
    case 'eth_chainId': case 'eth_blockNumber': case 'eth_gasPrice': return params.length === 0;
    case 'eth_getBlockByNumber': return params.length === 2 && block(params[0]) && typeof params[1] === 'boolean';
    case 'eth_getBalance': case 'eth_getCode': case 'eth_getTransactionCount': return params.length === 2 && address(params[0]) && block(params[1]);
    case 'eth_getTransactionReceipt': case 'eth_getTransactionByHash': return params.length === 1 && hex(params[0]) && params[0].length === 66;
    case 'eth_sendRawTransaction': return params.length === 1 && hex(params[0]) && params[0].length > 2 && params[0].length % 2 === 0;
    case 'eth_call': return params.length === 2 && transaction(params[0]) && block(params[1]);
    case 'eth_estimateGas': return (params.length === 1 || params.length === 2) && transaction(params[0]) && (params.length === 1 || block(params[1]));
    case 'eth_getLogs': {
      const filter = params[0];
      if (params.length !== 1 || !record(filter) || Object.keys(filter).length === 0) return false;
      if ('blockHash' in filter && ('fromBlock' in filter || 'toBlock' in filter)) return false;
      return Object.entries(filter).every(([key, item]): boolean => {
        if (key === 'fromBlock' || key === 'toBlock') return block(item);
        if (key === 'blockHash') return hex(item) && item.length === 66;
        if (key === 'address') return address(item) || (Array.isArray(item) && item.length > 0 && item.length <= 64 && item.every(address));
        if (key !== 'topics' || !Array.isArray(item) || item.length > 4) return false;
        const topic = (candidate: unknown): boolean => candidate === null || (hex(candidate) && candidate.length === 66);
        return item.every((candidate: unknown): boolean => topic(candidate) || (Array.isArray(candidate) && candidate.length <= 64 && candidate.every(topic)));
      });
    }
  }
}
const METHODS: readonly RpcMethod[] = ['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_getBalance', 'eth_getCode', 'eth_call', 'eth_getTransactionCount', 'eth_estimateGas', 'eth_gasPrice', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_sendRawTransaction'];
function method(value: unknown): value is RpcMethod {
  return METHODS.some((candidate): boolean => candidate === value);
}
function validateSend(value: Record<string, unknown>, config: SdkConfiguration): { readonly url: string; readonly init: RequestInit } {
  if (!exact(value, ['type', 'url', 'method', 'body']) || typeof value.url !== 'string' || value.url.length > 2048) throw new Error('SDK_REQUEST_INVALID');
  if (value.method === 'POST') {
    if (value.url !== config.rpc || typeof value.body !== 'string' || value.body.length > 1048576 || new TextEncoder().encode(value.body).byteLength > 1048576) throw new Error('SDK_REQUEST_INVALID');
    const body: unknown = JSON.parse(value.body);
    if (!record(body) || !exact(body, ['jsonrpc', 'id', 'method', 'params']) || body.jsonrpc !== '2.0' ||
        typeof body.id !== 'number' || !Number.isSafeInteger(body.id) || body.id < 1 || !method(body.method) || !Array.isArray(body.params) || !rpcParams(body.method, body.params)) throw new Error('SDK_REQUEST_INVALID');
    return { url: value.url, init: { method: 'POST', body: value.body, headers: { 'Content-Type': 'application/json' } } };
  }
  if (value.method !== 'GET' || value.body !== null) throw new Error('SDK_REQUEST_INVALID');
  const url = new URL(value.url);
  const keys = [...url.searchParams.keys()];
  if (url.origin !== config.echo || url.pathname !== '/' || url.username || url.password || url.hash || keys.length !== 2 ||
      url.searchParams.getAll('format').length !== 1 || url.searchParams.get('format') !== 'json' || url.searchParams.getAll('nonce').length !== 1 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(url.searchParams.get('nonce') ?? '')) throw new Error('SDK_REQUEST_INVALID');
  return { url: value.url, init: { method: 'GET' } };
}

export function createSdkRuntime(dependencies: SdkRuntimeDependencies): SdkRuntime {
  let state: 'idle' | 'setting-up' | 'setup' | 'ready' | 'closed' = 'idle';
  let config: SdkConfiguration | undefined;
  let active = false;
  let owned = false;
  let cleanup: Promise<boolean> | undefined;
  const lifetime = new AbortController();
  async function boundedCleanup(work: () => Promise<void>): Promise<boolean> {
    const deadline = Promise.withResolvers<boolean>();
    const timer = setTimeout((): void => { deadline.resolve(false); }, 5000);
    try { return await Promise.race([(async (): Promise<boolean> => { await work(); return true; })(), deadline.promise]); }
    catch { return false; }
    finally { clearTimeout(timer); }
  }
  async function shutdown(): Promise<void> {
    state = 'closed';
    lifetime.abort(new Error('SDK_RUNTIME_CLOSED'));
    if (owned) cleanup ??= boundedCleanup(async (): Promise<void> => { await dependencies.disconnect(); });
    if (cleanup && !await cleanup) throw new Error('SDK_CLEANUP_UNCONFIRMED');
  }
  function check(signal: AbortSignal): void {
    signal.throwIfAborted();
  }
  async function execute(value: unknown, signal: AbortSignal): Promise<unknown> {
    check(signal);
    if (!record(value) || typeof value.type !== 'string') throw new Error('SDK_REQUEST_INVALID');
    if (value.type === 'setup') {
      if (state !== 'idle' || !exact(value, ['type', 'config'])) throw new Error('SDK_SETUP_UNAVAILABLE');
      config = validateSdkConfiguration(value.config);
      state = 'setting-up';
      owned = true;
      try {
        await dependencies.setup(Object.freeze({ ...config, forceTls: true, disableCoverTraffic: false, disablePoissonTraffic: false, iprMaxAttempts: 1, debug: false, maxRedirects: 0 }));
      } finally {
        if (lifetime.signal.aborted) {
          await cleanup;
          // Acquisition may finish after the first disconnect returned.
          await boundedCleanup(async (): Promise<void> => { await dependencies.disconnect(); });
        }
      }
      check(signal);
      state = 'setup';
      return true;
    }
    if (value.type === 'disconnect') {
      if (!exact(value, ['type'])) throw new Error('SDK_REQUEST_INVALID');
      await shutdown();
      return true;
    }
    if ((state !== 'setup' && state !== 'ready') || !config) throw new Error('SDK_SETUP_REQUIRED');
    if (value.type === 'ready') {
      if (!exact(value, ['type'])) throw new Error('SDK_REQUEST_INVALID');
      const ready = await dependencies.ready();
      check(signal);
      if (ready !== true) throw new Error('SDK_NOT_READY');
      state = 'ready';
      return true;
    }
    if (value.type !== 'send' || state !== 'ready') throw new Error('SDK_REQUEST_INVALID');
    const request = validateSend(value, config);
    const response = await dependencies.send(request.url, { ...request.init, credentials: 'omit', cache: 'no-store', redirect: 'error', signal });
    if (signal.aborted && response.body) await boundedCleanup(async (): Promise<void> => { await response.body?.cancel(); });
    check(signal);
    if (!Number.isInteger(response.status) || response.status < 200 || response.status > 599) throw new Error('SDK_RESPONSE_INVALID');
    let body = '';
    let bytes = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const reader = response.body?.getReader();
    if (reader) {
      let complete = false;
      const cancelled = Promise.withResolvers<never>();
      const abort = (): void => { cancelled.reject(new Error('SDK_RUNTIME_CLOSED')); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        while (true) {
          check(signal);
          const chunk = await Promise.race([reader.read(), cancelled.promise]);
          check(signal);
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 2097152) throw new Error('SDK_RESPONSE_LIMIT');
          body += decoder.decode(chunk.value, { stream: true });
        }
        body += decoder.decode();
        complete = true;
      } finally {
        signal.removeEventListener('abort', abort);
        if (!complete) await boundedCleanup(async (): Promise<void> => { await reader.cancel(); });
        reader.releaseLock();
      }
    }
    check(signal);
    return { status: response.status, body };
  }
  return {
    shutdown,
    async request(message: unknown): Promise<unknown> {
      if (state === 'closed') throw new Error('SDK_RUNTIME_CLOSED');
      if (active) { await shutdown(); throw new Error('SDK_RUNTIME_BUSY'); }
      if (record(message) && message.type === 'disconnect' && exact(message, ['type'])) { await shutdown(); return true; }
      active = true;
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)]);
      const cancelled = Promise.withResolvers<never>();
      const abort = (): void => { cancelled.reject(new Error('SDK_RUNTIME_CLOSED')); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        return await Promise.race([execute(message, signal), cancelled.promise]);
      } catch {
        try { await shutdown(); } catch { throw new Error('SDK_CLEANUP_UNCONFIRMED'); }
        throw new Error('SDK_RUNTIME_FAILED');
      } finally {
        signal.removeEventListener('abort', abort);
        active = false;
      }
    },
  };
}
