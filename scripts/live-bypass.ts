import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import type { Browser, BrowserContext, Page } from 'playwright';
import { createServer, preview } from 'vite';
import { PROTECTED_CSP } from '../src/protected/csp.ts';
import { TESTNET_RPC, TESTNET_ECHO } from '../src/protected/transport.ts';

if (process.argv.slice(2).join(' ') !== '--chain-id 97') throw new Error('Required: --chain-id 97. Read-only live controls only.');
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const privateDir = join(homedir(), '.local', 'share', 'kilo', 'bnb-nym-private', `bypass-${runId}`);
if (privateDir.toLowerCase().includes('onedrive')) throw new Error('Raw evidence must be outside OneDrive');
const evidenceDir = resolve('evidence', 'bypass');
await mkdir(privateDir, { recursive: true });
await mkdir(evidenceDir, { recursive: true });
const log: unknown[] = [];
const controls: Record<string, unknown> = {};
const network: Record<string, { destinationAttempts: number; destinationResponses: number; successfulDestinationResponses: number; cspFailures: number }> = {};
const server = await createServer();
let browser: Browser | undefined;
let failure: string | undefined;
let gate = false;
let policy = false;

async function instrument(context: BrowserContext, label: string): Promise<Page> {
  const counts = { destinationAttempts: 0, destinationResponses: 0, successfulDestinationResponses: 0, cspFailures: 0 };
  network[label] = counts;
  const destination = (url: string): boolean => [TESTNET_RPC, TESTNET_ECHO].includes(new URL(url).origin);
  context.on('request', (request) => {
    if (destination(request.url())) counts.destinationAttempts++;
    log.push({ label, kind: 'request', utc: new Date().toISOString(), url: request.url(), method: request.method(), resourceType: request.resourceType() });
  });
  context.on('response', (response) => {
    if (destination(response.url())) { counts.destinationResponses++; if (response.ok()) counts.successfulDestinationResponses++; }
    log.push({ label, kind: 'http-response', url: response.url(), status: response.status() });
  });
  context.on('requestfailed', (request) => log.push({ label, kind: 'requestfailed', url: request.url(), failure: request.failure() }));
  await context.addInitScript("globalThis.cspViolations = []; document.addEventListener('securitypolicyviolation', e => globalThis.cspViolations.push({directive:e.effectiveDirective, blocked:e.blockedURI}));");
  const page = await context.newPage();
  page.on('console', (message) => log.push({ label, kind: 'console', text: message.text(), level: message.type() }));
  page.on('pageerror', (error) => log.push({ label, kind: 'pageerror', text: error.message }));
  page.on('websocket', (socket) => log.push({ label, kind: 'websocket', url: socket.url() }));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.responseReceived', (event) => log.push({ label, kind: 'response', event }));
  cdp.on('Network.loadingFailed', (event) => {
    if (event.blockedReason === 'csp') counts.cspFailures++;
    log.push({ label, kind: 'loadingFailed', event });
  });
  return page;
}

async function bounded<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  const timer = new AbortController();
  async function deadline(): Promise<never> {
    await setTimeout(milliseconds, undefined, { signal: timer.signal });
    throw new Error(`Live control deadline ${milliseconds} ms`);
  }
  try { return await Promise.race([work, deadline()]); } finally { timer.abort(); }
}

async function attempts(page: Page): Promise<{ fetch: string; xhr: string }> {
  const fetchResult = await page.evaluate<string>(`(async () => {
    let f = 'unexpected-success';
    try { await fetch('${TESTNET_RPC}', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'eth_chainId',params:[]}),signal:AbortSignal.timeout(15000)}); } catch(e) { f = e instanceof Error ? e.message : String(e); }
    globalThis.xhrControl = 'pending';
    try { const xhr = new XMLHttpRequest(); xhr.timeout=15000; xhr.onload=()=>{globalThis.xhrControl='unexpected-success';}; xhr.onerror=()=>{globalThis.xhrControl='network-rejected';}; xhr.ontimeout=()=>{globalThis.xhrControl='timeout';}; xhr.open('GET','${TESTNET_ECHO}/?format=json',true); xhr.send(); } catch(e) { globalThis.xhrControl = e instanceof Error ? e.message : String(e); }
    return f;
  })()`);
  await page.waitForFunction("globalThis.xhrControl !== 'pending'");
  return { fetch: fetchResult, xhr: await page.evaluate<string>('globalThis.xhrControl') };
}

try {
  await server.listen();
  browser = await launchHeadlessBrowser();
  const baselineContext = await browser.newContext();
  const baseline = await instrument(baselineContext, 'baseline');
  await baseline.goto('http://127.0.0.1:4173/preflight.html');
  const baselineResult = await baseline.evaluate<{ rpc: boolean; echo: boolean }>(`(async () => {
    const m = await import('/src/diagnostics/preflight.ts');
    const rpcRes = await fetch('${TESTNET_RPC}', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(30000) });
    const rpcJson = rpcRes.ok ? await rpcRes.json() : null;
    const rpc = { status: rpcJson?.result === '0x61' ? 'passed' : 'failed', value: rpcJson?.result ?? null };
    const echoes = [];
    for (let i = 0; i < 3; i++) echoes.push(await m.probe('direct', 'echo', fetch));
    globalThis.rawBaseline = { rpc, echoes };
    return { rpc: rpc.status === 'passed', echo: echoes.every(e => e.status === 'passed') };
  })()`);
  const baselineIps = await baseline.evaluate<string[]>("globalThis.rawBaseline.echoes.filter(e=>e.status==='passed').map(e=>e.value)");
  log.push({ label: 'baseline', kind: 'result', value: await baseline.evaluate('globalThis.rawBaseline') });
  controls.baseline = baselineResult;
  await baselineContext.close();

  const guardedContext = await browser.newContext();
  const guarded = await instrument(guardedContext, 'guard');
  const guardedResponse = await guarded.goto('http://127.0.0.1:4173/protected.html');
  policy = (await guardedResponse?.headerValue('content-security-policy')) === PROTECTED_CSP;
  await guarded.waitForFunction("document.querySelector('button') && Object.getOwnPropertyDescriptor(globalThis,'fetch')?.writable === false");
  const guardResult = await attempts(guarded);
  const extendedGuard = await guarded.evaluate<Record<string, boolean>>(`(() => {
    const blocked = (fn) => { try { fn(); return false; } catch (e) { return e instanceof Error && e.message === 'DIRECT_TRANSPORT_BLOCKED'; } };
    return {
      beaconBlocked: blocked(() => navigator.sendBeacon('${TESTNET_RPC}', '{}')),
      sseBlocked: blocked(() => { new EventSource('${TESTNET_RPC}').close(); }),
      wsUnlistedRpcBlocked: blocked(() => { new WebSocket('wss://bsc-testnet.drpc.org').close(); }),
      webrtcBlocked: blocked(() => { new RTCPeerConnection().close(); }),
      webTransportBlocked: typeof WebTransport === 'function' ? blocked(() => { new WebTransport('${TESTNET_RPC}'); }) : true,
      iframeBlocked: blocked(() => { document.createElement('iframe'); }),
      blobWorkerBlocked: blocked(() => {
        const u = URL.createObjectURL(new Blob(['new WebSocket("wss://bsc-testnet-rpc.publicnode.com")'], { type: 'application/javascript' }));
        try { new Worker(u).terminate(); } finally { URL.revokeObjectURL(u); }
      }),
    };
  })()`);
  controls.guard = {
    fetchBlocked: guardResult.fetch === 'DIRECT_TRANSPORT_BLOCKED',
    xhrBlocked: guardResult.xhr === 'DIRECT_TRANSPORT_BLOCKED',
    ...extendedGuard,
  };
  log.push({ label: 'guard', kind: 'result', value: { guardResult, extendedGuard } });
  await guarded.setViewportSize({ width: 390, height: 844 });
  controls.mobileFits = !await guarded.evaluate('document.documentElement.scrollWidth > innerWidth');
  await guardedContext.close();

  const cspContext = await browser.newContext();
  const csp = await instrument(cspContext, 'csp-only');
  const cspResponse = await csp.goto('http://127.0.0.1:4173/bypass-control.html');
  policy = policy && (await cspResponse?.headerValue('content-security-policy')) === PROTECTED_CSP;
  controls.guardAbsent = await csp.evaluate("Object.getOwnPropertyDescriptor(globalThis,'fetch')?.writable !== false");
  const cspResult = await attempts(csp);
  await csp.waitForFunction('globalThis.cspViolations.length >= 2');
  const violations = await csp.evaluate<{ directive: string; blocked: string }[]>('globalThis.cspViolations');
  controls.csp = { fetchRejected: cspResult.fetch !== 'unexpected-success', xhrRejected: cspResult.xhr !== 'unexpected-success',
    rpcViolation: violations.some((v) => v.directive === 'connect-src' && v.blocked.startsWith(TESTNET_RPC)),
    echoViolation: violations.some((v) => v.directive === 'connect-src' && v.blocked.startsWith(TESTNET_ECHO)) };
  log.push({ label: 'csp-only', kind: 'result', value: { cspResult, violations } });
  try {
    const normal = await bounded(csp.evaluate<{ chain: unknown; echoReceived: boolean }>(`(async () => {
      const { createLiveNymTransport } = await import('/src/protected/nym-live.ts');
      const t = createLiveNymTransport({ connectTimeoutMs: 60000, iprAttemptTimeoutMs: 15000, iprMaxAttempts: 2 });
      await t.connect();
      const chain = await t.rpc('eth_chainId', []);
      const ips = [];
      for (let i = 0; i < 3; i++) ips.push(await t.echo());
      await t.disconnect();
      globalThis.rawEcho = ips;
      return { chain, echoReceived: ips.length === 3 && ips.every(ip => typeof ip === 'string') };
    })()`), 180000);
    controls.nymSamePolicy = { chain97: normal.chain === '0x61', echoReceived: normal.echoReceived };
    log.push({ label: 'csp-only', kind: 'echo', value: await csp.evaluate('globalThis.rawEcho') });
    const nymIps = await csp.evaluate<string[]>('globalThis.rawEcho');
    controls.echoComparison = { pairs: Math.min(baselineIps.length, nymIps.length), differingPairs: nymIps.filter((ip, i) => baselineIps[i] !== undefined && ip !== baselineIps[i]).length, exitIdentityCorrelation: 'unverified', threeApplicationFlows: false };
  } catch (error: unknown) {
    controls.nymSamePolicy = { chain97: false, echoReceived: false };
    log.push({ label: 'csp-only', kind: 'nym-failure', detail: error instanceof Error ? error.message : String(error) });
  }
  await cspContext.close();

  const failedContext = await browser.newContext();
  const failed = await instrument(failedContext, 'tunnel-failure');
  await failed.goto('http://127.0.0.1:4173/protected.html');
  await failed.waitForFunction("Object.getOwnPropertyDescriptor(globalThis,'fetch')?.writable === false");
  await failed.evaluate(`(async () => {
    const { createLiveNymTransport } = await import('/src/protected/nym-live.ts');
    globalThis.failureTransport = createLiveNymTransport({ connectTimeoutMs: 15000, iprAttemptTimeoutMs: 5000, iprMaxAttempts: 1 });
  })()`);
  await failedContext.setOffline(true);
  try {
    controls.tunnelFailure = await bounded(failed.evaluate<{ firstRejected: boolean; secondRejected: boolean; state: string }>("(async () => { let firstRejected=false,secondRejected=false; try { await globalThis.failureTransport.rpc('eth_chainId',[]); } catch { firstRejected=true; } try { await globalThis.failureTransport.rpc('eth_chainId',[]); } catch { secondRejected=true; } return {firstRejected,secondRejected,state:globalThis.failureTransport.state()}; })()"), 90000);
  } catch (error: unknown) {
    controls.tunnelFailure = { firstRejected: false, secondRejected: false, state: 'deadline' };
    log.push({ label: 'tunnel-failure', kind: 'failure', detail: error instanceof Error ? error.message : String(error) });
  }
  await failedContext.close();
  await server.close();
  const production = await preview();
  try {
    const response = await fetch('http://127.0.0.1:4173/protected.html');
    controls.productionPreviewHeader = response.ok && response.headers.get('content-security-policy') === PROTECTED_CSP && (await response.text()).includes('/assets/protected-');
  } finally { production.httpServer.close(); }
  controls.network = network;
  const noDirect = ['guard', 'csp-only', 'tunnel-failure'].every((label) => network[label]?.destinationResponses === 0);
  const noFallback = network['tunnel-failure']?.destinationAttempts === 0;
  controls.noDirectResponses = noDirect;
  controls.noFallbackAttempts = noFallback;
  const failureResult = controls.tunnelFailure;
  gate = policy && baselineResult.rpc && baselineResult.echo && guardResult.fetch === 'DIRECT_TRANSPORT_BLOCKED' && guardResult.xhr === 'DIRECT_TRANSPORT_BLOCKED'
    && controls.guardAbsent === true && violations.some((v) => v.directive === 'connect-src' && v.blocked.startsWith(TESTNET_RPC)) && violations.some((v) => v.directive === 'connect-src' && v.blocked.startsWith(TESTNET_ECHO))
    && noDirect && noFallback && (network['baseline']?.successfulDestinationResponses ?? 0) >= 4 && (network['csp-only']?.cspFailures ?? 0) >= 1 && controls.productionPreviewHeader === true && controls.mobileFits === true
    && typeof controls.nymSamePolicy === 'object' && controls.nymSamePolicy !== null && 'chain97' in controls.nymSamePolicy && controls.nymSamePolicy.chain97 === true && 'echoReceived' in controls.nymSamePolicy && controls.nymSamePolicy.echoReceived === true
    && typeof failureResult === 'object' && failureResult !== null && 'state' in failureResult && failureResult.state === 'failed' && 'firstRejected' in failureResult && failureResult.firstRejected === true && 'secondRejected' in failureResult && failureResult.secondRejected === true;
} catch (error: unknown) {
  failure = error instanceof Error ? error.message : String(error);
} finally {
  if (browser) await browser.close();
  await server.close();
  const raw = JSON.stringify({ runId, controls, failure, log }, null, 2);
  await writeFile(join(privateDir, 'raw-network.json'), raw, { flag: 'wx' });
  const summary = { schema: 1, runId, evidence: 'live-browser', chainId: 97, gate: gate ? 'passed' : 'blocked', httpPolicyMatched: policy, controls,
    rawSha256: createHash('sha256').update(raw).digest('hex'), ...(failure ? { failureDigest: createHash('sha256').update(failure).digest('hex') } : {}),
    limitation: 'Read-only controls, not full pool proof. No mocked responses. Raw logs retained locally outside repository. Chromium/Edge may emit only one CDP loadingFailed for two DOM connect-src violations; both exact destinations and zero direct responses are required. Broad encrypted WSS gateway allowance is a bootstrap exception. File is append-only by exclusive create, not tamper-proof storage.' };
  const sanitized = JSON.stringify(summary, null, 2);
  await writeFile(join(evidenceDir, `${runId}.json`), sanitized, { flag: 'wx' });
  await writeFile(join(privateDir, 'public-evidence.sha256'), createHash('sha256').update(sanitized).digest('hex'), { flag: 'wx' });
  console.log(sanitized);
  process.exitCode = gate ? 0 : 1;
}
