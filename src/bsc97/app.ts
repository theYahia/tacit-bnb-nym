import '../style.css';
import './bsc97.css';
import { installDirectGuard } from '../protected/guard.ts';
import { createLiveNymTransport } from '../protected/nym-live.ts';
import type { LiveNymTransport } from '../protected/nym-live.ts';
import { TESTNET_ECHO, TESTNET_RPC } from '../protected/transport.ts';
import { PAYOUT_TRANSACT_TOPIC, payoutCalldata } from '../protected/production-payout.ts';
import { ProductionTacitCore } from '../tacit/production-core.ts';
import type { ProductionHistory } from '../tacit/production-core.ts';
import type { PrivatePayoutBuild } from '../tacit/private-payout.ts';
import { makeEvmPoolZk, poolAsset, extDataHash } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivateZkOptions } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import type { EvmPoolKeys } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

// Install fail-closed direct-transport guard BEFORE any app logic runs.
installDirectGuard();

const CHAIN_ID = 97n;
const ZERO = '0x0000000000000000000000000000000000000000';
const POOL = '0x1ec65568986f5379a4e9f41696fda1849e4cbaf3';
const EXIT_RECIPIENT = '0x1eb61ec0b51e87a880bc3b7ca162216bf17f9fd4';
const DEPLOY_BLOCK = '0x8ff90f1';
const HEAD_SELECTOR = '0x8f7dcfa3';
const SCALAR = 115792089237316195423570985008687907852837564279074904382605163141518161494337n;

// Verified live measurements from scripts/bsc97-3flow-benchmark.mjs (2026-12-27,
// 66 executions: 1 cold + 10 warm pairs x 3 flows x 2 routes, 0 direct leaks).
const BENCHMARK_ROWS: readonly {
  readonly flow: string;
  readonly calls: string;
  readonly direct: string;
  readonly nym: string;
  readonly leaks: string;
}[] = [
  { flow: 'POOL_HISTORY', calls: 'chainId + block + head() + getLogs', direct: '1,123 ms / 2,550 ms', nym: '2,758 ms / 3,456 ms', leaks: '0 / 10' },
  { flow: 'POOL_RECOVERY_READ_ONLY', calls: 'chainId + head() + getLogs', direct: '1,049 ms / 2,161 ms', nym: '2,272 ms / 2,484 ms', leaks: '0 / 10' },
  { flow: 'POOL_RECEIPT_CONFIRMATION', calls: 'receipt + txByHash + block', direct: '912 ms / 1,531 ms', nym: '2,490 ms / 3,424 ms', leaks: '0 / 10' },
];

const zk = makeEvmPoolZk<PrivateZkOptions>({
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

function el(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!(node instanceof HTMLElement)) throw new Error('Missing element: ' + id);
  return node;
}
function btn(id: string): HTMLButtonElement {
  const node = el(id);
  if (!(node instanceof HTMLButtonElement)) throw new Error('Missing button: ' + id);
  return node;
}
function formatTbnb(weiHex: string): string {
  const wei = BigInt(weiHex);
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, '0').slice(0, 6);
  return `${whole}.${frac} tBNB (${wei.toString()} wei)`;
}
function hexOf(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
function ephemeral(): bigint {
  for (;;) {
    let scalar = 0n;
    for (const byte of crypto.getRandomValues(new Uint8Array(32))) scalar = scalar * 256n + BigInt(byte);
    if (scalar > 0n && scalar < SCALAR) return scalar;
  }
}

const statusBar = el('live-status');
function setStatus(text: string, tone: 'busy' | 'ok' | 'error'): void {
  statusBar.textContent = text;
  statusBar.dataset.tone = tone;
}
function setFeedback(id: string, text: string, tone: 'busy' | 'ok' | 'error'): void {
  const node = el(id);
  node.textContent = text;
  node.dataset.tone = tone;
}

// Render verified benchmark summary table safely via DOM nodes (no innerHTML).
el('bench-meta').textContent = '66 runs · 60/60 warm PASS · 3/3 echo diff · 0 direct leaks';
const benchBody = el('bench-table');
benchBody.textContent = '';
for (const row of BENCHMARK_ROWS) {
  const tr = document.createElement('tr');
  for (const cell of [row.flow, row.calls, row.direct, row.nym, row.leaks]) {
    const td = document.createElement('td');
    td.textContent = cell;
    tr.appendChild(td);
  }
  benchBody.appendChild(tr);
}

let nymTransport: LiveNymTransport | null = null;
let liveHistory: ProductionHistory | null = null;
let ephemeralKeys: EvmPoolKeys | null = null;
const core = new ProductionTacitCore();

async function ensureNym(): Promise<LiveNymTransport> {
  if (nymTransport !== null && nymTransport.state() === 'ready') return nymTransport;
  nymTransport = createLiveNymTransport({ connectTimeoutMs: 60000, iprAttemptTimeoutMs: 15000, iprMaxAttempts: 2 });
  await nymTransport.connect();
  return nymTransport;
}

btn('btn-scan-pool').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const scanBtn = btn('btn-scan-pool');
    scanBtn.disabled = true;
    const t0 = performance.now();
    setStatus('Connecting Nym mixnet tunnel (cover traffic ON) and scanning live BSC97 pool…', 'busy');
    setFeedback('scan-feedback', 'Connecting Nym mixnet tunnel (10–40s on cold start)…', 'busy');
    try {
      const t = await ensureNym();
      setFeedback('scan-feedback', 'Tunnel ready. Querying BSC97 chainId, head() and Transact logs via Nym…', 'busy');
      const queryStart = performance.now();
      const chainId = String(await t.rpc('eth_chainId', []));
      if (chainId !== '0x61') throw new Error('UNEXPECTED_CHAIN_' + chainId);
      const history = await core.history(
        { pool: POOL, fromBlock: DEPLOY_BLOCK, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
        (method, params) => t.rpc(method, params),
      );
      const [poolBal, exitBal] = await Promise.all([
        t.rpc('eth_getBalance', [POOL, 'latest']),
        t.rpc('eth_getBalance', [EXIT_RECIPIENT, 'latest']),
      ]);
      const queryMs = Math.round(performance.now() - queryStart);
      const totalMs = Math.round(performance.now() - t0);
      liveHistory = history;
      const rootHex = '0x' + zk.tree(history.leaves).root.toString(16).padStart(64, '0');
      el('m-chain').textContent = `${chainId} (BSC Testnet 97)`;
      el('m-root').textContent = rootHex.slice(0, 18) + '…' + rootHex.slice(-10);
      el('m-leaves').textContent = `${history.leaves.length} leaves · ${history.transacts.length} Transact events · ${history.spent.size} nullifiers`;
      el('m-pool-bal').textContent = formatTbnb(String(poolBal));
      el('m-exit-bal').textContent = formatTbnb(String(exitBal));
      el('m-latency').textContent = `${queryMs} ms RPC over Nym (${totalMs} ms incl. tunnel)`;
      btn('btn-nym-echo').disabled = false;
      if (ephemeralKeys !== null) btn('btn-prove').disabled = false;
      setFeedback('scan-feedback', `Verified live BSC97 Merkle root via Nym in ${queryMs} ms (0 direct RPC calls).`, 'ok');
      setStatus(`Live BSC97 pool verified through Nym mixnet (${history.transacts.length} on-chain Transact events, Merkle root matched).`, 'ok');
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'NYM_SCAN_FAILED';
      setFeedback('scan-feedback', `Scan failed closed (no direct fallback): ${msg}`, 'error');
      setStatus(`Nym scan failed closed without direct fallback: ${msg}`, 'error');
    } finally {
      scanBtn.disabled = false;
    }
  })();
});

btn('btn-bypass-check').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    setFeedback('bypass-feedback', 'Testing direct fetch() and XHR() attempts…', 'busy');
    let fetchOutcome = 'UNEXPECTED_SUCCESS';
    try {
      await fetch(TESTNET_RPC, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
    } catch (error) {
      fetchOutcome = error instanceof Error ? error.message : 'BLOCKED';
    }
    let xhrOutcome = 'UNEXPECTED_SUCCESS';
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', `${TESTNET_ECHO}/?format=json`, true);
      xhr.send();
    } catch (error) {
      xhrOutcome = error instanceof Error ? error.message : 'BLOCKED';
    }
    el('m-guard-fetch').textContent = fetchOutcome;
    el('m-guard-xhr').textContent = xhrOutcome;
    const ok = fetchOutcome === 'DIRECT_TRANSPORT_BLOCKED' && xhrOutcome === 'DIRECT_TRANSPORT_BLOCKED';
    setFeedback('bypass-feedback', ok ? 'Both direct fetch & XHR blocked before network (0 packets sent).' : 'Guard mismatch!', ok ? 'ok' : 'error');
    setStatus(ok ? 'Bypass prevention verified live: direct RPC & echo blocked by JS guard + HTTP CSP.' : 'Bypass check failed!', ok ? 'ok' : 'error');
  })();
});

btn('btn-nym-echo').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const echoBtn = btn('btn-nym-echo');
    echoBtn.disabled = true;
    setFeedback('bypass-feedback', 'Querying echo service through Nym mixnet…', 'busy');
    try {
      const t = await ensureNym();
      const t0 = performance.now();
      const ip = await t.echo();
      const ms = Math.round(performance.now() - t0);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
      const shortHash = hexOf(new Uint8Array(digest)).slice(0, 14);
      el('m-nym-echo').textContent = `Exit IP received via Nym in ${ms} ms (redacted sha256: ${shortHash}…)`;
      setFeedback('bypass-feedback', `Nym echo succeeded in ${ms} ms (raw IP redacted, 0 direct requests).`, 'ok');
    } catch (error) {
      setFeedback('bypass-feedback', `Nym echo failed closed: ${error instanceof Error ? error.message : 'ECHO_FAILED'}`, 'error');
    } finally {
      echoBtn.disabled = false;
    }
  })();
});

btn('btn-enroll').addEventListener('click', (): void => {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  ephemeralKeys = evmPoolKeys(zk, seed);
  el('m-bp1').textContent = ephemeralKeys.address;
  btn('btn-prove').disabled = false;
  setFeedback('prove-feedback', 'Ephemeral bp1 identity created in device memory only (never stored).', 'ok');
});

btn('btn-prove').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    if (ephemeralKeys === null) return;
    const proveBtn = btn('btn-prove');
    proveBtn.disabled = true;
    const t0 = performance.now();
    const leaves = liveHistory?.leaves ?? [];
    const sourceLabel = liveHistory !== null ? `live BSC97 state (${leaves.length} leaves)` : 'empty tree (scan BSC97 first for live root)';
    setFeedback('prove-feedback', `Generating Groth16 BN254 proof in isolated worker against ${sourceLabel}…`, 'busy');
    setStatus('Generating real client-side Groth16 proof in isolated proof-worker (snarkjs WASM)…', 'busy');
    try {
      const asset = poolAsset({ chainId: CHAIN_ID, pool: POOL, token: ZERO });
      const depositWei = 1_000_000_000_000_000n;
      const note = sealNote(zk, { to: ephemeralKeys, value: depositWei, asset, e: ephemeral() });
      const outputs = [{ v: note.v, npk: note.npk, rho: note.rho }, null] as const;
      const extData = Object.freeze({ recipient: ZERO, extAmount: depositWei, relayer: ZERO, fee: 0n, memo0: hexOf(note.memo), memo1: '0x' });
      const req = {
        asset,
        leaves: [...leaves],
        inputs: [null, null] as [null, null],
        outputs: [outputs[0], outputs[1]] as [{ v: bigint; npk: bigint; rho: bigint }, null],
        extAmount: depositWei,
        fee: 0n,
        extDataHash: extDataHash({ chainId: CHAIN_ID, pool: POOL, ...extData }),
      };
      const built = zk.buildWitness(req);
      const proof = await core.prove(req, async (): Promise<boolean> => true, (): void => {});
      const depositBuild: PrivatePayoutBuild = Object.freeze({
        request: Object.freeze(req),
        publicSignals: Object.freeze([...built.publicSignals]),
        quote: Object.freeze({ balanceWei: depositWei, feeWei: 0n, changeWei: 0n }),
        extData,
        verifyEffect: (): boolean => false,
      });
      const calldata = payoutCalldata(POOL, depositBuild, proof, CHAIN_ID);
      const ms = Math.round(performance.now() - t0);
      const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(proof.wire));
      el('m-proof').textContent = `VERIFIED locally vs transact_vk.json (sha256: ${hexOf(new Uint8Array(digest)).slice(0, 18)}…)`;
      el('m-prove-ms').textContent = `${(calldata.length - 2) / 2} bytes calldata · ${ms} ms`;
      setFeedback('prove-feedback', `Groth16 proof generated & verified locally in ${ms} ms (${sourceLabel}).`, 'ok');
      setStatus(`Browser Groth16 proof verified locally in ${ms} ms against ${sourceLabel}.`, 'ok');
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'PROVE_FAILED';
      setFeedback('prove-feedback', `Proof failed: ${msg}`, 'error');
      setStatus(`Groth16 proof failed: ${msg}`, 'error');
    } finally {
      proveBtn.disabled = false;
    }
  })();
});

window.addEventListener('pagehide', (): void => {
  core.cancel();
  if (nymTransport !== null) void nymTransport.disconnect();
});
