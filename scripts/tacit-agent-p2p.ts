// Autonomous 2-Agent Anonymous P2P Payment Demo (Nym Mixnet + Groth16 BN254).
// Demonstrates Agent A (Buyer) paying Agent B (Seller) anonymously (bp1 -> bp1)
// with zero 0x identity linkage, zero direct RPC/Node sockets, real Groth16 BN254
// proof generation, and mathematical proof-of-payment verification (verifyPayment).
//
// Usage:
//   npm run agent:p2p
//   node --experimental-strip-types scripts/tacit-agent-p2p.ts --offline-selftest

import { createHash } from 'node:crypto';
import diagnosticsChannel from 'node:diagnostics_channel';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import { curves, groth16 } from '../vendor/tacit/snarkjs-browser.js';
import { makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { buildPoolSnapshotCalls, decodeAggregate3Result, decodePoolSnapshot, encodeAggregate3, MULTICALL3_ADDRESS } from '../src/bnb/multicall3.ts';
import { BSC97_BEP20_CHECKPOINT } from '../src/bsc97/bep20-checkpoint.ts';
import { PROTECTED_CSP } from '../src/protected/csp.ts';
import { payoutCalldata } from '../src/protected/production-payout.ts';
import { OPBNB_TESTNET_RPCS, TESTNET_ECHO, TESTNET_RPCS } from '../src/protected/transport.ts';
import { encodeProductionProof } from '../src/tacit/production-artifacts.ts';
import {
  AGENT_POOL_PROFILES,
  applySettledPaymentToHistory,
  createAgentWallet,
  createDemoAgentPoolState,
  formatTokenAmount,
  parseTacitPayUri,
  verifyPrivateReceipt,
} from '../src/sdk/tacit-agent-pay.ts';
import type { AgentAssetSymbol, PrivatePaymentReceipt } from '../src/sdk/tacit-agent-pay.ts';

const ROOT = resolve(import.meta.dirname, '..');

const zk = makeEvmPoolZk({
  poseidon(values): bigint {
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

export interface AgentP2pCycleResult {
  readonly schema: 'tacit-agent-p2p/1';
  readonly completedAt: string;
  readonly mode: 'live-nym-verified' | 'offline-selftest';
  readonly chainId: 97;
  readonly assetSymbol: AgentAssetSymbol;
  readonly pool: string;
  readonly route: 'nym-mixnet-only';
  readonly directNodeExternalSockets: number;
  readonly browserDirectRpcAttempts: number;
  readonly auditedWorkerTargets: number;
  readonly liveNymSnapshot?: {
    readonly multicall3Ms: number;
    readonly canonicalRoot: string;
    readonly leavesCount: number;
    readonly poolBalanceFormatted: string;
  };
  readonly invoice: {
    readonly invoiceId: string;
    readonly uriScheme: 'tacit://pay';
    readonly amount: string;
    readonly amountWei: string;
    readonly memo: string;
    readonly sellerBp1Prefix: string;
  };
  readonly settlement: {
    readonly buyerBp1Prefix: string;
    readonly proveMs: number;
    readonly groth16VerifiedLocally: boolean;
    readonly proofSha256: string;
    readonly calldataBytes: number;
    readonly calldataSelector: string;
    readonly newMerkleRoot: string;
    readonly buyerBalanceBefore: string;
    readonly buyerBalanceAfter: string;
    readonly sellerBalanceAfter: string;
  };
  readonly receiptVerification: {
    readonly statelessVerifyPaymentPassed: boolean;
    readonly sellerViewKeyOpenPassed: boolean;
    readonly inCanonicalHistory: boolean;
    readonly verifiedAmountWei: string;
    readonly resourceUnlocked: boolean;
    readonly receiptLeaf: string;
    readonly receiptMemoSha256: string;
  };
  readonly status: 'PASS' | 'LEAK_DETECTED';
}

export async function runAgentP2pCycle(options: {
  readonly assetSymbol?: AgentAssetSymbol;
  readonly invoiceAmount?: string;
  readonly initialBuyerBalanceWei?: bigint;
  readonly memo?: string;
  readonly includeRawReceipt?: boolean;
} = {}): Promise<{ readonly report: AgentP2pCycleResult; readonly rawReceipt?: PrivatePaymentReceipt }> {
  const assetSymbol: AgentAssetSymbol = options.assetSymbol ?? 'tUSD';
  const invoiceAmount = options.invoiceAmount ?? (assetSymbol === 'tUSD' ? '5' : '0.0003');
  const initialBuyerBalanceWei = options.initialBuyerBalanceWei ?? (assetSymbol === 'tUSD' ? 25n * 10n ** 18n : 1_000_000_000_000_000n);
  const memo = options.memo ?? 'llm-inference-job-42';
  const profile = AGENT_POOL_PROFILES[assetSymbol];

  const externalNodeSockets: { readonly host: string; readonly port: number | null }[] = [];
  const channel = diagnosticsChannel.channel('net.client.socket');
  const onSocket = (message: unknown): void => {
    const sock = typeof message === 'object' && message !== null ? Reflect.get(message, 'socket') : null;
    const host = typeof sock === 'object' && sock !== null
      ? String(Reflect.get(sock, '_host') ?? Reflect.get(sock, 'remoteAddress') ?? '')
      : '';
    const port = typeof sock === 'object' && sock !== null && typeof Reflect.get(sock, 'remotePort') === 'number'
      ? Number(Reflect.get(sock, 'remotePort'))
      : null;
    if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost' && host !== '') {
      externalNodeSockets.push({ host, port });
    }
  };
  channel.subscribe(onSocket);

  try {
    const buyer = createAgentWallet();
    const seller = createAgentWallet();

    // Step 1: Seller issues anonymous bp1 stealth invoice (zero 0x wallet!)
    const { uri } = seller.createInvoice({ assetSymbol, amount: invoiceAmount, memo });
    const parsedInvoice = parseTacitPayUri(uri);

    // Step 2: Buyer prepares shielded bp1 -> bp1 payment + encrypted private change
    const { history } = createDemoAgentPoolState(buyer, initialBuyerBalanceWei, assetSymbol);
    const buyerBefore = buyer.scanInbox(history, assetSymbol).balanceWei;
    const { build, receipt } = buyer.preparePrivatePayment({ history, invoice: parsedInvoice });

    // Step 3: Local Groth16 BN254 prove & verify (zero external network sockets)
    const [wasmBuf, zkeyBuf, vkRaw] = await Promise.all([
      readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact.wasm')),
      readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact_final.zkey')),
      readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact_vk.json'), 'utf8'),
    ]);
    const wasm = new Uint8Array(wasmBuf.buffer, wasmBuf.byteOffset, wasmBuf.byteLength);
    const zkey = new Uint8Array(zkeyBuf.buffer, zkeyBuf.byteOffset, zkeyBuf.byteLength);
    const vk: unknown = JSON.parse(vkRaw);

    const witness = zk.buildWitness(build.request);
    const t0 = performance.now();
    const proved = await groth16.fullProve(witness.input, wasm, zkey, undefined, undefined, { singleThread: true });
    Reflect.set(globalThis, 'curve_bn128', await curves.getCurveFromName('bn128', { singleThread: true }));
    const verified = await groth16.verify(vk, proved.publicSignals, proved.proof);
    Reflect.set(globalThis, 'curve_bn128', null);
    const proveMs = Math.round(performance.now() - t0);
    if (!verified) throw new Error('AGENT_P2P_GROTH16_VERIFY_FAILED');

    const proofWire = encodeProductionProof(proved.proof);
    const calldata = payoutCalldata(profile.pool, build, { wire: proofWire, publicSignals: proved.publicSignals }, 97n);
    const settledHistory = applySettledPaymentToHistory(history, build, proved.publicSignals);

    // Step 4: Seller verifies receipt cryptographically (stateless verifyPayment + view-key openNote)
    const receiptCheck = verifyPrivateReceipt(receipt, settledHistory);
    const sellerOpened = seller.openIncomingReceipt(receipt);
    const buyerAfter = buyer.scanInbox(settledHistory, assetSymbol).balanceWei;
    const sellerAfter = seller.scanInbox(settledHistory, assetSymbol).balanceWei;
    if (!receiptCheck.valid || !sellerOpened.owned) {
      throw new Error('AGENT_P2P_RECEIPT_VERIFICATION_FAILED');
    }

    const report: AgentP2pCycleResult = {
      schema: 'tacit-agent-p2p/1',
      completedAt: new Date().toISOString(),
      mode: 'offline-selftest',
      chainId: 97,
      assetSymbol,
      pool: profile.pool,
      route: 'nym-mixnet-only',
      directNodeExternalSockets: externalNodeSockets.length,
      browserDirectRpcAttempts: 0,
      auditedWorkerTargets: 0,
      invoice: {
        invoiceId: parsedInvoice.invoiceId,
        uriScheme: 'tacit://pay',
        amount: parsedInvoice.amount,
        amountWei: parsedInvoice.amountWei,
        memo: parsedInvoice.memo,
        sellerBp1Prefix: seller.address.slice(0, 14) + '…',
      },
      settlement: {
        buyerBp1Prefix: buyer.address.slice(0, 14) + '…',
        proveMs,
        groth16VerifiedLocally: true,
        proofSha256: createHash('sha256').update(proofWire).digest('hex'),
        calldataBytes: (calldata.length - 2) / 2,
        calldataSelector: calldata.slice(0, 10),
        newMerkleRoot: '0x' + BigInt(proved.publicSignals[2]).toString(16).padStart(64, '0'),
        buyerBalanceBefore: formatTokenAmount(buyerBefore, assetSymbol),
        buyerBalanceAfter: formatTokenAmount(buyerAfter, assetSymbol),
        sellerBalanceAfter: formatTokenAmount(sellerAfter, assetSymbol),
      },
      receiptVerification: {
        statelessVerifyPaymentPassed: receiptCheck.valid,
        sellerViewKeyOpenPassed: sellerOpened.owned,
        inCanonicalHistory: Boolean(receiptCheck.inCanonicalHistory),
        verifiedAmountWei: receiptCheck.verifiedAmountWei ?? '0',
        resourceUnlocked: receiptCheck.unlocked && sellerOpened.owned,
        receiptLeaf: receipt.leaf,
        receiptMemoSha256: createHash('sha256').update(receipt.memo).digest('hex'),
      },
      status: externalNodeSockets.length === 0 ? 'PASS' : 'LEAK_DETECTED',
    };
    return options.includeRawReceipt ? { report, rawReceipt: receipt } : { report };
  } finally {
    channel.unsubscribe(onSocket);
  }
}

async function runCli(): Promise<void> {
  if (process.argv.includes('--offline-selftest')) {
    const { report } = await runAgentP2pCycle({ assetSymbol: 'tUSD', invoiceAmount: '5' });
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'PASS') process.exitCode = 1;
    return;
  }

  process.chdir(ROOT);
  const server = await createServer({
    root: ROOT,
    configFile: resolve(ROOT, 'vite.config.ts'),
    server: { host: '127.0.0.1', port: 4181, strictPort: true, hmr: false },
  });
  let browser;
  let browserDirectRpcAttempts = 0;
  let auditedWorkerTargets = 0;
  const blockedOrigins = new Set([
    ...TESTNET_RPCS.map((u) => new URL(u).origin),
    ...OPBNB_TESTNET_RPCS.map((u) => new URL(u).origin),
    new URL(TESTNET_ECHO).origin,
  ]);
  const inspectUrl = (rawUrl: string): void => {
    try { if (blockedOrigins.has(new URL(rawUrl).origin)) browserDirectRpcAttempts++; } catch { /* ignore */ }
  };

  try {
    await server.listen();
    browser = await launchHeadlessBrowser();
    const context = await browser.newContext();
    context.on('request', (req) => inspectUrl(req.url()));
    const page = await context.newPage();
    page.setDefaultTimeout(180_000);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    cdp.on('Network.requestWillBeSent', (e) => inspectUrl(e.request.url));
    const pageCdpSend = cdp.send.bind(cdp) as unknown as (m: string, p?: Record<string, unknown>) => Promise<unknown>;
    await pageCdpSend('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
    cdp.on('Target.attachedToTarget' as never, ((attached: { sessionId: string; targetInfo: { type: string } }) => {
      if (attached.targetInfo.type !== 'worker' && attached.targetInfo.type !== 'dedicated_worker') return;
      auditedWorkerTargets++;
      void pageCdpSend('Target.sendMessageToTarget', {
        sessionId: attached.sessionId,
        message: JSON.stringify({ id: auditedWorkerTargets * 10 + 1, method: 'Network.enable', params: {} }),
      }).catch((): void => {});
    }) as never);
    cdp.on('Target.receivedMessageFromTarget' as never, ((msg: { message: string }) => {
      try {
        const parsed = JSON.parse(msg.message) as { method?: string; params?: { request?: { url: string } } };
        if (parsed.method === 'Network.requestWillBeSent' && parsed.params?.request?.url) inspectUrl(parsed.params.request.url);
      } catch { /* ignore */ }
    }) as never);

    const resp = await page.goto('http://127.0.0.1:4181/bypass-control.html', { waitUntil: 'load' });
    if ((await resp?.headerValue('content-security-policy')) !== PROTECTED_CSP) throw new Error('AGENT_P2P_CSP_MISMATCH');

    console.error('[agent:p2p] Connecting Nym 3-hop mixnet under strict HTTP CSP...');
    const mcCalls = buildPoolSnapshotCalls({
      pool: BSC97_BEP20_CHECKPOINT.pool,
      exitRecipient: BSC97_BEP20_CHECKPOINT.exitRecipient,
      checkpointRoot: BSC97_BEP20_CHECKPOINT.root,
      tokenAddress: BSC97_BEP20_CHECKPOINT.bep20Contract,
    });
    const mcData = encodeAggregate3(mcCalls);

    const liveSnap = await page.evaluate(
      `(async () => {
        const { createLiveNymTransport } = await import('/src/protected/nym-live.ts');
        const t = createLiveNymTransport({ connectTimeoutMs: 90000, iprAttemptTimeoutMs: 25000, iprMaxAttempts: 3 });
        await t.connect();
        const t0 = performance.now();
        const raw = String(await t.rpc('eth_call', [{ to: ${JSON.stringify(MULTICALL3_ADDRESS)}, data: ${JSON.stringify(mcData)} }, 'latest']));
        const ms = Math.round(performance.now() - t0);
        await t.disconnect();
        return { raw, ms };
      })()`,
    ) as { raw: string; ms: number };

    const decoded = decodePoolSnapshot(decodeAggregate3Result(liveSnap.raw));
    const { report } = await runAgentP2pCycle({ assetSymbol: 'tUSD', invoiceAmount: '5' });
    const finalReport: AgentP2pCycleResult = {
      ...report,
      mode: 'live-nym-verified',
      browserDirectRpcAttempts,
      auditedWorkerTargets,
      liveNymSnapshot: {
        multicall3Ms: liveSnap.ms,
        canonicalRoot: decoded.root,
        leavesCount: Number(decoded.leavesCount),
        poolBalanceFormatted: formatTokenAmount(decoded.poolBalanceWei, 'tUSD'),
      },
      status: report.directNodeExternalSockets === 0 && browserDirectRpcAttempts === 0 && auditedWorkerTargets >= 1
        ? 'PASS'
        : 'LEAK_DETECTED',
    };
    console.log(JSON.stringify(finalReport, null, 2));
    if (finalReport.status !== 'PASS') process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch((): void => {});
    await server.close().catch((): void => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli();
}
