// Loopback-only launcher for the LOCAL_INTEGRATION build. Starts a disposable
// Anvil chain1337, deploys the pinned TransactVerifier + TacitEvmPool from
// pool-build.json, funds the relay nonce owner, and serves the built local page
// plus the typed relay endpoints (capabilities/submit/status/reconcile). The
// browser only learns /local/config and the sanitized relay responses; there is
// no raw-sign endpoint, no arbitrary RPC proxy, and no non-loopback binding.
//
// Usage: node --experimental-strip-types scripts/tacit-local-launcher.mjs <dist-directory> [http-port] [anvil-port] [handoff-file]
// Prints one ready JSON line to stdout: { ready, httpPort, anvilPort, pool, nonceOwner, release }.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { createAnvilRelayHttp, createRelayHttpHandler, requestIsLoopback } from '../src/protected/relay-http.ts';
import { identifyFiles, identityDigest } from './tacit-release-identity.ts';
import { RELEASE_IDENTITY_INPUTS } from './tacit-identity-inputs.ts';
import { PAYOUT_TRANSACT_TOPIC } from '../src/protected/production-payout.ts';
import { keccak_256, bytesToHex } from '../vendor/tacit/dapp/vendor/tacit-deps.min.js';

const [distArg, httpPortArg, anvilPortArg, handoffArg] = process.argv.slice(2);
if (!distArg) throw new Error('Usage: node --experimental-strip-types scripts/tacit-local-launcher.mjs <dist-directory> [http-port] [anvil-port] [handoff-file]');

const root = resolve(import.meta.dirname, '..');
const distDir = resolve(distArg);
const httpPort = Number(httpPortArg ?? '18547');
const anvilPort = Number(anvilPortArg ?? '18546');
const ANVIL = process.env.ANVIL_BIN || (process.platform === 'win32' ? 'anvil.exe' : 'anvil');

const HEAD_SELECTOR = '0x' + bytesToHex(keccak_256(new TextEncoder().encode('head()'))).slice(0, 8);
const ZERO = '0x' + '00'.repeat(20);
const ADDRESS = /^0x[0-9a-f]{40}$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const BP1 = /^bp1[023456789acdefghjklmnpqrstuvwxyz]{100,200}$/;
const RELAY_GAS_LIMIT = 10_000_000n;
const DEPOSIT_GAS_LIMIT = '0x989680';
const MAX_HISTORY_BODY = 131072;
// Declared local transaction limits (disposable chain1337 fixture only): one
// operation per submit, value <= 1 tBNB, fee zero, proof-bound calldata only.
const LOCAL_MAX_VALUE_WEI = 10n ** 18n;

const PROTECTED_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://validator.nymtech.net wss:; worker-src 'self' blob:; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'none'";
const PROOF_WORKER_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; base-uri 'none'; object-src 'none'";
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json' };

let id = 0;
async function rpc(method, params = []) {
  const response = await fetch(`http://127.0.0.1:${anvilPort}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(30000) });
  const value = await response.json();
  if (value.error) throw new Error('LOCAL_RPC_REVERT: ' + (typeof value.error === 'object' && value.error && typeof value.error.message === 'string' ? value.error.message : JSON.stringify(value.error)));
  return value.result;
}
async function send(tx) {
  const hash = await rpc('eth_sendTransaction', [{ ...tx, gas: '0x989680' }]);
  let receipt = null;
  for (let attempt = 0; attempt < 100 && receipt === null; attempt++) {
    receipt = await rpc('eth_getTransactionReceipt', [hash]);
    if (receipt === null) await setTimeout(100);
  }
  if (receipt === null) throw new Error('RECEIPT_UNKNOWN_NO_REBROADCAST');
  if (receipt.status !== '0x1') throw new Error('DEPLOY_REVERTED');
  return receipt;
}

let anvil = null;
let server = null;
let closed = false;
async function close(exitCode = 0) {
  if (closed) return;
  closed = true;
  if (server) { server.closeAllConnections(); await promisify(server.close.bind(server))().catch(() => {}); }
  if (anvil && anvil.exitCode === null) {
    anvil.kill();
    await Promise.race([once(anvil, 'exit'), setTimeout(5000, undefined, { ref: false })]);
    if (anvil.exitCode === null && anvil.signalCode === null) anvil.kill('SIGKILL');
  }
  process.exit(exitCode);
}
process.on('SIGINT', () => { void close(0); });
process.on('SIGTERM', () => { void close(0); });

async function main() {
  let occupied = false;
  try { await fetch(`http://127.0.0.1:${anvilPort}`, { signal: AbortSignal.timeout(1000) }); occupied = true; } catch {}
  if (occupied) throw new Error('LOCAL_PORT_ALREADY_OWNED');

  anvil = spawn(ANVIL, ['--host', '127.0.0.1', '--port', String(anvilPort), '--chain-id', '1337', '--silent'], { stdio: 'ignore', windowsHide: true });
  anvil.on('error', () => { process.exitCode = 1; void close(1); });
  let anvilReady = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (anvil.exitCode !== null) throw new Error('ANVIL_EARLY_EXIT');
    try { if (String(await rpc('eth_chainId')) === '0x539') { anvilReady = true; break; } } catch { await setTimeout(100); }
  }
  if (!anvilReady) throw new Error('ANVIL_START_TIMEOUT');

  const accounts = await rpc('eth_accounts');
  const build = JSON.parse(await readFile(resolve(root, 'vendor/tacit/pool-build.json'), 'utf8'));
  const verifier = build.contracts['src/TransactVerifier.sol'].TransactVerifier;
  const pool = build.contracts['src/TacitEvmPool.sol'].TacitEvmPool;
  const vReceipt = await send({ from: accounts[0], data: '0x' + verifier.evm.bytecode.object });
  const word = (value) => BigInt(value).toString(16).padStart(64, '0');
  const pReceipt = await send({ from: accounts[0], data: '0x' + pool.evm.bytecode.object + word(vReceipt.contractAddress) + word(0) });
  const address = pReceipt.contractAddress;

  const wiring = createAnvilRelayHttp({ pool: address, chainId: 1337n, gasPrice: 2_000_000_000n, gasLimit: RELAY_GAS_LIMIT,
    rpcUrl: `http://127.0.0.1:${anvilPort}`, bindHost: '127.0.0.1' });
  await rpc('eth_sendTransaction', [{ from: accounts[0], to: wiring.nonceOwner, value: '0x' + (10n ** 18n).toString(16) }]);

  const release = '0x' + identityDigest(await identifyFiles(root, RELEASE_IDENTITY_INPUTS));
  const relayHandler = createRelayHttpHandler({ relay: wiring.relay });

  async function serveStatic(path, response) {
    if (path.includes('..') || path.includes('\\') || path.includes('?')) throw new Error('PATH');
    const file = path === '/' ? 'index.html' : path.slice(1);
    if (!/^[a-zA-Z0-9_./-]+$/.test(file)) throw new Error('PATH');
    if (file === 'index.html' || file === 'protected.html' || file === 'bypass-control.html' || file === 'bsc97.html') response.setHeader('Content-Security-Policy', PROTECTED_CSP);
    else if (/^assets\/production-worker-[a-zA-Z0-9_-]+\.js$/.test(file)) response.setHeader('Content-Security-Policy', PROOF_WORKER_CSP);
    response.setHeader('Content-Type', MIME[extname(file).toLowerCase()] ?? 'application/octet-stream');
    response.end(await readFile(resolve(distDir, file)));
  }

  async function readJsonBody(request) {
    const chunks = [];
    let total = 0;
    for await (const chunk of request) {
      const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk));
      total += bytes.length;
      if (total > MAX_HISTORY_BODY) throw new Error('LOCAL_BODY_TOO_LARGE');
      chunks.push(bytes);
    }
    if (total === 0) throw new Error('LOCAL_BODY_REQUIRED');
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  // Binds the accepted public deposit intent to the exact submitted calldata
  // before any signature or broadcast: the deposit is a transact() whose
  // calldata recipient word is zero, whose extAmount equals the deposited value,
  // and whose public signals and extDataHash match word-for-word.
  function validateDeposit(body, poolAddress) {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('LOCAL_DEPOSIT_INVALID');
    const { id, pool, recipient, amountWei, extDataHash, publicSignals, calldata } = body;
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id)) throw new Error('LOCAL_DEPOSIT_INVALID');
    if (typeof pool !== 'string' || pool.toLowerCase() !== poolAddress.toLowerCase()) throw new Error('LOCAL_DEPOSIT_POOL');
    if (typeof recipient !== 'string' || !BP1.test(recipient)) throw new Error('LOCAL_DEPOSIT_RECIPIENT');
    if (typeof amountWei !== 'string' || !DECIMAL.test(amountWei) || BigInt(amountWei) === 0n || BigInt(amountWei) > LOCAL_MAX_VALUE_WEI) throw new Error('LOCAL_DEPOSIT_VALUE');
    if (typeof extDataHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(extDataHash)) throw new Error('LOCAL_DEPOSIT_EXTDATA');
    if (!Array.isArray(publicSignals) || publicSignals.length !== 11 || publicSignals.some((signal) => typeof signal !== 'string' || !DECIMAL.test(signal))) throw new Error('LOCAL_DEPOSIT_SIGNALS');
    if (typeof calldata !== 'string' || !/^0x(?:[0-9a-f]{2})+$/.test(calldata) || !calldata.startsWith('0xabca2b04') || calldata.length < 12 || calldata.length > 32772) throw new Error('LOCAL_DEPOSIT_CALLDATA');
    const bodyBytes = calldata.slice(10);
    const headBytes = 25 * 64;
    if (bodyBytes.length < headBytes) throw new Error('LOCAL_DEPOSIT_CALLDATA');
    const quantity = (offset) => {
      const slice = bodyBytes.slice(offset * 64, (offset + 1) * 64);
      if (!/^[0-9a-f]{64}$/.test(slice)) throw new Error('LOCAL_DEPOSIT_CALLDATA');
      return BigInt('0x' + slice).toString();
    };
    for (let index = 0; index < 11; index++) if (quantity(8 + index) !== publicSignals[index]) throw new Error('LOCAL_DEPOSIT_CALLDATA');
    if (bodyBytes.slice(19 * 64, 20 * 64) !== '0'.repeat(64)) throw new Error('LOCAL_DEPOSIT_CALLDATA');
    if (quantity(20) !== BigInt(amountWei).toString()) throw new Error('LOCAL_DEPOSIT_CALLDATA');
    if (quantity(21) !== '0' || quantity(22) !== '0') throw new Error('LOCAL_DEPOSIT_CALLDATA');
    if (BigInt(extDataHash).toString() !== publicSignals[5]) throw new Error('LOCAL_DEPOSIT_EXTDATA');
    return { id, amountWei, calldata };
  }

  server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      if (!requestIsLoopback(request)) { response.statusCode = 403; response.end('LOCAL_LOOPBACK_REQUIRED'); return; }
      const path = (request.url ?? '/').split('?')[0];
      if (path.startsWith('/relay/')) { await relayHandler(request, response); return; }
      if (path === '/local/config' && request.method === 'GET') {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ chainId: '1337', pool: address.toLowerCase(), release,
          fromBlock: '0x' + BigInt(pReceipt.blockNumber).toString(16), headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC }));
        return;
      }
      if (path === '/local/history' && request.method === 'POST') {
        const body = await readJsonBody(request);
        if (typeof body.method !== 'string' || !Array.isArray(body.params) || typeof body.id !== 'number') throw new Error('LOCAL_HISTORY_INVALID');
        let result;
        if (body.method === 'eth_chainId') result = '0x539';
        else if (body.method === 'eth_getBlockByNumber') {
          if (body.params.length !== 2 || body.params[1] !== false ||
            (body.params[0] !== 'latest' && body.params[0] !== 'earliest' && body.params[0] !== 'pending' && !/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(body.params[0] ?? ''))) throw new Error('LOCAL_HISTORY_INVALID');
          result = await rpc(body.method, body.params);
        } else if (body.method === 'eth_getLogs') {
          if (body.params.length !== 1 || typeof body.params[0] !== 'object' || body.params[0] === null ||
            String(body.params[0].address).toLowerCase() !== address.toLowerCase() || body.params[0].topics !== undefined) throw new Error('LOCAL_HISTORY_INVALID');
          result = await rpc(body.method, [{ ...body.params[0], address: address.toLowerCase() }]);
        } else if (body.method === 'eth_call') {
          if (body.params.length !== 2 || typeof body.params[0] !== 'object' || body.params[0] === null ||
            String(body.params[0].to).toLowerCase() !== address.toLowerCase() || typeof body.params[0].data !== 'string' ||
            !body.params[0].data.toLowerCase().startsWith(HEAD_SELECTOR)) throw new Error('LOCAL_HISTORY_INVALID');
          const callResult = await rpc(body.method, [{ ...body.params[0], to: address.toLowerCase() }, body.params[1]]);
          result = callResult;
        } else throw new Error('LOCAL_HISTORY_INVALID');
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
        return;
      }
      if (path === '/local/deposit' && request.method === 'POST') {
        try {
          const body = await readJsonBody(request);
          const deposit = validateDeposit(body, address);
          const hash = await rpc('eth_sendTransaction', [{ from: accounts[1], to: address.toLowerCase(),
            value: '0x' + BigInt(deposit.amountWei).toString(16), gas: DEPOSIT_GAS_LIMIT, data: deposit.calldata }]);
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify({ id: deposit.id, status: 'pending', hash }));
        } catch (error) {
          response.statusCode = 400;
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify({ error: 'LOCAL_DEPOSIT_REJECTED', detail: error instanceof Error ? error.message : 'UNKNOWN_DEPOSIT_ERROR' }));
        }
        return;
      }
      if (path === '/local/shutdown' && request.method === 'GET') {
        response.statusCode = 200;
        response.setHeader('Content-Type', 'application/json');
        response.end('{"stopping":true}');
        setTimeout(50).then(() => { void close(0); });
        return;
      }
      await serveStatic(path, response);
    } catch { response.statusCode = 400; response.end('LOCAL_REQUEST_REJECTED'); }
  });
  await promisify(server.listen.bind(server))(httpPort, '127.0.0.1');

  const handoff = { ready: true, httpPort, anvilPort, pool: address.toLowerCase(), nonceOwner: wiring.nonceOwner, release };
  if (handoffArg) await writeFile(resolve(handoffArg), JSON.stringify(handoff, null, 2) + '\n');
  console.log(JSON.stringify(handoff));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'LOCAL_LAUNCHER_FAILURE');
  void close(1);
});
