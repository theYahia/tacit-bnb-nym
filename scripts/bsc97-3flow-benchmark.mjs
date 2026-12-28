// Live Direct vs Nym 3-flow latency & routing benchmark against the deployed
// BSC Testnet (chain 97) TacitEvmPool. Runs inside Chromium:
//   - Direct baseline runs on '/' (explicit direct diagnostic page).
//   - Nym route runs on '/bypass-control.html' under strict HTTP PROTECTED_CSP
//     (zero direct requests to TESTNET_RPC or TESTNET_ECHO permitted).
//
// Flows (matching src/tacit/read-only-campaign.ts):
//   1. POOL_HISTORY              : eth_chainId + eth_getBlockByNumber + eth_call(head) + eth_getLogs
//   2. POOL_RECOVERY_READ_ONLY   : eth_chainId + eth_call(head) + eth_getLogs (read-only rescan)
//   3. POOL_RECEIPT_CONFIRMATION : eth_getTransactionReceipt + eth_getTransactionByHash + eth_getBlockByNumber
//
// Pair 0 is cold (excluded from warm median/p95). Pairs 1..N alternate order
// (odd: direct->nym, even: nym->direct). Raw IPs are NEVER printed or saved.
//
// Usage:
//   node --experimental-strip-types scripts/bsc97-3flow-benchmark.mjs [--pairs 10]

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import { createServer } from 'vite';
import { PROTECTED_CSP } from '../src/protected/csp.ts';
import { OPBNB_TESTNET_RPC, TESTNET_ECHO, TESTNET_RPC, TESTNET_RPC_ALTERNATE } from '../src/protected/transport.ts';
import { buildPoolSnapshotCalls, encodeAggregate3, MULTICALL3_ADDRESS } from '../src/bnb/multicall3.ts';

const root = resolve(import.meta.dirname, '..');
process.chdir(root);
const BEP20_E2E_FILE = resolve(root, 'reports', 'bsc97-bep20-relayer-e2e-2026-12-28.json');
const outIdx = process.argv.indexOf('--out');
const OUT_FILE = outIdx !== -1
  ? resolve(root, process.argv[outIdx + 1])
  : resolve(root, 'reports', 'bsc97-4flow-benchmark-2026-12-28.json');

const pairsIdx = process.argv.indexOf('--pairs');
const WARM_PAIRS = pairsIdx !== -1 ? Number(process.argv[pairsIdx + 1]) : 10;
if (!Number.isSafeInteger(WARM_PAIRS) || WARM_PAIRS < 3 || WARM_PAIRS > 15) {
  throw new Error('INVALID_PAIRS: expected 3..15');
}

const e2e = JSON.parse(await readFile(BEP20_E2E_FILE, 'utf8'));
const pool = e2e.contracts.pool;
const assetAddr = e2e.contracts.bep20Contract;
const fromBlock = e2e.contracts.deployBlock;
const toBlock = e2e.contracts.throughBlock;
const headSelector = '0x8f7dcfa3';
const txHash = e2e.txs.gaslessRelayerExit.hash;
const exitRecipient = e2e.gaslessRelayerProof.freshRecipient;
const multicall3Calldata = encodeAggregate3(buildPoolSnapshotCalls({
  pool,
  exitRecipient,
  checkpointRoot: e2e.contracts.canonicalRoot,
  tokenAddress: assetAddr,
}));

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

function summarize(samples, flowId, route) {
  const warm = samples.filter((s) => s.phase === 'warm' && s.flowId === flowId && s.route === route);
  const ok = warm.filter((s) => s.status === 'succeeded').map((s) => s.elapsedMs).sort((a, b) => a - b);
  return {
    flowId,
    route,
    scope: 'successful_warm_only',
    attempted: warm.length,
    succeeded: ok.length,
    failed: warm.length - ok.length,
    minMs: ok.length ? Math.round(ok[0] * 10) / 10 : null,
    medianMs: quantile(ok, 0.5),
    p95Ms: quantile(ok, 0.95),
    maxMs: ok.length ? Math.round(ok[ok.length - 1] * 10) / 10 : null,
  };
}

const server = await createServer({ root, configFile: resolve(root, 'vite.config.ts'), server: { host: '127.0.0.1', port: 4177, strictPort: true, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await launchHeadlessBrowser();

  // Direct context (explicit clearnet diagnostic baseline)
  const directCtx = await browser.newContext();
  const directPage = await directCtx.newPage();
  directPage.setDefaultTimeout(120000);
  await directPage.goto('http://127.0.0.1:4177/preflight.html', { waitUntil: 'load' });

  // Nym CSP-protected context
  const nymCtx = await browser.newContext();
  let nymDirectRpcAttempts = 0;
  let nymDirectEchoAttempts = 0;
  const blockedRpcOrigins = new Set([
    new URL(TESTNET_RPC).origin,
    new URL(TESTNET_RPC_ALTERNATE).origin,
    new URL(OPBNB_TESTNET_RPC).origin,
  ]);
  nymCtx.on('request', (req) => {
    try {
      const origin = new URL(req.url()).origin;
      if (blockedRpcOrigins.has(origin)) nymDirectRpcAttempts++;
      if (origin === new URL(TESTNET_ECHO).origin) nymDirectEchoAttempts++;
    } catch {}
  });
  const nymPage = await nymCtx.newPage();
  nymPage.setDefaultTimeout(180000);
  const resp = await nymPage.goto('http://127.0.0.1:4177/bypass-control.html', { waitUntil: 'load' });
  const cspHeaderOk = (await resp?.headerValue('content-security-policy')) === PROTECTED_CSP;
  if (!cspHeaderOk) throw new Error('CSP_HEADER_MISMATCH');

  console.error('[bench] Connecting Nym mixnet tunnel under PROTECTED_CSP...');
  const connectStart = Date.now();
  await nymPage.evaluate(async () => {
    const { createLiveNymTransport } = await import('/src/protected/nym-live.ts');
    const t = createLiveNymTransport({ preserveTunnelOnHttpStatus: true, connectTimeoutMs: 90000, iprAttemptTimeoutMs: 20000, iprMaxAttempts: 3 });
    await t.connect();
    globalThis.__nymBench = t;
  });
  const tunnelSetupMs = Date.now() - connectStart;
  console.error(`[bench] Nym tunnel ready in ${tunnelSetupMs}ms. Running 3-pair echo comparison...`);

  // 3-pair same-service echo comparison (raw IPs stay in memory only, never saved or printed)
  const echoPairs = [];
  for (let i = 0; i < 3; i++) {
    const d = await directPage.evaluate(async (url) => {
      const t0 = performance.now();
      const res = await fetch(`${url}/?format=json&nonce=${crypto.randomUUID()}`, { cache: 'no-store' });
      const json = await res.json();
      return { ip: String(json.ip), elapsedMs: performance.now() - t0 };
    }, TESTNET_ECHO);
    const n = await nymPage.evaluate(async () => {
      const t0 = performance.now();
      const ip = await globalThis.__nymBench.echo();
      return { ip: String(ip), elapsedMs: performance.now() - t0 };
    });
    echoPairs.push({
      pair: i + 1,
      directMs: Math.round(d.elapsedMs * 10) / 10,
      nymMs: Math.round(n.elapsedMs * 10) / 10,
      ipDiffers: d.ip !== n.ip,
    });
  }

  async function runFlowOnPage(page, route, flowId) {
    return await page.evaluate(async ({ route, flowId, rpcUrl, pool, fromBlock, toBlock, headSelector, txHash, multicall3Addr, multicall3Data }) => {
      let id = 0;
      async function callRpc(method, params) {
        if (route === 'nym') return await globalThis.__nymBench.rpc(method, params);
        const res = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
          cache: 'no-store',
          signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) throw new Error(`HTTP_${res.status}`);
        const json = await res.json();
        if (json.error) throw new Error(json.error.message || 'RPC_ERR');
        return json.result;
      }
      const t0 = performance.now();
      try {
        if (flowId === 'POOL_HISTORY') {
          const cid = await callRpc('eth_chainId', []);
          if (cid !== '0x61') throw new Error('CHAIN');
          const blk = await callRpc('eth_getBlockByNumber', [toBlock, false]);
          if (!blk?.hash) throw new Error('BLOCK');
          const head = await callRpc('eth_call', [{ to: pool, data: headSelector }, 'latest']);
          if (typeof head !== 'string' || !head.startsWith('0x')) throw new Error('HEAD');
          const logs = await callRpc('eth_getLogs', [{ address: pool, fromBlock, toBlock }]);
          if (!Array.isArray(logs) || logs.length < 3) throw new Error('LOGS_SHORT');
        } else if (flowId === 'POOL_RECOVERY_READ_ONLY') {
          const cid = await callRpc('eth_chainId', []);
          if (cid !== '0x61') throw new Error('CHAIN');
          const head = await callRpc('eth_call', [{ to: pool, data: headSelector }, 'latest']);
          if (typeof head !== 'string' || !head.startsWith('0x')) throw new Error('HEAD');
          const logs = await callRpc('eth_getLogs', [{ address: pool, fromBlock, toBlock }]);
          if (!Array.isArray(logs) || logs.length < 3) throw new Error('LOGS_SHORT');
        } else if (flowId === 'POOL_RECEIPT_CONFIRMATION') {
          const receipt = await callRpc('eth_getTransactionReceipt', [txHash]);
          if (!receipt || receipt.status !== '0x1') throw new Error('RECEIPT');
          const tx = await callRpc('eth_getTransactionByHash', [txHash]);
          if (!tx || tx.hash.toLowerCase() !== txHash.toLowerCase()) throw new Error('TX');
          const blk = await callRpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
          if (!blk || blk.hash !== receipt.blockHash) throw new Error('BLOCK_MATCH');
        } else if (flowId === 'POOL_MULTICALL3_SNAPSHOT') {
          // Single-round-trip Multicall3 aggregate3 reading head(), everKnownRoot(), rootSize(), pool & exit balances
          const out = await callRpc('eth_call', [{ to: multicall3Addr, data: multicall3Data }, 'latest']);
          if (typeof out !== 'string' || out.length < 256) throw new Error('MULTICALL3_SHORT');
        } else throw new Error('UNKNOWN_FLOW');
        return { status: 'succeeded', elapsedMs: performance.now() - t0 };
      } catch (err) {
        return { status: 'failed', elapsedMs: performance.now() - t0, error: err instanceof Error ? err.message : 'ERR' };
      }
    }, { route, flowId, rpcUrl: TESTNET_RPC, pool, fromBlock, toBlock, headSelector, txHash, multicall3Addr: MULTICALL3_ADDRESS, multicall3Data: multicall3Calldata });
  }

  // Verify 2nd official BSC97 RPC (bnbchain.org) + opBNB Testnet (0x15eb) through the SAME live Nym tunnel!
  const alternateRpcProbe = await nymPage.evaluate(async (altUrl) => {
    const t0 = performance.now();
    try {
      globalThis.__nymBench.setRpcUrl(altUrl);
      const chainId = await globalThis.__nymBench.rpc('eth_chainId', []);
      const block = await globalThis.__nymBench.rpc('eth_blockNumber', []);
      return { ok: chainId === '0x61', rpcUrl: altUrl, chainId, block, elapsedMs: Math.round((performance.now() - t0) * 10) / 10 };
    } catch (err) {
      return { ok: false, rpcUrl: altUrl, error: err instanceof Error ? err.message : String(err) };
    }
  }, TESTNET_RPC_ALTERNATE);
  await nymPage.evaluate((primaryUrl) => { globalThis.__nymBench.setRpcUrl(primaryUrl); }, TESTNET_RPC);

  const opBnbProbe = await nymPage.evaluate(async (opUrl) => {
    const t0 = performance.now();
    try {
      const { createLiveNymTransport } = await import('/src/protected/nym-live.ts');
      const opTransport = createLiveNymTransport({ network: 'opbnb-testnet', rpcUrl: opUrl, preserveTunnelOnHttpStatus: true });
      const chainId = await opTransport.rpc('eth_chainId', []);
      const block = await opTransport.rpc('eth_blockNumber', []);
      return { ok: chainId === '0x15eb', rpcUrl: opUrl, chainId, block, elapsedMs: Math.round((performance.now() - t0) * 10) / 10 };
    } catch (err) {
      return { ok: false, rpcUrl: opUrl, error: err instanceof Error ? err.message : String(err) };
    }
  }, OPBNB_TESTNET_RPC);
  console.error(`[bench] Multi-RPC probes: altBSC97=${alternateRpcProbe.ok} (${alternateRpcProbe.elapsedMs ?? 'err'}ms), opBNB=${opBnbProbe.ok} (${opBnbProbe.elapsedMs ?? 'err'}ms)`);

  const flows = ['POOL_HISTORY', 'POOL_RECOVERY_READ_ONLY', 'POOL_RECEIPT_CONFIRMATION', 'POOL_MULTICALL3_SNAPSHOT'];
  const samples = [];
  for (let pairId = 0; pairId <= WARM_PAIRS; pairId++) {
    const phase = pairId === 0 ? 'cold' : 'warm';
    for (let offset = 0; offset < flows.length; offset++) {
      const flowId = flows[(offset + pairId) % flows.length];
      const order = pairId % 2 === 0 && pairId !== 0 ? ['nym', 'direct'] : ['direct', 'nym'];
      for (const route of order) {
        const res = await runFlowOnPage(route === 'nym' ? nymPage : directPage, route, flowId);
        samples.push({ pairId, phase, flowId, route, status: res.status, elapsedMs: Math.round(res.elapsedMs * 10) / 10, ...(res.error ? { error: res.error } : {}) });
      }
    }
    await new Promise((r) => setTimeout(r, 250));
    console.error(`[bench] Completed pair ${pairId}/${WARM_PAIRS} (${phase})`);
  }

  await nymPage.evaluate(async () => { await globalThis.__nymBench.disconnect(); });

  const warmSummary = [];
  for (const flowId of flows) {
    warmSummary.push(summarize(samples, flowId, 'direct'));
    warmSummary.push(summarize(samples, flowId, 'nym'));
  }

  const histNym = warmSummary.find((s) => s.flowId === 'POOL_HISTORY' && s.route === 'nym')?.medianMs ?? null;
  const mcNym = warmSummary.find((s) => s.flowId === 'POOL_MULTICALL3_SNAPSHOT' && s.route === 'nym')?.medianMs ?? null;
  const multicall3SpeedupRatio = histNym && mcNym ? Math.round((histNym / mcNym) * 100) / 100 : null;

  const matchedWarmDeltas = [];
  for (let pairId = 1; pairId <= WARM_PAIRS; pairId++) {
    for (const flowId of flows) {
      const d = samples.find((s) => s.pairId === pairId && s.flowId === flowId && s.route === 'direct' && s.status === 'succeeded');
      const n = samples.find((s) => s.pairId === pairId && s.flowId === flowId && s.route === 'nym' && s.status === 'succeeded');
      if (d && n) matchedWarmDeltas.push({ flowId, pairId, nymMinusDirectMs: Math.round((n.elapsedMs - d.elapsedMs) * 10) / 10 });
    }
  }

  const report = {
    schema: 'tacit-bsc97-4flow-benchmark/2',
    completedAt: new Date().toISOString(),
    chainId: 97,
    rpc: TESTNET_RPC,
    alternateRpc: TESTNET_RPC_ALTERNATE,
    opBnbRpc: OPBNB_TESTNET_RPC,
    echoService: TESTNET_ECHO,
    pool,
    fromBlock,
    toBlock,
    withdrawalTxHash: txHash,
    cspHeaderMatched: cspHeaderOk,
    tunnelSetupMs,
    nymDirectRpcAttempts,
    nymDirectEchoAttempts,
    multicall3SpeedupRatio,
    alternateRpcProbe,
    opBnbProbe,
    echoComparison: {
      pairs: echoPairs.length,
      differingPairs: echoPairs.filter((p) => p.ipDiffers).length,
      results: echoPairs,
    },
    plannedExecutions: (WARM_PAIRS + 1) * flows.length * 2,
    warmPairs: WARM_PAIRS,
    warmSummary,
    matchedWarmDeltas,
    samples,
    secretHandling: 'No raw IPs, keys, identities, notes or witnesses recorded.',
  };
  await writeFile(OUT_FILE, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({
    status: 'complete',
    tunnelSetupMs,
    nymDirectRpcAttempts,
    nymDirectEchoAttempts,
    echoDifferingPairs: `${report.echoComparison.differingPairs}/${report.echoComparison.pairs}`,
    warmSummary,
  }, null, 2));
  if (nymDirectRpcAttempts !== 0 || nymDirectEchoAttempts !== 0) {
    throw new Error(`DIRECT_LEAK_DETECTED: rpc=${nymDirectRpcAttempts}, echo=${nymDirectEchoAttempts}`);
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  await server.close().catch(() => {});
}
