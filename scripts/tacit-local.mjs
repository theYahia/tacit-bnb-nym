import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, readdir, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { build as bundle } from 'esbuild';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { signLegacyTransaction, relayAddressFromSecret } from '../src/protected/relay-runtime.ts';

const [directory, tooling, output, builtDirectory, ...extra] = process.argv.slice(2);
if (!directory || !tooling || !output || extra.length) throw new Error('Usage: node scripts/tacit-local.mjs <run-directory> <tooling-root> <new-output-directory> [dist-directory]; owns disposable Anvil1337 on18545');
const root = resolve(directory);
const evidenceRoot = output ? resolve(output) : root;
await mkdir(evidenceRoot, { recursive: true });
let anvil;
let startupFailure;
const cleanup = { anvilStarted: false, anvilStopped: false, httpStopped: false, browsersClosed: false, profileRemoved: false };
try {
  // Refuse a foreign runtime instead of silently attaching to its state.
  let occupied = false;
  try { await fetch('http://127.0.0.1:18545', { signal: AbortSignal.timeout(1000) }); occupied = true; } catch {}
  if (occupied) throw new Error('LOCAL_PORT_ALREADY_OWNED');
  anvil = spawn(process.env.ANVIL_BIN || (process.platform === 'win32' ? 'anvil.exe' : 'anvil'), ['--host', '127.0.0.1', '--port', '18545', '--chain-id', '1337', '--silent'], { stdio: 'ignore', windowsHide: true });
  anvil.on('error', (error) => { startupFailure = error.code ?? 'ANVIL_START_ERROR'; });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (startupFailure || anvil.exitCode !== null) throw new Error(startupFailure ?? 'ANVIL_EARLY_EXIT');
    try {
      const response = await fetch('http://127.0.0.1:18545', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(1000) });
      assert.equal((await response.json()).result, '0x539');
      cleanup.anvilStarted = true; break;
    } catch { await setTimeout(100); }
  }
  if (!cleanup.anvilStarted) throw new Error('ANVIL_START_TIMEOUT');
let builtWorker;
let useBuiltWorker = false;
if (builtDirectory) {
  const assets = await readdir(resolve(builtDirectory, 'assets'));
  const workers = assets.filter((name) => /^production-worker-[a-zA-Z0-9_-]+\.js$/.test(name));
  assert.equal(workers.length, 1, 'Exactly one delivered production worker required');
  builtWorker = await readFile(resolve(builtDirectory, 'assets', workers[0]));
}
const require = createRequire(import.meta.url);
const { keccak256 } = require(resolve(tooling, 'node_modules/js-sha3'));
const build = JSON.parse(await readFile(resolve(root, 'pool-build.json'), 'utf8'));
let id = 0;
async function rpc(method, params = []) {
  const response = await fetch('http://127.0.0.1:18545', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(30000) });
  const result = await response.json();
  if (result.error) throw new Error('LOCAL_RPC_REVERT');
  return result.result;
}
assert.equal(await rpc('eth_chainId'), '0x539');
const accounts = await rpc('eth_accounts');
// The relay is the sole private-operation submitter: it owns an ephemeral gas
// account and signs before Anvil sees a raw transaction. The browser only learns
// this address; it never holds the raw RPC channel or the gas key.
let relaySecret;
for (;;) {
  const candidate = crypto.getRandomValues(new Uint8Array(32));
  try { relayAddressFromSecret(candidate); relaySecret = candidate; break; } catch { /* invalid scalar, retry */ }
}
const relayAddress = relayAddressFromSecret(relaySecret);
const receipts = [];
const publicOperations = [];
let publicPool;
async function balancesBefore(addresses) {
  const result = [];
  for (const address of [...new Set(addresses.filter(Boolean).map((value) => value.toLowerCase()))]) {
    result.push({ address, beforeWei: BigInt(await rpc('eth_getBalance', [address, 'latest'])).toString() });
  }
  return result;
}
async function capturePublic(receipt, before, kind, effect = { type: 'none' }) {
  const tx = await rpc('eth_getTransactionByHash', [receipt.transactionHash]);
  const pricing = tx.type === '0x2' ? { type: 'eip1559', maxFeePerGas: BigInt(tx.maxFeePerGas).toString(), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas).toString() } :
    { type: 'legacy', gasPrice: BigInt(tx.gasPrice).toString() };
  const balances = [];
  for (const value of before) balances.push({ ...value, afterWei: BigInt(await rpc('eth_getBalance', [value.address, 'latest'])).toString() });
  const projection = {};
  for (const key of ['transactionHash', 'status', 'blockHash', 'blockNumber', 'gasUsed', 'effectiveGasPrice', 'from', 'to']) projection[key] = receipt[key];
  publicOperations.push({ operation: `local-${publicOperations.length + 1}`, kind, hash: tx.hash,
    transaction: { chainId: '1337', sender: tx.from.toLowerCase(), to: tx.to?.toLowerCase() ?? null, nonce: BigInt(tx.nonce).toString(),
      value: BigInt(tx.value).toString(), gasLimit: BigInt(tx.gas).toString(), pricing },
    receipt: { ...projection, logs: [] }, canonicalBlockHash: (await rpc('eth_getBlockByNumber', [receipt.blockNumber, false])).hash, effect, balances });
}
async function send(transaction) {
  const before = await balancesBefore([transaction.from, transaction.to, publicPool]);
  const hash = await rpc('eth_sendTransaction', [{ ...transaction, gas: '0x989680' }]);
  await mkdir(resolve(evidenceRoot, 'local'), { recursive: true });
   await writeFile(resolve(evidenceRoot, `local/tx-${hash}.json`), JSON.stringify({ hash, from: transaction.from, to: transaction.to ?? null,
     value: transaction.value ?? '0x0', broadcastAttempts: 1 }), { flag: 'wx' });
  let receipt = null;
  for (let attempt = 0; attempt < 100 && receipt === null; attempt++) {
    receipt = await rpc('eth_getTransactionReceipt', [hash]);
    if (receipt === null) await setTimeout(100);
  }
  assert.ok(receipt, 'Unknown receipt: no rebroadcast permitted');
  receipts.push(receipt);
  await capturePublic(receipt, before, !transaction.to ? 'deployment' : receipt.status === '0x0' ? 'negative' : transaction.data ? 'positive' : 'funding');
  return receipt;
}
const verifier = build.contracts['src/TransactVerifier.sol'].TransactVerifier;
const pool = build.contracts['src/TacitEvmPool.sol'].TacitEvmPool;
const vReceipt = await send({ from: accounts[0], data: '0x' + verifier.evm.bytecode.object });
assert.equal(vReceipt.status, '0x1');
assert.equal(await rpc('eth_getCode', [vReceipt.contractAddress, 'latest']), '0x' + verifier.evm.deployedBytecode.object);
const word = (value) => BigInt(value).toString(16).padStart(64, '0');
const pReceipt = await send({ from: accounts[0], data: '0x' + pool.evm.bytecode.object + word(vReceipt.contractAddress) + word(0) });
assert.equal(pReceipt.status, '0x1');
const address = pReceipt.contractAddress;
publicPool = address;
const asset = await rpc('eth_call', [{ to: address, data: '0x' + keccak256('ASSET_FIELD()').slice(0, 8) }, 'latest']);
const runtime = await rpc('eth_getCode', [address, 'latest']);
const references = pool.evm.deployedBytecode.immutableReferences;
const immutableValues = { '439': word(vReceipt.contractAddress), '442': word(0), '445': word(asset) };
let expectedRuntime = pool.evm.deployedBytecode.object;
assert.deepEqual(Object.keys(references).sort(), Object.keys(immutableValues).sort());
for (const [key, locations] of Object.entries(references)) for (const location of locations) {
  assert.equal(location.length, 32);
  const start = location.start * 2;
  assert.equal(expectedRuntime.slice(start, start + 64), '0'.repeat(64));
  expectedRuntime = expectedRuntime.slice(0, start) + immutableValues[key] + expectedRuntime.slice(start + 64);
}
assert.equal(runtime, '0x' + expectedRuntime, 'Runtime with exact constructor immutable values differs');
for (const [getter, expected] of [['VERIFIER()', word(vReceipt.contractAddress)], ['ASSET()', word(0)], ['ASSET_FIELD()', word(asset)]]) {
  assert.equal(await rpc('eth_call', [{ to: address, data: '0x' + keccak256(getter).slice(0, 8) }, 'latest']), '0x' + expected);
}
const gasLedger = [];
const nullifierLedger = [];
let rawBroadcastAttempts = 0;
const configuration = { pool: address, asset: BigInt(asset).toString(), fromBlock: pReceipt.blockNumber, headSelector: '0x' + keccak256('head()').slice(0, 8) };
const broadcastBundle = await bundle({ entryPoints: ['src/tacit/broadcast.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' });
const journalBundle = await bundle({ entryPoints: ['src/tacit/journal.ts'], bundle: true, write: false, format: 'esm', platform: 'browser' });
const coreBundle = await bundle({ entryPoints: ['scripts/tacit-browser-core.mjs'], bundle: true, minify: true, write: false, format: 'esm', platform: 'browser',
  external: ['./upstream/*', './snarkjs.js'], plugins: [{ name: 'test-core-adapter', setup(build) {
    build.onResolve({ filter: /^\.\/(broadcast|journal)\.js$/ }, (args) => ({ path: resolve('src/tacit', args.path.replace('.js', '.ts')) }));
  } }] });
const workerBundle = await bundle({ entryPoints: ['scripts/tacit-proof-worker.mjs'], bundle: true, minify: true, write: false, format: 'esm', platform: 'browser',
  external: ['./upstream/*', './snarkjs.js'] });
const server = createServer(async (request, response) => {
  try {
     response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self' blob:; style-src 'self'; base-uri 'none'; object-src 'none'");
    response.setHeader('Cache-Control', 'no-store');
    if (request.url === '/relay/address' && request.method === 'GET') {
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ address: relayAddress })); return;
    }
    if (request.url === '/relay/sign' && request.method === 'POST') {
      let body = '';
      for await (const chunk of request) { body += chunk.toString(); if (body.length > 2000000) throw new Error('PARAM_SIZE'); }
      const value = JSON.parse(body);
      if (typeof value.to !== 'string' || typeof value.data !== 'string' || value.data.length > 32772) throw new Error('RELAY_PARAM');
      const raw = await signLegacyTransaction({ chainId: BigInt(value.chainId), to: value.to, nonce: BigInt(value.nonce),
        value: BigInt(value.value), gasLimit: BigInt(value.gasLimit), gasPrice: BigInt(value.gasPrice), data: value.data }, relaySecret);
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ raw })); return;
    }
    if (request.url === '/relay/submit' && request.method === 'POST') {
      let body = '';
      for await (const chunk of request) { body += chunk.toString(); if (body.length > 2000000) throw new Error('PARAM_SIZE'); }
      const value = JSON.parse(body);
      if (typeof value.raw !== 'string' || value.raw.length > 100000) throw new Error('RELAY_PARAM');
      const hash = await rpc('eth_sendRawTransaction', [value.raw]);
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ hash })); return;
    }
    if (builtDirectory && request.url.startsWith('/assets/')) {
      if (!/^\/assets\/[a-zA-Z0-9_.-]+$/.test(request.url)) throw new Error('PATH');
      response.setHeader('Content-Type', request.url.endsWith('.js') ? 'text/javascript' : request.url.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
      response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; base-uri 'none'; object-src 'none'");
      response.end(await readFile(resolve(builtDirectory, '.' + request.url))); return;
    }
    if (request.url === '/rpc' && request.method === 'POST') {
      let body = '';
      for await (const chunk of request) { body += chunk.toString(); if (body.length > 2000000) throw new Error('RPC_SIZE'); }
      const value = JSON.parse(body);
       if (!['eth_chainId', 'eth_getLogs', 'eth_getBlockByNumber', 'eth_call', 'eth_getTransactionCount', 'eth_gasPrice',
           'eth_getBalance', 'eth_getTransactionReceipt'].includes(value.method)) throw new Error('RPC_METHOD');
      const result = await rpc(value.method, value.params);
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id: value.id, result })); return;
    }
    if (request.url === '/') { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><html><body><script type="module" src="/core.mjs"></script></body></html>'); return; }
    if (request.url === '/broadcast.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(broadcastBundle.outputFiles[0].text); return; }
    if (request.url === '/journal.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(journalBundle.outputFiles[0].text); return; }
    if (request.url === '/core.mjs') { response.setHeader('Content-Type', 'text/javascript'); response.end(coreBundle.outputFiles[0].text); return; }
    if (request.url === '/proof-worker.mjs') {
      response.setHeader('Content-Type', 'text/javascript');
      if (useBuiltWorker) response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; base-uri 'none'; object-src 'none'");
      response.end(useBuiltWorker ? builtWorker : workerBundle.outputFiles[0].text); return;
    }
    let path;
    if (request.url === '/core.mjs') path = resolve('scripts/tacit-browser-core.mjs');
    else if (request.url === '/snarkjs.js') path = resolve(root, 'snarkjs-browser.js');
    else if (request.url.startsWith('/upstream/')) path = resolve(root, '.' + request.url);
    else throw new Error('PATH');
    if (request.url.includes('..') || request.url.includes('?')) throw new Error('PATH');
    response.setHeader('Content-Type', ['.js', '.mjs'].includes(extname(path)) ? 'text/javascript' : extname(path) === '.wasm' ? 'application/wasm' : 'application/octet-stream');
    response.end(await readFile(path));
  } catch { response.statusCode = 400; response.end('LOCAL_REQUEST_REJECTED'); }
});
await promisify(server.listen.bind(server))(18473, '127.0.0.1');
let browser;
let persistentContext;
let reconciledPage;
let profile;
let stage = 'browser-start';
const proofs = [];
const checks = [];
checks.push('pool-runtime-exact-byte-match-with-all-three-immutable-values-and-getters');
let failure;
function calldata(tx) {
  const signature = 'transact(uint256[2],uint256[2][2],uint256[2],uint256[11],address,int256,address,uint256,bytes,bytes)';
  const fixed = [...tx.pA, ...tx.pB.flat(), ...tx.pC, ...tx.publicInputs, tx.recipient,
    (BigInt(tx.extAmount) + (1n << 256n)) % (1n << 256n), tx.relayer, tx.fee];
  const encodeBytes = (bytes) => word((bytes.length - 2) / 2) + bytes.slice(2).padEnd(Math.ceil((bytes.length - 2) / 64) * 64, '0');
  const m0 = encodeBytes(tx.memo0); const m1 = encodeBytes(tx.memo1);
  const offset = (fixed.length + 2) * 32;
  return '0x' + keccak256(signature).slice(0, 8) + fixed.map(word).join('') + word(offset) + word(offset + m0.length / 2) + m0 + m1;
}
async function pageIn(context) {
  const page = await context.newPage(); page.setDefaultTimeout(90000);
  await page.goto('http://127.0.0.1:18473');
  await page.waitForFunction(() => globalThis.tacitLocal !== undefined);
  console.log('Browser core ready; no secret logs enabled');
  const result = await page.evaluate((value) => globalThis.tacitLocal.init(value), configuration);
  return { page, address: result.address };
}
async function reconcile(page) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = await page.evaluate(() => globalThis.tacitLocal.reconcileSend());
    if (state.status !== 'unknown') return state;
    await setTimeout(100);
  }
  throw new Error('RECEIPT_UNKNOWN_NO_REBROADCAST');
}
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const a = await pageIn(await browser.newContext());
  const bContext = await browser.newContext(); const b = await pageIn(bContext);
  stage = 'worker-negative-matrix';
  for (const [label, pattern, replacement, expected] of [
    ['startup-error', '**/proof-worker.mjs', 'throw new Error("synthetic worker startup failure");', /PROOF_WORKER_ERROR/],
    ['artifact-tamper', '**/upstream/dapp/evm-pool/transact.wasm', 'invalid public artifact', /PROOF_FAILED/],
    ['prover-rejection', '**/snarkjs.js', 'export const groth16 = { fullProve: async () => { throw new Error("synthetic prover failure"); } };', /PROOF_FAILED/],
  ]) {
    await a.page.route(pattern, async (route) => { await route.fulfill({ body: replacement, contentType: 'text/javascript' }); });
    await assert.rejects(a.page.evaluate(() => globalThis.tacitLocal.prove({ kind: 'deposit', amount: '1' })), expected);
    await a.page.unroute(pattern);
    assert.equal(rawBroadcastAttempts, 0);
    checks.push(`actual-browser-worker-${label}-fails-closed-without-broadcast-or-fallback`);
  }
  const cancelled = a.page.evaluate(async () => {
    try { await globalThis.tacitLocal.prove({ kind: 'deposit', amount: '1' }); return 'unexpected-success'; }
    catch (error) { return error.message; }
  });
  await a.page.waitForFunction(() => globalThis.tacitLocal.proofStatus() === 'proving');
  await a.page.evaluate(() => globalThis.tacitLocal.cancelProof());
  assert.match(await cancelled, /PROOF_CANCELLED/);
  assert.equal(rawBroadcastAttempts, 0);
  checks.push('actual-browser-worker-cancel-during-proving-terminates-no-broadcast');
  const staleWorker = a.page.evaluate(async () => {
    try { await globalThis.tacitLocal.prove({ kind: 'deposit', amount: '1' }); return 'unexpected-success'; }
    catch (error) { return error.message; }
  });
  await a.page.waitForFunction(() => globalThis.tacitLocal.proofStatus() === 'proving');
  await rpc('evm_mine');
  assert.match(await staleWorker, /PROOF_STALE/);
  assert.equal(rawBroadcastAttempts, 0);
  checks.push('actual-browser-worker-result-rejected-after-chain-tip-change-no-broadcast');
   if (builtWorker) { useBuiltWorker = true; checks.push('subsequent-real-proofs-use-exact-delivered-production-worker-and-artifacts-under-worker-HTTP-CSP'); }
  async function perform(page, request, gasAccount) {
    stage = request.kind + '-browser-proof';
    const proof = await page.evaluate((value) => globalThis.tacitLocal.prove(value), request);
    assert.equal(proof.workerLocal, true);
    proofs.push({ kind: request.kind, durationMs: proof.durationMs, browserLocal: proof.browserLocal, workerLocal: proof.workerLocal, freshVerified: proof.freshVerified });
    if (request.kind === 'withdraw') {
      const variants = [
        ['recipient', { ...proof, recipient: accounts[5] }],
        ['amount', { ...proof, extAmount: (BigInt(proof.extAmount) - 1n).toString() }],
        ['fee', { ...proof, fee: '1', relayer: accounts[3] }],
        ['memo', { ...proof, memo0: '0x01' }],
        ['asset', { ...proof, publicInputs: proof.publicInputs.map((value, i) => i === 6 ? (BigInt(value) + 1n).toString() : value) }],
        ['membership-root', { ...proof, publicInputs: proof.publicInputs.map((value, i) => i === 0 ? '1' : value) }],
        ['G2-order', { ...proof, pB: proof.pB.map((pair) => [pair[1], pair[0]]) }],
        ['proof', { ...proof, pA: ['1', '2'] }],
      ];
      for (const [label, variant] of variants) {
        const rejected = await send({ from: gasAccount, to: address, data: calldata(variant) });
        assert.equal(rejected.status, '0x0', `${label} accepted`);
        assert.equal((await page.evaluate(() => globalThis.tacitLocal.balance())).balance, '700', 'Negative changed private balance');
        checks.push(`actual-unspent-withdraw-${label}-reverted-gas-recorded`);
      }
    }
    let receipt;
    if (request.kind === 'withdraw') {
      const signer = await page.evaluate(() => globalThis.tacitLocal.gasPublic());
      const funding = await send({ from: gasAccount, to: signer, value: '0x16345785d8a0000' });
       assert.equal(funding.status, '0x1');
       const beforeCaps = await page.evaluate(() => globalThis.tacitLocal.ledgerSnapshot());
       for (const changes of [{ chainId: '97' }, { gasLimit: '10000001' }, { value: '1101' }, { to: accounts[5] }]) {
         await assert.rejects(page.evaluate((transaction) => globalThis.tacitLocal.signedSend(transaction),
           { to: address, data: calldata(proof), ...changes }), /CAP_EXCEEDED|SCOPE_MISMATCH/);
       }
       const afterCaps = await page.evaluate(() => globalThis.tacitLocal.ledgerSnapshot());
       assert.equal(afterCaps.signs, beforeCaps.signs); assert.equal(afterCaps.sends, beforeCaps.sends);
       checks.push('actual-private-controlled-chain-gas-value-recipient-caps-refused-before-signing');
       const gasBefore = BigInt(await rpc('eth_getBalance', [signer, 'latest']));
       const publicBefore = await balancesBefore([signer, address, proof.recipient]);
       await page.evaluate(() => globalThis.tacitLocal.dropNextResponse());
       await assert.rejects(page.evaluate((transaction) => globalThis.tacitLocal.signedSend(transaction), { to: address, data: calldata(proof) }), /LOCAL_RESPONSE_LOST/);
       const sends = await page.evaluate(() => globalThis.tacitLocal.sendAttempts());
       assert.equal(sends, 1);
       const preSendJournal = await page.evaluate(() => globalThis.tacitLocal.journalSnapshot());
       assert.equal(preSendJournal.status, 'unknown');
      stage = 'abrupt-browser-process-crash';
      const crash = await persistentContext.newCDPSession(page);
      await crash.send('Browser.crash').catch(() => {});
      await persistentContext.close().catch(() => {});
      persistentContext = await chromium.launchPersistentContext(profile, { channel: 'msedge', headless: true });
      const reloaded = await pageIn(persistentContext);
       page = reloaded.page;
        reconciledPage = page;
      await page.evaluate(() => globalThis.tacitLocal.selectOperation('withdraw-700'));
       const journal = await page.evaluate(() => globalThis.tacitLocal.journalSnapshot());
       const recoveredLedger = await page.evaluate(() => globalThis.tacitLocal.ledgerSnapshot());
       assert.equal(recoveredLedger.recoveryOnly, true);
       assert.equal(journal.status, 'unknown');
      await assert.rejects(page.evaluate((transaction) => globalThis.tacitLocal.signedSend(transaction), { to: address, data: calldata(proof) }), /BROADCAST_BLOCKED/);
       const reconciled = await reconcile(page);
       assert.equal(reconciled.status, 'confirmed');
       await page.evaluate(() => globalThis.tacitLocal.selectOperation('new-after-crash'));
       await assert.rejects(page.evaluate((transaction) => globalThis.tacitLocal.signedSend(transaction), { to: address, data: '0x' }), /LOCAL_RECOVERY_RECONCILE_ONLY/);
       await page.evaluate(() => globalThis.tacitLocal.selectOperation('withdraw-700'));
      assert.equal(sends, 1);
       assert.equal(await page.evaluate(() => globalThis.tacitLocal.sendAttempts()), 0, 'Reload sent another raw transaction');
      receipt = await rpc('eth_getTransactionReceipt', [reconciled.hash]);
      assert.equal(receipt.from.toLowerCase(), signer);
      assert.equal(BigInt(reconciled.feeWei), BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice));
      const gasAfter = BigInt(await rpc('eth_getBalance', [signer, 'latest']));
      assert.equal(gasBefore - gasAfter, BigInt(reconciled.feeWei));
      gasLedger.push({ operation: 'withdraw-700', signer, beforeWei: gasBefore.toString(), afterWei: gasAfter.toString(), feeWei: reconciled.feeWei, hash: reconciled.hash });
       receipts.push(receipt);
       await capturePublic(receipt, publicBefore, 'positive', { type: 'withdrawal', recipient: proof.recipient.toLowerCase(), amountWei: (-BigInt(proof.extAmount)).toString() });
      await writeFile(resolve(evidenceRoot, 'local/browser-signed-journal.json'), JSON.stringify({ signer, funding: funding.transactionHash,
         preSendJournal, persistedBeforeSend: true, droppedResponseAfterAcceptedBroadcast: true, crashMethod: 'CDP Browser.crash; new browser process with same disposable non-synced profile',
          signerKeyNotRestored: true, attempts: sends, reloadAttempts: 0, rawBytesBrowserOnly: true, restoredJournal: journal, reconciled }, null, 2), { flag: 'wx' });
       checks.push('browser-process-crash-same-profile-public-only-journal-reconciliation-without-key-or-rebroadcast');
       checks.push('new-process-controlled-recovery-is-reconciliation-only-not-a-durable-signing-authority');
    } else {
      await page.evaluate((name) => globalThis.tacitLocal.selectOperation(name), `${request.kind}-${request.amount}`);
      const signer = await page.evaluate(() => globalThis.tacitLocal.gasPublic());
      const funding = await send({ from: gasAccount, to: signer, value: '0x16345785d8a0000' });
      assert.equal(funding.status, '0x1');
       const gasBefore = BigInt(await rpc('eth_getBalance', [signer, 'latest']));
       const publicBefore = await balancesBefore([signer, address]);
      const pending = await page.evaluate((transaction) => globalThis.tacitLocal.signedSend(transaction), { to: address, data: calldata(proof), value: request.kind === 'deposit' ? '0x' + BigInt(request.amount).toString(16) : '0x0' });
       assert.equal((await reconcile(page)).status, 'confirmed');
      receipt = await rpc('eth_getTransactionReceipt', [pending.hash]);
      assert.equal(receipt.from.toLowerCase(), signer);
      const fee = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
      const gasAfter = BigInt(await rpc('eth_getBalance', [signer, 'latest']));
      assert.equal(gasBefore - gasAfter, fee + (request.kind === 'deposit' ? BigInt(request.amount) : 0n));
      gasLedger.push({ operation: `${request.kind}-${request.amount}`, signer, beforeWei: gasBefore.toString(), afterWei: gasAfter.toString(), feeWei: fee.toString(), hash: receipt.transactionHash });
       receipts.push(receipt);
       await capturePublic(receipt, publicBefore, 'positive');
       checks.push(`${request.kind}-${request.amount}-browser-controlled-signer-durable-hash-journal`);
       const ledgerState = await page.evaluate(() => globalThis.tacitLocal.ledgerSnapshot());
       const controlledEntry = ledgerState.entries.find((entry) => entry.operation === `${request.kind}-${request.amount}`);
       assert.equal(controlledEntry.state.status, 'confirmed');
       assert.equal(controlledEntry.state.feeWei, fee.toString());
       await assert.rejects(page.evaluate((transaction) => globalThis.tacitLocal.signedSend(transaction), { to: address, data: calldata(proof) }), /BROADCAST_BLOCKED/);
    }
    assert.equal(receipt.status, '0x1', request.kind + ' rejected');
    for (const nf of proof.publicInputs.slice(7, 9)) if (BigInt(nf) !== 0n) {
      assert.equal(await rpc('eth_call', [{ to: address, data: '0x' + keccak256('nullified(bytes32)').slice(0, 8) + word(nf) }, 'latest']), '0x' + word(1));
      nullifierLedger.push({ hash: receipt.transactionHash, nullifier: '0x' + word(nf), spent: true });
    }
    return proof;
  }
  await perform(a.page, { kind: 'deposit', amount: '1000' }, accounts[1]);
  const transfer = await perform(a.page, { kind: 'payment', amount: '700', to: b.address }, accounts[2]);
  assert.equal((await a.page.evaluate(() => globalThis.tacitLocal.balance())).balance, '300');
  assert.equal((await b.page.evaluate(() => globalThis.tacitLocal.balance())).balance, '700');
  checks.push('deposit1000-payment700-change300-reconciled');
   profile = await mkdtemp(resolve(tmpdir(), 'tacit-crash-'));
    persistentContext = await chromium.launchPersistentContext(profile, { channel: 'msedge', headless: true });
    const fresh = await pageIn(persistentContext);
   assert.equal((await fresh.page.evaluate(() => globalThis.tacitLocal.balance())).balance, '0');
   checks.push('independent-wrong-key-cannot-recover-B');
   const backupPassphrase = 'local-synthetic-B-identity-envelope-only';
   const envelope = await b.page.evaluate((passphrase) => globalThis.tacitLocal.encryptBackup(passphrase), backupPassphrase);
   await bContext.close();
   assert.equal((await fresh.page.evaluate(({ ciphertext, passphrase }) => globalThis.tacitLocal.restore(ciphertext, passphrase), { ciphertext: envelope, passphrase: backupPassphrase })).address, b.address);
   assert.equal((await fresh.page.evaluate(() => globalThis.tacitLocal.balance())).balance, '700');
   checks.push('recipient-context-destroyed-upstream-identity-envelope-restore-full-logs');
  const incompleteContext = await browser.newContext();
  const incomplete = await pageIn(incompleteContext);
  await incompleteContext.route('**/rpc', async (route) => {
    const request = route.request().postDataJSON();
    if (request.method === 'eth_getLogs') await route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result: [] } });
    else await route.continue();
  });
  await assert.rejects(incomplete.page.evaluate(() => globalThis.tacitLocal.balance()), /HISTORY_INCOMPLETE/);
  checks.push('missing-full-log-history-fails-closed-not-zero');
  await incompleteContext.close();
  for (const [label, mutate, expected] of [
    ['duplicate', (logs) => [logs[0], ...logs], /LOG_ORDER/],
    ['removed', (logs) => [{ ...logs[0], removed: true }, ...logs.slice(1)], /LOG_INVALID/],
    ['wrong-topic', (logs) => [{ ...logs[0], topics: ['0x' + '0'.repeat(64), ...logs[0].topics.slice(1)] }, ...logs.slice(1)], /LOG_INVALID/],
    ['malformed-data', (logs) => [{ ...logs[0], data: '0xzz' }, ...logs.slice(1)], /LOG_INVALID/],
    ['foreign-block', (logs) => [{ ...logs[0], blockHash: '0x' + '0'.repeat(64) }, ...logs.slice(1)], /LOG_REORG/],
    ['index-mismatch', (logs) => [{ ...logs[0], data: logs[0].data.slice(0, 130) + word(1) + logs[0].data.slice(194) }, ...logs.slice(1)], /LOG_INDEX/],
    ['memo-alias', (logs) => [{ ...logs[0], data: logs[0].data.slice(0, 514) + word(0) + logs[0].data.slice(578) }, ...logs.slice(1)], /LOG_MEMO/],
    ['reverse-order', (logs) => [...logs].reverse(), /LOG_INDEX|LOG_ORDER/],
  ]) {
    await fresh.page.route('**/rpc', async (route) => {
      const request = route.request().postDataJSON();
      if (request.method === 'eth_getLogs') await route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result: mutate(await rpc(request.method, request.params)) } });
      else await route.continue();
    });
    await assert.rejects(fresh.page.evaluate(() => globalThis.tacitLocal.balance()), expected);
    await fresh.page.unroute('**/rpc');
    assert.equal((await fresh.page.evaluate(() => globalThis.tacitLocal.balance())).balance, '700');
    checks.push(`browser-history-${label}-fails-closed-and-recovers`);
  }
  let tipReads = 0;
  await fresh.page.route('**/rpc', async (route) => {
    const request = route.request().postDataJSON();
    if (request.method === 'eth_getBlockByNumber') {
      const result = await rpc(request.method, request.params);
      if (request.params[0] === 'latest') tipReads = 1;
      else if (tipReads && request.params[0] === (await rpc('eth_getBlockByNumber', ['latest', false])).number) {
        tipReads++;
        if (tipReads > 2) result.hash = '0x' + '0'.repeat(64);
      }
      await route.fulfill({ json: { jsonrpc: '2.0', id: request.id, result } });
    } else await route.continue();
  });
  await assert.rejects(fresh.page.evaluate(() => globalThis.tacitLocal.balance()), /REORG/);
  await fresh.page.unroute('**/rpc');
  checks.push('browser-tip-reorg-during-history-fails-closed');
   stage = 'prepare-real-stale-inserting-proof';
   const stale = await a.page.evaluate(() => globalThis.tacitLocal.prove({ kind: 'deposit', amount: '25' }));
   await perform(a.page, { kind: 'deposit', amount: '100' }, accounts[1]);
   const staleReceipt = await send({ from: accounts[1], to: address, data: calldata(stale), value: '0x19' });
   assert.equal(staleReceipt.status, '0x0');
   assert.equal((await a.page.evaluate(() => globalThis.tacitLocal.balance())).balance, '400');
   checks.push('production-stale-inserting-proof-after-real-insertion-reverted-gas-recorded');
   const before = BigInt(await rpc('eth_getBalance', [accounts[4], 'latest']));
   const beforeExitSnapshot = await rpc('evm_snapshot');
   await fresh.page.evaluate(() => globalThis.tacitLocal.selectOperation('withdraw-700'));
   const withdrawal = await perform(fresh.page, { kind: 'withdraw', amount: '700', recipient: accounts[4] }, accounts[3]);
  assert.equal(BigInt(await rpc('eth_getBalance', [accounts[4], 'latest'])) - before, 700n);
   assert.equal((await a.page.evaluate(() => globalThis.tacitLocal.balance())).balance, '400');
   assert.equal(BigInt(await rpc('eth_getBalance', [address, 'latest'])), 400n);
  checks.push('independent-genesis-gas-C-withdrawal-to-D700-reconciled');
  const replay = await send({ from: accounts[3], to: address, data: calldata(withdrawal) }); assert.equal(replay.status, '0x0');
  const tamper = await send({ from: accounts[3], to: address, data: calldata({ ...transfer, recipient: accounts[5] }) }); assert.equal(tamper.status, '0x0');
   checks.push('actual-local-replay-and-recipient-tamper-reverted');
    const reloadPage = reconciledPage;
     assert.ok(reloadPage, 'Exact initialized crash-recovery page is required');
    await writeFile(resolve(evidenceRoot, 'local/controlled-ledger-before-reorg.json'), JSON.stringify({
      checkedAt: new Date().toISOString(), senderA: await a.page.evaluate(() => globalThis.tacitLocal.ledgerSnapshot()),
      recoveredExit: await reloadPage.evaluate(() => globalThis.tacitLocal.ledgerSnapshot()),
      applicability: 'Actual ControlledSigner private sends; trusted session plus reconciliation-only process recovery, not accepted production authority' }, null, 2), { flag: 'wx' });
   await rpc('evm_revert', [beforeExitSnapshot]);
   await assert.rejects(reloadPage.evaluate(() => globalThis.tacitLocal.reconcileSend()), /RECEIPT_REORG/);
    assert.equal((await reloadPage.evaluate(() => globalThis.tacitLocal.journalSnapshot())).status, 'unknown');
    const afterReorg = await reloadPage.evaluate(() => globalThis.tacitLocal.ledgerSnapshot());
    assert.ok(BigInt(afterReorg.totals.reservedFeeWei) > 0n);
    assert.equal(afterReorg.totals.spentFeeWei, '0');
    await writeFile(resolve(evidenceRoot, 'local/controlled-ledger-after-reorg.json'), JSON.stringify(afterReorg, null, 2), { flag: 'wx' });
   await assert.rejects(reloadPage.evaluate(() => globalThis.tacitLocal.signedSend({ to: '0x0000000000000000000000000000000000000000', data: '0x' })), /BROADCAST_BLOCKED/);
   checks.push('actual-chain-reorg-removes-confirmed-exit-durable-journal-invalidated-no-rebroadcast');
  stage = 'complete-lifecycle-subset';
} catch (error) { failure = error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, '[URL]') : 'LOCAL_FAILURE'; }
finally {
    if (persistentContext) await persistentContext.close().catch(() => {});
    if (browser) await browser.close(); cleanup.browsersClosed = true;
    server.closeAllConnections(); await promisify(server.close.bind(server))(); cleanup.httpStopped = true;
    if (profile) await rm(profile, { recursive: true, force: true }); cleanup.profileRemoved = true;
    await mkdir(resolve(evidenceRoot, 'local'), { recursive: true });
    await writeFile(resolve(evidenceRoot, 'local/public-release-inputs.json'), JSON.stringify({ schema: 1,
      scope: { chainId: '1337', pool: address.toLowerCase(), release: 'resume-private' },
      caps: { maxGas: '10000000', maxGasPrice: '100000000000', maxValue: '100000000000000000', maxFee: '1000000000000000000',
        totalFee: '100000000000000000000', totalValue: '100000000000000000000', maxTransactions: 100 }, operations: publicOperations }, null, 2), { flag: 'wx' });
   await writeFile(resolve(evidenceRoot, 'local/runtime-accounting.json'), JSON.stringify({ checkedAt: new Date().toISOString(), runtimeKeccak: '0x' + keccak256(Buffer.from(runtime.slice(2), 'hex')),
      references, immutableValues, runtimeExactMatch: true, gasLedger, nullifierLedger, builtCoreBytes: coreBundle.outputFiles[0].text.length,
       deliveredProductionWorker: useBuiltWorker ? { bytes: builtWorker.length, sha256: createHash('sha256').update(builtWorker).digest('hex'), keccak: '0x' + keccak256(builtWorker) } : null,
      scope: 'Thin local test main uses shared ProductionTacitCore; exact delivered worker when supplied. Not actual protected main/Nym acceptance' }, null, 2), { flag: 'wx' });
  const result = { checkedAt: new Date().toISOString(), question: 'Can actual browser production proofs execute synthetic local payment/recovery/exit?',
    status: failure ? 'failed' : 'partial', chainId: 1337, stage, failure, proofs, checks, receipts, pool: address, verifier: vReceipt.contractAddress,
    secretHandling: 'Browser memory only; passphrase-encrypted upstream identity envelope crosses Node for fresh-context restore; the relay owns the gas key and signs, the browser never holds Anvil RPC or raw signed txs; no private witnesses/keys/plaintext identity/console/traces/screenshots persisted',
     limitations: ['Deployment/funding/negative transactions still use Node-unlocked genesis gas; positive pool sends are signed and submitted by the loopback relay (sole submitter), funded locally, not faucet97',
        'Public-only localStorage journal survives tested process crash; not power-loss/fsync, eviction, malicious storage edits or cross-tab atomic locking qualification',
      'Mandatory complete negative matrix, reorg/broadcast/prover failure controls and mobile acceptance remain open', 'No BSC97/Nym evidence; G1 circuit/license gates separate'] };
  await writeFile(resolve(evidenceRoot, `local/g2-subset-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: result.status, stage, failure, proofs, checks }, null, 2));
  if (failure) process.exitCode = 1;
}
} catch (error) {
  process.exitCode = 1;
  await writeFile(resolve(evidenceRoot, 'orchestration-failure.json'), JSON.stringify({ checkedAt: new Date().toISOString(),
    status: 'INCOMPLETE', phase: cleanup.anvilStarted ? 'runtime-setup-or-cleanup' : 'anvil-startup',
    failure: error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, '[URL]') : 'LOCAL_ORCHESTRATION_FAILURE',
    applicability: 'Operational failure, not cryptographic rejection or lifecycle PASS' }, null, 2), { flag: 'wx' });
} finally {
  if (anvil && anvil.exitCode === null && !startupFailure) {
    const exited = once(anvil, 'exit');
    anvil.kill();
    await Promise.race([exited, setTimeout(5000, undefined, { ref: false })]);
    if (anvil.exitCode === null && anvil.signalCode === null) {
      anvil.kill('SIGKILL');
      await Promise.race([exited, setTimeout(5000, undefined, { ref: false })]);
    }
  }
  cleanup.anvilStopped = !anvil || anvil.exitCode !== null || anvil.signalCode !== null || startupFailure !== undefined;
  if (!cleanup.anvilStopped) process.exitCode = 1;
  await writeFile(resolve(evidenceRoot, 'cleanup.json'), JSON.stringify({ checkedAt: new Date().toISOString(), ...cleanup,
    anvilPid: anvil?.pid, exitCode: anvil?.exitCode, signal: anvil?.signalCode, ownedPorts: [18545, 18473],
    commandExitStatus: process.exitCode ?? 0 }, null, 2), { flag: 'wx' });
}
