import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import { createServer } from 'vite';
import { publicReport } from '../src/diagnostics/preflight.ts';
import type { Preflight } from '../src/diagnostics/preflight.ts';

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--chain-id' || args[1] !== '97') throw new Error('Required: --chain-id 97. Only read-only BSC testnet is supported.');
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const privateDir = join(homedir(), '.local', 'share', 'kilo', 'bnb-nym-private', runId);
const reportDir = resolve('evidence', 'preflight');
await mkdir(privateDir, { recursive: true });
await mkdir(reportDir, { recursive: true });
const server = await createServer();
const log: unknown[] = [];
const timer = new AbortController();
let browser;
let exitCode = 1;
try {
  await server.listen();
  browser = await launchHeadlessBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('console', (message) => log.push({ utc: new Date().toISOString(), kind: 'console', level: message.type(), text: message.text() }));
  page.on('pageerror', (error) => log.push({ kind: 'pageerror', text: error.message }));
  page.on('request', (request) => log.push({ kind: 'request', url: request.url(), method: request.method(), resourceType: request.resourceType() }));
  page.on('requestfailed', (request) => log.push({ kind: 'requestfailed', url: request.url(), failure: request.failure() }));
  page.on('websocket', (socket) => log.push({ kind: 'websocket', url: socket.url() }));
  await page.goto('http://127.0.0.1:4173/preflight.html', { waitUntil: 'networkidle' });
  const result: Preflight = await Promise.race([
    page.evaluate<Preflight>("(async () => { const m = await import('/src/diagnostics/preflight.ts'); return await m.runPreflight(); })()"),
    deadline(),
  ]);
  await writeFile(join(privateDir, 'result.json'), JSON.stringify(result, null, 2));
  const summary = { runId, browser: browser.version(), ...objectReport(publicReport(result)) };
  await writeFile(join(reportDir, `${runId}.json`), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  exitCode = result.gate === 'passed' ? 0 : 1;
  await page.setViewportSize({ width: 390, height: 844 });
  if (await page.evaluate('document.documentElement.scrollWidth > innerWidth')) throw new Error('Mobile layout overflows viewport');
} catch (error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  await writeFile(join(privateDir, 'failure.json'), JSON.stringify({ runId, detail }, null, 2));
  const summary = { runId, gate: 'blocked', evidence: 'live-browser-attempt', reason: 'Live run failed; private diagnostics preserved locally outside repository', errorDigest: createHash('sha256').update(detail).digest('hex') };
  await writeFile(join(reportDir, `${runId}.json`), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  timer.abort();
  await writeFile(join(privateDir, 'browser-log.json'), JSON.stringify(log, null, 2));
  if (browser) await browser.close();
  await server.close();
}
process.exitCode = exitCode;

function objectReport(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid public report');
  return Object.fromEntries(Object.entries(value));
}

async function deadline(): Promise<never> {
  await setTimeout(180000, undefined, { signal: timer.signal });
  throw new Error('Overall live preflight deadline exceeded (180 s)');
}
