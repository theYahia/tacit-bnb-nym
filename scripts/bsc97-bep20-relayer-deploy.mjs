// Live BSC Testnet (chain 97) BEP-20 Shielded Pool + Native Gasless Relayer Exit
// runner. Deploys MockBep20 ("Tacit Shielded USD", "tUSD") and TacitEvmPool(verifier, tUSD)
// reusing our Sourcify-verified TransactVerifier, executes the full 4-step BEP-20
// shielded lifecycle (mint+approve -> deposit -> privateSend -> gaslessRelayerExit to
// a fresh 0-tBNB recipient!), broadcasts 100% through Nym mixnet (0 direct RPC),
// verifies both contracts on Sourcify, and writes redacted JSON + TS checkpoint.
//
// Usage:
//   node --experimental-strip-types scripts/bsc97-bep20-relayer-deploy.mjs

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'vite';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import { secp, keccak_256, bytesToHex } from '../vendor/tacit/dapp/vendor/tacit-deps.min.js';
import { curves, groth16 } from '../vendor/tacit/snarkjs-browser.js';
import { makeEvmPoolZk, poolAsset, extDataHash } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote } from '../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { encodeProductionProof } from '../src/tacit/production-artifacts.ts';
import { ProductionTacitCore } from '../src/tacit/production-core.ts';
import { ProductionPrivateWallet } from '../src/tacit/private-payout.ts';
import { PAYOUT_TRANSACT_TOPIC, payoutCalldata } from '../src/protected/production-payout.ts';
import { PROTECTED_CSP } from '../src/protected/csp.ts';
import { TESTNET_RPCS } from '../src/protected/transport.ts';

const ROOT = resolve(import.meta.dirname, '..');
process.chdir(ROOT);

const DEPLOYER_FILE = join(homedir(), '.local/share/kilo/bnb-nym-private/bsc97-deployer.json');
const EXISTING_VERIFIER = '0x8961390716dcac383e7a2fe5fa7565bd5967effa';
const CHAIN_ID = 97n;
const ZERO = '0x0000000000000000000000000000000000000000';
const SCALAR = 115792089237316195423570985008687907852837564279074904382605163141518161494337n;
const HEAD_SELECTOR = '0x8f7dcfa3';

// Amounts in 18-decimal tUSD
const MINT_AMT = 1_000n * 10n ** 18n; // 1000 tUSD
const DEPOSIT_AMT = 100n * 10n ** 18n; // 100 tUSD
const SEND_AMT = 30n * 10n ** 18n; // 30 tUSD to Bob (+ 70 tUSD private change to Alice)
const EXIT_NET_AMT = 29n * 10n ** 18n; // 29 tUSD to fresh 0-tBNB recipient
const RELAYER_FEE_AMT = 1n * 10n ** 18n; // 1 tUSD paid to relayer by TacitEvmPool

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

function bytes(hex) {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  return Uint8Array.from(clean.match(/.{2}/g) ?? [], (p) => Number.parseInt(p, 16));
}
function integer(value) {
  if (value === 0n) return new Uint8Array();
  const raw = value.toString(16);
  return bytes((raw.length % 2 ? '0' : '') + raw);
}
function concat(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
function rlp(value) {
  const list = Array.isArray(value);
  const content = list ? concat(value.map((i) => rlp(i))) : value;
  if (!list && content.length === 1 && content[0] < 128) return content;
  const base = list ? 192 : 128;
  return content.length <= 55
    ? concat([Uint8Array.of(base + content.length), content])
    : concat([Uint8Array.of(base + 55 + integer(BigInt(content.length)).length), integer(BigInt(content.length)), content]);
}
function word(v) { return BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, '0'); }
function encodeStringAbi(text) {
  const raw = Buffer.from(text, 'utf8').toString('hex');
  return word(raw.length / 2) + raw.padEnd(Math.ceil(raw.length / 64) * 64, '0');
}
function encodeTwoStringsConstructor(a, b) {
  const encA = encodeStringAbi(a);
  const encB = encodeStringAbi(b);
  return word(64) + word(64 + encA.length / 2) + encA + encB;
}
function addressFromSecret(secret) {
  const pub = secp.getPublicKey(secret, false);
  return '0x' + bytesToHex(keccak_256(pub.slice(1)).slice(12));
}
function ephemeral() {
  for (;;) {
    let s = 0n;
    for (const b of randomBytes(32)) s = s * 256n + BigInt(b);
    if (s > 0n && s < SCALAR) return s;
  }
}
async function signLegacy({ chainId, to, nonce, value, gasLimit, gasPrice, data }, secret) {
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
async function proveLocal(input, wasm, zkey, vk) {
  const res = await groth16.fullProve(input, wasm, zkey, undefined, undefined, { singleThread: true });
  globalThis.curve_bn128 = await curves.getCurveFromName('bn128', { singleThread: true });
  const ok = await groth16.verify(vk, res.publicSignals, res.proof);
  globalThis.curve_bn128 = null;
  if (!ok) throw new Error('GROTH16_LOCAL_VERIFY_FAILED');
  return { wire: encodeProductionProof(res.proof), publicSignals: Object.freeze([...res.publicSignals]) };
}

// 1. Compile contracts cleanly with Foundry so bytecode matches source 1:1
execFileSync('forge', ['build', '--root', 'contracts'], { stdio: 'inherit' });
const mockBep20Artifact = JSON.parse(await readFile(resolve(ROOT, 'contracts/out/MockBep20.sol/MockBep20.json'), 'utf8'));
const poolArtifact = JSON.parse(await readFile(resolve(ROOT, 'contracts/out/TacitEvmPool.sol/TacitEvmPool.json'), 'utf8'));

const [wasmBuf, zkeyBuf, vkRaw] = await Promise.all([
  readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact.wasm')),
  readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact_final.zkey')),
  readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact_vk.json'), 'utf8'),
]);
const wasm = new Uint8Array(wasmBuf.buffer, wasmBuf.byteOffset, wasmBuf.byteLength);
const zkey = new Uint8Array(zkeyBuf.buffer, zkeyBuf.byteOffset, zkeyBuf.byteLength);
const vk = JSON.parse(vkRaw);

const deployerRecord = JSON.parse(await readFile(DEPLOYER_FILE, 'utf8'));
const deployerSecret = bytes(deployerRecord.secretHex);
const deployerAddr = deployerRecord.address.toLowerCase();
// Fresh zero-tBNB EVM recipient for gasless relayer exit proof!
const freshExitRecipient = addressFromSecret(randomBytes(32)).toLowerCase();

const rpcOrigins = new Set(TESTNET_RPCS.map((u) => new URL(u).origin));
const server = await createServer({ root: ROOT, configFile: resolve(ROOT, 'vite.config.ts'), server: { host: '127.0.0.1', port: 4181, strictPort: true, hmr: false } });
let browser;
let browserDirectRpcAttempts = 0;

try {
  await server.listen();
  browser = await launchHeadlessBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(180_000);

  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const checkReq = (rawUrl) => {
    try { if (rpcOrigins.has(new URL(rawUrl).origin)) browserDirectRpcAttempts++; } catch {}
  };
  cdp.on('Network.requestWillBeSent', (e) => checkReq(e.request.url));
  context.on('request', (req) => checkReq(req.url()));

  const resp = await page.goto('http://127.0.0.1:4181/bypass-control.html', { waitUntil: 'load' });
  if ((await resp?.headerValue('content-security-policy')) !== PROTECTED_CSP) throw new Error('CSP_MISMATCH');

  console.error('[bep20-deploy] Connecting Nym mixnet tunnel under strict HTTP CSP...');
  await page.evaluate(async () => {
    const { createNymBnbProvider } = await import('/src/sdk/nym-bnb-provider.ts');
    const provider = createNymBnbProvider({
      connectTimeoutMs: 90000,
      iprAttemptTimeoutMs: 25000,
      iprMaxAttempts: 3,
    });
    await provider.connect();
    globalThis.__bep20Nym = provider;
  });

  async function nymRpc(method, params = []) {
    const res = await page.evaluate(async ({ m, p }) => {
      try {
        return { ok: true, value: await globalThis.__bep20Nym.request({ method: m, params: p }) };
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) };
      }
    }, { m: method, p: params });
    if (!res.ok) throw new Error(`NYM_RPC_${method}: ${res.message}`);
    return res.value;
  }

  let nonce = BigInt(await nymRpc('eth_getTransactionCount', [deployerAddr, 'pending']));
  const rawGasPrice = BigInt(await nymRpc('eth_gasPrice', []));
  const gasPrice = rawGasPrice > 100_000_000n ? rawGasPrice : 1_000_000_000n;
  let totalGasCostWei = 0n;

  async function sendNymTx(label, { to = null, value = 0n, data, gasFloor = 120_000n }) {
    const est = BigInt(await nymRpc('eth_estimateGas', [{ from: deployerAddr, ...(to ? { to } : {}), value: '0x' + value.toString(16), data }]));
    const gasLimit = est * 130n / 100n + 30_000n > gasFloor ? est * 130n / 100n + 30_000n : gasFloor;
    const rawTx = await signLegacy({ chainId: CHAIN_ID, to, nonce: nonce++, value, gasLimit, gasPrice, data }, deployerSecret);
    const hash = String(await nymRpc('eth_sendRawTransaction', [rawTx]));
    console.error(`[bep20-deploy] Sent ${label} via Nym: ${hash}`);
    for (let i = 0; i < 45; i++) {
      const rcpt = await nymRpc('eth_getTransactionReceipt', [hash]);
      if (rcpt && rcpt.blockNumber) {
        if (rcpt.status !== '0x1') throw new Error(`TX_REVERTED_${label}: ${hash}`);
        const gasUsed = BigInt(rcpt.gasUsed);
        const effPrice = BigInt(rcpt.effectiveGasPrice ?? gasPrice);
        totalGasCostWei += gasUsed * effPrice;
        return {
          hash,
          url: `https://testnet.bscscan.com/tx/${hash}`,
          blockNumber: rcpt.blockNumber,
          blockHash: rcpt.blockHash,
          gasUsed: rcpt.gasUsed,
          contractAddress: rcpt.contractAddress?.toLowerCase() ?? null,
        };
      }
      await delay(2000);
    }
    throw new Error(`TX_TIMEOUT_${label}: ${hash}`);
  }

  // Verify fresh recipient has literally 0 tBNB
  const freshInitNativeBal = BigInt(await nymRpc('eth_getBalance', [freshExitRecipient, 'latest']));
  if (freshInitNativeBal !== 0n) throw new Error('FRESH_RECIPIENT_NOT_ZERO');

  // 1. Deploy MockBep20("Tacit Shielded USD", "tUSD")
  const mockBytecode = mockBep20Artifact.bytecode.object;
  const mockInitData = mockBytecode + encodeTwoStringsConstructor('Tacit Shielded USD', 'tUSD');
  const txDeployToken = await sendNymTx('deployMockBep20', { data: mockInitData, gasFloor: 900_000n });
  const tokenAddr = txDeployToken.contractAddress;

  // 2. Deploy TacitEvmPool(EXISTING_VERIFIER, tokenAddr)
  const poolBytecode = poolArtifact.bytecode.object;
  const poolInitData = poolBytecode + word(EXISTING_VERIFIER) + word(tokenAddr);
  const txDeployPool = await sendNymTx('deployBep20Pool', { data: poolInitData, gasFloor: 1_200_000n });
  const poolAddr = txDeployPool.contractAddress;
  const deployBlock = txDeployPool.blockNumber;

  // 3. Mint 1000 tUSD to deployer & approve pool
  const txMint = await sendNymTx('mintTusd', {
    to: tokenAddr,
    data: '0x40c10f19' + word(deployerAddr) + word(MINT_AMT),
  });
  const txApprove = await sendNymTx('approveTusd', {
    to: tokenAddr,
    data: '0x095ea7b3' + word(poolAddr) + word(MINT_AMT),
  });

  // Ephemeral Alice & Bob private wallets
  const aliceSeed = new Uint8Array(randomBytes(32));
  const bobSeed = new Uint8Array(randomBytes(32));
  const aliceKeys = evmPoolKeys(zk, aliceSeed);
  const aliceWallet = new ProductionPrivateWallet(aliceSeed);
  const bobWallet = new ProductionPrivateWallet(bobSeed);
  const asset = poolAsset({ chainId: CHAIN_ID, pool: poolAddr, token: tokenAddr });
  const core = new ProductionTacitCore(() => { throw new Error('NODE_PROVER'); });

  // 4. Alice BEP-20 Deposit (100 tUSD)
  const depNote = sealNote(zk, { to: aliceKeys, value: DEPOSIT_AMT, asset, e: ephemeral() });
  const depExt = { recipient: ZERO, extAmount: DEPOSIT_AMT, relayer: ZERO, fee: 0n, memo0: '0x' + bytesToHex(depNote.memo), memo1: '0x' };
  const depReq = {
    asset, leaves: [], inputs: [null, null],
    outputs: [{ v: depNote.v, npk: depNote.npk, rho: depNote.rho }, null],
    extAmount: DEPOSIT_AMT, fee: 0n, extDataHash: extDataHash({ chainId: CHAIN_ID, pool: poolAddr, ...depExt }),
  };
  const depBuilt = zk.buildWitness(depReq);
  const depProof = await proveLocal(depBuilt.input, wasm, zkey, vk);
  const depCalldata = payoutCalldata(poolAddr, {
    request: depReq, publicSignals: depBuilt.publicSignals,
    quote: { balanceWei: DEPOSIT_AMT, feeWei: 0n, changeWei: 0n }, extData: depExt, verifyEffect: () => false,
  }, depProof, CHAIN_ID);
  const txDeposit = await sendNymTx('bep20Deposit', { to: poolAddr, data: depCalldata, gasFloor: 450_000n });

  // Scan canonical history after deposit
  const histAfterDep = await core.history(
    { pool: poolAddr, fromBlock: deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
    (m, p) => nymRpc(m, p),
  );

  // 5. Alice -> Bob BEP-20 Private Send (30 tUSD to Bob + 70 tUSD private change)
  const sendBuild = aliceWallet.build(
    histAfterDep,
    { recipient: bobWallet.address(), amount: '30', amountWei: SEND_AMT },
    'payment',
    poolAddr,
    0n,
    CHAIN_ID,
    tokenAddr,
  );
  const sendBuilt = zk.buildWitness(sendBuild.request);
  const sendProof = await proveLocal(sendBuilt.input, wasm, zkey, vk);
  const sendCalldata = payoutCalldata(poolAddr, sendBuild, sendProof, CHAIN_ID);
  const txPrivateSend = await sendNymTx('bep20PrivateSend', { to: poolAddr, data: sendCalldata, gasFloor: 450_000n });

  // Scan canonical history after private send
  const histAfterSend = await core.history(
    { pool: poolAddr, fromBlock: deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
    (m, p) => nymRpc(m, p),
  );

  // 6. Bob Gasless Relayer Exit: 29 tUSD to fresh 0-tBNB address + 1 tUSD relayer fee!
  const relayerTusdBefore = BigInt(await nymRpc('eth_call', [{ to: tokenAddr, data: '0x70a08231' + word(deployerAddr) }, 'latest']));
  const exitBuild = bobWallet.build(
    histAfterSend,
    { recipient: freshExitRecipient, amount: '29', amountWei: EXIT_NET_AMT },
    'exit',
    poolAddr,
    RELAYER_FEE_AMT,
    CHAIN_ID,
    tokenAddr,
    deployerAddr, // ZK-bound relayer receiving 1 tUSD fee!
  );
  const exitBuilt = zk.buildWitness(exitBuild.request);
  const exitProof = await proveLocal(exitBuilt.input, wasm, zkey, vk);
  const exitCalldata = payoutCalldata(poolAddr, exitBuild, exitProof, CHAIN_ID);
  const txGaslessExit = await sendNymTx('bep20GaslessRelayerExit', { to: poolAddr, data: exitCalldata, gasFloor: 450_000n });

  // Verify final canonical state + exact balances via Nym!
  const finalHist = await core.history(
    { pool: poolAddr, fromBlock: deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
    (m, p) => nymRpc(m, p),
  );
  const [freshExitTusdBal, freshExitNativeBal, relayerTusdAfter, poolTusdBal] = await Promise.all([
    nymRpc('eth_call', [{ to: tokenAddr, data: '0x70a08231' + word(freshExitRecipient) }, 'latest']).then(BigInt),
    nymRpc('eth_getBalance', [freshExitRecipient, 'latest']).then(BigInt),
    nymRpc('eth_call', [{ to: tokenAddr, data: '0x70a08231' + word(deployerAddr) }, 'latest']).then(BigInt),
    nymRpc('eth_call', [{ to: tokenAddr, data: '0x70a08231' + word(poolAddr) }, 'latest']).then(BigInt),
  ]);
  const relayerFeeReceived = relayerTusdAfter - relayerTusdBefore;
  if (freshExitTusdBal !== EXIT_NET_AMT) throw new Error(`EXIT_TUSD_MISMATCH: ${freshExitTusdBal}`);
  if (freshExitNativeBal !== 0n) throw new Error(`EXIT_NATIVE_NOT_ZERO: ${freshExitNativeBal}`);
  if (relayerFeeReceived !== RELAYER_FEE_AMT) throw new Error(`RELAYER_FEE_MISMATCH: ${relayerFeeReceived}`);
  if (poolTusdBal !== 70n * 10n ** 18n) throw new Error(`POOL_TUSD_RESIDUAL_MISMATCH: ${poolTusdBal}`);

  // Fetch exact raw logs for checkpoint
  const rawLogs = await nymRpc('eth_getLogs', [{ address: poolAddr, fromBlock: deployBlock, toBlock: txGaslessExit.blockNumber }]);
  const finalRootHex = '0x' + zk.tree(finalHist.leaves).root.toString(16).padStart(64, '0');

  await page.evaluate(async () => { await globalThis.__bep20Nym.disconnect(); });
  aliceSeed.fill(0);
  bobSeed.fill(0);
  deployerSecret.fill(0);

  if (browserDirectRpcAttempts !== 0) throw new Error(`DIRECT_RPC_LEAK: ${browserDirectRpcAttempts}`);

  // 7. Sourcify verification (public source files only, never secrets)
  async function verifyOnSourcify(address, contractFile, contractName) {
    try {
      const files = {
        'metadata.json': JSON.stringify(JSON.parse(await readFile(resolve(ROOT, `contracts/out/${contractFile}/${contractName}.json`), 'utf8')).metadata),
        [`src/${contractFile}`]: await readFile(resolve(ROOT, `contracts/src/${contractFile}`), 'utf8'),
      };
      if (contractName === 'TacitEvmPool') {
        files['lib/solady/src/utils/SafeTransferLib.sol'] = await readFile(resolve(ROOT, 'contracts/lib/solady/src/utils/SafeTransferLib.sol'), 'utf8');
      }
      const res = await fetch('https://sourcify.dev/server/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, chain: '97', files }),
        signal: AbortSignal.timeout(45_000),
      });
      const json = await res.json();
      const first = Array.isArray(json.result) ? json.result[0] : json;
      return { status: first?.status ?? res.status, matchId: first?.matchId ?? null, url: `https://repo.sourcify.dev/97/${address}` };
    } catch (e) {
      return { status: 'pending', error: e instanceof Error ? e.message : String(e), url: `https://repo.sourcify.dev/97/${address}` };
    }
  }
  const sourcifyToken = await verifyOnSourcify(tokenAddr, 'MockBep20.sol', 'MockBep20');
  const sourcifyPool = await verifyOnSourcify(poolAddr, 'TacitEvmPool.sol', 'TacitEvmPool');

  const receipt = {
    schema: 'tacit-bsc97-bep20-relayer-e2e/1',
    completedAt: new Date().toISOString(),
    chainId: 97,
    route: 'browser-nym-mixnet-only',
    browserDirectRpcAttempts,
    contracts: {
      verifier: EXISTING_VERIFIER,
      bep20Contract: tokenAddr,
      tokenSymbol: 'tUSD',
      tokenName: 'Tacit Shielded USD',
      tokenUrl: `https://testnet.bscscan.com/address/${tokenAddr}`,
      pool: poolAddr,
      poolUrl: `https://testnet.bscscan.com/address/${poolAddr}`,
      deployBlock,
      throughBlock: txGaslessExit.blockNumber,
      canonicalRoot: finalRootHex,
      leavesCount: finalHist.leaves.length,
      sourcifyToken,
      sourcifyPool,
    },
    txs: {
      deployToken: txDeployToken,
      deployPool: txDeployPool,
      mint: txMint,
      approve: txApprove,
      deposit: txDeposit,
      privateSend: txPrivateSend,
      gaslessRelayerExit: txGaslessExit,
    },
    gaslessRelayerProof: {
      freshRecipient: freshExitRecipient,
      freshRecipientNativeTbnbWei: freshExitNativeBal.toString(),
      freshRecipientTusdReceivedWei: freshExitTusdBal.toString(),
      relayerAddress: deployerAddr,
      relayerFeeTusdWei: relayerFeeReceived.toString(),
      poolResidualTusdWei: poolTusdBal.toString(),
    },
    totalGasSpentWei: totalGasCostWei.toString(),
    secretHandling: 'No private keys, identities, notes, witnesses or raw signed bytes recorded.',
  };

  await writeFile(resolve(ROOT, 'reports/bsc97-bep20-relayer-e2e-2026-12-28.json'), JSON.stringify(receipt, null, 2) + '\n');
  const checkpointSrc = `// Cryptographically verified checkpoint for live BSC97 BEP-20 (tUSD) TacitEvmPool.\n`
    + `// Always re-verified live via Poseidon tree recomputation + Nym Multicall3 / head().\n`
    + `export const BSC97_BEP20_CHECKPOINT = ${JSON.stringify({
      bep20Contract: tokenAddr,
      tokenSymbol: 'tUSD',
      pool: poolAddr,
      deployBlock,
      throughBlock: txGaslessExit.blockNumber,
      exitRecipient: freshExitRecipient,
      relayerAddress: deployerAddr,
      gaslessExitTx: txGaslessExit.hash,
      root: finalRootHex,
      leavesCount: finalHist.leaves.length,
      nullifiers: [...finalHist.spent].map((n) => '0x' + BigInt(n).toString(16).padStart(64, '0')),
      logs: rawLogs,
    }, null, 2)} as const;\n`;
  await writeFile(resolve(ROOT, 'src/bsc97/bep20-checkpoint.ts'), checkpointSrc);
  console.log(JSON.stringify(receipt, null, 2));
} finally {
  if (browser) await browser.close().catch(() => {});
  await server.close().catch(() => {});
}
