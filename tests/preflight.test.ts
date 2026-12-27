import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probe, publicReport, validateChain, validateEcho } from '../src/diagnostics/preflight.ts';
import type { Preflight } from '../src/diagnostics/preflight.ts';

test('accept only matching JSON-RPC ID and testnet chain', () => {
  assert.equal(validateChain({ jsonrpc: '2.0', id: 1, result: '0x61' }), '0x61');
  for (const value of [null, { jsonrpc: '2.0', id: 1, result: '0x38' }, { jsonrpc: '2.0', id: 2, result: '0x61' }, { jsonrpc: '2.0', id: 1, result: '0x61', error: {} }]) {
    assert.throws(() => validateChain(value));
  }
});
test('echo rejects malformed or injected content', () => {
  assert.equal(validateEcho({ ip: '203.0.113.1' }), '203.0.113.1');
  assert.throws(() => validateEcho({ ip: '<script>' }));
});
test('protected transport failure never falls back or retries', async () => {
  let calls = 0;
  const result = await probe('mixnet', 'rpc', async () => { calls++; throw new Error('tunnel down'); });
  assert.equal(calls, 1);
  assert.equal(result.status, 'failed');
});
test('RPC probe is read-only with redirects forbidden and a timeout', async () => {
  const result = await probe('mixnet', 'rpc', async (_url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal);
    assert.equal(init.body, '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}');
    return Response.json({ jsonrpc: '2.0', id: 1, result: '0x61' });
  });
  assert.equal(result.status, 'passed');
});
test('HTTP errors and wrong chains fail the probe', async () => {
  assert.equal((await probe('mixnet', 'rpc', async () => new Response('', { status: 502 }))).status, 'failed');
  assert.equal((await probe('mixnet', 'rpc', async () => Response.json({ jsonrpc: '2.0', id: 1, result: '0x38' }))).status, 'failed');
});
test('public report removes raw IPs, errors and SDK details', () => {
  const result: Preflight = { schema: 1, evidence: 'live-browser', startedUtc: 'test', sdk: '3.1.2', coverTraffic: true, poissonTraffic: true, gate: 'blocked', limitation: 'test', tunnel: { ip: '203.0.113.1' }, probes: [
    { route: 'direct', target: 'echo', utc: 'test', elapsedMs: 1, status: 'passed', value: '203.0.113.1' },
    { route: 'mixnet', target: 'echo', utc: 'test', elapsedMs: 1, status: 'failed', error: 'private 203.0.113.2' },
  ] };
  assert.doesNotMatch(JSON.stringify(publicReport(result)), /203\.0\.113/);
});
