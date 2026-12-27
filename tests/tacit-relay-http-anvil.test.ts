import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createAnvilRelayHttp, createRelayHttpHandler } from '../src/protected/relay-http.ts';
import { createRelayClient } from '../src/protected/relay-client.ts';
import type { RelayClient } from '../src/protected/relay-client.ts';
import type { LoopbackRelayPayload } from '../src/protected/loopback-relay.ts';
import { getFreePort } from '../scripts/tacit-free-port.ts';

const ANVIL = process.env.ANVIL_BIN || (process.platform === 'win32' ? 'anvil.exe' : 'anvil');
function anvilAvailable(): boolean {
  return existsSync(ANVIL) || spawnSync(ANVIL, ['--version'], { stdio: 'ignore' }).status === 0;
}
let RPC = '';

function word(value: bigint): string { return value.toString(16).padStart(64, '0'); }
function payment(pool: string): LoopbackRelayPayload {
  const publicSignals = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'];
  const limbs = '0'.repeat(8 * 64);
  const signals = publicSignals.map((signal) => word(BigInt(signal))).join('');
  const calldata = '0xabca2b04' + limbs + signals + '0'.repeat(64) + word(0n) + word(0n) + word(0n) + word(800n) + word(832n);
  return { kind: 'payment', pool, recipient: 'bp1' + 'q'.repeat(156), amountWei: '700', feeWei: '0',
    extDataHash: '0x' + '22'.repeat(32), publicSignals, calldata, expiration: '999' };
}

let counter = 0;
async function rpc(method: string, params: readonly unknown[] = []): Promise<unknown> {
  const response = await fetch(RPC, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++counter, method, params }), signal: AbortSignal.timeout(30000) });
  const value = await response.json() as { readonly error?: unknown; readonly result?: unknown };
  if (!response.ok || value.error !== undefined) throw new Error('ANVIL_RPC_FAILURE');
  return value.result;
}

test('typed HTTP relay wires to a real Anvil chain1337 and returns no raw bytes', async (context): Promise<void> => {
  if (!anvilAvailable()) { context.skip(`anvil not found (${ANVIL})`); return; }
  const rpcPort = await getFreePort();
  RPC = `http://127.0.0.1:${rpcPort}`;
  const anvil = spawn(ANVIL, ['--host', '127.0.0.1', '--port', String(rpcPort), '--chain-id', '1337', '--silent'], { stdio: 'ignore', windowsHide: true });
  let server: ReturnType<typeof createServer> | null = null;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (anvil.exitCode !== null) throw new Error('ANVIL_EARLY_EXIT');
      try { if (String(await rpc('eth_chainId')) === '0x539') break; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
      if (attempt === 99) throw new Error('ANVIL_START_TIMEOUT');
    }
    const accounts = await rpc('eth_accounts') as string[];
    const pool = (accounts[1] as string).toLowerCase();

    const wiring = createAnvilRelayHttp({ pool, chainId: 1337n, gasPrice: 2_000_000_000n, gasLimit: 100000n, rpcUrl: RPC, bindHost: '127.0.0.1' });
    await rpc('eth_sendTransaction', [{ from: accounts[0], to: wiring.nonceOwner, value: '0x' + (10n ** 18n).toString(16) }]);

    server = createServer(createRelayHttpHandler({ relay: wiring.relay }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client: RelayClient = createRelayClient({
      async post(path, body): Promise<unknown> {
        const response = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!response.ok) throw new Error('RELAY_HTTP_FAILURE');
        return await response.json();
      },
      async get(path): Promise<unknown> {
        const response = await fetch(url + path, { method: 'GET' });
        if (!response.ok) throw new Error('RELAY_HTTP_FAILURE');
        return await response.json();
      },
    });

    const capabilities = await client.capabilities();
    assert.equal(capabilities.pool, pool);
    assert.equal(capabilities.chainId, '1337');

    const submitted = await client.submit('anvil-http-1', payment(pool));
    assert.equal(submitted.id, 'anvil-http-1');
    assert.equal(submitted.status, 'pending');
    assert.match(submitted.hash ?? '', /^0x[0-9a-f]{64}$/);
    // The HTTP boundary never returns a raw signed transaction or a signature.
    assert.equal('raw' in (submitted as object), false);

    const status = await client.status('anvil-http-1');
    assert.equal(status.hash, submitted.hash);

    const reconciled = await client.reconcile('anvil-http-1');
    assert.equal(reconciled.status, 'confirmed');
    assert.equal(reconciled.hash, submitted.hash);
    assert.equal('raw' in (reconciled as object), false);

    const onChain = await rpc('eth_getTransactionByHash', [submitted.hash]) as { readonly from?: string };
    assert.equal((onChain.from ?? '').toLowerCase(), wiring.nonceOwner);
  } finally {
    if (server !== null) { server.closeAllConnections(); await new Promise<void>((resolve) => server?.close(() => resolve())); }
    if (anvil.exitCode === null) { anvil.kill(); await new Promise((resolve) => anvil.once('exit', resolve)); }
  }
});
