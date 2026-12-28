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
import {
  applySettledPaymentToHistory,
  createAgentWallet,
  createDemoAgentPoolState,
  encodeTacitPayUri,
  formatTokenAmount,
  parseTacitPayUri,
  verifyPrivateReceipt,
} from '../sdk/tacit-agent-pay.ts';
import type { AgentAssetSymbol, AgentStealthWallet, PrivatePaymentReceipt, TacitPayInvoice } from '../sdk/tacit-agent-pay.ts';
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
  readonly symbol: AgentAssetSymbol;
  readonly label: string;
  readonly pool: string;
  readonly token: string;
  readonly deployBlock: string;
  readonly throughBlock: string;
  readonly exitRecipient: string;
  readonly exitTx: string;
  readonly defaultPoolBal: string;
  readonly defaultExitBal: string;
  readonly quickChips: readonly string[];
  readonly checkpoint: {
    readonly throughBlock: string;
    readonly root: string;
    readonly leavesCount: number;
    readonly nullifiers: readonly string[];
    readonly logs: readonly unknown[];
  };
}

const POOL_PROFILES: Readonly<Record<'tbnb' | 'tusd', PoolAssetProfile>> = Object.freeze({
  tbnb: Object.freeze({
    id: 'tbnb',
    symbol: 'tBNB',
    label: 'BSC97 Native tBNB Pool',
    pool: BSC97_POOL_CHECKPOINT.pool,
    token: ZERO,
    deployBlock: '0x8ff90f1',
    throughBlock: BSC97_POOL_CHECKPOINT.throughBlock,
    exitRecipient: '0x1eb61ec0b51e87a880bc3b7ca162216bf17f9fd4',
    exitTx: '0x3fbaeb50b68fb1a5f661aadb3920b7da3fc5053dc7326b7af51ed1597c430139',
    defaultPoolBal: '0.000700 tBNB',
    defaultExitBal: '0.000300 tBNB',
    quickChips: ['0.0003', '0.0005', '0.001'],
    checkpoint: BSC97_POOL_CHECKPOINT,
  }),
  tusd: Object.freeze({
    id: 'tusd',
    symbol: 'tUSD',
    label: 'BSC97 BEP-20 tUSD Shielded Pool',
    pool: BSC97_BEP20_CHECKPOINT.pool,
    token: BSC97_BEP20_CHECKPOINT.bep20Contract,
    deployBlock: BSC97_BEP20_CHECKPOINT.deployBlock,
    throughBlock: BSC97_BEP20_CHECKPOINT.throughBlock,
    exitRecipient: BSC97_BEP20_CHECKPOINT.exitRecipient,
    exitTx: BSC97_BEP20_CHECKPOINT.gaslessExitTx,
    defaultPoolBal: '95.000000 tUSD',
    defaultExitBal: '29.000000 tUSD (0 tBNB gas)',
    quickChips: ['5', '10', '25'],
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
  return formatTokenAmount(weiInput, symbol);
}
function parseDecimalAmount(raw: string): { readonly amount: string; readonly amountWei: bigint } {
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
async function copyTextWithFeedback(trigger: HTMLButtonElement, text: string): Promise<void> {
  if (!text) return;
  const prev = trigger.textContent ?? 'Copy';
  try {
    await navigator.clipboard.writeText(text);
    trigger.textContent = 'Copied';
    setTimeout(() => { trigger.textContent = prev; }, 1400);
  } catch {
    trigger.textContent = 'Select & Copy';
    setTimeout(() => { trigger.textContent = prev; }, 1600);
  }
}

const statusBar = el('live-status');
const routeViz = el('route-viz');
const ribbonTag = el('ribbon-route-tag');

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
function setRibbonState(state: 'idle' | 'busy' | 'ok' | 'error', label: string): void {
  ribbonTag.dataset.state = state;
  ribbonTag.textContent = label;
}

// ─── Primary 3-Mode Workspace Switcher (Wallet / Agent P2P / Security Audit) ──
type WorkspaceMode = 'wallet' | 'agent' | 'audit';
const MODE_MAP: Readonly<Record<WorkspaceMode, { readonly btnId: string; readonly panelId: string }>> = {
  wallet: { btnId: 'mode-btn-wallet', panelId: 'mode-wallet' },
  agent: { btnId: 'mode-btn-agent', panelId: 'mode-agent' },
  audit: { btnId: 'mode-btn-audit', panelId: 'mode-audit' },
};
let activeMode: WorkspaceMode = 'wallet';
const asciiViz = mountMixnetAscii(el('mixnet-ascii'));

function switchMode(next: WorkspaceMode): void {
  activeMode = next;
  for (const [mode, ids] of Object.entries(MODE_MAP) as [WorkspaceMode, { btnId: string; panelId: string }][]) {
    const selected = mode === next;
    btn(ids.btnId).setAttribute('aria-selected', String(selected));
    el(ids.panelId).hidden = !selected;
  }
  if (next === 'audit') {
    requestAnimationFrame(() => { asciiViz.resize(); });
  }
}

for (const [mode, ids] of Object.entries(MODE_MAP) as [WorkspaceMode, { btnId: string; panelId: string }][]) {
  btn(ids.btnId).addEventListener('click', () => switchMode(mode));
}
btn('header-tunnel-tag').addEventListener('click', () => switchMode('audit'));
btn('btn-goto-agent-from-wallet').addEventListener('click', () => switchMode('agent'));

// ─── Live Browser Resource Auditor (PerformanceObserver) ──────────────────────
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
  el('header-tunnel-tag').setAttribute('data-leaked', String(totalLeaks > 0));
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

// ─── Live Nym RPC Telemetry Stream ────────────────────────────────────────────
const telemetryLog: NymRpcTelemetry[] = [];
function compactRpcHost(host: string): string {
  if (host.includes('publicnode.com')) return 'publicnode';
  if (host.includes('bnbchain.org')) return 'bnbchain';
  if (host.includes('ipify.org')) return 'ipify.org';
  return host;
}

function appendTelemetry(entry: NymRpcTelemetry): void {
  auditCounts.nymRpc++;
  if (auditCounts.gw === 0 && entry.status === 'ok') auditCounts.gw = 1;
  renderAudit();
  asciiViz.pulseRpc(entry.method);
  telemetryLog.unshift(entry);
  if (telemetryLog.length > 20) telemetryLog.pop();
  const tbody = el('rpc-telemetry-body');
  tbody.textContent = '';
  for (const item of telemetryLog) {
    const tr = document.createElement('tr');
    const cells: readonly [string, string | null][] = [
      [String(item.id), null],
      [item.method.replace(/^eth_/, ''), item.method],
      [compactRpcHost(item.rpcHost), item.rpcHost],
      ['Nym', 'Routed strictly via Nym 3-hop mixnet'],
      [`${Math.round(item.durationMs)} ms`, null],
      [item.status.toUpperCase(), null],
    ];
    for (const [value, title] of cells) {
      const td = document.createElement('td');
      td.textContent = value;
      if (title !== null) td.title = title;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
}

// ─── 4-Flow Benchmark Table ───────────────────────────────────────────────────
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
    const directText = d ? `${asciiBar(d.medianMs, 6000, 5)} ${Math.round(d.medianMs).toLocaleString('en-US')}/${Math.round(d.p95Ms).toLocaleString('en-US')}` : '1× live';
    const nymText = n ? `${asciiBar(n.medianMs, 6000, 5)} ${Math.round(n.medianMs).toLocaleString('en-US')}/${Math.round(n.p95Ms).toLocaleString('en-US')}` : '1× live';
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

// ─── Sub-Tab Wiring (Security Audit & Agent Dev Snippets) ─────────────────────
function wireTabGroup(buttonIds: readonly string[]): void {
  const buttons = buttonIds.map((id) => btn(id));
  for (const tabBtn of buttons) {
    tabBtn.addEventListener('click', (): void => {
      for (const other of buttons) {
        const selected = other === tabBtn;
        other.setAttribute('aria-selected', String(selected));
        const panelId = other.getAttribute('aria-controls');
        if (panelId) el(panelId).hidden = !selected;
      }
    });
  }
}
wireTabGroup(['tab-btn-guard', 'tab-btn-bench', 'tab-btn-txs', 'tab-btn-sdk']);
wireTabGroup(['agent-dev-tab-sdk', 'agent-dev-tab-mcp', 'agent-dev-tab-cli']);

for (const copyBtn of document.querySelectorAll<HTMLButtonElement>('[data-copy-target]')) {
  copyBtn.addEventListener('click', (): void => {
    const targetId = copyBtn.dataset.copyTarget;
    if (!targetId) return;
    const text = document.getElementById(targetId)?.textContent ?? '';
    void copyTextWithFeedback(copyBtn, text);
  });
}

// ─── Shared State ─────────────────────────────────────────────────────────────
let nymTransport: LiveNymTransport | null = null;
let wasmTunnelTornDown = false;
let lastTunnelConnectMs: number | null = null;
let liveHistory: ProductionHistory | null = null;
let identitySeed: Uint8Array<ArrayBuffer> | null = null;
let ephemeralKeys: EvmPoolKeys | null = null;
let privateWallet: ProductionPrivateWallet | null = null;
let preparedTx: { readonly pool: string; readonly calldata: string; readonly valueWei: bigint; readonly kind: 'deposit' | 'payment' | 'exit' } | null = null;
let assetEpoch = 0;
let agentEpoch = 0;
const core = new ProductionTacitCore();

function currentRpcUrl(): string {
  return selectEl('rpc-select').value;
}

function renderQuickChips(): void {
  const p = activeProfile();
  const host = el('amount-chips');
  host.textContent = '';
  for (const val of p.quickChips) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip-btn';
    chip.textContent = `${val} ${p.symbol}`;
    chip.addEventListener('click', () => {
      inputEl('action-amount').value = val;
    });
    host.appendChild(chip);
  }
}

function syncActionModeUi(): void {
  const p = activeProfile();
  const mode = selectEl('wallet-action').value as 'deposit' | 'payment' | 'exit';
  btn('act-btn-deposit').setAttribute('aria-pressed', String(mode === 'deposit'));
  btn('act-btn-payment').setAttribute('aria-pressed', String(mode === 'payment'));
  btn('act-btn-exit').setAttribute('aria-pressed', String(mode === 'exit'));

  const extra = el('action-extra-fields');
  const uriRow = el('action-uri-row');
  const recLabel = el('action-recipient-label');
  const recInput = inputEl('action-recipient');
  const amtLabel = el('action-amount-label');
  const helper = el('action-helper-text');
  amtLabel.textContent = `Amount (${p.symbol})`;

  helper.textContent = '';
  const lead = document.createElement('strong');
  if (mode === 'deposit') {
    extra.hidden = true;
    uriRow.hidden = true;
    lead.textContent = `Shield into ${p.symbol} pool: `;
    helper.appendChild(lead);
    helper.appendChild(document.createTextNode(
      p.id === 'tbnb'
        ? 'seals a 0.001 tBNB note owned strictly by your bp1 stealth key. Local proving requires 0 tBNB.'
        : 'seals a BEP-20 tUSD note owned strictly by your bp1 stealth key. Local proving requires 0 tBNB.',
    ));
  } else if (mode === 'payment') {
    extra.hidden = false;
    uriRow.hidden = false;
    recLabel.textContent = 'Recipient Stealth Address (bp1…)';
    recInput.placeholder = 'bp1…';
    recInput.maxLength = 203;
    lead.textContent = 'Anonymous in-pool transfer (bp1 → bp1): ';
    helper.appendChild(lead);
    helper.appendChild(document.createTextNode('zero sender, zero recipient, and zero amount visible on BSC. Change returns privately to your bp1 key.'));
  } else {
    extra.hidden = false;
    uriRow.hidden = true;
    recLabel.textContent = 'Fresh Public Exit Address (0x…)';
    recInput.placeholder = '0x… (fresh unlinkable address)';
    recInput.maxLength = 42;
    lead.textContent = 'Unlinkable exit to 0x address: ';
    helper.appendChild(lead);
    helper.appendChild(document.createTextNode('breaks on-chain link from your original deposit; BEP-20 relayer fees are bound inside the Groth16 proof.'));
  }
  renderQuickChips();
}

function refreshRequestUri(): void {
  if (ephemeralKeys === null) return;
  const p = activeProfile();
  const amtRaw = inputEl('req-uri-amount').value.trim() || (p.id === 'tusd' ? '5' : '0.0003');
  const memo = inputEl('req-uri-memo').value.trim() || 'private-invoice';
  try {
    const { amount, amountWei } = parseDecimalAmount(amtRaw);
    const uri = encodeTacitPayUri({
      schema: 'tacit-pay/1',
      invoiceId: 'req-' + p.id,
      chainId: 97,
      assetSymbol: p.symbol,
      pool: p.pool,
      token: p.token,
      to: ephemeralKeys.address,
      amount,
      amountWei: amountWei.toString(),
      memo,
      createdAt: new Date().toISOString(),
    });
    inputEl('req-uri-output').value = uri;
  } catch {
    inputEl('req-uri-output').value = 'Enter a valid positive amount';
  }
}

function applyCheckpointPreview(): void {
  const p = activeProfile();
  el('m-chain').textContent = '0x61 (BSC97 · checkpoint)';
  el('m-root').textContent = p.checkpoint.root.slice(0, 14) + '…' + p.checkpoint.root.slice(-8);
  el('m-root').title = p.checkpoint.root;
  el('m-leaves').textContent = `${p.checkpoint.leavesCount} leaves · ${p.checkpoint.logs.length} txs · ${p.checkpoint.nullifiers.length} spent`;
  el('m-pool-bal').textContent = p.defaultPoolBal;
  el('m-exit-bal').textContent = p.defaultExitBal;
  el('m-latency').textContent = 'Click Connect / Audit';
  el('wallet-pool-label').textContent = p.label;
  el('action-asset-badge').textContent = p.symbol;
  el('wallet-pool-summary').textContent = `Pool: ${p.defaultPoolBal} · ${p.checkpoint.leavesCount} leaves`;
  el('wallet-sync-badge').textContent = 'Checkpoint verified';
  inputEl('action-amount').value = p.quickChips[0] ?? '0.0003';
  inputEl('req-uri-amount').value = p.id === 'tusd' ? '5' : '0.0003';

  const scanLink = document.getElementById('link-pool-scan');
  if (scanLink instanceof HTMLAnchorElement) scanLink.href = `https://testnet.bscscan.com/address/${p.pool}#code`;
  const srcLink = document.getElementById('link-pool-sourcify');
  if (srcLink instanceof HTMLAnchorElement) srcLink.href = `https://repo.sourcify.dev/97/${p.pool}`;
  asciiViz.setPoolSummary(`${p.pool.slice(0, 8)}…${p.pool.slice(-4)} · ${p.symbol}`);
  setFeedback('scan-feedback', `Verified ${p.symbol} checkpoint loaded · Connect Nym to re-verify live via Multicall3`, 'ok');
  syncActionModeUi();
  refreshRequestUri();
}
applyCheckpointPreview();

function selectAsset(next: 'tbnb' | 'tusd'): void {
  if (activeAssetId === next) return;
  assetEpoch++;
  core.cancel();
  activeAssetId = next;
  liveHistory = null;
  preparedTx = null;
  btn('btn-asset-tbnb').setAttribute('aria-pressed', String(next === 'tbnb'));
  btn('btn-asset-tusd').setAttribute('aria-pressed', String(next === 'tusd'));
  setProgress('scan-progress-wrap', 'scan-progress-bar', null);
  setProgress('prove-progress-wrap', 'prove-progress-bar', null);
  el('m-proof').textContent = 'Not run';
  el('m-prove-ms').textContent = '-';
  el('prove-feedback').textContent = ephemeralKeys === null
    ? 'Step 1: Click Open Stealth Wallet on the left (0 tBNB required) to enable local Groth16 proving.'
    : '';
  el('broadcast-feedback').textContent = '';
  const txLink = el('broadcast-tx-link');
  txLink.hidden = true;
  txLink.textContent = '';
  applyCheckpointPreview();
  updateShieldedBalanceDisplay();
  syncWalletControls();
  setStatus(`Switched active shielded pool to ${activeProfile().symbol} (${activeProfile().pool.slice(0, 10)}…).`, 'ok');
}
btn('btn-asset-tbnb').addEventListener('click', () => selectAsset('tbnb'));
btn('btn-asset-tusd').addEventListener('click', () => selectAsset('tusd'));

function updateHeaderBadge(): void {
  const label = el('header-tunnel-label');
  const st = nymTransport?.state() ?? 'idle';
  label.textContent = st === 'ready'
    ? 'Nym Ready · 0 Leaks'
    : st === 'failed'
      ? 'Fail-Closed'
      : '0 Leaks';
}

function syncWalletControls(): void {
  const hasWallet = ephemeralKeys !== null;
  const hasTunnel = nymTransport !== null && nymTransport.state() === 'ready';
  btn('btn-copy-bp1').disabled = !hasWallet;
  btn('btn-req-uri-toggle').disabled = !hasWallet;
  btn('btn-env-export').disabled = !hasWallet;
  btn('btn-rescan-bal').disabled = !(hasWallet && (hasTunnel || liveHistory !== null));
  btn('btn-prove').disabled = !hasWallet;
  btn('btn-broadcast').disabled = preparedTx === null || liveHistory === null;
  const resetBtn = btn('btn-reset-tunnel');
  resetBtn.disabled = nymTransport === null;
  resetBtn.hidden = nymTransport === null;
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
    setStatus(`Selected Nym RPC target: ${nextHost}. Click Connect Nym to verify via mixnet.`, 'ok');
  }
});

for (const [btnId, mode] of [
  ['act-btn-deposit', 'deposit'],
  ['act-btn-payment', 'payment'],
  ['act-btn-exit', 'exit'],
] as const) {
  btn(btnId).addEventListener('click', () => {
    selectEl('wallet-action').value = mode;
    preparedTx = null;
    syncActionModeUi();
    syncWalletControls();
  });
}
selectEl('wallet-action').addEventListener('change', () => {
  preparedTx = null;
  syncActionModeUi();
  syncWalletControls();
});

btn('btn-copy-bp1').addEventListener('click', () => {
  if (ephemeralKeys !== null) void copyTextWithFeedback(btn('btn-copy-bp1'), ephemeralKeys.address);
});
btn('btn-req-uri-toggle').addEventListener('click', () => {
  const panel = el('req-uri-panel');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) refreshRequestUri();
});
inputEl('req-uri-amount').addEventListener('input', refreshRequestUri);
inputEl('req-uri-memo').addEventListener('input', refreshRequestUri);
btn('btn-copy-req-uri').addEventListener('click', () => {
  void copyTextWithFeedback(btn('btn-copy-req-uri'), inputEl('req-uri-output').value);
});

btn('btn-parse-uri').addEventListener('click', () => {
  try {
    const parsed = parseTacitPayUri(inputEl('action-uri-input').value);
    const targetAsset = parsed.assetSymbol === 'tUSD' ? 'tusd' : 'tbnb';
    if (activeAssetId !== targetAsset) selectAsset(targetAsset);
    selectEl('wallet-action').value = 'payment';
    syncActionModeUi();
    inputEl('action-recipient').value = parsed.to;
    inputEl('action-amount').value = parsed.amount;
    setFeedback('prove-feedback', `Loaded stealth invoice ${parsed.invoiceId} (${parsed.amount} ${parsed.assetSymbol} · ${parsed.memo}).`, 'ok');
  } catch (err) {
    setFeedback('prove-feedback', `Invalid stealth URI: ${err instanceof Error ? err.message : 'PARSE_ERROR'}`, 'error');
  }
});

// ─── Nym Mixnet Transport & Live Pool Scan ────────────────────────────────────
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
      setStatus(`Nym mainnet topology transition — retrying Nym tunnel (${attempt}/${maxAttempts}) with 0 clearnet fallback…`, 'busy');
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
    el('m-priv-bal').textContent = `0.000000 ${p.symbol}`;
    el('m-priv-notes').textContent = '0 unspent notes';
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
  el('m-priv-bal').textContent = formatUnits(balanceWei, p.symbol);
  el('m-priv-notes').textContent = `${unspentNotes} unspent note${unspentNotes === 1 ? '' : 's'}`;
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
    setRibbonState('idle', 'Nym Disconnected');
    el('m-nym-echo').textContent = 'Connect Nym first';
    syncWalletControls();
    setStatus(
      wasReady
        ? 'Nym WASM tunnel disconnected cleanly. Reload the page to open a fresh Nym tunnel.'
        : 'Cleared failed Nym bootstrap state. Click Connect Nym to retry.',
      'ok',
    );
  })();
});

async function runPoolScanOverNym(): Promise<void> {
  const scanBtn = btn('btn-scan-pool');
  const p = activeProfile();
  const epoch = assetEpoch;
  scanBtn.disabled = true;
  const wasWarm = nymTransport !== null && nymTransport.state() === 'ready';
  const t0 = performance.now();
  routeViz.dataset.active = 'busy';
  asciiViz.setState('busy');
  setRibbonState('busy', 'Connecting Nym…');
  setProgress('scan-progress-wrap', 'scan-progress-bar', 12);
  setStatus(`Connecting Nym 3-hop mixnet and verifying ${p.symbol} pool via Multicall3 (0 direct RPC)…`, 'busy');
  setFeedback('scan-feedback', 'Connecting Nym tunnel (10–40s cold start)…', 'busy');
  try {
    const t = await ensureNym();
    if (epoch !== assetEpoch) return;
    setProgress('scan-progress-wrap', 'scan-progress-bar', 40);
    setRibbonState('busy', 'Scanning via Nym…');
    setFeedback('scan-feedback', `Tunnel ready. Running Multicall3 snapshot + ${p.symbol} Merkle verify via Nym…`, 'busy');
    const queryStart = performance.now();
    const mcCalls = buildPoolSnapshotCalls({
      pool: p.pool,
      exitRecipient: p.exitRecipient,
      checkpointRoot: p.checkpoint.root,
      tokenAddress: p.token === ZERO ? undefined : p.token,
    });
    const mcRaw = String(await t.rpc('eth_call', [{ to: MULTICALL3_ADDRESS, data: encodeAggregate3(mcCalls) }, 'latest']));
    if (epoch !== assetEpoch) return;
    const snapshot = decodePoolSnapshot(decodeAggregate3Result(mcRaw));
    setProgress('scan-progress-wrap', 'scan-progress-bar', 70);

    const history = await core.history(
      { pool: p.pool, fromBlock: p.deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
      (method, params) => t.rpc(method, params),
      undefined,
      {
        checkpoint: p.checkpoint,
        onProgress: (prog): void => {
          if (epoch !== assetEpoch) return;
          if (prog.phase === 'logs') {
            setProgress('scan-progress-wrap', 'scan-progress-bar', 72 + (prog.done / Math.max(1, prog.total)) * 18);
          } else if (prog.phase === 'head') {
            setProgress('scan-progress-wrap', 'scan-progress-bar', 94);
          }
        },
      },
    );
    if (epoch !== assetEpoch) return;
    const queryMs = Math.round(performance.now() - queryStart);
    const totalMs = Math.round(performance.now() - t0);
    liveHistory = history;
    const rootHex = '0x' + zk.tree(history.leaves).root.toString(16).padStart(64, '0');
    if (rootHex.toLowerCase() !== snapshot.root.toLowerCase()) throw new Error('MULTICALL3_ROOT_MISMATCH');
    el('m-chain').textContent = '0x61 (BSC97 · LIVE)';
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
    el('wallet-pool-summary').textContent = `Pool: ${formatUnits(snapshot.poolBalanceWei, p.symbol)} · ${history.leaves.length} leaves (LIVE)`;
    el('wallet-sync-badge').textContent = `Live via Nym · ${queryMs} ms`;
    updateShieldedBalanceDisplay();
    routeViz.dataset.active = 'ok';
    asciiViz.setState('ok');
    asciiViz.setPoolSummary(`${history.leaves.length} leaves · ${formatUnits(snapshot.poolBalanceWei, p.symbol)}`);
    setRibbonState('ok', `Nym 3-Hop · Live (${queryMs} ms)`);
    setProgress('scan-progress-wrap', 'scan-progress-bar', null);
    setFeedback('scan-feedback', `Verified live BSC97 ${p.symbol} Merkle root + Multicall3 via Nym in ${queryMs} ms (0 direct RPC).`, 'ok');
    setStatus(`Live BSC97 ${p.symbol} pool verified through Nym mixnet (${history.transacts.length} Transact events, Merkle root matched).`, 'ok');
  } catch (error) {
    if (epoch !== assetEpoch) return;
    routeViz.dataset.active = 'idle';
    asciiViz.setState('error');
    setRibbonState('error', 'Fail-Closed (0 Clearnet)');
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

// ─── 9-Vector Bypass Guard & Nym Echo ─────────────────────────────────────────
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

// ─── 1× Live 4-Flow Benchmark Probe ───────────────────────────────────────────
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

// ─── Wallet Identity, Envelope Backup & Groth16 Proving ───────────────────────
function installIdentity(seed: Uint8Array<ArrayBuffer>): void {
  identitySeed = new Uint8Array(seed);
  ephemeralKeys = evmPoolKeys(zk, new Uint8Array(identitySeed));
  privateWallet = new ProductionPrivateWallet(new Uint8Array(identitySeed));
  preparedTx = null;
  const bp1Node = el('m-bp1');
  bp1Node.textContent = ephemeralKeys.address;
  bp1Node.dataset.enrolled = 'true';
  bp1Node.title = ephemeralKeys.address;
  updateShieldedBalanceDisplay();
  refreshRequestUri();
  syncWalletControls();
}

function enrollFreshWallet(): void {
  const seed = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(seed);
  installIdentity(seed);
  setFeedback('prove-feedback', 'Stealth bp1 identity created in memory. Export an encrypted backup envelope to keep notes across reloads.', 'ok');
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
      setFeedback('env-feedback', 'Identity restored into memory. Click Rescan to check shielded notes.', 'ok');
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
    const epoch = assetEpoch;
    const rescanBtn = btn('btn-rescan-bal');
    rescanBtn.disabled = true;
    try {
      if (nymTransport !== null && nymTransport.state() === 'ready') {
        setFeedback('prove-feedback', `Rescanning live BSC97 ${p.symbol} logs via Nym…`, 'busy');
        const scanned = await core.history(
          { pool: p.pool, fromBlock: p.deployBlock, headSelector: HEAD_SELECTOR, transactTopic: PAYOUT_TRANSACT_TOPIC },
          (method, params) => nymTransport!.rpc(method, params),
          undefined,
          { checkpoint: p.checkpoint },
        );
        if (epoch !== assetEpoch) return;
        liveHistory = scanned;
      }
      if (epoch !== assetEpoch) return;
      const { balanceWei, unspentNotes } = updateShieldedBalanceDisplay();
      setFeedback('prove-feedback', `Rescan complete: ${formatUnits(balanceWei, p.symbol)} across ${unspentNotes} unspent note(s).`, 'ok');
    } catch (error) {
      if (epoch !== assetEpoch) return;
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
  const epoch = assetEpoch;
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
      if (liveHistory === null) throw new Error('Connect Nym & scan the live BSC97 pool first before proving a spend or exit.');
      const recipient = inputEl('action-recipient').value.trim();
      const parsedAmount = parseDecimalAmount(inputEl('action-amount').value);
      build = privateWallet.build(liveHistory, { recipient, ...parsedAmount }, action, p.pool, 0n, CHAIN_ID, p.token);
      valueWei = 0n;
    }

    const proof = await core.prove(
      build.request,
      async (): Promise<boolean> => epoch === assetEpoch,
      (stage, detail): void => {
        if (epoch !== assetEpoch) return;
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
    if (epoch !== assetEpoch) return;
    const calldata = payoutCalldata(p.pool, build, proof, CHAIN_ID);
    const ms = Math.round(performance.now() - t0);
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(proof.wire));
    if (epoch !== assetEpoch) return;
    preparedTx = { pool: p.pool, calldata, valueWei, kind: action };
    setProgress('prove-progress-wrap', 'prove-progress-bar', null);
    el('m-proof').textContent = `VERIFIED (${action}) vs transact_vk.json (sha256: ${hexOf(new Uint8Array(digest)).slice(0, 18)}…)`;
    el('m-prove-ms').textContent = `${(calldata.length - 2) / 2} bytes calldata · ${ms} ms`;
    setFeedback('prove-feedback', `Groth16 ${action} proof generated & verified locally in ${ms} ms (${sourceLabel}).`, 'ok');
    setStatus(`Browser Groth16 ${action} proof verified locally in ${ms} ms against ${sourceLabel}.`, 'ok');
  } catch (error) {
    if (epoch !== assetEpoch) return;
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

// ─── Interactive Anonymous Agent-to-Agent (A2A) Private P2P Playground ────────
interface AgentDemoState {
  assetSymbol: AgentAssetSymbol;
  buyer: AgentStealthWallet;
  seller: AgentStealthWallet;
  history: ProductionHistory;
  invoice: TacitPayInvoice | null;
  invoiceUri: string;
  receipt: PrivatePaymentReceipt | null;
  settledHistory: ProductionHistory | null;
  verified: boolean;
}
let agentState: AgentDemoState | null = null;
const agentCore = new ProductionTacitCore();

function initAgentPlayground(assetSymbol?: AgentAssetSymbol): void {
  agentEpoch++;
  agentCore.cancel();
  const sym: AgentAssetSymbol = assetSymbol ?? (selectEl('agent-asset-select').value === 'tBNB' ? 'tBNB' : 'tUSD');
  const buyer = createAgentWallet();
  const seller = createAgentWallet();
  const initialBal = sym === 'tUSD' ? 25n * 10n ** 18n : 1_000_000_000_000_000n;
  const { history } = createDemoAgentPoolState(buyer, initialBal, sym);
  agentState = {
    assetSymbol: sym,
    buyer,
    seller,
    history,
    invoice: null,
    invoiceUri: '',
    receipt: null,
    settledHistory: null,
    verified: false,
  };
  el('agent-policy-badge').textContent = sym === 'tUSD' ? 'Policy: Cap ≤ 10 tUSD' : 'Policy: Cap ≤ 0.001 tBNB';
  el('agent-buyer-bp1').textContent = buyer.address;
  el('agent-buyer-bp1').title = buyer.address;
  el('agent-seller-bp1').textContent = seller.address;
  el('agent-seller-bp1').title = seller.address;
  el('agent-buyer-bal').textContent = formatUnits(buyer.scanInbox(history, sym).balanceWei, sym);
  el('agent-seller-bal').textContent = formatUnits(0n, sym);
  inputEl('agent-inv-amount').value = sym === 'tUSD' ? '5' : '0.0003';
  inputEl('agent-uri-out').value = '';
  el('agent-receipt-json').textContent = 'Awaiting Agent A private settlement…';
  el('agent-gate-banner').dataset.unlocked = 'false';
  el('agent-gate-title').textContent = 'HTTP 402 · Payment Required';
  el('agent-gate-detail').textContent = 'Issue a stealth invoice, settle via Groth16, and verify the receipt to unlock Agent B\'s paid resource.';
  btn('btn-agent-copy-uri').disabled = true;
  btn('btn-agent-send-to-wallet').disabled = true;
  btn('btn-agent-pay').disabled = true;
  btn('btn-agent-verify').disabled = true;
  btn('btn-agent-copy-receipt').disabled = true;
  setProgress('agent-pay-progress-wrap', 'agent-pay-progress-bar', null);
  setFeedback('agent-feedback', `Initialized fresh bp1 stealth agents (${sym} pool, zero 0x wallets).`, 'ok');
}
initAgentPlayground('tUSD');

selectEl('agent-asset-select').addEventListener('change', () => {
  initAgentPlayground(selectEl('agent-asset-select').value === 'tBNB' ? 'tBNB' : 'tUSD');
});
btn('btn-agent-reset').addEventListener('click', () => {
  initAgentPlayground();
});

function runAgentStep1Invoice(): void {
  if (agentState === null) initAgentPlayground();
  if (agentState === null) return;
  try {
    const amount = inputEl('agent-inv-amount').value.trim();
    const memo = inputEl('agent-inv-memo').value.trim() || 'llm-inference-job-42';
    const { invoice, uri } = agentState.seller.createInvoice({
      assetSymbol: agentState.assetSymbol,
      amount,
      memo,
    });
    agentState.invoice = invoice;
    agentState.invoiceUri = uri;
    agentState.receipt = null;
    agentState.settledHistory = null;
    agentState.verified = false;
    inputEl('agent-uri-out').value = uri;
    btn('btn-agent-copy-uri').disabled = false;
    btn('btn-agent-send-to-wallet').disabled = false;
    btn('btn-agent-pay').disabled = false;
    btn('btn-agent-verify').disabled = true;
    btn('btn-agent-copy-receipt').disabled = true;
    el('agent-receipt-json').textContent = 'Invoice issued. Ready for Agent A to generate Groth16 bp1 → bp1 proof…';
    setFeedback('agent-feedback', `Step 1 complete: Agent B issued stealth invoice ${invoice.invoiceId} for ${invoice.amount} ${invoice.assetSymbol} (0x-free).`, 'ok');
  } catch (err) {
    setFeedback('agent-feedback', `Invoice error: ${err instanceof Error ? err.message : 'INVALID_INVOICE'}`, 'error');
    throw err;
  }
}

async function runAgentStep2Pay(): Promise<void> {
  if (agentState === null || agentState.invoice === null) {
    throw new Error('Issue an invoice from Agent B first.');
  }
  const state = agentState;
  const epoch = agentEpoch;
  const payBtn = btn('btn-agent-pay');
  payBtn.disabled = true;
  const t0 = performance.now();
  setProgress('agent-pay-progress-wrap', 'agent-pay-progress-bar', 10);
  setFeedback('agent-feedback', 'Step 2: Agent A sealing 65B ECDH note + computing real Groth16 BN254 bp1 → bp1 proof…', 'busy');
  try {
    const parsed = parseTacitPayUri(state.invoiceUri);
    const capWei = state.assetSymbol === 'tUSD' ? 10n * 10n ** 18n : 1_000_000_000_000_000n;
    if (BigInt(parsed.amountWei) > capWei) {
      throw new Error(`Policy guard rejected invoice: ${parsed.amount} ${parsed.assetSymbol} exceeds autonomous cap.`);
    }
    const { build, receipt } = state.buyer.preparePrivatePayment({
      history: state.history,
      invoice: parsed,
    });
    const proof = await agentCore.prove(
      build.request,
      async (): Promise<boolean> => epoch === agentEpoch,
      (stage, detail): void => {
        if (epoch !== agentEpoch) return;
        if (stage === 'loading' && detail?.loaded !== undefined && detail.total !== undefined && detail.total > 0) {
          setProgress('agent-pay-progress-wrap', 'agent-pay-progress-bar', Math.min(70, (detail.loaded / detail.total) * 70));
        } else if (stage === 'authenticated') {
          setProgress('agent-pay-progress-wrap', 'agent-pay-progress-bar', 78);
        } else if (stage === 'proving') {
          setProgress('agent-pay-progress-wrap', 'agent-pay-progress-bar', 92);
        }
      },
      state.history,
    );
    if (epoch !== agentEpoch) return;
    const settled = applySettledPaymentToHistory(state.history, build, proof.publicSignals);
    const ms = Math.round(performance.now() - t0);
    state.receipt = receipt;
    state.settledHistory = settled;
    state.history = settled;

    const buyerBal = state.buyer.scanInbox(settled, state.assetSymbol).balanceWei;
    el('agent-buyer-bal').textContent = formatUnits(buyerBal, state.assetSymbol);
    el('agent-receipt-json').textContent = JSON.stringify({
      schema: receipt.schema,
      invoiceId: receipt.invoiceId,
      assetSymbol: receipt.assetSymbol,
      amountWei: receipt.amountWei,
      to: receipt.to.slice(0, 18) + '…',
      leafIndex: receipt.leafIndex,
      leaf: receipt.leaf.slice(0, 18) + '…',
      memoBytes: (receipt.memo.length - 2) / 2,
      groth16VerifiedMs: ms,
    }, null, 2);

    btn('btn-agent-copy-receipt').disabled = false;
    btn('btn-agent-verify').disabled = false;
    setProgress('agent-pay-progress-wrap', 'agent-pay-progress-bar', null);
    setFeedback('agent-feedback', `Step 2 complete in ${ms} ms: Groth16 BN254 bp1 → bp1 verified locally, encrypted change returned to Agent A, receipt emitted.`, 'ok');
    setStatus(`Agent A privately paid Agent B (${parsed.amount} ${parsed.assetSymbol}) with real Groth16 BN254 proof in ${ms} ms.`, 'ok');
  } catch (err) {
    if (epoch !== agentEpoch) return;
    setProgress('agent-pay-progress-wrap', 'agent-pay-progress-bar', null);
    setFeedback('agent-feedback', `Agent A payment blocked: ${err instanceof Error ? err.message : 'PAY_FAILED'}`, 'error');
    payBtn.disabled = false;
    throw err;
  }
}

function runAgentStep3Verify(): void {
  if (agentState === null || agentState.receipt === null || agentState.settledHistory === null) {
    throw new Error('Settle the invoice from Agent A first.');
  }
  const check = verifyPrivateReceipt(agentState.receipt, agentState.settledHistory);
  const opened = agentState.seller.openIncomingReceipt(agentState.receipt);
  const sellerInbox = agentState.seller.scanInbox(agentState.settledHistory, agentState.assetSymbol);
  if (!check.valid || !opened.owned) {
    throw new Error(`Receipt verification failed: ${check.reason ?? 'NOT_OWNED'}`);
  }
  agentState.verified = true;
  el('agent-seller-bal').textContent = formatUnits(sellerInbox.balanceWei, agentState.assetSymbol);
  el('agent-gate-banner').dataset.unlocked = 'true';
  el('agent-gate-title').textContent = `HTTP 200 · PAID (${formatUnits(BigInt(check.verifiedAmountWei ?? '0'), agentState.assetSymbol)}) · UNLOCKED`;
  el('agent-gate-detail').textContent = `Stateless verifyPayment() & Seller view-key openNote() both matched canonical leaf #${agentState.receipt.leafIndex}. Sender identity remains mathematically hidden.`;
  btn('btn-agent-verify').disabled = true;
  setFeedback('agent-feedback', `Step 3 complete: Agent B verified receipt & decrypted ${formatUnits(sellerInbox.balanceWei, agentState.assetSymbol)} (${sellerInbox.unspentNotes} unspent note). Resource unlocked!`, 'ok');
  setStatus(`Agent B verified anonymous P2P payment (${formatUnits(sellerInbox.balanceWei, agentState.assetSymbol)}) and unlocked paid API resource.`, 'ok');
}

btn('btn-agent-invoice').addEventListener('click', () => {
  try { runAgentStep1Invoice(); } catch { /* feedback shown */ }
});
btn('btn-agent-pay').addEventListener('click', () => {
  void runAgentStep2Pay().catch(() => {});
});
btn('btn-agent-verify').addEventListener('click', () => {
  try { runAgentStep3Verify(); } catch (err) {
    setFeedback('agent-feedback', `Verification error: ${err instanceof Error ? err.message : 'VERIFY_FAILED'}`, 'error');
  }
});
btn('btn-agent-copy-uri').addEventListener('click', () => {
  void copyTextWithFeedback(btn('btn-agent-copy-uri'), agentState?.invoiceUri ?? '');
});
btn('btn-agent-send-to-wallet').addEventListener('click', () => {
  const uri = agentState?.invoiceUri ?? '';
  if (!uri) return;
  try {
    const parsed = parseTacitPayUri(uri);
    const targetAsset = parsed.assetSymbol === 'tUSD' ? 'tusd' : 'tbnb';
    if (activeAssetId !== targetAsset) selectAsset(targetAsset);
    selectEl('wallet-action').value = 'payment';
    syncActionModeUi();
    inputEl('action-uri-input').value = uri;
    inputEl('action-recipient').value = parsed.to;
    inputEl('action-amount').value = parsed.amount;
    switchMode('wallet');
    setFeedback('prove-feedback', `Imported Agent B invoice ${parsed.invoiceId} (${parsed.amount} ${parsed.assetSymbol} · ${parsed.memo}) into Private Send.`, 'ok');
    setStatus(`Transferred stealth invoice ${parsed.invoiceId} to Wallet Private Send (${parsed.amount} ${parsed.assetSymbol}).`, 'ok');
  } catch (err) {
    setFeedback('agent-feedback', `Invoice transfer failed: ${err instanceof Error ? err.message : 'INVALID_URI'}`, 'error');
  }
});
btn('btn-agent-copy-receipt').addEventListener('click', () => {
  if (agentState?.receipt) {
    void copyTextWithFeedback(btn('btn-agent-copy-receipt'), JSON.stringify(agentState.receipt, null, 2));
  }
});
btn('btn-agent-run-all').addEventListener('click', () => {
  void (async (): Promise<void> => {
    const runAllBtn = btn('btn-agent-run-all');
    runAllBtn.disabled = true;
    try {
      if (agentState === null || agentState.verified) initAgentPlayground();
      runAgentStep1Invoice();
      await runAgentStep2Pay();
      runAgentStep3Verify();
    } catch {
      /* feedback already rendered */
    } finally {
      runAllBtn.disabled = false;
    }
  })();
});

// ─── 1-Click 60-Second Zero-tBNB Judge Audit ──────────────────────────────────
btn('btn-judge-audit').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const auditBtn = btn('btn-judge-audit');
    auditBtn.disabled = true;
    switchMode('audit');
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
      syncActionModeUi();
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

// ─── Optional Offline Sign & Nym Broadcast ────────────────────────────────────
btn('btn-broadcast').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const p = activeProfile();
    const keyField = inputEl('bsc97-privkey');
    const rawKey = keyField.value.trim();
    keyField.value = '';
    if (preparedTx === null || liveHistory === null) {
      setFeedback('broadcast-feedback', 'Connect Nym to scan live BSC97 pool and generate a Groth16 proof first.', 'error');
      return;
    }
    if (preparedTx.pool.toLowerCase() !== p.pool.toLowerCase()) {
      setFeedback('broadcast-feedback', 'Prepared proof belongs to another pool. Re-generate proof for the active pool.', 'error');
      preparedTx = null;
      syncWalletControls();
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
  agentCore.cancel();
  if (identitySeed !== null) identitySeed.fill(0);
  if (nymTransport !== null) void nymTransport.disconnect();
});
