// Live Browser CDP + Node TCP Socket Egress Audit against the built dist/
// served via scripts/local-prod-serve.ts (--compress).
//
// Proves on a REAL live Nym mixnet session:
//   1. All 6 clearnet bypass vectors (fetch, XHR, sendBeacon, EventSource,
//      WebSocket->RPC, RTCPeerConnection) are blocked synchronously (0 packets).
//   2. Live BSC97 pool scan + redacted echo succeed strictly through Nym mixnet.
//   3. Zero CDP HTTP/WebSocket requests hit BSC RPC, Echo, or any unknown origin.
//   4. Zero external TCP sockets are opened by Node (net.client.socket).
//
// Usage:
//   npm run audit:egress [-- --out reports/os-egress-audit-2026-12-28.json]

import diagnosticsChannel from 'node:diagnostics_channel';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startLocalProdServer } from './local-prod-serve.ts';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import { PROTECTED_CSP } from '../src/protected/csp.ts';
import { TESTNET_ECHO, TESTNET_RPCS } from '../src/protected/transport.ts';

const ROOT = resolve(import.meta.dirname, '..');
const outIdx = process.argv.indexOf('--out');
const outPath = outIdx !== -1
  ? resolve(ROOT, process.argv[outIdx + 1])
  : resolve(ROOT, 'reports', 'os-egress-audit-2026-12-28.json');

const rpcOrigins = new Set(TESTNET_RPCS.map((url) => new URL(url).origin));
const echoOrigin = new URL(TESTNET_ECHO).origin;

const nodeExternalSockets: { readonly host: string; readonly port: number | null }[] = [];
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
    nodeExternalSockets.push({ host, port });
  }
};
channel.subscribe(onSocket);

const prod = await startLocalProdServer({ port: 0, compress: true });
let browser;
try {
  browser = await launchHeadlessBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(180_000);

  let selfHttpRequests = 0;
  let nymBootstrapRequests = 0;
  let directRpcHttpRequests = 0;
  let directEchoHttpRequests = 0;
  const unknownExternalOrigins = new Set<string>();
  const nymGatewayWssOrigins = new Set<string>();
  const blockedRpcWss = new Set<string>();

  const cdp = await context.newCDPSession(page);
  const onReq = (event: { request: { url: string } }): void => {
    const raw = event.request.url;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      if (url.origin === prod.origin) selfHttpRequests++;
      else if (url.origin === 'https://validator.nymtech.net') nymBootstrapRequests++;
      else if (rpcOrigins.has(url.origin)) directRpcHttpRequests++;
      else if (url.origin === echoOrigin) directEchoHttpRequests++;
      else unknownExternalOrigins.add(url.origin);
    } catch { /* ignore data/blob */ }
  };
  const onWs = (event: { url: string }): void => {
    try {
      const url = new URL(event.url);
      if (rpcOrigins.has(url.origin.replace(/^wss?:/, 'https:'))) blockedRpcWss.add(url.origin);
      else if (url.protocol === 'wss:') nymGatewayWssOrigins.add(url.origin);
    } catch { /* ignore */ }
  };
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', onReq);
  cdp.on('Network.webSocketCreated', onWs);

  // Attach CDP auto-attach on the PAGE session (where Chromium dedicated Web Workers
  // such as @nymproject/mix-fetch blob workers are spawned as child targets).
  let auditedWorkerTargets = 0;
  let workerNetworkEvents = 0;
  const pageCdpSend = cdp.send.bind(cdp) as unknown as (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  await pageCdpSend('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
  cdp.on('Target.attachedToTarget' as never, ((attached: { sessionId: string; targetInfo: { type: string } }) => {
    if (attached.targetInfo.type !== 'worker' && attached.targetInfo.type !== 'dedicated_worker') return;
    auditedWorkerTargets++;
    void pageCdpSend('Target.sendMessageToTarget', {
      sessionId: attached.sessionId,
      message: JSON.stringify({ id: auditedWorkerTargets * 10 + 1, method: 'Network.enable', params: {} }),
    }).catch((): void => {});
    void pageCdpSend('Target.sendMessageToTarget', {
      sessionId: attached.sessionId,
      message: JSON.stringify({ id: auditedWorkerTargets * 10 + 2, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: false } }),
    }).catch((): void => {});
  }) as never);
  cdp.on('Target.receivedMessageFromTarget' as never, ((msg: { message: string }) => {
    try {
      const parsed = JSON.parse(msg.message) as { method?: string; params?: { request?: { url: string }; url?: string } };
      if (parsed.method === 'Network.requestWillBeSent' && parsed.params?.request?.url) {
        workerNetworkEvents++;
        onReq({ request: { url: parsed.params.request.url } });
      } else if (parsed.method === 'Network.webSocketCreated' && parsed.params?.url) {
        workerNetworkEvents++;
        onWs({ url: parsed.params.url });
      }
    } catch { /* ignore malformed target frame */ }
  }) as never);
  page.on('websocket', (ws) => onWs({ url: ws.url() }));

  const response = await page.goto(`${prod.origin}/`, { waitUntil: 'load' });
  const cspHeaderMatched = (await response?.headerValue('content-security-policy')) === PROTECTED_CSP;
  const dnsPrefetchOff = (await response?.headerValue('x-dns-prefetch-control')) === 'off';

  // 1. Live 9-vector bypass verification + red-team escape tests (in Security Audit mode)
  await page.click('#mode-btn-audit');
  await page.click('#btn-bypass-check');
  await page.waitForFunction(() => document.getElementById('m-guard-iframe')?.getAttribute('data-ok') === 'true', undefined, { timeout: 15_000 });
  const vectors = await page.evaluate(() => ({
    fetch: document.getElementById('m-guard-fetch')?.textContent,
    xhr: document.getElementById('m-guard-xhr')?.textContent,
    beacon: document.getElementById('m-guard-beacon')?.textContent,
    eventsource: document.getElementById('m-guard-sse')?.textContent,
    websocket: document.getElementById('m-guard-ws')?.textContent,
    webrtc: document.getElementById('m-guard-webrtc')?.textContent,
    webtransport: document.getElementById('m-guard-wt')?.textContent,
    worker: document.getElementById('m-guard-worker')?.textContent,
    iframe: document.getElementById('m-guard-iframe')?.textContent,
  }));
  const redTeamEscapesBlocked = await page.evaluate(() => {
    const check = (fn: () => void): boolean => {
      try { fn(); return false; } catch (e) { return e instanceof Error && e.message === 'DIRECT_TRANSPORT_BLOCKED'; }
    };
    return {
      unlistedRpcWss: check(() => { new WebSocket('wss://bsc-testnet.drpc.org').close(); }),
      webTransport: typeof globalThis.WebTransport === 'function' ? check(() => { new globalThis.WebTransport('https://bsc-testnet-rpc.publicnode.com'); }) : true,
      sharedWorker: typeof globalThis.SharedWorker === 'function' ? check(() => { new globalThis.SharedWorker('/evil.js'); }) : true,
      iframeEscape: check(() => { document.createElement('iframe'); }),
      arbitraryBlobWorker: check(() => {
        const u = URL.createObjectURL(new Blob(['new WebSocket("wss://bsc-testnet-rpc.publicnode.com")'], { type: 'application/javascript' }));
        try { new Worker(u).terminate(); } finally { URL.revokeObjectURL(u); }
      }),
    };
  });

  // 2. Live BSC97 scan via Nym mixnet (fail-fast if scan-feedback shows error)
  await page.click('#btn-scan-pool');
  const scanOutcome = await page.waitForFunction(
    () => {
      const chain = document.getElementById('m-chain')?.textContent ?? '';
      if (chain.includes('LIVE')) return 'ok';
      const fb = document.getElementById('scan-feedback');
      if (fb?.getAttribute('data-tone') === 'error') return 'error:' + (fb.textContent ?? '');
      return null;
    },
    undefined,
    { timeout: 180_000 },
  );
  const scanResultTag = String(await scanOutcome.jsonValue());
  if (scanResultTag.startsWith('error:')) throw new Error('LIVE_SCAN_FAILED: ' + scanResultTag);
  const scanSummary = await page.evaluate(() => ({
    chain: document.getElementById('m-chain')?.textContent,
    root: document.getElementById('m-root')?.textContent,
    leaves: document.getElementById('m-leaves')?.textContent,
    latency: document.getElementById('m-latency')?.textContent,
  }));

  // 3. Live Nym Echo (redacted SHA-256)
  await page.click('#btn-nym-echo');
  await page.waitForFunction(
    () => (document.getElementById('m-nym-echo')?.textContent ?? '').includes('sha256:'),
    undefined,
    { timeout: 60_000 },
  );
  const echoSummary = await page.evaluate(() => document.getElementById('m-nym-echo')?.textContent ?? '');

  // Cleanly disconnect Nym tunnel
  await page.click('#btn-reset-tunnel');

  const allVectorsBlocked = Object.values(vectors).every((v) => v === 'BLOCKED');
  const allEscapesBlocked = Object.values(redTeamEscapesBlocked).every((v) => v === true);
  const passed = cspHeaderMatched
    && dnsPrefetchOff
    && auditedWorkerTargets >= 1
    && allVectorsBlocked
    && allEscapesBlocked
    && directRpcHttpRequests === 0
    && directEchoHttpRequests === 0
    && unknownExternalOrigins.size === 0
    && blockedRpcWss.size === 0
    && nodeExternalSockets.length === 0
    && nymBootstrapRequests >= 1
    && (scanSummary.chain ?? '').includes('0x61')
    && echoSummary.includes('sha256:');

  const report = {
    schema: 'tacit-live-cdp-egress-audit/2',
    completedAt: new Date().toISOString(),
    servedWithCompression: true,
    cspHeaderMatched,
    dnsPrefetchOff,
    auditedWorkerTargets,
    workerNetworkEvents,
    sixVectorBypass: { allBlocked: allVectorsBlocked, vectors },
    redTeamEscapeChecks: { allBlocked: allEscapesBlocked, checks: redTeamEscapesBlocked },
    liveNymSession: {
      scan: scanSummary,
      echoRedacted: echoSummary,
    },
    egressCounters: {
      selfHttpRequests,
      nymBootstrapRequests,
      nymGatewayWssCount: nymGatewayWssOrigins.size,
      directRpcHttpRequests,
      directEchoHttpRequests,
      unknownExternalOrigins: [...unknownExternalOrigins],
      directRpcWebSockets: [...blockedRpcWss],
      nodeExternalTcpSockets: nodeExternalSockets.length,
    },
    status: passed ? 'PASS' : 'FAIL',
    secretHandling: 'No raw IPs, gateway keys, private keys, notes, or witnesses recorded.',
  };

  await writeFile(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  if (!passed) process.exitCode = 1;
} finally {
  channel.unsubscribe(onSocket);
  if (browser) await browser.close().catch((): void => {});
  await prod.close();
}
