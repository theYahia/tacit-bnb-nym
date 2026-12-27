import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createLoopbackRelay, inMemoryLoopbackStore } from '../src/protected/loopback-relay.ts';
import { makeAnvilRelayChain, makeRelayGasSigner, relayAddressFromSecret } from '../src/protected/relay-runtime.ts';
import { secp } from '../vendor/tacit/dapp/vendor/tacit-deps.min.js';
import type { LoopbackRelayPayload } from '../src/protected/loopback-relay.ts';
import { getFreePort } from '../scripts/tacit-free-port.ts';

const ANVIL = process.env.ANVIL_BIN || (process.platform === 'win32' ? 'anvil.exe' : 'anvil');
function anvilAvailable(): boolean {
  return existsSync(ANVIL) || spawnSync(ANVIL, ['--version'], { stdio: 'ignore' }).status === 0;
}
let RPC = '';

function word(value: bigint): string { return value.toString(16).padStart(64, '0'); }
function boundCalldata(payment: { readonly recipient: string; readonly amountWei: string; readonly feeWei: string; readonly publicSignals: readonly string[] }): string {
  const limbs = '0'.repeat(8 * 64);
  const signals = payment.publicSignals.map((signal) => word(BigInt(signal))).join('');
  return '0xabca2b04' + limbs + signals + '0'.repeat(64) + word(0n) + word(0n) + word(BigInt(payment.feeWei)) + word(800n) + word(832n);
}

function payment(pool: string): LoopbackRelayPayload {
  const base = {
    kind: 'payment' as const, pool, recipient: 'bp1' + 'q'.repeat(156), amountWei: '700', feeWei: '0',
    extDataHash: '0x' + '22'.repeat(32), publicSignals: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'],
    expiration: '999',
  };
  return { ...base, calldata: boundCalldata(base) };
}

let counter = 0;
async function rpc(method: string, params: readonly unknown[] = []): Promise<unknown> {
  const response = await fetch(RPC, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++counter, method, params }), signal: AbortSignal.timeout(30000) });
  const value = await response.json() as { readonly error?: unknown; readonly result?: unknown };
  if (!response.ok || value.error !== undefined) throw new Error('ANVIL_RPC_FAILURE');
  return value.result;
}

test('loopback relay signs and submits a real legacy transaction on disposable Anvil chain1337', async (context): Promise<void> => {
  if (!anvilAvailable()) { context.skip(`anvil not found (${ANVIL})`); return; }

  const port = await getFreePort();
  RPC = `http://127.0.0.1:${port}`;
  const anvil = spawn(ANVIL, ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '1337', '--silent'], { stdio: 'ignore', windowsHide: true });
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (anvil.exitCode !== null) throw new Error('ANVIL_EARLY_EXIT');
      try {
        if (String(await rpc('eth_chainId')) === '0x539') break;
      } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
      if (attempt === 99) throw new Error('ANVIL_START_TIMEOUT');
    }
    const accounts = await rpc('eth_accounts') as string[];
    const pool = accounts[1] as string;

    let secret: Uint8Array<ArrayBuffer>;
    for (;;) {
      const candidate = globalThis.crypto.getRandomValues(new Uint8Array(32));
      let value = 0n;
      for (const byte of candidate) value = (value << 8n) | BigInt(byte);
      if (value > 0n && value < secp.CURVE.n) { secret = candidate; break; }
    }
    const relayAddress = relayAddressFromSecret(secret);

    await rpc('eth_sendTransaction', [{ from: accounts[0], to: relayAddress, value: '0x' + (10n ** 18n).toString(16) }]);

    const relay = createLoopbackRelay({
      store: inMemoryLoopbackStore(),
      chain: makeAnvilRelayChain(RPC),
      signer: makeRelayGasSigner(secret, { pool, chainId: 1337n, gasPrice: 2_000_000_000n, gasLimit: 100000n }),
      nonceOwner: relayAddress, pool, bindHost: '127.0.0.1',
    });

    const submitted = await relay.submit('anvil-op-1', payment(pool));
    assert.equal(submitted.status, 'pending');
    assert.match(submitted.hash ?? '', /^0x[0-9a-f]{64}$/);

    const receipt = await rpc('eth_getTransactionByHash', [submitted.hash]) as { readonly from?: string };
    assert.equal((receipt.from ?? '').toLowerCase(), relayAddress);

    const reconciled = await relay.reconcile('anvil-op-1');
    assert.equal(reconciled.status, 'confirmed');
    assert.equal(reconciled.hash, submitted.hash);
  } finally {
    if (anvil.exitCode === null) { anvil.kill(); await new Promise((resolve) => anvil.once('exit', resolve)); }
  }
});
