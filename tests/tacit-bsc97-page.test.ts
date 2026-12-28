import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PROTECTED_CSP, PROOF_WORKER_CSP, SDK_WORKER_CSP } from '../src/protected/csp.ts';

test('bsc97 flagship page (and identical index.html) enforces 9-vector guard, no-referrer, no unsafe DOM sinks, 4-flow report, and 1-click judge audit', (): void => {
  const html = readFileSync(new URL('../bsc97.html', import.meta.url), 'utf8');
  const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/bsc97/app.ts', import.meta.url), 'utf8');
  const nymLive = readFileSync(new URL('../src/protected/nym-live.ts', import.meta.url), 'utf8');

  assert.equal(indexHtml, html, 'index.html and bsc97.html must remain identical flagship entrypoints');
  assert.match(html, /name="referrer" content="no-referrer"/);
  assert.match(html, /src="\/src\/bsc97\/app\.ts"/);
  for (const id of ['aud-rpc', 'aud-echo', 'aud-gw', 'aud-wss', 'aud-other', 'btn-scan-pool', 'btn-judge-audit',
    'mode-btn-wallet', 'mode-btn-agent', 'mode-btn-audit', 'btn-agent-run-all', 'btn-agent-invoice', 'btn-agent-pay', 'btn-agent-verify',
    'btn-agent-send-to-wallet', 'agent-policy-badge',
    'btn-asset-tbnb', 'btn-asset-tusd', 'btn-bypass-check', 'm-guard-wt', 'm-guard-worker', 'm-guard-iframe',
    'btn-prove', 'btn-broadcast', 'btn-live-3flow', 'btn-env-export', 'btn-env-import', 'wallet-action', 'rpc-select']) {
    assert.ok(html.includes(`id="${id}"`), `bsc97.html missing #${id}`);
  }
  const txTableMatch = html.match(/<tbody id="tx-table">([\s\S]*?)<\/tbody>/);
  assert.ok(txTableMatch, 'bsc97.html missing #tx-table');
  assert.equal((txTableMatch[1].match(/<tr>/g) ?? []).length, 14, '#tx-table must list all 14 live BSC97 txs');

  assert.match(app, /installDirectGuard\(/);
  assert.match(app, /PerformanceObserver/);
  assert.match(app, /secret\.fill\(0\)/);
  assert.match(app, /keyField\.value = ''/);
  assert.match(app, /bsc97-4flow-benchmark-2026-12-28\.json/);
  assert.match(app, /encryptIdentityEnvelope/);
  assert.match(app, /decryptIdentityEnvelope/);
  assert.doesNotMatch(app, /innerHTML|localStorage|sessionStorage|indexedDB|window\.ethereum/);

  // Lazy dynamic import keeps initial bundle lightweight.
  assert.match(nymLive, /await import\('@nymproject\/mix-fetch'\)/);
  assert.doesNotMatch(nymLive, /^import\s+.*from\s+['"]@nymproject\/mix-fetch['"]/m);
});

test('bypass-control page intentionally omits JS guard while rendering interactive CSP verification UI', (): void => {
  const html = readFileSync(new URL('../bypass-control.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/bypass/app.ts', import.meta.url), 'utf8');
  assert.match(html, /src="\/src\/bypass\/app\.ts"/);
  assert.match(html, /id="btn-csp-fetch"/);
  assert.match(html, /id="btn-csp-xhr"/);
  assert.match(html, /id="btn-csp-nym"/);
  assert.doesNotMatch(app, /installDirectGuard\(/);
  assert.match(app, /securitypolicyviolation/);
});

test('static hosting configs (vercel.json and public/_headers) match exact HTTP CSP policies and immutable binary cache', (): void => {
  const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as {
    readonly headers: readonly { readonly source: string; readonly headers: readonly { readonly key: string; readonly value: string }[] }[];
  };
  const netlify = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');

  const docRule = vercel.headers.find((rule) => rule.source.includes('bsc97'));
  assert.ok(docRule, 'vercel.json must configure headers for bsc97.html');
  assert.equal(docRule.headers.find((h) => h.key === 'Content-Security-Policy')?.value, PROTECTED_CSP);
  assert.equal(docRule.headers.find((h) => h.key === 'Cache-Control')?.value, 'no-store');

  const proofRule = vercel.headers.find((rule) => rule.source.includes('production-worker'));
  assert.equal(proofRule?.headers.find((h) => h.key === 'Content-Security-Policy')?.value, PROOF_WORKER_CSP);

  const sdkRule = vercel.headers.find((rule) => rule.source.includes('sdk-worker'));
  assert.equal(sdkRule?.headers.find((h) => h.key === 'Content-Security-Policy')?.value, SDK_WORKER_CSP);

  const zkeyRule = vercel.headers.find((rule) => rule.source.includes('zkey'));
  assert.match(zkeyRule?.headers.find((h) => h.key === 'Cache-Control')?.value ?? '', /immutable/);

  assert.ok(netlify.includes('/bsc97.html'));
  assert.ok(netlify.includes(PROTECTED_CSP));
  assert.ok(netlify.includes(PROOF_WORKER_CSP));
  assert.ok(netlify.includes('application/wasm'));
  assert.ok(netlify.includes('immutable'));
});

test('committed contracts/ and reports/ contain verified BSC97 sources and synchronized zero-leak receipts', (): void => {
  const poolSol = readFileSync(new URL('../contracts/src/TacitEvmPool.sol', import.meta.url), 'utf8');
  const verifierSol = readFileSync(new URL('../contracts/src/TransactVerifier.sol', import.meta.url), 'utf8');
  assert.match(poolSol, /contract TacitEvmPool/);
  assert.match(verifierSol, /contract TransactVerifier/);

  const manifest = JSON.parse(readFileSync(new URL('../reports/manifest.json', import.meta.url), 'utf8'));
  const e2e = JSON.parse(readFileSync(new URL(`../reports/${manifest.nativeE2e}`, import.meta.url), 'utf8'));
  const bep20 = JSON.parse(readFileSync(new URL(`../reports/${manifest.bep20RelayerE2e}`, import.meta.url), 'utf8'));
  const bench = JSON.parse(readFileSync(new URL(`../reports/${manifest.benchmark}`, import.meta.url), 'utf8'));
  const bypass = JSON.parse(readFileSync(new URL(`../reports/${manifest.bypass}`, import.meta.url), 'utf8'));
  const egress = JSON.parse(readFileSync(new URL(`../reports/${manifest.egress}`, import.meta.url), 'utf8'));
  const airlock = JSON.parse(readFileSync(new URL(`../reports/${manifest.airlock}`, import.meta.url), 'utf8'));
  const agentP2pLive = JSON.parse(readFileSync(new URL(`../reports/${manifest.agentP2pLive}`, import.meta.url), 'utf8'));

  assert.equal(e2e.chainId, 97);
  assert.equal(e2e.browserDirectRpcAttempts, 0);
  assert.equal(bep20.chainId, 97);
  assert.equal(bep20.browserDirectRpcAttempts, 0);
  assert.equal(bep20.gaslessRelayerProof.freshRecipientNativeTbnbWei, '0');
  assert.equal(agentP2pLive.chainId, 97);
  assert.equal(agentP2pLive.browserDirectRpcAttempts, 0);
  assert.ok(agentP2pLive.auditedWorkerTargets >= 1);
  assert.equal(agentP2pLive.cryptographicProof.statelessVerifyPaymentPassed, true);
  assert.equal(agentP2pLive.cryptographicProof.sellerViewKeyOpenPassed, true);
  assert.equal(bench.plannedExecutions, 88);
  assert.equal(bench.nymDirectRpcAttempts, 0);
  assert.equal(bench.nymDirectEchoAttempts, 0);
  assert.equal(bench.alternateRpcProbe.ok, true);
  assert.equal(bench.opBnbProbe.ok, true);
  assert.equal(bench.echoComparison.differingPairs, 3);
  assert.equal(bypass.gate, 'passed');
  assert.equal(bypass.controls.noDirectResponses, true);
  assert.equal(bypass.controls.noFallbackAttempts, true);
  assert.equal(bypass.controls.guard.webTransportBlocked, true);
  assert.equal(bypass.controls.guard.iframeBlocked, true);
  assert.equal(bypass.controls.guard.blobWorkerBlocked, true);
  assert.equal(egress.status, 'PASS');
  assert.ok(egress.auditedWorkerTargets >= 1);
  assert.equal(airlock.status, 'PASS');
  assert.equal(airlock.liveNymInsideAirlock.osProcNetTcpBlockedMatches, 0);
});
