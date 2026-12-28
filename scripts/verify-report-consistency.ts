// Automated Documentation & Evidence Consistency Validator (CI Gate).
// Prevents any metric, runId, hostname, or worker-audit drift between
// committed JSON receipts in reports/ and ROUTING-REPORT.md / README.md.
//
// Usage:
//   npm run verify:reports

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

async function readJson(relPath: string): Promise<Record<string, unknown>> {
  const full = resolve(ROOT, relPath);
  assert.ok(existsSync(full), `Missing required evidence file: ${relPath}`);
  return JSON.parse(await readFile(full, 'utf8')) as Record<string, unknown>;
}

const routingReport = await readFile(resolve(ROOT, 'ROUTING-REPORT.md'), 'utf8');
const readme = await readFile(resolve(ROOT, 'README.md'), 'utf8');

// 1. Forbidden wrong RPC hostname must never appear in docs
for (const [name, content] of [['ROUTING-REPORT.md', routingReport], ['README.md', readme]] as const) {
  assert.doesNotMatch(
    content,
    /bsc-testnet-dataseed\.bnbchain\.org/,
    `${name} contains wrong RPC hostname (must be data-seed-prebsc-1-s1.bnbchain.org:8545)`,
  );
}

// 2. Verify latest preflight, bypass, egress, benchmark, native E2E, BEP-20 E2E, agent, and airlock reports
const manifestPath = resolve(ROOT, 'reports/manifest.json');
if (!existsSync(manifestPath)) {
  throw new Error('Missing reports/manifest.json — run synchronized report refresh before verify:reports');
}
const manifest = await readJson('reports/manifest.json') as {
  readonly preflight: string;
  readonly bypass: string;
  readonly egress: string;
  readonly benchmark: string;
  readonly nativeE2e: string;
  readonly bep20RelayerE2e?: string;
  readonly agentP2pLive?: string;
  readonly agent: string;
  readonly airlock?: string;
};

const preflight = await readJson(`reports/${manifest.preflight}`);
const bypass = await readJson(`reports/${manifest.bypass}`);
const egress = await readJson(`reports/${manifest.egress}`);
const bench = await readJson(`reports/${manifest.benchmark}`);
const nativeE2e = await readJson(`reports/${manifest.nativeE2e}`);
const agent = await readJson(`reports/${manifest.agent}`);

assert.equal(preflight.gate, 'passed', 'preflight gate must be passed');
assert.equal(preflight.echoIpsDiffer, true, 'preflight echoIpsDiffer must be true');
assert.ok(routingReport.includes(String(preflight.runId)), `ROUTING-REPORT.md must reference exact preflight runId ${preflight.runId}`);

assert.equal(bypass.gate, 'passed', 'bypass gate must be passed');
assert.equal((bypass.controls as Record<string, unknown>).noDirectResponses, true);
assert.equal((bypass.controls as Record<string, unknown>).noFallbackAttempts, true);
assert.ok(routingReport.includes(String(bypass.runId)), `ROUTING-REPORT.md must reference exact bypass runId ${bypass.runId}`);

assert.equal(egress.status, 'PASS', 'egress audit status must be PASS');
assert.ok(Number(egress.auditedWorkerTargets ?? 0) >= 1, 'egress audit must prove auditedWorkerTargets >= 1');
assert.equal((egress.egressCounters as Record<string, unknown>).directRpcHttpRequests, 0);
assert.equal((egress.egressCounters as Record<string, unknown>).directEchoHttpRequests, 0);
assert.equal((egress.egressCounters as Record<string, unknown>).nodeExternalTcpSockets, 0);

assert.equal(bench.nymDirectRpcAttempts, 0, 'benchmark must have 0 direct RPC attempts');
assert.equal(bench.nymDirectEchoAttempts, 0, 'benchmark must have 0 direct echo attempts');
assert.equal(nativeE2e.browserDirectRpcAttempts, 0, 'native E2E must have 0 direct RPC attempts');
assert.equal(agent.status, 'PASS', 'agent report must be PASS');
assert.equal(agent.browserDirectRpcAttempts, 0, 'agent must have 0 direct browser RPC attempts');

if (manifest.bep20RelayerE2e) {
  const bep20 = await readJson(`reports/${manifest.bep20RelayerE2e}`);
  assert.equal(bep20.browserDirectRpcAttempts, 0, 'BEP-20 E2E must have 0 direct RPC attempts');
  const poolAddr = String((bep20.contracts as Record<string, unknown>).pool);
  assert.ok(routingReport.toLowerCase().includes(poolAddr.toLowerCase()), `ROUTING-REPORT.md must reference BEP-20 pool ${poolAddr}`);
  assert.ok(readme.toLowerCase().includes(poolAddr.toLowerCase()), `README.md must reference BEP-20 pool ${poolAddr}`);
}

if (manifest.agentP2pLive) {
  const agentP2p = await readJson(`reports/${manifest.agentP2pLive}`);
  assert.equal(agentP2p.status, 'PASS', 'Agent P2P live report must be PASS');
  assert.equal(agentP2p.browserDirectRpcAttempts, 0, 'Agent P2P live must have 0 direct RPC attempts');
  assert.ok(Number(agentP2p.auditedWorkerTargets ?? 0) >= 1, 'Agent P2P live must prove auditedWorkerTargets >= 1');
  const p2pHash = String(((agentP2p.txs as Record<string, Record<string, unknown>>).agentPrivateP2pPayment).hash);
  assert.ok(routingReport.toLowerCase().includes(p2pHash.toLowerCase()), `ROUTING-REPORT.md must reference Agent P2P tx ${p2pHash}`);
  assert.ok(readme.toLowerCase().includes(p2pHash.toLowerCase()), `README.md must reference Agent P2P tx ${p2pHash}`);
}

if (manifest.airlock) {
  const airlock = await readJson(`reports/${manifest.airlock}`);
  assert.equal(airlock.status, 'PASS', 'OS airlock audit must be PASS');
  const liveAirlock = airlock.liveNymInsideAirlock as Record<string, unknown>;
  const osMatches = liveAirlock.osProcNetTcpBlockedMatches ?? liveAirlock.kernelBlockedPacketsIpv4;
  assert.equal(osMatches, 0, 'OS airlock must record 0 blocked IPv4 sockets/packets during live Nym');
  assert.ok(Number(liveAirlock.auditedWorkerTargets ?? 0) >= 1, 'OS airlock must audit >= 1 dedicated worker target');
}

// Verify warm benchmark medians appear accurately in ROUTING-REPORT.md
const warmSummary = bench.warmSummary as readonly { flowId: string; route: string; medianMs: number }[];
for (const row of warmSummary) {
  const formatted = row.medianMs.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  assert.ok(
    routingReport.includes(formatted),
    `ROUTING-REPORT.md missing exact median ${formatted} ms for ${row.flowId} (${row.route})`,
  );
}

console.log(JSON.stringify({
  schema: 'tacit-report-consistency/1',
  checkedAt: new Date().toISOString(),
  manifest,
  verified: {
    preflightRunId: preflight.runId,
    bypassRunId: bypass.runId,
    egressAuditedWorkerTargets: egress.auditedWorkerTargets,
    benchmarkPlannedExecutions: bench.plannedExecutions,
    bep20RelayerVerified: Boolean(manifest.bep20RelayerE2e),
    osAirlockVerified: Boolean(manifest.airlock),
  },
  status: 'PASS',
}, null, 2));
