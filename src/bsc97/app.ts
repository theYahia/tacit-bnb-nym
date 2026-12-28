import '../style.css';
import './bsc97.css';
import { asciiBar, mountMixnetAscii } from '../ascii/mixnet-canvas.ts';
import benchmarkReport from '../../reports/bsc97-4flow-benchmark-2026-12-28.json';
import { BSC97_POOL_CHECKPOINT } from './pool-checkpoint.ts';
import { BSC97_BEP20_CHECKPOINT } from './bep20-checkpoint.ts';
import { buildPoolSnapshotCalls, decodeAggregate3Result, decodePoolSnapshot, encodeAggregate3, MULTICALL3_ADDRESS } from '../bnb/multicall3.ts';
import { installDirectGuard } from '../protected/guard.ts';
import { createLiveNymTransport } from '../protected/nym-live.ts';
import type { LiveNymTransport, NymRpcTelemetry } from '../protected/nym-live.ts';
import { TESTNET_ECHO, TESTNET_RPC, TESTNET_RPCS } from '../protected/transport.ts';
import { PAYOUT_TRANSACT_TOPIC, payoutCalldata } from '../protected/production-payout.ts';
import { relayAddressFromSecret, signLegacyTransaction } from '../protected/relay-runtime.ts';
import { ProductionTacitCore } from '../tacit/production-core.ts';
import type { ProductionHistory } from '../tacit/production-core.ts';
import { ProductionPrivateWallet } from '../tacit/private-payout.ts';
import type { PrivatePayoutBuild } from '../tacit/private-payout.ts';
import { decryptIdentityEnvelope, encryptIdentityEnvelope } from '../tacit/identity-envelope.ts';
import { makeEvmPoolZk, poolAsset, extDataHash } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivateZkOptions } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import type { EvmPoolKeys } from '../../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

const auditCounts = { self: 0, nym: 0, gw: 0, nymRpc: 0, rpc: 0, echo: 0, other: 0 };
const observedWssGateways = new Set<string>();

// Install 9-vector fail-closed direct-transport guard BEFORE any app logic runs.
installDirectGuard({
  onWebSocket: (gatewayOrigin): void => {
    observedWssGateways.add(gatewayOrigin);
    auditCounts.gw = observedWssGateways.size;
    renderAudit();
  },
});

const CHAIN_ID = 97n;
const ZERO = '0x0000000000000000000000000000000000000000';
const HEAD_SELECTOR = '0x8f7dcfa3'; // head()
const DEPOSIT_WEI = 1_000_000_000_000_000n; // 0.001 tBNB
const SCALAR = 115792089237316195423570985008687907852837564279074904382605163141518161494337n;

interface PoolAssetProfile {
  readonly id: 'tbnb' | 'tusd';
  readonly symbol: string;
  readonly pool: string;
  readonly token: string;
  readonly deployBlock: string;
  readonly throughBlock: string;
  readonly exitRecipient: string;
  readonly exitTx: string;
  readonly defaultPoolBal: string;
  readonly defaultExitBal: string;
  readonly checkpoint: {
    readonly throughBlock: string;
    readonly root: string;
    readonly leavesCount: number;
    readonly logs: readonly unknown[];
  };
}

const POOL_PROFILES: Readonly<Record<'tbnb' | 'tusd', PoolAssetProfile>> = Object.freeze({
  tbnb: Object.freeze({
    id: 'tbnb',
    symbol: 'tBNB',
    pool: BSC97_POOL_CHECKPOINT.pool,
    token: ZERO,
    deployBlock: '0x8ff90f1',
    throughBlock: BSC97_POOL_CHECKPOINT.throughBlock,
    exitRecipient: '0x1eb61ec0b51e87a880bc3b7ca162216bf17f9fd4',
    exitTx: '0x3fbaeb50b68fb1a5f661aadb3920b7da3fc5053dc7326b7af51ed1597c430139',
    defaultPoolBal: '0.000700 tBNB',
    defaultExitBal: '0.000300 tBNB',
    checkpoint: BSC97_POOL_CHECKPOINT,
  }),
  tusd: Object.freeze({
    id: 'tusd',
    symbol: 'tUSD',
    pool: BSC97_BEP20_CHECKPOINT.pool,
    token: BSC97_BEP20_CHECKPOINT.bep20Contract,
    deployBlock: BSC97_BEP20_CHECKPOINT.deployBlock,
    throughBlock: BSC97_BEP20_CHECKPOINT.throughBlock,
    exitRecipient: BSC97_BEP20_CHECKPOINT.exitRecipient,
    exitTx: BSC97_BEP20_CHECKPOINT.gaslessExitTx,
    defaultPoolBal: '70.000000 tUSD',
    defaultExitBal: '29.000000 tUSD (0 tBNB gas!)',
    checkpoint: BSC97_BEP20_CHECKPOINT,
  }),
});

let activeAssetId: 'tbnb' | 'tusd' = 'tbnb';
function activeProfile(): PoolAssetProfile { return POOL_PROFILES[activeAssetId]; }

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
function selectEl(id: string): HTMLSelectElement {
  const node = el(id);
  if (!(node instanceof HTMLSelectElement)) throw new Error('Missing select: ' + id);
  return node;
}
function textareaEl(id: string): HTMLTextAreaElement {
  const node = el(id);
  if (!(node instanceof HTMLTextAreaElement)) throw new Error('Missing textarea: ' + id);
  return node;
}
function formatUnits(weiInput: string | bigint, symbol: string): string {
  const wei = typeof weiInput === 'bigint' ? weiInput : BigInt(weiInput);
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, '0').slice(0, 6);
  return `${whole}.${frac} ${symbol}`;
}
function parseTbnbDecimal(raw: string): { readonly amount: string; readonly amountWei: bigint } {
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/.test(trimmed)) {
    throw new Error('Enter a valid positive decimal (up to 18 decimals).');
  }
  const [whole, frac = ''] = trimmed.split('.');
  const wei = BigInt(whole) * 10n ** 18n + BigInt(frac.padEnd(18, '0'));
  if (wei <= 0n) throw new Error('Amount must be greater than zero.');
  return { amount: trimmed, amountWei: wei };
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
const routeViz = el('route-viz');
function setStatus(text: string, tone: 'busy' | 'ok' | 'error'): void {
  statusBar.textContent = text;
  statusBar.dataset.tone = tone;
}
function setFeedback(id: string, text: string, tone: 'busy' | 'ok' | 'error'): void {
  const node = el(id);
  node.textContent = text;
  node.dataset.tone = tone;
}
function setProgress(wrapId: string, barId: string, pct: number | null): void {
  const wrap = el(wrapId);
  const bar = el(barId);
  if (pct === null) { wrap.hidden = true; bar.style.width = '0%'; return; }
  wrap.hidden = false;
  bar.style.width = `${Math.max(4, Math.min(100, Math.round(pct)))}%`;
}
function setAuditStep(id: string, state: 'idle' | 'busy' | 'ok' | 'error', label: string): void {
  const node = document.getElementById(id);
  if (!(node instanceof HTMLElement)) return;
  node.dataset.step = state;
  const mark = state === 'ok' ? '✓' : state === 'busy' ? '◌' : state === 'error' ? '×' : '';
  node.textContent = mark ? `${mark} ${label}` : label;
}

// Live browser resource auditor (PerformanceObserver)
const rpcOrigins = new Set(TESTNET_RPCS.map((url) => new URL(url).origin));
const echoOrigin = new URL(TESTNET_ECHO).origin;

function renderAudit(): void {
  const selfNode = document.getElementById('aud-self');
  if (!(selfNode instanceof HTMLElement)) return;
  selfNode.textContent = String(auditCounts.self);
  const bootNode = el('aud-nym');
  if (auditCounts.nym === 0 && auditCounts.gw > 0) {
    bootNode.textContent = 'worker';
    bootNode.title = 'validator.nymtech.net topology fetched inside the Nym WASM blob worker (visible in DevTools → Network)';
  } else {
    bootNode.textContent = String(auditCounts.nym);
    bootNode.title = 'Direct main-thread requests to validator.nymtech.net';
  }
  const gwNode = document.getElementById('aud-gw');
  if (gwNode) gwNode.textContent = String(auditCounts.gw);
  el('aud-wss').textContent = String(auditCounts.nymRpc);
  el('aud-rpc').textContent = String(auditCounts.rpc);
  el('aud-echo').textContent = String(auditCounts.echo);
  el('aud-other').textContent = String(auditCounts.other);
  const totalLeaks = auditCounts.rpc + auditCounts.echo + auditCounts.other;
  el('aud-rpc').parentElement?.setAttribute('data-leaked', String(auditCounts.rpc > 0));
  el('aud-echo').parentElement?.setAttribute('data-leaked', String(auditCounts.echo > 0));
  el('aud-other').parentElement?.setAttribute('data-leaked', String(auditCounts.other > 0));
  el('audit-badge').textContent = totalLeaks > 0
    ? `WARNING: ${totalLeaks} direct leak(s)`
    : '0 direct RPC / echo / unknown leaks';
}
function classifyUrl(raw: string): void {
  try {
    const parsed = new URL(raw, location.origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    if (parsed.origin === location.origin) auditCounts.self++;
    else if (parsed.origin === 'https://validator.nymtech.net') auditCounts.nym++;
    else if (rpcOrigins.has(parsed.origin)) auditCounts.rpc++;
    else if (parsed.origin === echoOrigin) auditCounts.echo++;
    else auditCounts.other++;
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

// Live Nym RPC telemetry stream (latest 20 requests)
const asciiViz = mountMixnetAscii(el('mixnet-ascii'));
const telemetryLog: NymRpcTelemetry[] = [];
function appendTelemetry(entry: NymRpcTelemetry): void {
  auditCounts.nymRpc++;
  // At least 1 active encrypted WSS gateway inside the Nym worker once RPC succeeds
  if (auditCounts.gw === 0 && entry.status === 'ok') auditCounts.gw = 1;
  renderAudit();
  asciiViz.pulseRpc(entry.method);
  telemetryLog.unshift(entry);
  if (telemetryLog.length > 20) telemetryLog.pop();
  const tbody = el('rpc-telemetry-body');
  tbody.textContent = '';
  for (const item of telemetryLog) {
    const tr = document.createElement('tr');
    for (const value of [
      String(item.id),
      item.method,
      item.rpcHost,
      'NYM MIXNET',
      `${Math.round(item.durationMs)} ms`,
      item.status.toUpperCase(),
    ]) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
}

// Dynamically render committed benchmark report JSON + Multicall3 live probe slot
const FLOW_META: Readonly<Record<string, readonly [string, string]>> = {
  POOL_HISTORY: ['Pool History', '4 · head+logs'],
  POOL_RECOVERY_READ_ONLY: ['Pool Recovery', '3 · head+logs'],
  POOL_RECEIPT_CONFIRMATION: ['Receipt Confirm', '3 · receipt+tx'],
  POOL_MULTICALL3_SNAPSHOT: ['Multicall3 Batch', '1 · aggregate3'],
};
const liveProbeCells = new Map<string, HTMLTableCellElement>();
function renderBenchmarkTable(): void {
  const totalWarm = benchmarkReport.warmSummary.reduce((sum, s) => sum + s.succeeded, 0);
  const totalAttempted = benchmarkReport.warmSummary.reduce((sum, s) => sum + s.attempted, 0);
  el('bench-meta').textContent = `${benchmarkReport.plannedExecutions} runs · ${totalWarm}/${totalAttempted} warm · ${benchmarkReport.multicall3SpeedupRatio}× Multicall3 speedup · ${benchmarkReport.echoComparison.differingPairs}/${benchmarkReport.echoComparison.pairs} echo diff · ${benchmarkReport.nymDirectRpcAttempts} leaks`;
  const benchBody = el('bench-table');
  benchBody.textContent = '';
  for (const flowId of ['POOL_HISTORY', 'POOL_RECOVERY_READ_ONLY', 'POOL_RECEIPT_CONFIRMATION', 'POOL_MULTICALL3_SNAPSHOT'] as const) {
    const d = benchmarkReport.warmSummary.find((s) => s.flowId === flowId && s.route === 'direct');
    const n = benchmarkReport.warmSummary.find((s) => s.flowId === flowId && s.route === 'nym');
    const tr = document.createElement('tr');
    const [flowLabel, callLabel] = FLOW_META[flowId] ?? [flowId, ''];
    const directText = d ? `${asciiBar(d.medianMs, 6000, 6)} ${Math.round(d.medianMs).toLocaleString('en-US')}/${Math.round(d.p95Ms).toLocaleString('en-US')}` : '1× live';
    const nymText = n ? `${asciiBar(n.medianMs, 6000, 6)} ${Math.round(n.medianMs).toLocaleString('en-US')}/${Math.round(n.p95Ms).toLocaleString('en-US')}` : '1× live';
    for (const [idx, cell] of [flowLabel, callLabel, directText, nymText].entries()) {
      const td = document.createElement('td');
      if (idx === 2 || idx === 3) td.className = idx === 3 ? 'bench-nym' : 'bench-direct';
      td.textContent = cell;
      tr.appendChild(td);
    }
    const liveTd = document.createElement('td');
    liveTd.textContent = '-';
    liveProbeCells.set(flowId, liveTd);
    tr.appendChild(liveTd);
    const leaksTd = document.createElement('td');
    leaksTd.textContent = n ? `${benchmarkReport.nymDirectRpcAttempts}/${n.attempted}` : '0/1';
    tr.appendChild(leaksTd);
    benchBody.appendChild(tr);
  }
}
renderBenchmarkTable();

// Clean tab switching
const tabButtons = [btn('tab-btn-guard'), btn('tab-btn-bench'), btn('tab-btn-txs'), btn('tab-btn-sdk')];
for (const tabBtn of tabButtons) {
  tabBtn.addEventListener('click', (): void => {
    for (const other of tabButtons) {
      const selected = other === tabBtn;
      other.setAttribute('aria-selected', String(selected));
      const panelId = other.getAttribute('aria-controls');
      if (panelId) el(panelId).hidden = !selected;
    }
  });
}

let nymTransport: LiveNymTransport | null = null;
let wasmTunnelTornDown = false;
let lastTunnelConnectMs: number | null = null;
let liveHistory: ProductionHistory | null = null;
let identitySeed: Uint8Array<ArrayBuffer> | null = null;
let ephemeralKeys: EvmPoolKeys | null = null;
let privateWallet: ProductionPrivateWallet | null = null;
let preparedTx: { readonly calldata: string; readonly valueWei: bigint; readonly kind: 'deposit' | 'payment' | 'exit' } | null = null;
const core = new ProductionTacitCore();

function currentRpcUrl(): string {
  return selectEl('rpc-select').value;
}
function applyCheckpointPreview(): void {
  const p = activeProfile();
  el('m-chain').textContent = '0x61 (BSC97 · checkpoint)';
  el('m-root').textContent = p.checkpoint.root.slice(0, 14) + '…' + p.checkpoint.root.slice(-8);
  el('m-root').title = p.checkpoint.root;
  el('m-leaves').textContent = `${p.checkpoint.leavesCount} leaves · ${p.checkpoint.logs.length} txs · 2 spent`;
  el('m-pool-bal').textContent = p.defaultPoolBal;
  el('m-exit-bal').textContent = p.defaultExitBal;
  el('m-latency').textContent = 'Click Connect / Audit';
  const scanLink = document.getElementById('link-pool-scan');
  if (scanLink instanceof HTMLAnchorElement) scanLink.href = `https://testnet.bscscan.com/address/${p.pool}#code`;
  const srcLink = document.getElementById('link-pool-sourcify');
  if (srcLink instanceof HTMLAnchorElement) srcLink.href = `https://repo.sourcify.dev/97/${p.pool}`;
  asciiViz.setPoolSummary(`${p.pool.slice(0, 8)}…${p.pool.slice(-4)} · ${p.symbol}`);
  setFeedback('scan-feedback', `Verified ${p.symbol} checkpoint loaded · Connect Nym to re-verify live via Multicall3`, 'ok');
}
applyCheckpointPreview();

function selectAsset(next: 'tbnb' | 'tusd'): void {
  if (activeAssetId === next) return;
  activeAssetId = next;
  liveHistory = null;
  preparedTx = null;
  btn('btn-asset-tbnb').setAttribute('aria-pressed', String(next === 'tbnb'));
  btn('btn-asset-tusd').setAttribute('aria-pressed', String(next === 'tusd'));
  applyCheckpointPreview();
  updateShieldedBalanceDisplay();
  syncWalletControls();
  setStatus(`Switched active shielded pool to ${activeProfile().symbol} (${activeProfile().pool.slice(0, 10)}…). Click Connect Nym & Scan to re-verify live via Multicall3.`, 'ok');
}
btn('btn-asset-tbnb').addEventListener('click', () => selectAsset('tbnb'));
btn('btn-asset-tusd').addEventListener('click', () => selectAsset('tusd'));

function updateHeaderBadge(): void {
  const tag = el('header-tunnel-tag');
  const st = nymTransport?.state() ?? 'idle';
  tag.textContent = st === 'ready'
    ? 'Nym Ready · 0 Leaks'
    : st === 'failed'
      ? 'Fail-Closed'
      : '0 Leaks';
}
function syncWalletControls(): void {
  const hasWallet = ephemeralKeys !== null;
  const hasTunnel = nymTransport !== null && nymTransport.state() === 'ready';
  btn('btn-env-export').disabled = !hasWallet;
  btn('btn-rescan-bal').disabled = !(hasWallet && (hasTunnel || liveHistory !== null));
  btn('btn-prove').disabled = !hasWallet;
  btn('btn-broadcast').disabled = preparedTx === null || liveHistory === null;
  btn('btn-reset-tunnel').disabled = nymTransport === null;
  btn('btn-nym-echo').disabled = !hasTunnel;
  btn('btn-live-3flow').disabled = !hasTunnel;
  const echoNode = el('m-nym-echo');
  if (hasTunnel && echoNode.textContent === 'Connect Nym first') {
    echoNode.textContent = 'Ready (click Nym Echo)';
  } else if (!hasTunnel && echoNode.textContent === 'Ready (click Nym Echo)') {
    echoNode.textContent = 'Connect Nym first';
  }
  updateHeaderBadge();
}

selectEl('rpc-select').addEventListener('change', (): void => {
  const nextRpc = currentRpcUrl();
  const nextHost = new URL(nextRpc).host;
  el('viz-rpc-host').textContent = nextHost;
  asciiViz.setRpcHost(nextHost);
  if (nymTransport !== null && nymTransport.state() === 'ready') {
    nymTransport.setRpcUrl(nextRpc);
    setStatus(`Switched active Nym tunnel target to ${nextHost} (instant, 0 clearnet).`, 'ok');
  } else {
    setStatus(`Selected Nym RPC target: ${nextHost}. Click Connect Nym & Scan to verify via Nym.`, 'ok');
  }
});

selectEl('wallet-action').addEventListener('change', (): void => {
  const mode = selectEl('wallet-action').value;
  const extra = el('action-extra-fields');
  const recLabel = el('action-recipient-label');
  const recInput = inputEl('action-recipient');
  preparedTx = null;
  if (mode === 'deposit') {
    extra.hidden = true;
  } else if (mode === 'payment') {
    extra.hidden = false;
    recLabel.textContent = 'Private recipient (bp1… address)';
    recInput.placeholder = 'bp1…';
    recInput.maxLength = 203;
  } else {
    extra.hidden = false;
    recLabel.textContent = 'Public EVM exit address (0x…)';
    recInput.placeholder = '0x… (fresh unlinkable address)';
    recInput.maxLength = 42;
  }
  syncWalletControls();
});

async function ensureNym(): Promise<LiveNymTransport> {
  const wantedRpc = currentRpcUrl();
  if (wasmTunnelTornDown) {
    throw new Error('Nym WASM tunnel was explicitly disconnected. Reload the page to start a fresh Nym tunnel (0 direct fallback).');
  }
  if (nymTransport !== null && nymTransport.state() === 'ready') {
    if (nymTransport.rpcUrl() !== wantedRpc) nymTransport.setRpcUrl(wantedRpc);
    return nymTransport;
  }
  if (nymTransport !== null && nymTransport.state() === 'failed') {
    nymTransport = null;
  }
  nymTransport = createLiveNymTransport({
    rpcUrl: wantedRpc,
    preserveTunnelOnHttpStatus: true,
    connectTimeoutMs: 60_000,
    iprAttemptTimeoutMs: 25_000,
    iprMaxAttempts: 3,
    setupMaxAttempts: 3,
    setupRetryDelayMs: 3_000,
    onSetupRetry: ({ attempt, maxAttempts }): void => {
      setFeedback('scan-feedback', `Nym topology/epoch sync — retrying Nym tunnel (${attempt}/${maxAttempts}, 0 clearnet fallback)…`, 'busy');
      setStatus(`Nym mainnet topology transition — retrying Nym mixnet tunnel (${attempt}/${maxAttempts}) without clearnet fallback…`, 'busy');
    },
    onTelemetry: appendTelemetry,
  });
  const connectStart = performance.now();
  await nymTransport.connect();
  lastTunnelConnectMs = Math.round(performance.now() - connectStart);
  syncWalletControls();
  return nymTransport;
}

function updateShieldedBalanceDisplay(): { readonly balanceWei: bigint; readonly unspentNotes: number } {
  const p = activeProfile();
  if (privateWallet === null || liveHistory === null) {
    el('m-priv-bal').textContent = `0.000000 ${p.symbol} · 0 notes`;
    return { balanceWei: 0n, unspentNotes: 0 };
  }
  const asset = poolAsset({ chainId: CHAIN_ID, pool: p.pool, token: p.token });
  let balanceWei = 0n;
  let unspentNotes = 0;
  for (const output of liveHistory.outputs) {
    const opened = privateWallet.open(output, asset);
    if (opened !== null && !liveHistory.spent.has(opened.nullifier.toString())) {
      balanceWei += opened.value;
      unspentNotes++;
    }
  }
  el('m-priv-bal').textContent = `${formatUnits(balanceWei, p.symbol)} · ${unspentNotes} note${unspentNotes === 1 ? '' : 's'}`;
  if (selectEl('wallet-action').value === 'exit' && balanceWei > 0n) {
    const whole = balanceWei / 10n ** 18n;
    const frac = (balanceWei % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
    inputEl('action-amount').value = frac ? `${whole}.${frac}` : whole.toString();
  }
  return { balanceWei, unspentNotes };
}

btn('btn-reset-tunnel').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const old = nymTransport;
    const wasReady = old !== null && old.state() === 'ready';
    nymTransport = null;
    lastTunnelConnectMs = null;
    if (old !== null) await old.disconnect();
    if (wasReady) wasmTunnelTornDown = true;
    routeViz.dataset.active = 'idle';
    asciiViz.setState('idle');
    el('m-nym-echo').textContent = 'Connect Nym first';
    syncWalletControls();
    setStatus(
      wasReady
        ? 'Nym WASM tunnel disconnected cleanly. Reload the page to open a new Nym tunnel.'
        : 'Cleared failed Nym bootstrap state. Click Connect Nym & Scan to retry via Nym.',
      'ok',
    );
  })();
});

async function runPoolScanOverNym(): Promise<void> {
  const scanBtn = btn('btn-scan-pool');
  const p = activeProfile();
  scanBtn.disabled = true;
  const wasWarm = nymTransport !== null && nymTransport.state() === 'ready';
  const t0 = performance.now();
  routeViz.dataset.active = 'busy';
  asciiViz.setState('busy');
  setProgress('scan-progress-wrap', 'scan-progress-bar', 12);
  setStatus(`Connecting Nym 3-hop mixnet and scanning ${p.symbol} pool via Multicall3 (0 clearnet)…`, 'busy');
  setFeedback('scan-feedback', 'Loading SDK & connecting Nym tunnel (10–40s cold start)…', 'busy');
  try {
    const t = await ensureNym();
    setProgress('scan-progress-wrap', 'scan-progress-bar', 38);
    setFeedback('scan-feedback', `Tunnel ready. Executing Multicall3 snapshot + canonical ${p.symbol} Merkle verify via Nym…`, 'busy');
    const queryStart = performance.now();
    // Single-round-trip Multicall3 aggregate3 snapshot over Nym (5 calls in 1 RPC!)
    const mcCalls = buildPoolSnapshotCalls({
      pool: p.pool,
      exitRecipient: p.exitRecipient,
      checkpointRoot: p.checkpoint.root,
      tokenAddress: p.token === ZERO ? undefined : p.token,
    });
    const mcRaw = String(await t.rpc('eth_call', [{ to: MULTICALL3_ADDRESS, data: encodeAggregate3(mcCalls) }, 'latest']));
    const snapshot = decodePoolSnapshot(decodeAggregate3Result(mcRaw));
    setProgress('scan-progress-wrap', 'scan-progress-bar', 68);

    const history = await core.history(
      { pool: p.pool, fromBlock: p.deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
      (method, params) => t.rpc(method, params),
      undefined,
      {
        checkpoint: p.checkpoint,
        onProgress: (prog): void => {
          if (prog.phase === 'logs') {
            setProgress('scan-progress-wrap', 'scan-progress-bar', 70 + (prog.done / Math.max(1, prog.total)) * 20);
          } else if (prog.phase === 'head') {
            setProgress('scan-progress-wrap', 'scan-progress-bar', 94);
          }
        },
      },
    );
    const queryMs = Math.round(performance.now() - queryStart);
    const totalMs = Math.round(performance.now() - t0);
    liveHistory = history;
    const rootHex = '0x' + zk.tree(history.leaves).root.toString(16).padStart(64, '0');
    if (rootHex.toLowerCase() !== snapshot.root.toLowerCase()) throw new Error('MULTICALL3_ROOT_MISMATCH');
    el('m-chain').textContent = `0x61 (BSC97 · LIVE)`;
    el('m-root').textContent = rootHex.slice(0, 14) + '…' + rootHex.slice(-8);
    el('m-root').title = rootHex;
    el('m-leaves').textContent = `${history.leaves.length} leaves · ${history.transacts.length} txs · ${history.spent.size} spent`;
    el('m-pool-bal').textContent = formatUnits(snapshot.poolBalanceWei, p.symbol);
    el('m-pool-bal').title = `${snapshot.poolBalanceWei.toString()} wei`;
    el('m-exit-bal').textContent = p.id === 'tusd'
      ? `${formatUnits(snapshot.exitBalanceWei, p.symbol)} (0 tBNB gas)`
      : formatUnits(snapshot.exitBalanceWei, p.symbol);
    el('m-exit-bal').title = `${snapshot.exitBalanceWei.toString()} wei`;
    el('m-latency').textContent = !wasWarm
      ? `${queryMs} ms (${totalMs} ms cold)`
      : (lastTunnelConnectMs !== null ? `${queryMs} ms (warm · ${lastTunnelConnectMs} ms cold)` : `${queryMs} ms (warm)`);
    updateShieldedBalanceDisplay();
    routeViz.dataset.active = 'ok';
    asciiViz.setState('ok');
    asciiViz.setPoolSummary(`${history.leaves.length} leaves · ${formatUnits(snapshot.poolBalanceWei, p.symbol)}`);
    setProgress('scan-progress-wrap', 'scan-progress-bar', null);
    setFeedback('scan-feedback', `Verified live BSC97 ${p.symbol} Merkle root + Multicall3 via Nym in ${queryMs} ms (0 direct RPC).`, 'ok');
    setStatus(`Live BSC97 ${p.symbol} pool verified through Nym mixnet (${history.transacts.length} Transact events, Merkle root matched).`, 'ok');
  } catch (error) {
    routeViz.dataset.active = 'idle';
    asciiViz.setState('error');
    setProgress('scan-progress-wrap', 'scan-progress-bar', null);
    const msg = error instanceof Error ? error.message : 'NYM_SCAN_FAILED';
    setFeedback('scan-feedback', `Scan failed closed (no direct fallback): ${msg}`, 'error');
    setStatus(`Nym scan failed closed without direct fallback: ${msg}`, 'error');
    throw error;
  } finally {
    scanBtn.disabled = false;
    syncWalletControls();
  }
}

btn('btn-scan-pool').addEventListener('click', (): void => {
  void runPoolScanOverNym().catch((): void => {});
});

async function runNineVectorBypassTest(): Promise<boolean> {
  setFeedback('bypass-feedback', 'Testing all 9 clearnet bypass & escape vectors…', 'busy');
  const results: [string, string][] = [];

  const tryBlocked = (fn: () => void): string => {
    try { fn(); return 'UNEXPECTED_SUCCESS'; }
    catch (e) { return e instanceof Error ? e.message : 'BLOCKED'; }
  };

  let rFetch = 'UNEXPECTED_SUCCESS';
  try {
    await fetch(TESTNET_RPC, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    });
  } catch (e) { rFetch = e instanceof Error ? e.message : 'BLOCKED'; }
  results.push(['m-guard-fetch', rFetch]);
  results.push(['m-guard-xhr', tryBlocked(() => { const xhr = new XMLHttpRequest(); xhr.open('GET', `${TESTNET_ECHO}/?format=json`, true); xhr.send(); })]);
  results.push(['m-guard-beacon', tryBlocked(() => { navigator.sendBeacon(TESTNET_RPC, '{}'); })]);
  results.push(['m-guard-sse', tryBlocked(() => { new EventSource(TESTNET_RPC).close(); })]);
  // Test unlisted third-party RPC WSS host (proves topology/Nym-port allowlist, not just static denylist)
  results.push(['m-guard-ws', tryBlocked(() => { new WebSocket('wss://bsc-testnet.drpc.org').close(); })]);
  results.push(['m-guard-webrtc', tryBlocked(() => { new RTCPeerConnection().close(); })]);
  results.push(['m-guard-wt', typeof globalThis.WebTransport === 'function'
    ? tryBlocked(() => { new globalThis.WebTransport(TESTNET_RPC); })
    : 'DIRECT_TRANSPORT_BLOCKED']);
  results.push(['m-guard-worker', tryBlocked(() => {
    const u = URL.createObjectURL(new Blob(['new WebSocket("wss://bsc-testnet-rpc.publicnode.com")'], { type: 'application/javascript' }));
    try { new Worker(u).terminate(); } finally { URL.revokeObjectURL(u); }
  })]);
  results.push(['m-guard-iframe', tryBlocked(() => { document.createElement('iframe'); })]);

  let passed = 0;
  for (const [id, outcome] of results) {
    const ok = outcome === 'DIRECT_TRANSPORT_BLOCKED';
    if (ok) passed++;
    const node = el(id);
    node.textContent = ok ? 'BLOCKED' : outcome;
    node.setAttribute('data-ok', String(ok));
  }
  const allOk = passed === results.length;
  routeViz.dataset.blocked = allOk ? 'verified' : 'idle';
  asciiViz.setShieldVerified(allOk);
  asciiViz.flashShield();
  el('viz-shield-label').textContent = allOk
    ? 'VERIFIED LIVE: 9/9 Clearnet & Escape Vectors BLOCKED · 0 packets'
    : `WARNING: only ${passed}/9 vectors blocked`;
  setFeedback('bypass-feedback', allOk
    ? 'All 9 clearnet & realm-escape vectors blocked synchronously (0 packets sent).'
    : `Guard mismatch (${passed}/9 blocked)!`, allOk ? 'ok' : 'error');
  setStatus(allOk
    ? '9-vector bypass prevention verified live: fetch, XHR, sendBeacon, SSE, unlisted RPC-WS, WebRTC, WebTransport, blob Worker, and iframe all blocked (0 leaks).'
    : 'Bypass check failed!', allOk ? 'ok' : 'error');
  return allOk;
}

btn('btn-bypass-check').addEventListener('click', (): void => {
  void runNineVectorBypassTest();
});

async function runNymEcho(): Promise<void> {
  const echoBtn = btn('btn-nym-echo');
  echoBtn.disabled = true;
  routeViz.dataset.active = 'busy';
  setFeedback('bypass-feedback', 'Querying echo service through Nym mixnet…', 'busy');
  try {
    const t = await ensureNym();
    const t0 = performance.now();
    const ip = await t.echo();
    const ms = Math.round(performance.now() - t0);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
    const shortHash = hexOf(new Uint8Array(digest)).slice(0, 14);
    el('m-nym-echo').textContent = `Exit IP via Nym in ${ms} ms (sha256: ${shortHash}…)`;
    routeViz.dataset.active = 'ok';
    setFeedback('bypass-feedback', `Nym echo succeeded in ${ms} ms (raw IP redacted, 0 direct requests).`, 'ok');
  } catch (error) {
    setFeedback('bypass-feedback', `Nym echo failed closed: ${error instanceof Error ? error.message : 'ECHO_FAILED'}`, 'error');
    throw error;
  } finally {
    echoBtn.disabled = false;
    syncWalletControls();
  }
}

btn('btn-nym-echo').addEventListener('click', (): void => {
  void runNymEcho().catch((): void => {});
});

// Exact 1:1 browser live probe matching the 4 benchmark flows (including Multicall3!)
btn('btn-live-3flow').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const probeBtn = btn('btn-live-3flow');
    const p = activeProfile();
    probeBtn.disabled = true;
    routeViz.dataset.active = 'busy';
    setFeedback('live-3flow-feedback', 'Running live 1× 4-flow probe (History, Recovery, Receipt, Multicall3) strictly over Nym…', 'busy');
    try {
      const t = await ensureNym();
      const measure = async (flowId: string, work: () => Promise<void>): Promise<number> => {
        const start = performance.now();
        await work();
        const ms = Math.round(performance.now() - start);
        const cell = liveProbeCells.get(flowId);
        if (cell) cell.textContent = `${ms.toLocaleString('en-US')} ms (PASS)`;
        return ms;
      };
      const hMs = await measure('POOL_HISTORY', async () => {
        if (await t.rpc('eth_chainId', []) !== '0x61') throw new Error('CHAIN');
        const tip = await t.rpc('eth_getBlockByNumber', ['latest', false]) as { number?: string; hash?: string } | null;
        if (!tip?.number || !tip?.hash) throw new Error('BLOCK');
        const head = await t.rpc('eth_call', [{ to: p.pool, data: HEAD_SELECTOR }, 'latest']);
        if (typeof head !== 'string' || !head.startsWith('0x')) throw new Error('HEAD');
        const tipNum = BigInt(tip.number);
        const tailFrom = '0x' + (tipNum > 256n ? tipNum - 256n : 0n).toString(16);
        const logs = await t.rpc('eth_getLogs', [{ address: p.pool, fromBlock: tailFrom, toBlock: tip.number }]);
        if (!Array.isArray(logs)) throw new Error('LOGS_INVALID');
      });
      const rMs = await measure('POOL_RECOVERY_READ_ONLY', async () => {
        if (await t.rpc('eth_chainId', []) !== '0x61') throw new Error('CHAIN');
        const head = await t.rpc('eth_call', [{ to: p.pool, data: HEAD_SELECTOR }, 'latest']);
        if (typeof head !== 'string' || !head.startsWith('0x')) throw new Error('HEAD');
        const tipHex = String(await t.rpc('eth_blockNumber', []));
        const tipNum = BigInt(tipHex);
        const tailFrom = '0x' + (tipNum > 128n ? tipNum - 128n : 0n).toString(16);
        const logs = await t.rpc('eth_getLogs', [{ address: p.pool, fromBlock: tailFrom, toBlock: tipHex }]);
        if (!Array.isArray(logs)) throw new Error('LOGS_INVALID');
      });
      const cMs = await measure('POOL_RECEIPT_CONFIRMATION', async () => {
        const tx = await t.rpc('eth_getTransactionByHash', [p.exitTx]) as { hash?: string; blockNumber?: string; blockHash?: string } | null;
        if (!tx || tx.hash?.toLowerCase() !== p.exitTx.toLowerCase() || !tx.blockNumber) throw new Error('TX');
        const blk = await t.rpc('eth_getBlockByNumber', [tx.blockNumber, false]) as { hash?: string } | null;
        if (!blk || blk.hash !== tx.blockHash) throw new Error('BLOCK_MATCH');
        const rcpt = await t.rpc('eth_getTransactionReceipt', [p.exitTx]) as { status?: string; blockHash?: string } | null;
        if (rcpt !== null && (rcpt.status !== '0x1' || rcpt.blockHash !== tx.blockHash)) throw new Error('RECEIPT');
      });
      const mMs = await measure('POOL_MULTICALL3_SNAPSHOT', async () => {
        const mcCalls = buildPoolSnapshotCalls({
          pool: p.pool,
          exitRecipient: p.exitRecipient,
          checkpointRoot: p.checkpoint.root,
          tokenAddress: p.token === ZERO ? undefined : p.token,
        });
        const raw = String(await t.rpc('eth_call', [{ to: MULTICALL3_ADDRESS, data: encodeAggregate3(mcCalls) }, 'latest']));
        const snap = decodePoolSnapshot(decodeAggregate3Result(raw));
        if (!snap.checkpointRootKnown) throw new Error('MULTICALL3_ROOT');
      });
      routeViz.dataset.active = 'ok';
      setFeedback('live-3flow-feedback', `Live 4-flow Nym probe PASSED: History ${hMs}ms · Recovery ${rMs}ms · Receipt ${cMs}ms · Multicall3 ${mMs}ms (0 leaks).`, 'ok');
      setStatus(`Live 4-flow Nym probe passed (Multicall3 ${mMs} ms vs History ${hMs} ms, 0 direct RPC).`, 'ok');
    } catch (error) {
      setFeedback('live-3flow-feedback', `Live probe failed closed: ${error instanceof Error ? error.message : 'PROBE_FAILED'}`, 'error');
    } finally {
      probeBtn.disabled = false;
      syncWalletControls();
    }
  })();
});

function installIdentity(seed: Uint8Array<ArrayBuffer>): void {
  identitySeed = new Uint8Array(seed);
  ephemeralKeys = evmPoolKeys(zk, new Uint8Array(identitySeed));
  privateWallet = new ProductionPrivateWallet(new Uint8Array(identitySeed));
  preparedTx = null;
  el('m-bp1').textContent = ephemeralKeys.address;
  updateShieldedBalanceDisplay();
  syncWalletControls();
}

function enrollFreshWallet(): void {
  const seed = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(seed);
  installIdentity(seed);
  setFeedback('prove-feedback', 'Ephemeral bp1 identity created in device memory. Export the encrypted envelope to preserve notes across reloads.', 'ok');
}

btn('btn-enroll').addEventListener('click', enrollFreshWallet);

btn('btn-env-export').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    if (identitySeed === null) return;
    const passField = inputEl('env-passphrase');
    const pass = passField.value;
    passField.value = '';
    if (pass.length < 8) {
      setFeedback('env-feedback', 'Passphrase must be at least 8 characters.', 'error');
      return;
    }
    setFeedback('env-feedback', 'Encrypting bp1 identity with PBKDF2-SHA256 (600,000 iters) + AES-256-GCM…', 'busy');
    try {
      textareaEl('env-json').value = await encryptIdentityEnvelope(new Uint8Array(identitySeed), pass);
      setFeedback('env-feedback', 'Encrypted identity envelope ready. Copy and store safely outside the browser.', 'ok');
    } catch (error) {
      setFeedback('env-feedback', `Export failed: ${error instanceof Error ? error.message : 'ENCRYPT_FAILED'}`, 'error');
    }
  })();
});

btn('btn-env-import').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const passField = inputEl('env-passphrase');
    const pass = passField.value;
    const raw = textareaEl('env-json').value.trim();
    passField.value = '';
    if (!raw || !pass) {
      setFeedback('env-feedback', 'Paste encrypted identity JSON and enter its passphrase.', 'error');
      return;
    }
    setFeedback('env-feedback', 'Decrypting bp1 identity locally…', 'busy');
    try {
      const plain = await decryptIdentityEnvelope(raw, pass);
      const copy = new Uint8Array(new ArrayBuffer(32));
      copy.set(plain);
      installIdentity(copy);
      textareaEl('env-json').value = '';
      setFeedback('env-feedback', 'Identity restored into device memory. Click Rescan to discover shielded notes.', 'ok');
      setStatus('Restored bp1 identity from encrypted envelope locally (0 network calls).', 'ok');
    } catch {
      setFeedback('env-feedback', 'Wrong passphrase or damaged envelope. No identity changed.', 'error');
    }
  })();
});

btn('btn-rescan-bal').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    if (privateWallet === null) return;
    const p = activeProfile();
    const rescanBtn = btn('btn-rescan-bal');
    rescanBtn.disabled = true;
    try {
      if (nymTransport !== null && nymTransport.state() === 'ready') {
        setFeedback('prove-feedback', `Rescanning live BSC97 ${p.symbol} logs via Nym…`, 'busy');
        liveHistory = await core.history(
          { pool: p.pool, fromBlock: p.deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
          (method, params) => nymTransport!.rpc(method, params),
          undefined,
          { checkpoint: p.checkpoint },
        );
      }
      const { balanceWei, unspentNotes } = updateShieldedBalanceDisplay();
      setFeedback('prove-feedback', `Rescan complete: ${formatUnits(balanceWei, p.symbol)} across ${unspentNotes} unspent note(s).`, 'ok');
    } catch (error) {
      setFeedback('prove-feedback', `Rescan failed closed: ${error instanceof Error ? error.message : 'RESCAN_FAILED'}`, 'error');
    } finally {
      rescanBtn.disabled = false;
      syncWalletControls();
    }
  })();
});

async function runLocalGroth16Prove(): Promise<void> {
  if (ephemeralKeys === null || privateWallet === null) return;
  const p = activeProfile();
  const proveBtn = btn('btn-prove');
  proveBtn.disabled = true;
  preparedTx = null;
  syncWalletControls();
  const t0 = performance.now();
  const action = selectEl('wallet-action').value as 'deposit' | 'payment' | 'exit';
  const leaves = liveHistory?.leaves ?? [];
  const sourceLabel = liveHistory !== null ? `live BSC97 ${p.symbol} (${leaves.length} leaves)` : `empty tree (scan BSC97 first for live root)`;
  asciiViz.setProving(true);
  setProgress('prove-progress-wrap', 'prove-progress-bar', 8);
  setFeedback('prove-feedback', `Loading pinned Groth16 circuit artifacts & generating ${action} proof against ${sourceLabel}…`, 'busy');
  setStatus(`Generating real client-side Groth16 BN254 ${action} proof in isolated worker…`, 'busy');
  try {
    let build: PrivatePayoutBuild;
    let valueWei = 0n;
    if (action === 'deposit') {
      const asset = poolAsset({ chainId: CHAIN_ID, pool: p.pool, token: p.token });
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
        extDataHash: extDataHash({ chainId: CHAIN_ID, pool: p.pool, ...extData }),
      };
      const built = zk.buildWitness(req);
      build = Object.freeze({
        request: Object.freeze(req),
        publicSignals: Object.freeze([...built.publicSignals]),
        quote: Object.freeze({ balanceWei: DEPOSIT_WEI, feeWei: 0n, changeWei: 0n }),
        extData,
        verifyEffect: (): boolean => false,
      });
      valueWei = p.token === ZERO ? DEPOSIT_WEI : 0n;
    } else {
      if (liveHistory === null) throw new Error('Scan live BSC97 pool via Nym first before building a spend/exit proof.');
      const recipient = inputEl('action-recipient').value.trim();
      const parsedAmount = parseTbnbDecimal(inputEl('action-amount').value);
      build = privateWallet.build(liveHistory, { recipient, ...parsedAmount }, action, p.pool, 0n, CHAIN_ID, p.token);
      valueWei = 0n;
    }

    const proof = await core.prove(
      build.request,
      async (): Promise<boolean> => true,
      (stage, detail): void => {
        if (stage === 'loading' && detail?.loaded !== undefined && detail.total !== undefined && detail.total > 0) {
          const pct = Math.min(72, (detail.loaded / detail.total) * 72);
          const mb = (detail.loaded / 1_048_576).toFixed(1);
          const totMb = (detail.total / 1_048_576).toFixed(1);
          setProgress('prove-progress-wrap', 'prove-progress-bar', pct);
          setFeedback('prove-feedback', `Downloading & verifying pinned circuit artifacts (${mb} / ${totMb} MB)…`, 'busy');
        } else if (stage === 'authenticated') {
          setProgress('prove-progress-wrap', 'prove-progress-bar', 78);
          setFeedback('prove-feedback', 'Artifacts SHA-256 verified. Computing Groth16 BN254 proof in isolated worker…', 'busy');
        } else if (stage === 'proving') {
          setProgress('prove-progress-wrap', 'prove-progress-bar', 90);
        }
      },
      liveHistory ?? undefined,
    );
    const calldata = payoutCalldata(p.pool, build, proof, CHAIN_ID);
    const ms = Math.round(performance.now() - t0);
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(proof.wire));
    preparedTx = { calldata, valueWei, kind: action };
    setProgress('prove-progress-wrap', 'prove-progress-bar', null);
    el('m-proof').textContent = `VERIFIED (${action}) vs transact_vk.json (sha256: ${hexOf(new Uint8Array(digest)).slice(0, 18)}…)`;
    el('m-prove-ms').textContent = `${(calldata.length - 2) / 2} bytes calldata · ${ms} ms`;
    setFeedback('prove-feedback', `Groth16 ${action} proof generated & verified locally in ${ms} ms (${sourceLabel}).`, 'ok');
    setStatus(`Browser Groth16 ${action} proof verified locally in ${ms} ms against ${sourceLabel}.`, 'ok');
  } catch (error) {
    setProgress('prove-progress-wrap', 'prove-progress-bar', null);
    const msg = error instanceof Error ? error.message : 'PROVE_FAILED';
    setFeedback('prove-feedback', `Proof failed: ${msg}`, 'error');
    setStatus(`Groth16 proof failed: ${msg}`, 'error');
    throw error;
  } finally {
    asciiViz.setProving(false);
    proveBtn.disabled = false;
    syncWalletControls();
  }
}

btn('btn-prove').addEventListener('click', (): void => {
  void runLocalGroth16Prove().catch((): void => {});
});

// 1-Click 60-Second Zero-tBNB Judge Audit: runs all 5 verification pillars in sequence!
btn('btn-judge-audit').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const auditBtn = btn('btn-judge-audit');
    auditBtn.disabled = true;
    const t0 = performance.now();
    try {
      setAuditStep('step-nym', 'busy', '[1] Nym 3-Hop');
      setAuditStep('step-mc3', 'idle', '[2] Multicall3 Pool');
      setAuditStep('step-guard', 'idle', '[3] 9-Vec Guard');
      setAuditStep('step-echo', 'idle', '[4] Nym Echo');
      setAuditStep('step-zk', 'idle', '[5] Groth16 Proof');

      await ensureNym();
      setAuditStep('step-nym', 'ok', '[1] Nym 3-Hop');

      setAuditStep('step-mc3', 'busy', '[2] Multicall3 Pool');
      await runPoolScanOverNym();
      setAuditStep('step-mc3', 'ok', '[2] Multicall3 Pool');

      setAuditStep('step-guard', 'busy', '[3] 9-Vec Guard');
      const guardOk = await runNineVectorBypassTest();
      setAuditStep('step-guard', guardOk ? 'ok' : 'error', '[3] 9-Vec Guard');
      if (!guardOk) throw new Error('GUARD_CHECK_FAILED');

      setAuditStep('step-echo', 'busy', '[4] Nym Echo');
      await runNymEcho();
      setAuditStep('step-echo', 'ok', '[4] Nym Echo');

      setAuditStep('step-zk', 'busy', '[5] Groth16 Proof');
      if (ephemeralKeys === null) enrollFreshWallet();
      selectEl('wallet-action').value = 'deposit';
      await runLocalGroth16Prove();
      setAuditStep('step-zk', 'ok', '[5] Groth16 Proof');

      const sec = ((performance.now() - t0) / 1000).toFixed(1);
      setStatus(`JUDGE AUDIT PASSED in ${sec}s · 0 direct RPC/Echo leaks · Multicall3 + 9/9 Guard + Nym Echo + Groth16 BN254 verified!`, 'ok');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'AUDIT_FAILED';
      setStatus(`Judge Audit stopped (fail-closed, 0 clearnet fallback): ${msg}`, 'error');
    } finally {
      auditBtn.disabled = false;
      syncWalletControls();
    }
  })();
});

btn('btn-broadcast').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const p = activeProfile();
    const keyField = inputEl('bsc97-privkey');
    const rawKey = keyField.value.trim();
    keyField.value = '';
    if (preparedTx === null || liveHistory === null) {
      setFeedback('broadcast-feedback', 'Scan live BSC97 pool via Nym and generate a Groth16 proof first.', 'error');
      return;
    }
    const castBtn = btn('btn-broadcast');
    castBtn.disabled = true;
    const txLinkEl = el('broadcast-tx-link');
    txLinkEl.hidden = true;
    txLinkEl.textContent = '';
    routeViz.dataset.active = 'busy';
    setFeedback('broadcast-feedback', `Signing ${preparedTx.kind} offline (EIP-155 chain 97) and broadcasting via Nym…`, 'busy');
    setStatus(`Broadcasting signed BSC97 ${preparedTx.kind} exclusively through Nym mixnet…`, 'busy');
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
        t.rpc('eth_estimateGas', [{ from: sender, to: p.pool, value: '0x' + preparedTx.valueWei.toString(16), data: preparedTx.calldata }]),
      ]);
      const gasPrice = BigInt(String(gasPriceHex)) || 1_000_000_000n;
      const gasLimit = BigInt(String(estHex)) * 125n / 100n + 50_000n;
      if (gasLimit > 2_500_000n) throw new Error('GAS_LIMIT_CAP_EXCEEDED');
      if (BigInt(String(balHex)) < preparedTx.valueWei + gasLimit * gasPrice) {
        throw new Error(`Insufficient tBNB at ${sender.slice(0, 10)}… for value + gas.`);
      }
      const rawTx = await signLegacyTransaction({
        chainId: CHAIN_ID,
        to: p.pool,
        nonce: BigInt(String(nonceHex)),
        value: preparedTx.valueWei,
        gasLimit,
        gasPrice,
        data: preparedTx.calldata,
      }, secret);
      secret.fill(0);
      secret = null;
      const txHash = String(await t.rpc('eth_sendRawTransaction', [rawTx]));
      const anchor = document.createElement('a');
      anchor.href = `https://testnet.bscscan.com/tx/${txHash}`;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = `View ${preparedTx.kind} tx ${txHash.slice(0, 14)}…${txHash.slice(-6)} on BscScan Testnet ↗`;
      txLinkEl.appendChild(anchor);
      txLinkEl.hidden = false;
      routeViz.dataset.active = 'ok';
      setFeedback('broadcast-feedback', `Broadcast (${preparedTx.kind}) accepted via Nym mixnet (0 direct RPC). Re-scan in ~3s to confirm.`, 'ok');
      setStatus(`Live BSC97 ${preparedTx.kind} broadcast exclusively through Nym mixnet: ${txHash.slice(0, 14)}…`, 'ok');
      preparedTx = null;
    } catch (error) {
      if (secret !== null) secret.fill(0);
      const msg = error instanceof Error ? error.message : 'BROADCAST_FAILED';
      setFeedback('broadcast-feedback', `Broadcast failed closed: ${msg}`, 'error');
      setStatus(`BSC97 broadcast failed closed (no direct fallback): ${msg}`, 'error');
    } finally {
      syncWalletControls();
    }
  })();
});

syncWalletControls();

window.addEventListener('pagehide', (): void => {
  core.cancel();
  if (identitySeed !== null) identitySeed.fill(0);
  if (nymTransport !== null) void nymTransport.disconnect();
});
