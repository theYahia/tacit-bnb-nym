import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, relative, join } from 'node:path';
import { chromium } from 'playwright';
import { once } from 'node:events';
import { preview } from 'vite';
import { independentIdentity, independentDigest, safeOutbound } from './tacit-independent-inventory.ts';

// This runner never builds or enables live network. A coordinator-pinned candidate is mandatory.
const root = process.cwd();
const output = resolve('evidence/tacit-g2/20261218-closure-e');
if (process.argv.length !== 4 || process.argv[2] !== '--candidate') throw new Error('COORDINATOR_CANDIDATE_REQUIRED');
const manifestPath = resolve(process.argv[3]);
if (!manifestPath.startsWith(root + '/') && !manifestPath.startsWith(root + '\\')) throw new Error('CANDIDATE_OUTSIDE_PROJECT');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
if (manifest.schema !== 1 || manifest.authorization !== 'coordinator-final-candidate' || !Array.isArray(manifest.identities) ||
  !Array.isArray(manifest.paths) || !manifest.paths.includes('dist') || typeof manifest.digest !== 'string' ||
  manifest.identities.some((file) => typeof file.path !== 'string' || typeof file.sha256 !== 'string' || !Number.isSafeInteger(file.bytes))) {
  throw new Error('CANDIDATE_SCHEMA_INVALID');
}
const before = await independentIdentity(root, manifest.paths);
if (independentDigest(before) !== manifest.digest || JSON.stringify(before) !== JSON.stringify(manifest.identities)) throw new Error('CANDIDATE_BYTES_MISMATCH');
await mkdir(output, { recursive: true });
const inventory = [];
const controls = {};
let browser;
let server;
let failure = null;
const origin = 'http://127.0.0.1:4198';
const local = (url) => new URL(url).origin === origin;
try {
  server = await preview({ preview: { host: '127.0.0.1', port: 4198, strictPort: true, open: false } });
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  // BrowserContext routing covers page and dedicated-worker HTTP. No payloads or raw CDP events are retained.
  await context.route('**/*', async (route) => {
    const request = route.request();
    inventory.push({ kind: 'http-route', method: request.method(), resource: request.resourceType(), ...safeOutbound(request.url(), origin), action: local(request.url()) ? 'continue' : 'abort' });
    if (local(request.url())) await route.continue(); else await route.abort('blockedbyclient');
  });
  await context.routeWebSocket(/.*/, (socket) => {
    inventory.push({ kind: 'websocket-route', ...safeOutbound(socket.url(), origin), action: 'close-without-server' });
    socket.close();
  });
  context.on('request', (request) => inventory.push({ kind: 'request', method: request.method(), resource: request.resourceType(), ...safeOutbound(request.url(), origin) }));
  context.on('response', (response) => inventory.push({ kind: 'response', status: response.status(), ...safeOutbound(response.url(), origin) }));
  await context.addInitScript(() => {
    globalThis.independentViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      globalThis.independentViolations.push({ directive: event.effectiveDirective, blocked: event.blockedURI });
    });
  });
  const page = await context.newPage();
  page.on('worker', (worker) => inventory.push({ kind: 'dedicated-worker', ...safeOutbound(worker.url(), origin) }));
  page.on('pageerror', () => inventory.push({ kind: 'pageerror', details: 'withheld' }));
  const response = await page.goto(`${origin}/protected.html`, { waitUntil: 'networkidle' });
  controls.entryStatus = response?.status();
  controls.httpCsp = await response?.headerValue('content-security-policy');
  controls.cacheControl = await response?.headerValue('cache-control');
  await page.waitForFunction(() => Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.writable === false);
  controls.loadedProtectedGuard = true;
  controls.productionAuthentication = await page.evaluate(async () => {
    if (!globalThis.protectedTacit || typeof globalThis.protectedTacit.authenticate !== 'function') return { available: false };
    const signing = globalThis.protectedTacit.signing;
    try {
      await globalThis.protectedTacit.authenticate();
      return { available: true, authenticated: true, signingBlocked: typeof signing === 'string' && /blocked/i.test(signing) };
    } catch { return { available: true, authenticated: false }; }
  });
  controls.directMain = await page.evaluate(async () => {
    let fetchBlocked = false;
    let xhrBlocked = false;
    try { await fetch('https://bsc-testnet-rpc.publicnode.com', { signal: AbortSignal.timeout(1000) }); } catch (error) { fetchBlocked = error instanceof Error && error.message === 'DIRECT_TRANSPORT_BLOCKED'; }
    try { const xhr = new XMLHttpRequest(); xhr.open('GET', 'https://api64.ipify.org'); } catch (error) { xhrBlocked = error instanceof Error && error.message === 'DIRECT_TRANSPORT_BLOCKED'; }
    return { fetchBlocked, xhrBlocked };
  });
  controls.syntheticBlobWorker = await page.evaluate(async () => {
    const script = `onmessage=async()=>{let blocked=false;try{await fetch('https://bsc-testnet-rpc.publicnode.com',{signal:AbortSignal.timeout(1000)})}catch{blocked=true}postMessage({blocked})}`;
    const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    const worker = new Worker(url);
    try {
      const result = Promise.withResolvers();
      worker.onmessage = (event) => result.resolve(event.data);
      worker.onerror = () => result.resolve({ startupFailed: true });
      worker.postMessage({ synthetic: true });
      const timer = setTimeout(() => result.resolve({ deadline: true }), 2000);
      try { return await result.promise; } finally { clearTimeout(timer); }
    } finally { worker.terminate(); URL.revokeObjectURL(url); }
  });
  // Exercise the real entry's actions, not a test harness or dev-module import.
  const buttons = page.getByRole('button');
  const count = await buttons.count();
  controls.entryButtons = count;
  for (let index = 0; index < count; index++) {
    if (await buttons.nth(index).isEnabled()) await buttons.nth(index).click();
  }
  await page.waitForTimeout(3000);
  controls.wasmResources = inventory.filter((event) => event.category === 'same-origin' && /\.wasm$/.test(event.locator));
  controls.artifactResources = inventory.filter((event) => event.category === 'same-origin' && /\.(zkey|wasm)$|vk.*\.json$/.test(event.locator));
  const violations = await page.evaluate(() => globalThis.independentViolations);
  controls.cspViolations = violations.map((violation) => ({ directive: violation.directive, ...safeOutbound(violation.blocked, origin) }));
  controls.externalResponses = inventory.filter((event) => event.kind === 'response' && event.category !== 'same-origin').length;
  controls.productionWorkers = inventory.filter((event) => event.kind === 'dedicated-worker' && event.category === 'same-origin');
  controls.workerHeaders = [];
  for (const worker of controls.productionWorkers) {
    const headerResponse = await context.request.get(`${origin}${worker.locator}`);
    controls.workerHeaders.push({ path: worker.locator, status: headerResponse.status(), csp: headerResponse.headers()['content-security-policy'] });
  }
  controls.viewport = { width: 1280, mobilePerformanceQualified: false };
  await context.close();
} catch (error) {
  failure = { name: error instanceof Error ? error.name : 'Unknown', details: 'withheld' };
} finally {
  if (browser) await browser.close();
  if (server) {
    const closed = once(server.httpServer, 'close');
    server.httpServer.close();
    await closed;
  }
  const after = await independentIdentity(root, manifest.paths);
  const receipt = { schema: 1, checkedAt: new Date().toISOString(), command: `node --experimental-strip-types scripts/tacit-independent-browser.mjs --candidate ${relative(root, manifestPath).replaceAll('\\', '/')}`,
    candidateDigest: manifest.digest, sourceAndBuild: before, unchanged: JSON.stringify(before) === JSON.stringify(after), controls, inventory, failure,
    status: failure ? 'incomplete' : 'synthetic-offline-only',
    limitations: ['No live Nym/BSC97/IP/exit correlation or onchain action', 'All external HTTP and WSS blocked by test runner; routing refusal is not proof of CSP refusal', 'Blob worker is adversarial synthetic control, not production proving', 'First load exposes origin to hosting; same-origin artifact fetches are not transported through Nym', 'Broad main WSS/bootstrap and blob-worker allowances remain exceptions', 'No real device/mobile/OOM, secret erasure or OS/extension isolation qualification', 'No proof/lifecycle completion inferred from entry startup'] };
  await writeFile(join(output, `browser-${Date.now()}.json`), JSON.stringify(receipt, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ status: receipt.status, unchanged: receipt.unchanged, controls, failure }, null, 2));
  if (failure || !receipt.unchanged) process.exitCode = 1;
}
