import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProtectedTransport, protectedTransport, RpcCallError, TESTNET_RPC, SDK_CLEANUP_DEADLINE_MS } from '../src/protected/transport.ts';
import { directAllowed } from '../src/protected/guard.ts';
import { PROTECTED_CSP } from '../src/protected/csp.ts';

test('protected policy allows bootstrap/WSS/blob/WASM, not RPC or echo HTTPS', () => {
  assert.match(PROTECTED_CSP, /connect-src 'self' https:\/\/validator.nymtech.net wss:/);
  assert.match(PROTECTED_CSP, /worker-src 'self' blob:/);
  assert.match(PROTECTED_CSP, /'wasm-unsafe-eval'/);
  assert.doesNotMatch(PROTECTED_CSP, /bnbchain|ipify|connect-src[^;]*https: /);
});
test('direct guard accepts only application origin and exact HTTPS bootstrap', () => {
  const origin = 'http://127.0.0.1:4173';
  assert.equal(directAllowed('/src/protected/app.ts', origin), true);
  assert.equal(directAllowed('https://validator.nymtech.net/api/v1', origin), true);
  for (const url of [TESTNET_RPC, 'https://api64.ipify.org', 'https://validator.nymtech.net.evil.org', 'http://validator.nymtech.net', 'https://user:password@validator.nymtech.net']) assert.equal(directAllowed(url, origin), false);
});
test('one setup attempt fails closed without send, retry or fallback', async () => {
  let setups = 0;
  let sends = 0;
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async () => { setups++; throw new Error('offline'); }, ready: async () => true,
    send: async () => { sends++; throw new Error('must not send'); } });
  await assert.rejects(transport.rpc('eth_chainId', []));
  await assert.rejects(transport.rpc('eth_chainId', []));
  await assert.rejects(transport.echo());
  assert.equal(setups, 1);
  assert.equal(sends, 0);
  assert.equal(transport.state(), 'failed');
});
test('wrong chain blocks supplied calls before transaction submission', async () => {
  const methods: string[] = [];
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async () => {}, ready: async () => true, send: async (url, init) => {
    assert.equal(url, TESTNET_RPC);
    const body: unknown = JSON.parse(String(init.body));
    if (typeof body !== 'object' || body === null || !('method' in body) || typeof body.method !== 'string' || !('id' in body)) throw new Error('bad request');
    methods.push(body.method);
    return Response.json({ jsonrpc: '2.0', id: body.id, result: '0x38' });
  } });
  await assert.rejects(transport.rpc('eth_sendRawTransaction', ['0x00']), /testnet/);
  assert.deepEqual(methods, ['eth_chainId']);
});
test('concurrent protected calls share setup and validate exact response ID', async () => {
  let setups = 0;
  let sends = 0;
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async () => { setups++; }, ready: async () => true, send: async (url, init) => {
    sends++;
    assert.equal(url, TESTNET_RPC);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal);
    const body: unknown = JSON.parse(String(init.body));
    if (typeof body !== 'object' || body === null || !('id' in body)) throw new Error('bad request');
    return Response.json({ jsonrpc: '2.0', id: body.id, result: '0x61' });
  } });
  assert.deepEqual(await Promise.all([transport.rpc('eth_chainId', []), transport.rpc('eth_chainId', [])]), ['0x61', '0x61']);
  assert.equal(setups, 1);
  assert.equal(sends, 3);
});
test('lost tunnel and malformed response permanently fail closed', async () => {
  let ready = true;
  let sends = 0;
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async () => {}, ready: async () => ready, send: async () => {
    sends++;
    return Response.json({ jsonrpc: '2.0', id: sends, result: '0x61' });
  } });
  await transport.rpc('eth_chainId', []);
  ready = false;
  await assert.rejects(transport.rpc('eth_chainId', []));
  ready = true;
  await assert.rejects(transport.rpc('eth_chainId', []));
  assert.equal(sends, 2);
  const malformed = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async () => {}, ready: async () => true, send: async () => Response.json({ jsonrpc: '2.0', id: 999, result: '0x61' }) });
  await assert.rejects(malformed.rpc('eth_chainId', []), /Invalid/);
  assert.equal(malformed.state(), 'failed');
});
test('valid matching JSON-RPC revert preserves ready tunnel and error details', async () => {
  let sends = 0;
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async () => {}, ready: async () => true, send: async () => {
    sends++;
    return sends === 2 ? Response.json({ jsonrpc: '2.0', id: sends, error: { code: 3, message: 'execution reverted', data: '0xdead' } }) : Response.json({ jsonrpc: '2.0', id: sends, result: '0x61' });
  } });
  await assert.rejects(transport.rpc('eth_call', []), (error: unknown) => error instanceof RpcCallError && error.code === 3 && error.data === '0xdead');
  assert.equal(transport.state(), 'ready');
  assert.equal(await transport.rpc('eth_chainId', []), '0x61');
});

test('pre-aborted RPC never starts setup or sends and remains failed', async (): Promise<void> => {
  let setups = 0;
  let sends = 0;
  const controller = new AbortController();
  controller.abort();
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async (): Promise<void> => { setups++; },
    ready: async (): Promise<boolean> => true,
    send: async (): Promise<Response> => { sends++; throw new Error('must not send'); } });
  await assert.rejects(transport.rpc('eth_chainId', [], controller.signal), { name: 'AbortError' });
  await assert.rejects(transport.rpc('eth_chainId', []), /reload required/);
  assert.equal(setups, 0);
  assert.equal(sends, 0);
  assert.equal(transport.state(), 'failed');
});

test('cancellation during startup readiness prevents chain probe and late ready state', async (): Promise<void> => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<boolean>();
  let sends = 0;
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async (): Promise<void> => {},
    ready: async (): Promise<boolean> => { entered.resolve(); return await held.promise; },
    send: async (): Promise<Response> => { sends++; throw new Error('must not send'); } });
  const pending = transport.rpc('eth_chainId', [], controller.signal);
  await entered.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  held.resolve(true);
  assert.equal(sends, 0);
  assert.equal(transport.state(), 'failed');
});

test('pending RPC receives combined caller signal and discards late successful response', async (): Promise<void> => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<AbortSignal>();
  const held = Promise.withResolvers<Response>();
  let sends = 0;
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async (): Promise<void> => {}, ready: async (): Promise<boolean> => true,
    send: async (_url, init): Promise<Response> => {
      sends++;
      if (sends === 1) return Response.json({ jsonrpc: '2.0', id: 1, result: '0x61' });
      assert.ok(init.signal);
      entered.resolve(init.signal);
      return await held.promise;
    } });
  const pending = transport.rpc('eth_call', [], controller.signal);
  const observed = await entered.promise;
  assert.notEqual(observed, controller.signal);
  assert.equal(observed.aborted, false);
  controller.abort();
  assert.equal(observed.aborted, true);
  held.resolve(Response.json({ jsonrpc: '2.0', id: 2, result: 'late' }));
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(transport.rpc('eth_call', []), /reload required/);
  assert.equal(sends, 2);
  assert.equal(transport.state(), 'failed');
});

test('shared startup cannot revive failure latched by another cancelled caller', async (): Promise<void> => {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let sends = 0;
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async (): Promise<void> => { entered.resolve(); await held.promise; },
    ready: async (): Promise<boolean> => true,
    send: async (): Promise<Response> => { sends++; return Response.json({ jsonrpc: '2.0', id: sends, result: '0x61' }); } });
  const pending = transport.rpc('eth_chainId', []);
  await entered.promise;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(transport.rpc('eth_chainId', [], controller.signal), { name: 'AbortError' });
  held.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(sends, 0);
  assert.equal(transport.state(), 'failed');
});

test('cancellation while response body is pending discards late parsed success', async (): Promise<void> => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const body = Promise.withResolvers<unknown>();
  let sends = 0;
  const transport = createProtectedTransport({ disconnect: async (): Promise<void> => {}, setup: async (): Promise<void> => {}, ready: async (): Promise<boolean> => true,
    send: async (): Promise<Response> => {
      sends++;
      const response = Response.json({ jsonrpc: '2.0', id: sends, result: '0x61' });
      if (sends === 2) response.json = async (): Promise<unknown> => { entered.resolve(); return await body.promise; };
      return response;
    } });
  const pending = transport.rpc('eth_call', [], controller.signal);
  await entered.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  body.resolve({ jsonrpc: '2.0', id: 2, result: 'late' });
  assert.equal(transport.state(), 'failed');
  assert.equal(sends, 2);
});

test('partial setup failure disconnects once and never reacquires resources', async (): Promise<void> => {
  let disconnects = 0;
  let setups = 0;
  const transport = createProtectedTransport({
    setup: async (): Promise<void> => { setups++; throw new Error('partial setup'); },
    disconnect: async (): Promise<void> => { disconnects++; },
    ready: async (): Promise<boolean> => { throw new Error('must not inspect'); },
    send: async (): Promise<Response> => { throw new Error('must not send'); },
  });
  await assert.rejects(transport.rpc('eth_call', []), /partial setup/);
  await assert.rejects(transport.echo(), /reload required/);
  assert.equal(setups, 1);
  assert.equal(disconnects, 1);
});

test('pre-aborted caller does not disconnect an unowned singleton', async (): Promise<void> => {
  let disconnects = 0;
  const controller = new AbortController();
  controller.abort();
  const transport = createProtectedTransport({
    setup: async (): Promise<void> => { throw new Error('must not setup'); },
    disconnect: async (): Promise<void> => { disconnects++; },
    ready: async (): Promise<boolean> => true,
    send: async (): Promise<Response> => { throw new Error('must not send'); },
  });
  await assert.rejects(transport.rpc('eth_call', [], controller.signal), { name: 'AbortError' });
  assert.equal(disconnects, 0);
});

test('cancelled setup disconnects immediately and cleans resources acquired by late setup', async (): Promise<void> => {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const lateCleanup = Promise.withResolvers<void>();
  const controller = new AbortController();
  let resource = false;
  let disconnects = 0;
  let sends = 0;
  const transport = createProtectedTransport({
    setup: async (): Promise<void> => { entered.resolve(); await held.promise; resource = true; },
    disconnect: async (): Promise<void> => { resource = false; disconnects++; if (disconnects === 2) lateCleanup.resolve(); },
    ready: async (): Promise<boolean> => true,
    send: async (): Promise<Response> => { sends++; throw new Error('must not send'); },
  });
  const pending = transport.rpc('eth_call', [], controller.signal);
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await entered.promise;
  controller.abort();
  await rejected;
  assert.equal(disconnects, 1);
  held.resolve();
  await lateCleanup.promise;
  assert.equal(resource, false);
  assert.equal(disconnects, 2);
  assert.equal(sends, 0);
  assert.equal(transport.state(), 'failed');
});

test('cancellation releases owned request resources without waiting for send and awaits cleanup', async (): Promise<void> => {
  const entered = Promise.withResolvers<void>();
  const cleanupEntered = Promise.withResolvers<void>();
  const cleanupHeld = Promise.withResolvers<void>();
  const sendHeld = Promise.withResolvers<Response>();
  const controller = new AbortController();
  let disconnects = 0;
  let sends = 0;
  let settled = false;
  let resource = true;
  const transport = createProtectedTransport({
    setup: async (): Promise<void> => {},
    disconnect: async (): Promise<void> => { disconnects++; resource = false; cleanupEntered.resolve(); await cleanupHeld.promise; },
    ready: async (): Promise<boolean> => true,
    send: async (): Promise<Response> => {
      sends++;
      if (sends === 1) return Response.json({ jsonrpc: '2.0', id: 1, result: '0x61' });
      entered.resolve();
      return await sendHeld.promise;
    },
  });
  const pending = transport.rpc('eth_call', [], controller.signal);
  const rejected = (async (): Promise<void> => { await assert.rejects(pending, { name: 'AbortError' }); settled = true; })();
  await entered.promise;
  controller.abort();
  await cleanupEntered.promise;
  assert.equal(resource, false);
  assert.equal(settled, false);
  assert.equal(transport.state(), 'failed');
  cleanupHeld.resolve();
  await rejected;
  await assert.rejects(transport.echo(), /reload required/);
  assert.equal(disconnects, 1);
  assert.equal(sends, 2);
  sendHeld.reject(new Error('late SDK rejection'));
});

test('one cancelled caller rejects other active RPC and echo calls without late success', async (): Promise<void> => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Response>();
  let sends = 0;
  let disconnects = 0;
  const transport = createProtectedTransport({
    setup: async (): Promise<void> => {},
    disconnect: async (): Promise<void> => { disconnects++; },
    ready: async (): Promise<boolean> => true,
    send: async (): Promise<Response> => {
      sends++;
      if (sends === 1) return Response.json({ jsonrpc: '2.0', id: 1, result: '0x61' });
      if (sends === 4) entered.resolve();
      return await held.promise;
    },
  });
  const rejected = Promise.all([
    assert.rejects(transport.rpc('eth_call', [], controller.signal), { name: 'AbortError' }),
    assert.rejects(transport.rpc('eth_blockNumber', []), { name: 'AbortError' }),
    assert.rejects(transport.echo(), { name: 'AbortError' }),
  ]);
  await entered.promise;
  controller.abort();
  await rejected;
  assert.equal(disconnects, 1);
  held.resolve(Response.json({ ip: '127.0.0.1' }));
  assert.equal(transport.state(), 'failed');
});

test('protocol and echo failures disconnect while a valid RPC revert retains ownership', async (): Promise<void> => {
  for (const failure of ['protocol', 'echo', 'revert']) {
    let sends = 0;
    let disconnects = 0;
    const transport = createProtectedTransport({
      setup: async (): Promise<void> => {},
      disconnect: async (): Promise<void> => { disconnects++; },
      ready: async (): Promise<boolean> => true,
      send: async (): Promise<Response> => {
        sends++;
        if (sends === 1) return Response.json({ jsonrpc: '2.0', id: 1, result: '0x61' });
        if (failure === 'revert') return Response.json({ jsonrpc: '2.0', id: sends, error: { code: 3, message: 'revert' } });
        return Response.json({ invalid: true });
      },
    });
    await assert.rejects(failure === 'echo' ? transport.echo() : transport.rpc('eth_call', []));
    assert.equal(disconnects, failure === 'revert' ? 0 : 1);
    assert.equal(transport.state(), failure === 'revert' ? 'ready' : 'failed');
  }
});

test('cleanup failure surfaces both errors and remains latched without cleanup retry', async (): Promise<void> => {
  const setupError = new Error('setup failed');
  const cleanupError = new Error('disconnect failed');
  let disconnects = 0;
  const transport = createProtectedTransport({
    setup: async (): Promise<void> => { throw setupError; },
    disconnect: async (): Promise<void> => { disconnects++; throw cleanupError; },
    ready: async (): Promise<boolean> => true,
    send: async (): Promise<Response> => { throw new Error('must not send'); },
  });
  await assert.rejects(transport.rpc('eth_call', []), (error: unknown): boolean =>
    error instanceof AggregateError && error.errors[0] === setupError && error.errors[1] === cleanupError);
  await assert.rejects(transport.echo(), /SDK cleanup failed/);
  assert.equal(disconnects, 1);
  assert.equal(transport.state(), 'failed');
});

test('hung SDK disconnect is bounded but physical termination remains unconfirmed', async (context): Promise<void> => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let disconnects = 0;
  const transport = createProtectedTransport({
    setup: async (): Promise<void> => { throw new Error('setup failed'); },
    disconnect: async (): Promise<void> => { disconnects++; entered.resolve(); await held.promise; },
    ready: async (): Promise<boolean> => true,
    send: async (): Promise<Response> => { throw new Error('must not send'); },
  });
  const rejected = assert.rejects(transport.rpc('eth_call', []), (error: unknown): boolean =>
    error instanceof AggregateError && error.errors[0] instanceof Error && error.errors[0].message === 'setup failed' &&
    error.errors[1] instanceof Error && /physical termination unconfirmed/.test(error.errors[1].message));
  await entered.promise;
  context.mock.timers.tick(SDK_CLEANUP_DEADLINE_MS);
  await rejected;
  await assert.rejects(transport.echo(), /SDK cleanup failed/);
  assert.equal(disconnects, 1);
  assert.equal(transport.state(), 'failed');
  held.resolve();
});

test('operation deadline disconnects a stalled SDK setup, not just its caller', async (context): Promise<void> => {
  const deadline = new AbortController();
  context.mock.method(AbortSignal, 'timeout', (milliseconds: number): AbortSignal => {
    assert.equal(milliseconds, 30000);
    return deadline.signal;
  });
  const entered = Promise.withResolvers<void>();
  const setupHeld = Promise.withResolvers<void>();
  let disconnects = 0;
  const transport = createProtectedTransport({
    setup: async (): Promise<void> => { entered.resolve(); await setupHeld.promise; },
    disconnect: async (): Promise<void> => { disconnects++; },
    ready: async (): Promise<boolean> => { throw new Error('must not inspect'); },
    send: async (): Promise<Response> => { throw new Error('must not send'); },
  });
  const rejected = assert.rejects(transport.rpc('eth_call', []), { name: 'TimeoutError' });
  await entered.promise;
  deadline.abort(new DOMException('deadline', 'TimeoutError'));
  await rejected;
  assert.equal(disconnects, 1);
  assert.equal(transport.state(), 'failed');
  setupHeld.resolve();
});

test('default product transport refuses live scope before SDK setup or RPC', async () => {
  await assert.rejects(protectedTransport.rpc('eth_chainId', []), /PROTECTED_LIVE_SCOPE_NOT_INSTALLED/);
  assert.equal(protectedTransport.state(), 'failed');
});
