// Browser-side typed client for the loopback relay (relay-http.ts). The browser
// submits an immutable operation id plus the proof-bound public payload and reads
// back only sanitized status/hash/digest. It never posts raw signed bytes and
// never requests a signature — those capabilities live in the server-side relay,
// which owns nonce selection, signing and the sole private-operation broadcast.
// Same-origin only; the direct fetch guard (guard.ts) rejects any foreign origin.

import type { LoopbackRelayPayload } from './loopback-relay.ts';
import type { TypedRelayCapabilities, TypedRelayQueryResponse, TypedRelaySubmitResponse } from './relay-http.ts';

export interface RelayClient {
  capabilities(): Promise<TypedRelayCapabilities>;
  submit(id: string, payload: LoopbackRelayPayload): Promise<TypedRelaySubmitResponse>;
  status(id: string): Promise<TypedRelayQueryResponse>;
  reconcile(id: string): Promise<TypedRelayQueryResponse>;
}

interface RelayTransport {
  post(path: string, body: unknown, signal: AbortSignal): Promise<unknown>;
  get(path: string, signal: AbortSignal): Promise<unknown>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireStatus(value: Record<string, unknown>): string {
  const status = value.status;
  if (typeof status !== 'string' || status.length > 64) throw new Error('RELAY_STATUS_INVALID');
  return status;
}
function requireHash(value: Record<string, unknown>): string | null {
  const hash = value.hash;
  if (hash === null) return null;
  if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/.test(hash)) throw new Error('RELAY_HASH_INVALID');
  return hash;
}

function parseSubmitResponse(value: unknown): TypedRelaySubmitResponse {
  if (!record(value) || Object.keys(value).sort().join(',') !== 'digest,hash,id,status') throw new Error('RELAY_RESPONSE_INVALID');
  const { id, digest } = value;
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id) || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error('RELAY_RESPONSE_INVALID');
  }
  return Object.freeze({ id, status: requireStatus(value), hash: requireHash(value), digest });
}

function parseQueryResponse(value: unknown): TypedRelayQueryResponse {
  if (!record(value) || Object.keys(value).sort().join(',') !== 'hash,status') throw new Error('RELAY_RESPONSE_INVALID');
  return Object.freeze({ status: requireStatus(value), hash: requireHash(value) });
}

function parseCapabilities(value: unknown): TypedRelayCapabilities {
  if (!record(value)) throw new Error('RELAY_RESPONSE_INVALID');
  const { chainId, pool, bound, submit, status, reconcile } = value;
  if (chainId !== '1337' || typeof pool !== 'string' || !/^0x[0-9a-f]{40}$/.test(pool) ||
      typeof bound !== 'string' || submit !== true || status !== true || reconcile !== true) throw new Error('RELAY_RESPONSE_INVALID');
  return Object.freeze({ chainId: '1337', pool: pool.toLowerCase(), bound, submit: true, status: true, reconcile: true });
}

export function createRelayClient(transport: RelayTransport = createFetchTransport()): RelayClient {
  async function post(path: string, body: unknown): Promise<unknown> {
    const signal = AbortSignal.timeout(30000);
    return await transport.post(path, body, signal);
  }
  async function get(path: string): Promise<unknown> {
    const signal = AbortSignal.timeout(30000);
    return await transport.get(path, signal);
  }
  return {
    async capabilities(): Promise<TypedRelayCapabilities> { return parseCapabilities(await get('/relay/capabilities')); },
    async submit(id: string, payload: LoopbackRelayPayload): Promise<TypedRelaySubmitResponse> {
      return parseSubmitResponse(await post('/relay/submit', { id, payload }));
    },
    async status(id: string): Promise<TypedRelayQueryResponse> { return parseQueryResponse(await get('/relay/status/' + encodeURIComponent(id))); },
    async reconcile(id: string): Promise<TypedRelayQueryResponse> { return parseQueryResponse(await post('/relay/reconcile', { id })); },
  };
}

export function createFetchTransport(): RelayTransport {
  async function request(url: string, init: RequestInit): Promise<unknown> {
    const response = await fetch(url, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store' });
    if (!response.ok) throw new Error('RELAY_HTTP_FAILURE');
    return await response.json();
  }
  return {
    async post(path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
      return await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal });
    },
    async get(path: string, signal: AbortSignal): Promise<unknown> {
      return await request(path, { method: 'GET', signal });
    },
  };
}
