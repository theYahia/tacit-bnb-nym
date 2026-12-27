// Disposable BSC Testnet (chain 97) deployment and full E2E Tacit+Nym runner.
// Every BSC97 RPC read and eth_sendRawTransaction broadcast goes through real
// Nym mixnet (@nymproject/mix-fetch) inside a CSP-protected Chromium context
// with zero direct requests to the RPC host.
//
// Secret handling:
//   - Deployer private key and Alice/Bob ephemeral test identities are stored
//     ONLY in ~/.local/share/kilo/bnb-nym-private/ (0700 dir, 0600 files),
//     outside the repository, and NEVER printed to stdout or written to evidence/.
//   - Only public testnet contract addresses, transaction hashes, block numbers,
//     gas totals and zero-direct-request counts are written to evidence/.
//
// Usage:
//   node --experimental-strip-types scripts/bsc97-tacit-deploy.mjs init
//   node --experimental-strip-types scripts/bsc97-tacit-deploy.mjs run

import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import { createServer } from 'vite';
import { secp, keccak_256, bytesToHex } from '../vendor/tacit/dapp/vendor/tacit-deps.min.js';
import { curves, groth16 } from '../vendor/tacit/snarkjs-browser.js';
import { makeEvmPoolZk, poolAsset, extDataHash } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote } from '../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { encodeProductionProof } from '../src/tacit/production-artifacts.ts';
import { ProductionTacitCore } from '../src/tacit/production-core.ts';
import { ProtectedTacitLifecycle } from '../src/tacit/protected-lifecycle.ts';
import { ProductionPrivateWallet, verifyPublicExitHistory } from '../src/tacit/private-payout.ts';
import { PAYOUT_TRANSACT_TOPIC, payoutCalldata } from '../src/protected/production-payout.ts';
import { TESTNET_RPC } from '../src/protected/transport.ts';

const root = resolve(import.meta.dirname, '..');
process.chdir(root);
const PRIVATE_DIR = join(homedir(), '.local', 'share', 'kilo', 'bnb-nym-private');
const DEPLOYER_FILE = join(PRIVATE_DIR, 'bsc97-deployer.json');
const STATE_FILE = join(PRIVATE_DIR, 'bsc97-tacit-state.json');
const PUBLIC_RECEIPT = resolve(root, 'evidence', 'bsc97-live-e2e.json');
const CHAIN_ID = 97n;
const ZERO = '0x' + '00'.repeat(20);
const SCALAR = 115792089237316195423570985008687907852837564279074904382605163141518161494337n;
const HEAD_SELECTOR = '0x' + bytesToHex(keccak_256(new TextEncoder().encode('head()'))).slice(0, 8);
const DEPOSIT_WEI = 1_000_000_000_000_000n; // 0.001 tBNB
const PAY_WEI = 300_000_000_000_000n; // 0.0003 tBNB
const MIN_DEPLOYER_WEI = 3_000_000_000_000_000n; // 0.003 tBNB minimum (gas price ~0.1 gwei)
const MAX_TOTAL_GAS_WEI = 80_000_000_000_000_000n; // 0.08 tBNB hard cap

const zk = makeEvmPoolZk({
  poseidon(values) {
    switch (values.length) {
      case 2: return poseidon2(values);
      case 3: return poseidon3(values);
      case 4: return poseidon4(values);
      case 5: return poseidon5(values);
      case 7: return poseidon7(values);
      default: throw new Error('POSEIDON_ARITY');
    }
  },
});

function bytes(value) {
  if (!value || value === '0x') return new Uint8Array();
  const raw = value.startsWith('0x') ? value.slice(2) : value;
  return Uint8Array.from(raw.match(/.{2}/g) ?? [], (pair) => Number.parseInt(pair, 16));
}
function integer(value) {
  if (value === 0n) return new Uint8Array();
  const raw = value.toString(16);
  return bytes((raw.length % 2 ? '0' : '') + raw);
}
function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}
function rlp(value) {
  const list = Array.isArray(value);
  const content = list ? concat(value.map((item) => rlp(item))) : value;
  if (!list && content.length === 1 && content[0] < 128) return content;
  const base = list ? 192 : 128;
  return content.length <= 55
    ? concat([Uint8Array.of(base + content.length), content])
    : concat([Uint8Array.of(base + 55 + integer(BigInt(content.length)).length), integer(BigInt(content.length)), content]);
}
function addressFromSecret(secret) {
  const pub = secp.getPublicKey(secret, false);
  return '0x' + bytesToHex(keccak_256(pub.slice(1)).slice(12));
}
async function signTx({ chainId, to, nonce, value, gasLimit, gasPrice, data }, secret) {
  const toBytes = to ? bytes(to) : new Uint8Array();
  const fields = [integer(nonce), integer(gasPrice), integer(gasLimit), toBytes, integer(value), bytes(data)];
  const digest = keccak_256(rlp([...fields, integer(chainId), new Uint8Array(), new Uint8Array()]));
  const sig = await secp.signAsync(digest, secret, { lowS: true });
  return '0x' + bytesToHex(rlp([
    ...fields,
    integer(chainId * 2n + 35n + BigInt(sig.recovery)),
    integer(sig.r),
    integer(sig.s),
  ]));
}
function hexOf(buf) { return '0x' + bytesToHex(buf); }
function ephemeral() {
  for (;;) {
    let scalar = 0n;
    for (const byte of randomBytes(32)) scalar = scalar * 256n + BigInt(byte);
    if (scalar > 0n && scalar < SCALAR) return scalar;
  }
}

async function saveJsonPrivate(path, value) {
  await mkdir(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const fh = await open(tmp, 'wx', 0o600);
  try { await fh.writeFile(JSON.stringify(value, null, 2) + '\n'); await fh.sync(); }
  finally { await fh.close(); }
  await rename(tmp, path);
}

async function ensureDeployer() {
  try {
    const existing = JSON.parse(await readFile(DEPLOYER_FILE, 'utf8'));
    if (typeof existing.secretHex === 'string' && typeof existing.address === 'string') return existing;
  } catch { /* create new */ }
  let secret;
  let address;
  for (;;) {
    const cand = new Uint8Array(randomBytes(32));
    try { address = addressFromSecret(cand); secret = cand; break; } catch { /* retry */ }
  }
  const exitSecret = new Uint8Array(randomBytes(32));
  const exitAddress = addressFromSecret(exitSecret);
  const record = {
    schema: 1,
    chainId: 97,
    createdAt: new Date().toISOString(),
    address,
    secretHex: bytesToHex(secret),
    exitAddress,
    exitSecretHex: bytesToHex(exitSecret),
  };
  await saveJsonPrivate(DEPLOYER_FILE, record);
  return record;
}

async function directRpc(method, params = []) {
  const res = await fetch(TESTNET_RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`DIRECT_RPC_HTTP_${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`DIRECT_RPC_ERROR: ${body.error.message}`);
  return body.result;
}

async function proveInNode(input, wasm, zkey, vk) {
  const result = await groth16.fullProve(input, wasm, zkey, undefined, undefined, { singleThread: true });
  globalThis.curve_bn128 = await curves.getCurveFromName('bn128', { singleThread: true });
  const ok = await groth16.verify(vk, result.publicSignals, result.proof);
  globalThis.curve_bn128 = null;
  if (!ok) throw new Error('LOCAL_PROOF_VERIFY_FAILED');
  return { wire: encodeProductionProof(result.proof), publicSignals: Object.freeze([...result.publicSignals]) };
}

async function cmdInit() {
  const deployer = await ensureDeployer();
  const chainId = await directRpc('eth_chainId', []);
  if (chainId !== '0x61') throw new Error(`WRONG_CHAIN_${chainId}`);
  const balanceHex = await directRpc('eth_getBalance', [deployer.address, 'latest']);
  const balanceWei = BigInt(balanceHex);
  const gasPriceWei = BigInt(await directRpc('eth_gasPrice', []));
  console.log(JSON.stringify({
    chainId: 97,
    rpc: TESTNET_RPC,
    deployerAddress: deployer.address,
    exitAddress: deployer.exitAddress,
    balanceWei: balanceWei.toString(),
    balanceTbnb: (Number(balanceWei) / 1e18).toFixed(6),
    gasPriceWei: gasPriceWei.toString(),
    readyToDeploy: balanceWei >= MIN_DEPLOYER_WEI,
    recommendedFundingTbnb: '0.05',
    faucetUrl: 'https://www.bnbchain.org/en/testnet-faucet',
    privateKeyStoredOutsideRepo: true,
  }, null, 2));
}

async function cmdRun() {
  const deployer = await ensureDeployer();
  const secret = bytes(deployer.secretHex);
  if (addressFromSecret(secret).toLowerCase() !== deployer.address.toLowerCase()) throw new Error('KEY_ADDRESS_MISMATCH');

  let state;
  try { state = JSON.parse(await readFile(STATE_FILE, 'utf8')); }
  catch {
    state = {
      schema: 1,
      chainId: 97,
      deployer: deployer.address,
      exitRecipient: deployer.exitAddress,
      aliceIdentityHex: bytesToHex(new Uint8Array(randomBytes(32))),
      bobIdentityHex: bytesToHex(new Uint8Array(randomBytes(32))),
      txs: {},
      contracts: {},
      totalGasSpentWei: '0',
    };
    await saveJsonPrivate(STATE_FILE, state);
  }
  const saveState = async () => { await saveJsonPrivate(STATE_FILE, state); };

  const [wasmBuf, zkeyBuf, vkRaw, poolBuildRaw] = await Promise.all([
    readFile(resolve(root, 'vendor/tacit/dapp/evm-pool/transact.wasm')),
    readFile(resolve(root, 'vendor/tacit/dapp/evm-pool/transact_final.zkey')),
    readFile(resolve(root, 'vendor/tacit/dapp/evm-pool/transact_vk.json'), 'utf8'),
    readFile(resolve(root, 'vendor/tacit/pool-build.json'), 'utf8'),
  ]);
  const wasm = new Uint8Array(wasmBuf.buffer, wasmBuf.byteOffset, wasmBuf.byteLength);
  const zkey = new Uint8Array(zkeyBuf.buffer, zkeyBuf.byteOffset, zkeyBuf.byteLength);
  const vk = JSON.parse(vkRaw);
  const poolBuild = JSON.parse(poolBuildRaw);

  const server = await createServer({ root, configFile: resolve(root, 'vite.config.ts'), server: { host: '127.0.0.1', port: 4176, strictPort: true, hmr: false } });
  let browser;
  let directRpcAttempts = 0;
  try {
    await server.listen();
    browser = await launchHeadlessBrowser();
    const context = await browser.newContext();
    context.on('request', (req) => {
      try { if (new URL(req.url()).origin === new URL(TESTNET_RPC).origin) directRpcAttempts++; } catch {}
    });
    const page = await context.newPage();
    page.setDefaultTimeout(180000);
    await page.goto('http://127.0.0.1:4176/bypass-control.html', { waitUntil: 'load' });
    console.error('[bsc97] Connecting Nym mixnet tunnel inside CSP-protected Chromium...');
    await page.evaluate(async () => {
      const { createLiveNymTransport } = await import('/src/protected/nym-live.ts');
      const t = createLiveNymTransport({ connectTimeoutMs: 90000, iprAttemptTimeoutMs: 20000, iprMaxAttempts: 3 });
      await t.connect();
      globalThis.__nymTransport = t;
    });
    console.error('[bsc97] Nym tunnel ready. Verifying chainId 0x61 over Nym...');

    async function nymRpc(method, params = []) {
      const res = await page.evaluate(async ({ method, params }) => {
        try { return { ok: true, value: await globalThis.__nymTransport.rpc(method, params) }; }
        catch (err) { return { ok: false, message: err instanceof Error ? err.message : String(err) }; }
      }, { method, params });
      if (!res.ok) throw new Error(`NYM_RPC_${method}: ${res.message}`);
      return res.value;
    }

    const chainHex = await nymRpc('eth_chainId', []);
    if (chainHex !== '0x61') throw new Error(`WRONG_CHAIN_${chainHex}`);

    const balanceWei = BigInt(await nymRpc('eth_getBalance', [deployer.address, 'latest']));
    if (balanceWei < MIN_DEPLOYER_WEI && !state.txs.withdraw) {
      throw new Error(`INSUFFICIENT_TBNB: balance=${balanceWei} wei, need at least ${MIN_DEPLOYER_WEI} wei at ${deployer.address}`);
    }

    async function waitReceipt(hash) {
      for (let i = 0; i < 60; i++) {
        const r = await nymRpc('eth_getTransactionReceipt', [hash]);
        if (r !== null) {
          if (r.status !== '0x1') throw new Error(`TX_REVERTED:${hash}`);
          return r;
        }
        await delay(3000);
      }
      throw new Error(`RECEIPT_TIMEOUT:${hash}`);
    }

    async function sendAndConfirm(stepName, { to, value = 0n, data, maxGas = 3_500_000n }) {
      if (state.txs[stepName]?.receipt) {
        console.error(`[bsc97] ${stepName}: already confirmed (${state.txs[stepName].hash})`);
        return state.txs[stepName].receipt;
      }
      if (state.txs[stepName]?.hash) {
        console.error(`[bsc97] ${stepName}: reconciling prior broadcast (${state.txs[stepName].hash})`);
        const r = await waitReceipt(state.txs[stepName].hash);
        state.txs[stepName].receipt = { blockNumber: r.blockNumber, blockHash: r.blockHash, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, contractAddress: r.contractAddress ?? null };
        await saveState();
        return state.txs[stepName].receipt;
      }
      const gasPriceRaw = BigInt(await nymRpc('eth_gasPrice', []));
      const gasPrice = gasPriceRaw > 0n ? gasPriceRaw : 1_000_000_000n;
      const nonceHex = await nymRpc('eth_getTransactionCount', [deployer.address, 'pending']);
      const nonce = BigInt(nonceHex);
      const estimateHex = await nymRpc('eth_estimateGas', [{
        from: deployer.address,
        ...(to ? { to } : {}),
        value: '0x' + value.toString(16),
        data,
      }]);
      const est = BigInt(estimateHex);
      const gasLimit = est * 125n / 100n + 50_000n;
      if (gasLimit > maxGas) throw new Error(`GAS_LIMIT_EXCEEDED:${stepName}:${gasLimit}`);
      const projectedFee = gasLimit * gasPrice;
      const spentSoFar = BigInt(state.totalGasSpentWei ?? '0');
      if (spentSoFar + projectedFee > MAX_TOTAL_GAS_WEI) throw new Error(`GAS_BUDGET_EXCEEDED:${spentSoFar + projectedFee}`);

      const rawTx = await signTx({ chainId: CHAIN_ID, to, nonce, value, gasLimit, gasPrice, data }, secret);
      const expectedHash = '0x' + bytesToHex(keccak_256(bytes(rawTx)));
      state.txs[stepName] = { hash: expectedHash, nonce: nonce.toString(), gasLimit: gasLimit.toString(), gasPrice: gasPrice.toString(), valueWei: value.toString() };
      await saveState();

      console.error(`[bsc97] Broadcasting ${stepName} via Nym mixnet (nonce=${nonce}, gasLimit=${gasLimit})...`);
      const returnedHash = await nymRpc('eth_sendRawTransaction', [rawTx]);
      if (String(returnedHash).toLowerCase() !== expectedHash.toLowerCase()) throw new Error(`HASH_MISMATCH:${returnedHash}`);
      const r = await waitReceipt(expectedHash);
      const actualFee = BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice ?? gasPrice);
      state.totalGasSpentWei = (spentSoFar + actualFee).toString();
      state.txs[stepName].receipt = {
        blockNumber: r.blockNumber,
        blockHash: r.blockHash,
        gasUsed: r.gasUsed,
        effectiveGasPrice: r.effectiveGasPrice ?? ('0x' + gasPrice.toString(16)),
        contractAddress: r.contractAddress ?? null,
      };
      await saveState();
      console.error(`[bsc97] ${stepName} CONFIRMED in block ${BigInt(r.blockNumber)} (tx=${expectedHash})`);
      return state.txs[stepName].receipt;
    }

    // 1. Deploy TransactVerifier
    const verifierBytecode = '0x' + poolBuild.contracts['src/TransactVerifier.sol'].TransactVerifier.evm.bytecode.object;
    const vReceipt = await sendAndConfirm('deployVerifier', { to: '', data: verifierBytecode, maxGas: 2_500_000n });
    state.contracts.verifier = vReceipt.contractAddress.toLowerCase();
    await saveState();

    // 2. Deploy TacitEvmPool(verifier, address(0))
    const word = (v) => BigInt(v).toString(16).padStart(64, '0');
    const poolBytecode = '0x' + poolBuild.contracts['src/TacitEvmPool.sol'].TacitEvmPool.evm.bytecode.object + word(state.contracts.verifier) + word(0);
    const pReceipt = await sendAndConfirm('deployPool', { to: '', data: poolBytecode, maxGas: 3_000_000n });
    state.contracts.pool = pReceipt.contractAddress.toLowerCase();
    state.contracts.deployBlock = pReceipt.blockNumber;
    await saveState();

    const pool = state.contracts.pool;
    const fromBlock = state.contracts.deployBlock;
    const asset = poolAsset({ chainId: CHAIN_ID, pool, token: ZERO });
    const aliceId = bytes(state.aliceIdentityHex);
    const bobId = bytes(state.bobIdentityHex);
    const aliceKeys = evmPoolKeys(zk, new Uint8Array(aliceId));
    const bobKeys = evmPoolKeys(zk, new Uint8Array(bobId));

    const transportAdapter = {
      rpc: (method, params) => nymRpc(method, params),
      echo: async () => { throw new Error('NO_ECHO'); },
      state: () => 'ready',
    };
    const core = new ProductionTacitCore();
    const lifecycle = new ProtectedTacitLifecycle(core, transportAdapter);
    const historyConfig = Object.freeze({
      pool,
      fromBlock,
      headSelector: HEAD_SELECTOR,
      transactTopic: PAYOUT_TRANSACT_TOPIC,
      poolChainId: '97',
    });

    const readHistory = (block) => core.history(historyConfig, (method, params) => nymRpc(method, params), block);

    // 3. Alice Deposit (0.001 tBNB)
    if (!state.txs.deposit?.receipt) {
      const history = await readHistory();
      const note = sealNote(zk, { to: aliceKeys, value: DEPOSIT_WEI, asset, e: ephemeral() });
      const outputs = [{ v: note.v, npk: note.npk, rho: note.rho }, null];
      const extData = Object.freeze({ recipient: ZERO, extAmount: DEPOSIT_WEI, relayer: ZERO, fee: 0n, memo0: hexOf(note.memo), memo1: '0x' });
      const req = { asset, leaves: [...history.leaves], inputs: [null, null], outputs, extAmount: DEPOSIT_WEI, fee: 0n,
        extDataHash: extDataHash({ chainId: CHAIN_ID, pool, ...extData }) };
      const built = zk.buildWitness(req);
      console.error('[bsc97] Generating Groth16 proof for Alice deposit (0.001 tBNB)...');
      const proof = await proveInNode(built.input, wasm, zkey, vk);
      const depositBuild = Object.freeze({
        request: Object.freeze(req),
        publicSignals: Object.freeze([...built.publicSignals]),
        quote: Object.freeze({ balanceWei: DEPOSIT_WEI, feeWei: 0n, changeWei: 0n }),
        extData,
        verifyEffect: () => false,
      });
      const calldata = payoutCalldata(pool, depositBuild, proof, CHAIN_ID);
      await sendAndConfirm('deposit', { to: pool, value: DEPOSIT_WEI, data: calldata, maxGas: 2_500_000n });
    }

    // 4. Alice -> Bob Private Payment (0.0003 tBNB, 0.0007 tBNB private change to Alice)
    if (!state.txs.privatePayment?.receipt) {
      const history = await readHistory();
      const aliceWallet = new ProductionPrivateWallet(new Uint8Array(aliceId));
      const build = aliceWallet.build(history, { recipient: bobKeys.address, amount: '0.0003', amountWei: PAY_WEI }, 'payment', pool, 0n, CHAIN_ID);
      console.error('[bsc97] Generating Groth16 proof for Alice -> Bob private payment (0.0003 tBNB + 0.0007 change)...');
      const built = zk.buildWitness(build.request);
      const proof = await proveInNode(built.input, wasm, zkey, vk);
      const calldata = payoutCalldata(pool, build, proof, CHAIN_ID);
      const payReceipt = await sendAndConfirm('privatePayment', { to: pool, value: 0n, data: calldata, maxGas: 2_500_000n });
      const after = await readHistory({ number: payReceipt.blockNumber, hash: payReceipt.blockHash });
      if (!build.verifyEffect(after)) throw new Error('PRIVATE_PAYMENT_EFFECT_UNVERIFIED');
    }

    // 5. Bob Public Withdrawal (0.0003 tBNB to fresh unlinkable exitRecipient)
    const exitBefore = BigInt(await nymRpc('eth_getBalance', [state.exitRecipient, 'latest']));
    if (!state.txs.publicWithdraw?.receipt) {
      const history = await readHistory();
      const bobWallet = new ProductionPrivateWallet(new Uint8Array(bobId));
      const build = bobWallet.build(history, { recipient: state.exitRecipient, amount: '0.0003', amountWei: PAY_WEI }, 'exit', pool, 0n, CHAIN_ID);
      console.error('[bsc97] Generating Groth16 proof for Bob public exit (0.0003 tBNB)...');
      const built = zk.buildWitness(build.request);
      const proof = await proveInNode(built.input, wasm, zkey, vk);
      const calldata = payoutCalldata(pool, build, proof, CHAIN_ID);
      const wReceipt = await sendAndConfirm('publicWithdraw', { to: pool, value: 0n, data: calldata, maxGas: 2_500_000n });
      const after = await readHistory({ number: wReceipt.blockNumber, hash: wReceipt.blockHash });
      const ev = after.transacts.find((item) => item.transactionHash.toLowerCase() === state.txs.publicWithdraw.hash.toLowerCase());
      if (!ev || !verifyPublicExitHistory(after, ev, build.request.leaves.map(BigInt))) {
        throw new Error('PUBLIC_EXIT_EFFECT_UNVERIFIED');
      }
      state.exitVerifiedBlock = wReceipt.blockNumber;
      await saveState();
    }
    const exitAfter = BigInt(await nymRpc('eth_getBalance', [state.exitRecipient, 'latest']));
    if (exitAfter < PAY_WEI) throw new Error(`EXIT_BALANCE_MISMATCH:${exitBefore}->${exitAfter}`);

    await page.evaluate(async () => { await globalThis.__nymTransport.disconnect(); });

    const bsc = (hash) => `https://testnet.bscscan.com/tx/${hash}`;
    const bscAddr = (addr) => `https://testnet.bscscan.com/address/${addr}`;
    const receipt = {
      schema: 'tacit-bsc97-live-e2e/1',
      completedAt: new Date().toISOString(),
      chainId: 97,
      rpc: TESTNET_RPC,
      route: 'browser-nym-mixnet-only',
      browserDirectRpcAttempts: directRpcAttempts,
      contracts: {
        verifier: state.contracts.verifier,
        verifierUrl: bscAddr(state.contracts.verifier),
        pool: state.contracts.pool,
        poolUrl: bscAddr(state.contracts.pool),
        deployBlock: state.contracts.deployBlock,
        headSelector: HEAD_SELECTOR,
        transactTopic: PAYOUT_TRANSACT_TOPIC,
      },
      txs: Object.fromEntries(Object.entries(state.txs).map(([k, v]) => [k, {
        hash: v.hash,
        url: bsc(v.hash),
        blockNumber: v.receipt?.blockNumber ?? null,
        blockHash: v.receipt?.blockHash ?? null,
        gasUsed: v.receipt?.gasUsed ?? null,
        valueWei: v.valueWei,
      }])),
      amounts: {
        depositWei: DEPOSIT_WEI.toString(),
        privatePayWei: PAY_WEI.toString(),
        aliceChangeWei: (DEPOSIT_WEI - PAY_WEI).toString(),
        bobWithdrawWei: PAY_WEI.toString(),
      },
      exitRecipient: state.exitRecipient,
      exitRecipientBalanceWei: exitAfter.toString(),
      totalGasSpentWei: state.totalGasSpentWei,
      secretHandling: 'No private keys, identities, notes, witnesses or raw signed bytes are included.',
    };
    await writeFile(PUBLIC_RECEIPT, JSON.stringify(receipt, null, 2) + '\n');
    console.log(JSON.stringify(receipt, null, 2));
    if (directRpcAttempts !== 0) throw new Error(`DIRECT_RPC_LEAK_DETECTED:${directRpcAttempts}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

const cmd = process.argv[2];
if (cmd === 'init') await cmdInit();
else if (cmd === 'run') await cmdRun();
else throw new Error('Usage: node --experimental-strip-types scripts/bsc97-tacit-deploy.mjs <init|run>');
