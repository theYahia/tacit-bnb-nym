// Live BSC Testnet (chain 97) Anonymous Agent-to-Agent (A2A) Private P2P Payment
// over the Nym 3-hop mixnet using our Sourcify-verified BEP-20 tUSD TacitEvmPool.
//
// Proves end-to-end on-chain:
//   1. Agent B (Seller) creates an ephemeral bp1 stealth identity (zero 0x wallet)
//      and issues a tacit-pay/1 stealth invoice (5 tUSD for "agent-p2p-inference-job-01").
//   2. Agent A (Buyer) deposits 25 tUSD into TacitEvmPool (tUSD) strictly via Nym.
//   3. Agent A executes a Groth16 BN254 bp1 -> bp1 private P2P transfer (5 tUSD to
//      Agent B + 20 tUSD private change, extAmount = 0) strictly via Nym, and emits
//      a cryptographic tacit-receipt/1 payment proof.
//   4. Agent B verifies the receipt against the live confirmed on-chain Transact
//      event via BOTH stateless verifyPayment() and own-key openNote() inbox scan.
//   5. Updates src/bsc97/bep20-checkpoint.ts and writes a redacted proof report
//      to reports/bsc97-agent-p2p-live-2026-12-28.json (0 secrets, 0 direct RPC).
//
// Usage:
//   npm run bsc97:agent-p2p

import { createHash, randomBytes } from 'node:crypto';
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
import { BSC97_BEP20_CHECKPOINT } from '../src/bsc97/bep20-checkpoint.ts';
import { PAYOUT_TRANSACT_TOPIC, payoutCalldata } from '../src/protected/production-payout.ts';
import { PROTECTED_CSP } from '../src/protected/csp.ts';
import { OPBNB_TESTNET_RPCS, TESTNET_ECHO, TESTNET_RPCS } from '../src/protected/transport.ts';
import {
  createAgentWallet,
  parseTacitPayUri,
  verifyPrivateReceipt,
} from '../src/sdk/tacit-agent-pay.ts';

const ROOT = resolve(import.meta.dirname, '..');
process.chdir(ROOT);

const DEPLOYER_FILE = join(homedir(), '.local/share/kilo/bnb-nym-private/bsc97-deployer.json');
const CHAIN_ID = 97n;
const ZERO = '0x0000000000000000000000000000000000000000';
const SCALAR = 115792089237316195423570985008687907852837564279074904382605163141518161494337n;
const HEAD_SELECTOR = '0x8f7dcfa3';

const POOL_ADDR = BSC97_BEP20_CHECKPOINT.pool;
const ASSET_ADDR = BSC97_BEP20_CHECKPOINT.bep20Contract;
const DEPOSIT_AMT = 25n * 10n ** 18n; // 25 tUSD
const PAY_AMT_STR = '5';
const PAY_AMT_WEI = 5n * 10n ** 18n; // 5 tUSD to Agent B (+ 20 tUSD private change)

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

const blockedOrigins = new Set([
  ...TESTNET_RPCS.map((u) => new URL(u).origin),
  ...OPBNB_TESTNET_RPCS.map((u) => new URL(u).origin),
  new URL(TESTNET_ECHO).origin,
]);
const server = await createServer({
  root: ROOT,
  configFile: resolve(ROOT, 'vite.config.ts'),
  server: { host: '127.0.0.1', port: 4182, strictPort: true, hmr: false },
});
let browser;
let browserDirectRpcAttempts = 0;
let auditedWorkerTargets = 0;

try {
  await server.listen();
  browser = await launchHeadlessBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(180_000);

  const checkReq = (rawUrl) => {
    try { if (blockedOrigins.has(new URL(rawUrl).origin)) browserDirectRpcAttempts++; } catch {}
  };
  context.on('request', (req) => checkReq(req.url()));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', (e) => checkReq(e.request.url));
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
  cdp.on('Target.attachedToTarget', (attached) => {
    if (attached.targetInfo.type !== 'worker' && attached.targetInfo.type !== 'dedicated_worker') return;
    auditedWorkerTargets++;
    void cdp.send('Target.sendMessageToTarget', {
      sessionId: attached.sessionId,
      message: JSON.stringify({ id: auditedWorkerTargets * 10 + 1, method: 'Network.enable', params: {} }),
    }).catch(() => {});
  });
  cdp.on('Target.receivedMessageFromTarget', (msg) => {
    try {
      const parsed = JSON.parse(msg.message);
      if (parsed.method === 'Network.requestWillBeSent' && parsed.params?.request?.url) checkReq(parsed.params.request.url);
    } catch {}
  });

  const resp = await page.goto('http://127.0.0.1:4182/bypass-control.html', { waitUntil: 'load' });
  if ((await resp?.headerValue('content-security-policy')) !== PROTECTED_CSP) throw new Error('CSP_MISMATCH');

  console.error('[agent-p2p-live] Connecting Nym 3-hop mixnet under strict HTTP CSP...');
  await page.evaluate(async () => {
    const { createNymBnbProvider } = await import('/src/sdk/nym-bnb-provider.ts');
    const provider = createNymBnbProvider({
      connectTimeoutMs: 90000,
      iprAttemptTimeoutMs: 25000,
      iprMaxAttempts: 3,
    });
    await provider.connect();
    globalThis.__agentLiveNym = provider;
  });

  async function nymRpc(method, params = []) {
    const res = await page.evaluate(async ({ m, p }) => {
      try {
        return { ok: true, value: await globalThis.__agentLiveNym.request({ method: m, params: p }) };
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

  async function sendNymTx(label, { to, value = 0n, data, gasFloor = 120_000n }) {
    const est = BigInt(await nymRpc('eth_estimateGas', [{ from: deployerAddr, to, value: '0x' + value.toString(16), data }]));
    const gasLimit = est * 130n / 100n + 30_000n > gasFloor ? est * 130n / 100n + 30_000n : gasFloor;
    const rawTx = await signLegacy({ chainId: CHAIN_ID, to, nonce: nonce++, value, gasLimit, gasPrice, data }, deployerSecret);
    const hash = String(await nymRpc('eth_sendRawTransaction', [rawTx]));
    console.error(`[agent-p2p-live] Sent ${label} via Nym: ${hash}`);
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
        };
      }
      await delay(2000);
    }
    throw new Error(`TX_TIMEOUT_${label}: ${hash}`);
  }

  // Ensure deployer holds >= 25 tUSD and allowance >= 25 tUSD
  const [balHex, allowHex] = await Promise.all([
    nymRpc('eth_call', [{ to: ASSET_ADDR, data: '0x70a08231' + word(deployerAddr) }, 'latest']),
    nymRpc('eth_call', [{ to: ASSET_ADDR, data: '0xdd62ed3e' + word(deployerAddr) + word(POOL_ADDR) }, 'latest']),
  ]);
  if (BigInt(balHex) < DEPOSIT_AMT) {
    await sendNymTx('mintTusd', { to: ASSET_ADDR, data: '0x40c10f19' + word(deployerAddr) + word(DEPOSIT_AMT * 4n) });
  }
  if (BigInt(allowHex) < DEPOSIT_AMT) {
    await sendNymTx('approveTusd', { to: ASSET_ADDR, data: '0x095ea7b3' + word(POOL_ADDR) + word(DEPOSIT_AMT * 4n) });
  }

  const core = new ProductionTacitCore(() => { throw new Error('NODE_PROVER'); });
  const initialHist = await core.history(
    { pool: POOL_ADDR, fromBlock: BSC97_BEP20_CHECKPOINT.deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
    (m, p) => nymRpc(m, p),
    undefined,
    { checkpoint: BSC97_BEP20_CHECKPOINT },
  );

  // Ephemeral Agent A (Buyer) & Agent B (Seller) — zero 0x addresses!
  const buyerSeed = new Uint8Array(randomBytes(32));
  const sellerSeed = new Uint8Array(randomBytes(32));
  const buyerAgent = createAgentWallet(buyerSeed);
  const sellerAgent = createAgentWallet(sellerSeed);
  const buyerKeys = evmPoolKeys(zk, buyerSeed);
  const asset = poolAsset({ chainId: CHAIN_ID, pool: POOL_ADDR, token: ASSET_ADDR });

  // 1. Agent B issues anonymous stealth invoice (5 tUSD)
  const { uri } = sellerAgent.createInvoice({ assetSymbol: 'tUSD', amount: PAY_AMT_STR, memo: 'agent-p2p-inference-job-01' });
  const invoice = parseTacitPayUri(uri);

  // 2. Agent A shields 25 tUSD into TacitEvmPool (tUSD) via Nym
  const depNote = sealNote(zk, { to: buyerKeys, value: DEPOSIT_AMT, asset, e: ephemeral() });
  const depExt = { recipient: ZERO, extAmount: DEPOSIT_AMT, relayer: ZERO, fee: 0n, memo0: '0x' + bytesToHex(depNote.memo), memo1: '0x' };
  const depReq = {
    asset,
    leaves: [...initialHist.leaves],
    inputs: [null, null],
    outputs: [{ v: depNote.v, npk: depNote.npk, rho: depNote.rho }, null],
    extAmount: DEPOSIT_AMT,
    fee: 0n,
    extDataHash: extDataHash({ chainId: CHAIN_ID, pool: POOL_ADDR, ...depExt }),
  };
  const depBuilt = zk.buildWitness(depReq);
  const depProof = await proveLocal(depBuilt.input, wasm, zkey, vk);
  const depCalldata = payoutCalldata(POOL_ADDR, {
    request: depReq,
    publicSignals: depBuilt.publicSignals,
    quote: { balanceWei: DEPOSIT_AMT, feeWei: 0n, changeWei: 0n },
    extData: depExt,
    verifyEffect: () => false,
  }, depProof, CHAIN_ID);
  const txAgentDeposit = await sendNymTx('agentBuyerDeposit25tUSD', { to: POOL_ADDR, data: depCalldata, gasFloor: 450_000n });

  // Build updated checkpoint right after deposit so history scan only fetches delta blocks
  const depLogs = await nymRpc('eth_getLogs', [{ address: POOL_ADDR, fromBlock: txAgentDeposit.blockNumber, toBlock: txAgentDeposit.blockNumber }]);
  const histAfterDep = await core.history(
    { pool: POOL_ADDR, fromBlock: BSC97_BEP20_CHECKPOINT.deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
    (m, p) => nymRpc(m, p),
    undefined,
    {
      checkpoint: {
        ...BSC97_BEP20_CHECKPOINT,
        throughBlock: txAgentDeposit.blockNumber,
        root: '0x' + BigInt(depProof.publicSignals[2]).toString(16).padStart(64, '0'),
        leavesCount: initialHist.leaves.length + 2,
        logs: [...BSC97_BEP20_CHECKPOINT.logs, ...depLogs],
      },
    },
  );

  // 3. Agent A -> Agent B anonymous bp1 -> bp1 private P2P payment (5 tUSD + 20 tUSD private change)
  const { build: p2pBuild, receipt: rawReceipt } = buyerAgent.preparePrivatePayment({
    history: histAfterDep,
    invoice,
  });
  const p2pBuilt = zk.buildWitness(p2pBuild.request);
  const tProve = performance.now();
  const p2pProof = await proveLocal(p2pBuilt.input, wasm, zkey, vk);
  const proveMs = Math.round(performance.now() - tProve);
  const p2pCalldata = payoutCalldata(POOL_ADDR, p2pBuild, p2pProof, CHAIN_ID);
  const txAgentP2p = await sendNymTx('agentAtoAgentBPrivateP2P5tUSD', { to: POOL_ADDR, data: p2pCalldata, gasFloor: 450_000n });

  const p2pLogs = await nymRpc('eth_getLogs', [{ address: POOL_ADDR, fromBlock: txAgentP2p.blockNumber, toBlock: txAgentP2p.blockNumber }]);
  const mergedLogs = [...BSC97_BEP20_CHECKPOINT.logs, ...depLogs, ...p2pLogs];
  const finalRootHex = '0x' + BigInt(p2pProof.publicSignals[2]).toString(16).padStart(64, '0');
  const finalHist = await core.history(
    { pool: POOL_ADDR, fromBlock: BSC97_BEP20_CHECKPOINT.deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
    (m, p) => nymRpc(m, p),
    undefined,
    {
      checkpoint: {
        ...BSC97_BEP20_CHECKPOINT,
        throughBlock: txAgentP2p.blockNumber,
        root: finalRootHex,
        leavesCount: histAfterDep.leaves.length + 2,
        logs: mergedLogs,
      },
    },
  );

  // 4. Agent B verifies receipt against live confirmed BSC97 state via BOTH verifyPayment() & openNote()!
  const confirmedReceipt = { ...rawReceipt, txHash: txAgentP2p.hash };
  const receiptVerification = verifyPrivateReceipt(confirmedReceipt, finalHist);
  const sellerOpened = sellerAgent.openIncomingReceipt(confirmedReceipt);
  const sellerInbox = sellerAgent.scanInbox(finalHist, 'tUSD');
  const buyerInbox = buyerAgent.scanInbox(finalHist, 'tUSD');
  const poolTusdBal = BigInt(await nymRpc('eth_call', [{ to: ASSET_ADDR, data: '0x70a08231' + word(POOL_ADDR) }, 'latest']));

  if (!receiptVerification.valid || !receiptVerification.inCanonicalHistory) {
    throw new Error(`RECEIPT_VERIFY_FAILED: ${receiptVerification.reason}`);
  }
  if (!sellerOpened.owned || sellerInbox.balanceWei !== PAY_AMT_WEI) {
    throw new Error(`SELLER_INBOX_MISMATCH: ${sellerInbox.balanceWei}`);
  }
  if (buyerInbox.balanceWei !== DEPOSIT_AMT - PAY_AMT_WEI) {
    throw new Error(`BUYER_CHANGE_MISMATCH: ${buyerInbox.balanceWei}`);
  }

  await page.evaluate(async () => { await globalThis.__agentLiveNym.disconnect(); });
  buyerSeed.fill(0);
  sellerSeed.fill(0);
  deployerSecret.fill(0);

  if (browserDirectRpcAttempts !== 0) throw new Error(`DIRECT_RPC_LEAK: ${browserDirectRpcAttempts}`);
  if (auditedWorkerTargets < 1) throw new Error(`WORKER_AUDIT_MISSING: ${auditedWorkerTargets}`);

  const liveReport = {
    schema: 'tacit-bsc97-agent-p2p-live/1',
    completedAt: new Date().toISOString(),
    chainId: 97,
    route: 'browser-nym-mixnet-only',
    browserDirectRpcAttempts,
    auditedWorkerTargets,
    pool: POOL_ADDR,
    bep20Contract: ASSET_ADDR,
    assetSymbol: 'tUSD',
    canonicalRoot: finalRootHex,
    leavesCount: finalHist.leaves.length,
    poolBalanceWei: poolTusdBal.toString(),
    invoice: {
      invoiceId: invoice.invoiceId,
      uriScheme: 'tacit://pay',
      amount: invoice.amount,
      amountWei: invoice.amountWei,
      memo: invoice.memo,
      sellerBp1Prefix: sellerAgent.address.slice(0, 14) + '…',
      buyerBp1Prefix: buyerAgent.address.slice(0, 14) + '…',
      publicAgentEvmAddressExposed: false,
    },
    txs: {
      agentBuyerDeposit: txAgentDeposit,
      agentPrivateP2pPayment: txAgentP2p,
    },
    cryptographicProof: {
      proveMs,
      statelessVerifyPaymentPassed: receiptVerification.valid,
      inCanonicalOnChainHistory: receiptVerification.inCanonicalHistory,
      sellerViewKeyOpenPassed: sellerOpened.owned,
      verifiedAmountWei: receiptVerification.verifiedAmountWei,
      sellerInboxBalanceWei: sellerInbox.balanceWei.toString(),
      buyerPrivateChangeWei: buyerInbox.balanceWei.toString(),
      leafIndex: confirmedReceipt.leafIndex,
      leafCommitment: confirmedReceipt.leaf,
      memoSha256: createHash('sha256').update(confirmedReceipt.memo).digest('hex'),
    },
    totalGasSpentWei: totalGasCostWei.toString(),
    secretHandling: 'No private keys, identities, ephemeral scalars, witnesses or raw IPs recorded.',
    status: 'PASS',
  };

  await writeFile(resolve(ROOT, 'reports/bsc97-agent-p2p-live-2026-12-28.json'), JSON.stringify(liveReport, null, 2) + '\n');

  const updatedCheckpoint = {
    bep20Contract: ASSET_ADDR,
    tokenSymbol: 'tUSD',
    pool: POOL_ADDR,
    deployBlock: BSC97_BEP20_CHECKPOINT.deployBlock,
    throughBlock: txAgentP2p.blockNumber,
    exitRecipient: BSC97_BEP20_CHECKPOINT.exitRecipient,
    relayerAddress: BSC97_BEP20_CHECKPOINT.relayerAddress,
    gaslessExitTx: BSC97_BEP20_CHECKPOINT.gaslessExitTx,
    agentP2pTx: txAgentP2p.hash,
    root: finalRootHex,
    leavesCount: finalHist.leaves.length,
    nullifiers: [...finalHist.spent].map((n) => '0x' + BigInt(n).toString(16).padStart(64, '0')),
    logs: mergedLogs,
  };
  const checkpointSrc = `// Cryptographically verified checkpoint for live BSC97 BEP-20 (tUSD) TacitEvmPool.\n`
    + `// Always re-verified live via Poseidon tree recomputation + Nym Multicall3 / head().\n`
    + `export const BSC97_BEP20_CHECKPOINT = ${JSON.stringify(updatedCheckpoint, null, 2)} as const;\n`;
  await writeFile(resolve(ROOT, 'src/bsc97/bep20-checkpoint.ts'), checkpointSrc);

  console.log(JSON.stringify(liveReport, null, 2));
} finally {
  if (browser) await browser.close().catch(() => {});
  await server.close().catch(() => {});
}
