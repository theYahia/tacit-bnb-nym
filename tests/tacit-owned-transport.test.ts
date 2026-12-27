import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createOwnedProtectedTransport, TESTNET_RPC, TESTNET_ECHO } from '../src/protected/transport.ts';
import type { OwnedSdkWorker } from '../src/protected/sdk-isolation.ts';
import { PROOF_WORKER_CSP, SDK_WORKER_CSP, workerCsp } from '../src/protected/csp.ts';

const config = { rpc: TESTNET_RPC, echo: TESTNET_ECHO, preferredGateway: 'public-gateway', preferredIpr: 'public-requester',
  dohEndpoints: ['https://192.0.2.53/dns-query'], clientId: 'public-test-client', connectTimeoutMs: 1000,
  iprAttemptTimeoutMs: 1000, dnsTimeoutMs: 1000 };

function fixture(hang: boolean = false): { readonly worker: OwnedSdkWorker; readonly messages: unknown[];
  readonly stopped: () => number; readonly crash: () => void } {
  const listeners = new Map<string, Set<(event: MessageEvent<unknown>) => void>>();
  const messages: unknown[] = [];
  let stopped = 0;
  const emit = (type: string, data?: unknown): void => {
    for (const listener of listeners.get(type) ?? []) listener(new MessageEvent(type, { data }));
  };
  return { messages, stopped: (): number => stopped, crash: (): void => { emit('messageerror'); }, worker: {
    terminate(): void { stopped++; },
    addEventListener(type: string, listener: ((event: MessageEvent<unknown>) => void) | ((event: Event) => void)): void {
      const values = listeners.get(type) ?? new Set<(event: MessageEvent<unknown>) => void>();
      values.add(listener); listeners.set(type, values);
    },
    removeEventListener(type: string, listener: ((event: MessageEvent<unknown>) => void) | ((event: Event) => void)): void {
      listeners.get(type)?.delete(listener);
    },
    postMessage(value: unknown): void {
      messages.push(value);
      if (hang || typeof value !== 'object' || value === null) return;
      const id: unknown = Reflect.get(value, 'id');
      const message: unknown = Reflect.get(value, 'message');
      if (typeof message !== 'object' || message === null) return;
      const type: unknown = Reflect.get(message, 'type');
      let result: unknown = true;
      if (type === 'send') {
        const body: unknown = Reflect.get(message, 'body');
        if (typeof body !== 'string') throw new Error('NO_ECHO_IN_FIXTURE');
        const rpc: unknown = JSON.parse(body);
        if (typeof rpc !== 'object' || rpc === null) throw new Error('RPC');
        result = { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: Reflect.get(rpc, 'id'), result: '0x61' }) };
      }
      queueMicrotask((): void => { emit('message', { id, ok: true, result }); });
    },
  } };
}

test('absent or invalid config refuses before worker creation, without direct fallback', async () => {
  let creations = 0;
  for (const invalid of [null, { ...config, rpc: 'https://other.example' }, { ...config, storagePassphrase: 'forbidden' },
    { ...config, dohEndpoints: ['https://resolver.example/dns-query'] }]) {
    const transport = createOwnedProtectedTransport(invalid, (): OwnedSdkWorker => { creations++; return fixture().worker; });
    await assert.rejects(transport.rpc('eth_chainId', []));
    assert.equal(transport.state(), 'failed');
    await assert.rejects(transport.rpc('eth_chainId', []));
  }
  assert.equal(creations, 0);
});

test('owned bridge routes chain check and requested RPC through one worker and closes once', async () => {
  const f = fixture();
  const transport = createOwnedProtectedTransport(config, (): OwnedSdkWorker => f.worker);
  assert.equal(await transport.rpc('eth_chainId', []), '0x61');
  assert.equal(transport.state(), 'ready');
  const sendMessages = f.messages.filter((value) => typeof value === 'object' && value !== null &&
    typeof Reflect.get(value, 'message') === 'object' && Reflect.get(Reflect.get(value, 'message'), 'type') === 'send');
  assert.equal(sendMessages.length, 2);
  await transport.close();
  transport.terminate();
  assert.equal(f.stopped(), 1);
  await assert.rejects(transport.rpc('eth_chainId', []), /CLOSED/);
});

test('cancel during setup and worker crash permanently fence bridge without new setup', async () => {
  for (const mode of ['cancel', 'crash'] as const) {
    const f = fixture(true); const controller = new AbortController();
    const transport = createOwnedProtectedTransport(config, (): OwnedSdkWorker => f.worker);
    const pending = transport.rpc('eth_chainId', [], controller.signal);
    await Promise.resolve();
    if (mode === 'cancel') controller.abort(); else f.crash();
    await assert.rejects(pending);
    assert.equal(f.stopped(), 1);
    await assert.rejects(transport.rpc('eth_chainId', []));
    assert.equal(f.messages.length, 1);
  }
});

test('concurrent RPC callers share setup and serialize worker messages without losing either result', async () => {
  const f = fixture();
  const transport = createOwnedProtectedTransport(config, (): OwnedSdkWorker => f.worker);
  const first = transport.rpc('eth_chainId', []);
  const second = transport.rpc('eth_chainId', []);
  assert.deepEqual(await Promise.all([first, second]), ['0x61', '0x61']);
  assert.equal(transport.state(), 'ready');
  await transport.close();
  assert.equal(f.stopped(), 1);
});

test('main graph has no vendor SDK singleton and dedicated worker policy grants no external carrier', async () => {
  const transport = await readFile(new URL('../src/protected/transport.ts', import.meta.url), 'utf8');
  const worker = await readFile(new URL('../src/protected/sdk-worker.ts', import.meta.url), 'utf8');
  const vite = await readFile(new URL('../vite.config.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(transport, /@nymproject|mixFetch|fetch\(/);
  assert.doesNotMatch(worker, /from '.\/transport.ts'/);
  assert.match(worker, /createSdkRuntime/);
  assert.match(vite, /workerCsp\(request.url\)/);
  assert.match(PROOF_WORKER_CSP, /worker-src 'none'/);
  assert.match(SDK_WORKER_CSP, /connect-src 'self'; worker-src blob:/);
  assert.doesNotMatch(SDK_WORKER_CSP, /https:|wss:|publicnode|ipify/);
});

test('HTTP worker policy selects dev TypeScript and built JavaScript including query paths', () => {
  for (const url of ['/src/protected/sdk-worker.ts?worker_file&type=module', '/assets/sdk-worker-identity.js?cache=1'])
    assert.equal(workerCsp(url), SDK_WORKER_CSP);
  for (const url of ['/src/tacit/production-worker.ts?worker_file&type=module', '/assets/production-worker-identity.js'])
    assert.equal(workerCsp(url), PROOF_WORKER_CSP);
  for (const url of [undefined, '/protected.html', '/src/protected/sdk-worker.css', '/assets/other.js'])
    assert.equal(workerCsp(url), null);
});
