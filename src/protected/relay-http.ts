// Typed HTTP binding for the loopback relay (loopback-relay.ts): the browser
// submits an immutable operation id plus the proof-bound public payload, and the
// server owns policy validation, nonce selection, signing and the sole
// private-operation broadcast. Responses carry only sanitized status/hash/digest;
// raw signed bytes never cross this boundary. Node-side test adapter only (it
// imports node:http and the Anvil signing runtime), never referenced by the
// browser bundle. Loopback origin is enforced on every request.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createLoopbackRelay, inMemoryLoopbackStore } from './loopback-relay.ts';
import type { LoopbackRelay, LoopbackRelayPayload, LoopbackRelayStore } from './loopback-relay.ts';
import { makeAnvilRelayChain, makeRelayGasSigner, relayAddressFromSecret } from './relay-runtime.ts';
import type { RelayGasConfig } from './relay-runtime.ts';

export const RELAY_ID_PATTERN: RegExp = /^[a-z0-9-]{1,64}$/;
export const MAX_RELAY_BODY_BYTES: number = 131072;

const encoder = new TextEncoder();

export interface TypedRelayCapabilities {
  readonly chainId: '1337';
  readonly pool: string;
  readonly bound: string;
  readonly submit: boolean;
  readonly status: boolean;
  readonly reconcile: boolean;
}

export interface TypedRelaySubmitResponse {
  readonly id: string;
  readonly status: string;
  readonly hash: string | null;
  readonly digest: string;
}

export interface TypedRelayQueryResponse {
  readonly status: string;
  readonly hash: string | null;
}

export type RelayHttpErrorCode =
  | 'RELAY_METHOD_NOT_ALLOWED'
  | 'RELAY_NOT_FOUND'
  | 'RELAY_BODY_REQUIRED'
  | 'RELAY_BODY_TOO_LARGE'
  | 'RELAY_BODY_INVALID'
  | 'RELAY_OPERATION_ID_INVALID'
  | 'RELAY_ORIGIN_REJECTED'
  | 'RELAY_PAYLOAD_INVALID'
  | 'RELAY_DIGEST_MISMATCH'
  | 'RELAY_CHAIN_REQUIRED'
  | 'RELAY_POOL_MISMATCH'
  | 'RELAY_OPERATION_UNKNOWN';

export function relayStatusCode(code: RelayHttpErrorCode): number {
  switch (code) {
    case 'RELAY_OPERATION_UNKNOWN': return 404;
    case 'RELAY_CHAIN_REQUIRED': return 503;
    default: return 400;
  }
}

function loopbackHost(value: string | undefined): boolean {
  if (value === undefined) return false;
  const host = value.split('@').at(-1) ?? value;
  const normalized = host.replace(/^\[/, '').replace(/\]\S*$/, '').replace(/:\d+$/, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function requestIsLoopback(request: IncomingMessage): boolean {
  const remote = request.socket.remoteAddress;
  if (remote !== undefined && (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')) return true;
  return loopbackHost(request.headers.host) || loopbackHost(request.headers.origin);
}

export class RelayHttpError extends Error {
  readonly code: RelayHttpErrorCode;
  constructor(code: RelayHttpErrorCode) {
    super(code);
    this.name = 'RelayHttpError';
    this.code = code;
  }
}

function fail(code: RelayHttpErrorCode): never { throw new RelayHttpError(code); }

async function readJsonBody(request: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of request) {
    signal.throwIfAborted();
    const bytes = chunk instanceof Uint8Array ? chunk : encoder.encode(String(chunk));
    total += bytes.length;
    if (total > MAX_RELAY_BODY_BYTES) fail('RELAY_BODY_TOO_LARGE');
    chunks.push(bytes);
  }
  if (total === 0) fail('RELAY_BODY_REQUIRED');
  let body = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const chunk of chunks) body += decoder.decode(chunk);
  try { return JSON.parse(body); }
  catch { fail('RELAY_BODY_INVALID'); }
}

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) fail('RELAY_BODY_INVALID');
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || own.some((key): boolean => typeof key !== 'string' || !keys.includes(key))) fail('RELAY_BODY_INVALID');
  const fields: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) fail('RELAY_BODY_INVALID');
    fields[key] = descriptor.value;
  }
  return fields;
}

function parseSubmit(value: unknown): { readonly id: string; readonly payload: LoopbackRelayPayload } {
  const fields = exact(value, ['id', 'payload']);
  if (typeof fields.id !== 'string' || !RELAY_ID_PATTERN.test(fields.id)) fail('RELAY_OPERATION_ID_INVALID');
  return { id: fields.id, payload: fields.payload as LoopbackRelayPayload };
}

function parseOperand(value: unknown): string {
  const fields = exact(value, ['id']);
  if (typeof fields.id !== 'string' || !RELAY_ID_PATTERN.test(fields.id)) fail('RELAY_OPERATION_ID_INVALID');
  return fields.id;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json');
  response.setHeader('Cache-Control', 'no-store');
  response.end(JSON.stringify(value));
}

function mapError(error: unknown): { status: number; body: { error: string } } {
  if (error instanceof RelayHttpError) return { status: relayStatusCode(error.code), body: { error: error.code } };
  if (error instanceof Error) {
    const message = error.message;
    if (message === 'INVALID_LOOPBACK_PAYLOAD') return { status: 400, body: { error: 'RELAY_PAYLOAD_INVALID' } };
    if (message === 'LOOPBACK_DIGEST_MISMATCH') return { status: 400, body: { error: 'RELAY_DIGEST_MISMATCH' } };
    if (message === 'LOOPBACK_CHAIN_REQUIRED') return { status: 503, body: { error: 'RELAY_CHAIN_REQUIRED' } };
    if (message === 'LOOPBACK_POOL_MISMATCH') return { status: 400, body: { error: 'RELAY_POOL_MISMATCH' } };
    if (message === 'LOOPBACK_OPERATION_UNKNOWN') return { status: 404, body: { error: 'RELAY_OPERATION_UNKNOWN' } };
    if (message === 'INVALID_LOOPBACK_OPERATION_ID') return { status: 400, body: { error: 'RELAY_OPERATION_ID_INVALID' } };
  }
  // Sanitized: an unknown internal failure is never echoed as a stack trace.
  return { status: 500, body: { error: 'RELAY_INTERNAL' } };
}

export interface RelayHttpDependencies {
  readonly relay: LoopbackRelay;
}

// Routes a typed loopback relay over HTTP. The signer and chain stay inside the
// relay; this handler never reads them and never surfaces raw signed bytes.
export function createRelayHttpHandler(dependencies: RelayHttpDependencies):
  (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const { relay } = dependencies;
  return async (request, response): Promise<void> => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      if (!requestIsLoopback(request)) fail('RELAY_ORIGIN_REJECTED');
      const path = (request.url ?? '/').split('?')[0];
      if (path === '/relay/capabilities' && request.method === 'GET') {
        const capabilities = relay.capabilities();
        sendJson(response, 200, { chainId: capabilities.chainId, pool: capabilities.pool, bound: capabilities.bound,
          submit: true, status: true, reconcile: true } satisfies TypedRelayCapabilities);
        return;
      }
      if (path === '/relay/submit' && request.method === 'POST') {
        const body = await readJsonBody(request, AbortSignal.timeout(30000));
        const parsed = parseSubmit(body);
        const result = await relay.submit(parsed.id, parsed.payload);
        sendJson(response, 200, { id: result.id, status: result.status, hash: result.hash, digest: result.digest } satisfies TypedRelaySubmitResponse);
        return;
      }
      if (path.startsWith('/relay/status/') && request.method === 'GET') {
        const id = decodeURIComponent(path.slice('/relay/status/'.length));
        if (!RELAY_ID_PATTERN.test(id)) fail('RELAY_OPERATION_ID_INVALID');
        const result = await relay.status(id);
        sendJson(response, 200, { status: result.status, hash: result.hash } satisfies TypedRelayQueryResponse);
        return;
      }
      if (path === '/relay/reconcile' && request.method === 'POST') {
        const body = await readJsonBody(request, AbortSignal.timeout(30000));
        const id = parseOperand(body);
        const result = await relay.reconcile(id);
        sendJson(response, 200, { status: result.status, hash: result.hash } satisfies TypedRelayQueryResponse);
        return;
      }
      if (path.startsWith('/relay/')) fail('RELAY_NOT_FOUND');
      fail('RELAY_METHOD_NOT_ALLOWED');
    } catch (error) {
      const mapped = mapError(error);
      sendJson(response, mapped.status, mapped.body);
    }
  };
}

export interface AnvilRelayWiring extends RelayHttpDependencies {
  readonly relay: LoopbackRelay;
  readonly nonceOwner: string;
  readonly store: LoopbackRelayStore;
  capabilities(): TypedRelayCapabilities;
}

// Wires the typed loopback relay to a disposable Anvil chain1337. The relay owns
// an ephemeral gas key (generated here, never exported) and signs before Anvil
// sees a raw transaction. The browser learns only the nonce-owner address.
export function createAnvilRelayHttp(opts: {
  readonly pool: string;
  readonly chainId: bigint;
  readonly gasPrice: bigint;
  readonly gasLimit: bigint;
  readonly rpcUrl: string;
  readonly bindHost: '127.0.0.1' | 'localhost';
  readonly store?: LoopbackRelayStore;
}): AnvilRelayWiring {
  let relaySecret: Uint8Array<ArrayBuffer> | null = null;
  for (;;) {
    const candidate = globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)));
    try { relayAddressFromSecret(candidate); relaySecret = candidate; break; } catch { /* invalid scalar, retry */ }
  }
  const nonceOwner = relayAddressFromSecret(relaySecret);
  const gasConfig: RelayGasConfig = { pool: opts.pool, chainId: opts.chainId, gasPrice: opts.gasPrice, gasLimit: opts.gasLimit };
  const store = opts.store ?? inMemoryLoopbackStore();
  const relay = createLoopbackRelay({
    store,
    chain: makeAnvilRelayChain(opts.rpcUrl),
    signer: makeRelayGasSigner(relaySecret, gasConfig),
    nonceOwner,
    pool: opts.pool,
    bindHost: opts.bindHost,
  });
  const capabilities = (): TypedRelayCapabilities => ({ chainId: '1337', pool: opts.pool.toLowerCase(), bound: opts.bindHost,
    submit: true, status: true, reconcile: true });
  return { relay, nonceOwner, store, capabilities };
}
