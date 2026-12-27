import '../style.css';
import './bsc97.css';
import { installDirectGuard } from '../protected/guard.ts';
import { createLiveNymTransport } from '../protected/nym-live.ts';
import type { LiveNymTransport } from '../protected/nym-live.ts';
import { TESTNET_ECHO, TESTNET_RPC } from '../protected/transport.ts';
import { PAYOUT_TRANSACT_TOPIC, payoutCalldata } from '../protected/production-payout.ts';
import { relayAddressFromSecret, signLegacyTransaction } from '../protected/relay-runtime.ts';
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
const DEPOSIT_WEI = 1_000_000_000_000_000n; // 0.001 tBNB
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
function inputEl(id: string): HTMLInputElement {
  const node = el(id);
  if (!(node instanceof HTMLInputElement)) throw new Error('Missing input: ' + id);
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
function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) throw new Error('Enter a valid 64-hex disposable testnet private key.');
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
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

// Live browser resource auditor (PerformanceObserver) — proves zero direct
// RPC / echo network entries on this origin in real time.
const rpcOrigin = new URL(TESTNET_RPC).origin;
const echoOrigin = new URL(TESTNET_ECHO).origin;
const auditCounts = { self: 0, nym: 0, rpc: 0, echo: 0 };
function renderAudit(): void {
  el('aud-self').textContent = String(auditCounts.self);
  el('aud-nym').textContent = String(auditCounts.nym);
  el('aud-rpc').textContent = String(auditCounts.rpc);
  el('aud-echo').textContent = String(auditCounts.echo);
  const leaked = auditCounts.rpc > 0 || auditCounts.echo > 0;
  el('aud-rpc').parentElement?.setAttribute('data-leaked', String(auditCounts.rpc > 0));
  el('aud-echo').parentElement?.setAttribute('data-leaked', String(auditCounts.echo > 0));
  el('audit-badge').textContent = leaked
    ? `WARNING: ${auditCounts.rpc + auditCounts.echo} direct leak(s)`
    : '0 direct RPC / echo leaks';
}
function classifyUrl(raw: string): void {
  try {
    const origin = new URL(raw, location.origin).origin;
    if (origin === location.origin) auditCounts.self++;
    else if (origin === 'https://validator.nymtech.net') auditCounts.nym++;
    else if (origin === rpcOrigin) auditCounts.rpc++;
    else if (origin === echoOrigin) auditCounts.echo++;
  } catch { /* ignore opaque/blob entries */ }
}
for (const entry of performance.getEntriesByType('resource')) classifyUrl(entry.name);
renderAudit();
if (typeof PerformanceObserver === 'function') {
  try {
    const observer = new PerformanceObserver((list): void => {
      for (const entry of list.getEntries()) classifyUrl(entry.name);
      renderAudit();
    });
    observer.observe({ type: 'resource', buffered: false });
  } catch { /* unsupported observer option */ }
}

// Render verified benchmark summary table via DOM text nodes only.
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
let preparedCalldata: string | null = null;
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
    setStatus('Loading @nymproject/mix-fetch lazily and connecting Nym mixnet tunnel (cover traffic ON)…', 'busy');
    setFeedback('scan-feedback', 'Loading SDK & connecting Nym tunnel (10–40s cold start)…', 'busy');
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
  preparedCalldata = null;
  btn('btn-broadcast').disabled = true;
  el('m-bp1').textContent = ephemeralKeys.address;
  btn('btn-prove').disabled = false;
  setFeedback('prove-feedback', 'Ephemeral bp1 identity created in device memory only (never stored).', 'ok');
});

btn('btn-prove').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    if (ephemeralKeys === null) return;
    const proveBtn = btn('btn-prove');
    proveBtn.disabled = true;
    preparedCalldata = null;
    btn('btn-broadcast').disabled = true;
    const t0 = performance.now();
    const leaves = liveHistory?.leaves ?? [];
    const sourceLabel = liveHistory !== null ? `live BSC97 state (${leaves.length} leaves)` : 'empty tree (scan BSC97 first for live root)';
    setFeedback('prove-feedback', `Generating Groth16 BN254 proof in isolated worker against ${sourceLabel}…`, 'busy');
    setStatus('Generating real client-side Groth16 proof in isolated proof-worker (snarkjs WASM)…', 'busy');
    try {
      const asset = poolAsset({ chainId: CHAIN_ID, pool: POOL, token: ZERO });
      const note = sealNote(zk, { to: ephemeralKeys, value: DEPOSIT_WEI, asset, e: ephemeral() });
      const outputs = [{ v: note.v, npk: note.npk, rho: note.rho }, null] as const;
      const extData = Object.freeze({ recipient: ZERO, extAmount: DEPOSIT_WEI, relayer: ZERO, fee: 0n, memo0: hexOf(note.memo), memo1: '0x' });
      const req = {
        asset,
        leaves: [...leaves],
        inputs: [null, null] as [null, null],
        outputs: [outputs[0], outputs[1]] as [{ v: bigint; npk: bigint; rho: bigint }, null],
        extAmount: DEPOSIT_WEI,
        fee: 0n,
        extDataHash: extDataHash({ chainId: CHAIN_ID, pool: POOL, ...extData }),
      };
      const built = zk.buildWitness(req);
      const proof = await core.prove(req, async (): Promise<boolean> => true, (): void => {});
      const depositBuild: PrivatePayoutBuild = Object.freeze({
        request: Object.freeze(req),
        publicSignals: Object.freeze([...built.publicSignals]),
        quote: Object.freeze({ balanceWei: DEPOSIT_WEI, feeWei: 0n, changeWei: 0n }),
        extData,
        verifyEffect: (): boolean => false,
      });
      const calldata = payoutCalldata(POOL, depositBuild, proof, CHAIN_ID);
      const ms = Math.round(performance.now() - t0);
      const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(proof.wire));
      preparedCalldata = calldata;
      btn('btn-broadcast').disabled = liveHistory === null;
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

btn('btn-broadcast').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const keyField = inputEl('bsc97-privkey');
    const rawKey = keyField.value.trim();
    keyField.value = '';
    if (preparedCalldata === null || liveHistory === null) {
      setFeedback('broadcast-feedback', 'Scan live BSC97 pool via Nym and generate a Groth16 proof first.', 'error');
      return;
    }
    const castBtn = btn('btn-broadcast');
    castBtn.disabled = true;
    const txLinkEl = el('broadcast-tx-link');
    txLinkEl.hidden = true;
    txLinkEl.textContent = '';
    setFeedback('broadcast-feedback', 'Signing offline (EIP-155 chain 97) and broadcasting via Nym mixnet…', 'busy');
    setStatus('Broadcasting signed BSC97 deposit exclusively through Nym mixnet…', 'busy');
    let secret: Uint8Array<ArrayBuffer> | null = null;
    try {
      secret = hexToBytes(rawKey);
      const sender = relayAddressFromSecret(secret);
      const t = await ensureNym();
      const chainId = String(await t.rpc('eth_chainId', []));
      if (chainId !== '0x61') throw new Error('CHAIN_97_REQUIRED');
      const [balHex, nonceHex, gasPriceHex, estHex] = await Promise.all([
        t.rpc('eth_getBalance', [sender, 'latest']),
        t.rpc('eth_getTransactionCount', [sender, 'pending']),
        t.rpc('eth_gasPrice', []),
        t.rpc('eth_estimateGas', [{ from: sender, to: POOL, value: '0x' + DEPOSIT_WEI.toString(16), data: preparedCalldata }]),
      ]);
      const gasPrice = BigInt(String(gasPriceHex)) || 1_000_000_000n;
      const gasLimit = BigInt(String(estHex)) * 125n / 100n + 50_000n;
      if (gasLimit > 2_500_000n) throw new Error('GAS_LIMIT_CAP_EXCEEDED');
      if (BigInt(String(balHex)) < DEPOSIT_WEI + gasLimit * gasPrice) {
        throw new Error(`Insufficient tBNB at ${sender.slice(0, 10)}… (need >= 0.002 tBNB).`);
      }
      const rawTx = await signLegacyTransaction({
        chainId: CHAIN_ID,
        to: POOL,
        nonce: BigInt(String(nonceHex)),
        value: DEPOSIT_WEI,
        gasLimit,
        gasPrice,
        data: preparedCalldata,
      }, secret);
      secret.fill(0);
      secret = null;
      const txHash = String(await t.rpc('eth_sendRawTransaction', [rawTx]));
      const anchor = document.createElement('a');
      anchor.href = `https://testnet.bscscan.com/tx/${txHash}`;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = `View tx ${txHash.slice(0, 14)}…${txHash.slice(-6)} on BscScan Testnet ↗`;
      txLinkEl.appendChild(anchor);
      txLinkEl.hidden = false;
      setFeedback('broadcast-feedback', 'Broadcast accepted via Nym mixnet (0 direct RPC). Re-scan pool in ~3s to see updated Merkle root.', 'ok');
      setStatus(`Live BSC97 deposit broadcast exclusively through Nym mixnet: ${txHash.slice(0, 14)}…`, 'ok');
      preparedCalldata = null;
    } catch (error) {
      if (secret !== null) secret.fill(0);
      const msg = error instanceof Error ? error.message : 'BROADCAST_FAILED';
      setFeedback('broadcast-feedback', `Broadcast failed closed: ${msg}`, 'error');
      setStatus(`BSC97 broadcast failed closed (no direct fallback): ${msg}`, 'error');
    } finally {
      castBtn.disabled = preparedCalldata === null;
    }
  })();
});

window.addEventListener('pagehide', (): void => {
  core.cancel();
  if (nymTransport !== null) void nymTransport.disconnect();
});
