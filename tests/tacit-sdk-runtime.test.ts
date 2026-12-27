import test from 'node:test';
import assert from 'node:assert/strict';
import { createSdkRuntime, validateSdkConfiguration } from '../src/protected/sdk-runtime.ts';
import type { SdkConfiguration, SdkRuntime, SdkRuntimeDependencies, SdkSetupOptions } from '../src/protected/sdk-runtime.ts';

function configuration(): SdkConfiguration {
  return { rpc: 'https://bsc-testnet-rpc.publicnode.com', echo: 'https://api64.ipify.org', preferredGateway: 'public-gateway',
    preferredIpr: 'public-ipr', dohEndpoints: ['https://192.0.2.53/dns-query'], clientId: 'local-public-test',
    connectTimeoutMs: 30000, iprAttemptTimeoutMs: 15000, dnsTimeoutMs: 5000 };
}
interface Fixture {
  readonly runtime: SdkRuntime;
  readonly setups: SdkSetupOptions[];
  readonly sends: { readonly url: string; readonly init: RequestInit }[];
  readonly disconnects: () => number;
}
function fixture(overrides: Partial<SdkRuntimeDependencies> = {}): Fixture {
  const setups: SdkSetupOptions[] = [];
  const sends: { readonly url: string; readonly init: RequestInit }[] = [];
  let disconnects = 0;
  const runtime = createSdkRuntime({
    async setup(options): Promise<void> { setups.push(options); },
    async ready(): Promise<boolean> { return true; },
    async send(url, init): Promise<Response> { sends.push({ url, init }); return new Response('{"result":"0x61"}', { status: 200, headers: { 'Set-Cookie': 'synthetic=discarded' } }); },
    async disconnect(): Promise<void> { disconnects++; },
    ...overrides,
  });
  return { runtime, setups, sends, disconnects: (): number => disconnects };
}
async function start(runtime: SdkRuntime): Promise<void> {
  assert.equal(await runtime.request({ type: 'setup', config: configuration() }), true);
  assert.equal(await runtime.request({ type: 'ready' }), true);
}
function rpcBody(method = 'eth_chainId', params: readonly unknown[] = []): string {
  return JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
}
function send(body = rpcBody()): unknown {
  return { type: 'send', url: configuration().rpc, method: 'POST', body };
}
const ECHO: string = 'https://api64.ipify.org/?format=json&nonce=00000000-0000-4000-8000-000000000000';

test('configuration is an exact independently cloned deeply frozen public shape', (): void => {
  const input = configuration();
  const result = validateSdkConfiguration(input);
  assert.deepEqual(result, input);
  assert.notEqual(result, input);
  assert.notEqual(result.dohEndpoints, input.dohEndpoints);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.dohEndpoints), true);
  const invalid: readonly unknown[] = [
    { ...input, storagePassphrase: 'synthetic-forbidden' }, { ...input, options: {} }, { ...input, forceTls: false },
    { ...input, rpc: `${input.rpc}/` }, { ...input, echo: 'https://different.example' }, { ...input, clientId: '' },
    { ...input, preferredGateway: '' }, { ...input, preferredIpr: 'x'.repeat(257) },
    { ...input, connectTimeoutMs: 30001 }, { ...input, iprAttemptTimeoutMs: 0 }, { ...input, dnsTimeoutMs: 1.5 },
    { ...input, dohEndpoints: [] }, { ...input, dohEndpoints: ['http://resolver.example'] },
    { ...input, dohEndpoints: ['https://name:synthetic@resolver.example'] }, { ...input, dohEndpoints: ['https://resolver.example/#fragment'] },
    { ...input, dohEndpoints: ['https://resolver.example/'.concat('x'.repeat(2048))] },
  ];
  for (const value of invalid) assert.throws((): SdkConfiguration => validateSdkConfiguration(value));
});

test('DoH hostname is refused before SDK acquisition and closes the runtime', async (): Promise<void> => {
  const f = fixture();
  await assert.rejects(f.runtime.request({ type: 'setup', config: { ...configuration(), dohEndpoints: ['https://resolver.example/dns-query'] } }), { message: 'SDK_RUNTIME_FAILED' });
  assert.equal(f.setups.length, 0);
  assert.equal(f.sends.length, 0);
  assert.equal(f.disconnects(), 0);
  await assert.rejects(f.runtime.request({ type: 'setup', config: configuration() }), /CLOSED/);
});

test('DoH admits parsed IPv4 only, without qualifying a resolver or IPv6 Rust compatibility', (): void => {
  for (const endpoint of ['https://192.0.2.53/dns-query', 'https://192.0.2.53:8443/dns-query', 'https://0xC0000235/dns-query']) {
    assert.deepEqual(validateSdkConfiguration({ ...configuration(), dohEndpoints: [endpoint] }).dohEndpoints, [endpoint]);
  }
  for (const endpoint of ['https://resolver.example/dns-query', 'https://localhost/dns-query', 'https://192.0.2.53.example/dns-query',
    'https://256.0.2.53/dns-query', 'https://[2001:db8::53]/dns-query', 'https://[2001:db8:::53]/dns-query',
    'http://192.0.2.53/dns-query', 'https://user@192.0.2.53/dns-query', 'https://192.0.2.53/dns-query#fragment']) {
    assert.throws((): SdkConfiguration => validateSdkConfiguration({ ...configuration(), dohEndpoints: [endpoint] }));
  }
  assert.throws((): SdkConfiguration => validateSdkConfiguration({ ...configuration(), dohEndpoints: ['https://192.0.2.53/dns-query', 'https://resolver.example/dns-query'] }));
});

test('one setup forces safe options, requires ready, sends fixed options and returns no headers', async (): Promise<void> => {
  const f = fixture();
  await start(f.runtime);
  const options = f.setups[0];
  assert.ok(options);
  assert.equal(Object.isFrozen(options), true);
  assert.equal(Object.isFrozen(options.dohEndpoints), true);
  assert.deepEqual([options.forceTls, options.disableCoverTraffic, options.disablePoissonTraffic, options.iprMaxAttempts, options.debug, options.maxRedirects], [true, false, false, 1, false, 0]);
  assert.deepEqual(await f.runtime.request(send()), { status: 200, body: '{"result":"0x61"}' });
  assert.deepEqual(await f.runtime.request({ type: 'send', url: ECHO, method: 'GET', body: null }), { status: 200, body: '{"result":"0x61"}' });
  assert.equal(f.sends.length, 2);
  for (const request of f.sends) {
    assert.equal(request.init.credentials, 'omit'); assert.equal(request.init.cache, 'no-store'); assert.equal(request.init.redirect, 'error');
    assert.ok(request.init.signal instanceof AbortSignal);
  }
  assert.deepEqual(f.sends[0]?.init.headers, { 'Content-Type': 'application/json' });
  assert.equal(f.sends[1]?.init.headers, undefined);
  await f.runtime.shutdown(); await f.runtime.shutdown();
  assert.equal(f.disconnects(), 1);
  await assert.rejects(f.runtime.request({ type: 'setup', config: configuration() }), /CLOSED/);
});

test('unconfigured, unready, repeated setup, malformed protocol and ready failures permanently close', async (): Promise<void> => {
  const messages: readonly unknown[] = [null, 'authenticate-local', { type: 'ready', extra: true }, { type: 'send' }, { type: 'setup', config: configuration(), extra: true }];
  for (const message of messages) {
    const f = fixture();
    await assert.rejects(f.runtime.request(message));
    await assert.rejects(f.runtime.request({ type: 'setup', config: configuration() }), /CLOSED/);
    assert.equal(f.setups.length, 0); assert.equal(f.sends.length, 0);
  }
  const unready = fixture();
  await unready.runtime.request({ type: 'setup', config: configuration() });
  await assert.rejects(unready.runtime.request(send()));
  assert.equal(unready.sends.length, 0); assert.equal(unready.disconnects(), 1);
  const repeated = fixture(); await start(repeated.runtime);
  await assert.rejects(repeated.runtime.request({ type: 'setup', config: configuration() }));
  assert.equal(repeated.setups.length, 1); assert.equal(repeated.disconnects(), 1);
  const failed = fixture({ async ready(): Promise<boolean> { return false; } });
  await failed.runtime.request({ type: 'setup', config: configuration() });
  await assert.rejects(failed.runtime.request({ type: 'ready' }));
  await assert.rejects(failed.runtime.request({ type: 'ready' }), /CLOSED/);
  assert.equal(failed.disconnects(), 1);
});

test('direct destinations, caller options and malformed JSON-RPC are refused before send', async (): Promise<void> => {
  const invalid: readonly unknown[] = [
    { type: 'send', url: 'https://other.example', method: 'POST', body: rpcBody() },
    { type: 'send', url: `${configuration().rpc}/`, method: 'POST', body: rpcBody() },
    { type: 'send', url: configuration().rpc, method: 'POST', body: rpcBody(), headers: {} },
    { type: 'send', url: configuration().rpc, method: 'POST', body: null },
    { type: 'send', url: ECHO, method: 'PUT', body: null },
    { type: 'send', url: ECHO, method: 'GET', body: '' },
    ...['https://name:synthetic@api64.ipify.org/', `${ECHO}&extra=1`, `${ECHO}&format=json`, `${ECHO}#fragment`, ECHO.replace('/?', '/path?'), ECHO.replace('00000000-0000-4000-8000-000000000000', 'not-a-uuid')]
      .map((url): unknown => ({ type: 'send', url, method: 'GET', body: null })),
    send('not-json'), send('[]'), send(rpcBody('personal_unlockAccount')), send(rpcBody('eth_chainId', ['unexpected'])),
    send(rpcBody('eth_getBalance', ['not-an-address', 'latest'])), send(rpcBody('eth_call', [{ to: '0x'.concat('0'.repeat(40)), unknown: true }, 'latest'])),
    send(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'eth_chainId', params: [] })),
    send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [], extra: true })),
    send('x'.repeat(1048577)), send('\u00e9'.repeat(524289)),
  ];
  for (const value of invalid) {
    const f = fixture(); await start(f.runtime);
    await assert.rejects(f.runtime.request(value));
    await assert.rejects(f.runtime.request(send()), /CLOSED/);
    assert.equal(f.sends.length, 0); assert.equal(f.disconnects(), 1);
  }
});

test('allowlisted read-only RPC parameter shapes remain usable without raw signed fixtures', async (): Promise<void> => {
  const f = fixture(); await start(f.runtime);
  const address = '0x'.concat('0'.repeat(40)); const hash = '0x'.concat('0'.repeat(64));
  const requests: readonly { readonly method: string; readonly params: readonly unknown[] }[] = [
    { method: 'eth_blockNumber', params: [] }, { method: 'eth_gasPrice', params: [] },
    { method: 'eth_getBlockByNumber', params: ['0x1', false] }, { method: 'eth_getBalance', params: [address, 'latest'] },
    { method: 'eth_getCode', params: [address, 'latest'] }, { method: 'eth_getTransactionCount', params: [address, 'pending'] },
    { method: 'eth_getTransactionReceipt', params: [hash] }, { method: 'eth_getTransactionByHash', params: [hash] },
    { method: 'eth_call', params: [{ to: address, data: '0x' }, 'latest'] },
    { method: 'eth_estimateGas', params: [{ to: address, value: '0x0' }] },
    { method: 'eth_getLogs', params: [{ address, fromBlock: '0x1', toBlock: 'latest', topics: [hash, null] }] },
  ];
  for (const request of requests) await f.runtime.request(send(rpcBody(request.method, request.params)));
  assert.equal(f.sends.length, requests.length);
  await f.runtime.shutdown();
});

test('setup throw and send rejection are sanitized and cannot be retried', async (): Promise<void> => {
  const setup = fixture({ async setup(): Promise<void> { throw new Error('synthetic-private-error'); } });
  await assert.rejects(setup.runtime.request({ type: 'setup', config: configuration() }), { message: 'SDK_RUNTIME_FAILED' });
  assert.equal(setup.disconnects(), 1);
  const failed = fixture({ async send(): Promise<Response> { throw new Error('synthetic-private-error'); } });
  await start(failed.runtime);
  await assert.rejects(failed.runtime.request(send()), { message: 'SDK_RUNTIME_FAILED' });
  await assert.rejects(failed.runtime.request(send()), /CLOSED/); assert.equal(failed.disconnects(), 1);
});

test('shutdown during setup fences late acquisition and disconnects again without revival', async (): Promise<void> => {
  const acquisition = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<void>();
  let disconnects = 0;
  const f = fixture({ async setup(): Promise<void> { await acquisition.promise; },
    async disconnect(): Promise<void> { disconnects++; if (disconnects === 2) cleaned.resolve(); } });
  const pending = f.runtime.request({ type: 'setup', config: configuration() });
  const rejected = assert.rejects(pending);
  await f.runtime.shutdown(); await rejected;
  assert.equal(disconnects, 1);
  acquisition.resolve(); await cleaned.promise;
  await assert.rejects(f.runtime.request({ type: 'ready' }), /CLOSED/);
  await f.runtime.shutdown(); assert.equal(disconnects, 2);
});

test('shutdown cancels in-flight send and cancels late response body without exposing result', async (): Promise<void> => {
  const result = Promise.withResolvers<Response>();
  const cancelled = Promise.withResolvers<void>();
  let signal: AbortSignal | null | undefined;
  const f = fixture({ async send(_url, init): Promise<Response> { signal = init.signal; return await result.promise; } });
  await start(f.runtime);
  const pending = f.runtime.request(send()); const rejected = assert.rejects(pending);
  await f.runtime.shutdown(); await rejected;
  assert.equal(signal?.aborted, true);
  result.resolve(new Response(new ReadableStream<Uint8Array>({ cancel(): void { cancelled.resolve(); } })));
  await cancelled.promise;
  await assert.rejects(f.runtime.request(send()), /CLOSED/); assert.equal(f.disconnects(), 1);
});

test('response streaming cap cancels oversized body and closes, exact cap is accepted', async (): Promise<void> => {
  for (const extra of [0, 1]) {
    let cancelled = false;
    const f = fixture({ async send(): Promise<Response> {
      return new Response(new ReadableStream<Uint8Array>({ start(controller): void {
        controller.enqueue(new Uint8Array(2097152).fill(120));
        if (extra) controller.enqueue(new Uint8Array(extra)); else controller.close();
      }, cancel(): void { cancelled = true; } }));
    } });
    await start(f.runtime);
    if (extra) { await assert.rejects(f.runtime.request(send())); assert.equal(cancelled, true); assert.equal(f.disconnects(), 1); }
    else {
      const response = await f.runtime.request(send());
      assert.ok(typeof response === 'object' && response !== null);
      const body: unknown = Reflect.get(response, 'body');
      assert.equal(typeof body, 'string');
      assert.ok(typeof body === 'string');
      assert.equal(body.length, 2097152);
      await f.runtime.shutdown();
    }
  }
});

test('hung stream is cancelled on shutdown and hung disconnect is bounded and idempotent', async (context): Promise<void> => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = false;
  const f = fixture({ async send(): Promise<Response> { return new Response(new ReadableStream<Uint8Array>({ cancel(): void { cancelled = true; } })); } });
  await start(f.runtime);
  const pending = f.runtime.request(send()); const rejected = assert.rejects(pending);
  await Promise.resolve(); await Promise.resolve();
  await f.runtime.shutdown(); await rejected;
  assert.equal(cancelled, true);
  const forever = Promise.withResolvers<void>(); let disconnects = 0;
  const hung = fixture({ async disconnect(): Promise<void> { disconnects++; await forever.promise; } });
  await start(hung.runtime);
  const closing = hung.runtime.shutdown();
  const failedCleanup = assert.rejects(closing, /CLEANUP_UNCONFIRMED/);
  context.mock.timers.tick(4999);
  assert.equal(disconnects, 1);
  context.mock.timers.tick(1); await failedCleanup; await assert.rejects(hung.runtime.shutdown(), /CLEANUP_UNCONFIRMED/);
  assert.equal(disconnects, 1);
  await assert.rejects(hung.runtime.request(send()), /CLOSED/);
  forever.resolve();
});

test('failed or hung disconnect never returns success acknowledgement', async (context): Promise<void> => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = fixture({ async disconnect(): Promise<void> { throw new Error('synthetic-private-error'); } });
  await start(failed.runtime);
  await assert.rejects(failed.runtime.request({ type: 'disconnect' }), { message: 'SDK_CLEANUP_UNCONFIRMED' });
  await assert.rejects(failed.runtime.request({ type: 'ready' }), /CLOSED/);
  const forever = Promise.withResolvers<void>();
  const hung = fixture({ async disconnect(): Promise<void> { await forever.promise; } });
  await start(hung.runtime);
  const rejection = assert.rejects(hung.runtime.request({ type: 'disconnect' }), /CLEANUP_UNCONFIRMED/);
  context.mock.timers.tick(5000); await rejection;
  await assert.rejects(hung.runtime.request(send()), /CLOSED/);
  forever.resolve();
});

test('disconnect protocol closes once and concurrent request closes an active setup', async (): Promise<void> => {
  const f = fixture(); await start(f.runtime);
  assert.equal(await f.runtime.request({ type: 'disconnect' }), true);
  await f.runtime.shutdown(); assert.equal(f.disconnects(), 1);
  const acquisition = Promise.withResolvers<void>();
  const concurrent = fixture({ async setup(): Promise<void> { await acquisition.promise; } });
  const pending = concurrent.runtime.request({ type: 'setup', config: configuration() }); const rejected = assert.rejects(pending);
  await assert.rejects(concurrent.runtime.request({ type: 'ready' }), /BUSY/); await rejected;
  acquisition.resolve();
  await concurrent.runtime.shutdown();
});
