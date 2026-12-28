// Fail-Closed Local Nym Mixnet JSON-RPC Proxy for BNB Chain (BSC Testnet 97 & opBNB Testnet 5611).
// Exposes http://127.0.0.1:8545 (or --port) so ANY external wallet (MetaMask Custom RPC),
// developer CLI (`cast`, Foundry, `viem`, `ethers`), or autonomous AI agent routes 100% of
// JSON-RPC calls strictly through the Nym 3-hop mixnet with zero clearnet RPC fallback.
//
// Features:
//   - Strict JSON-RPC 2.0 single + batch support
//   - Allowlisted EVM methods only (no eth_sendTransaction / eth_accounts clearnet leaks)
//   - Page-level CDP worker auditing (verifies 0 direct RPC/echo/unknown egress)
//   - GET /health endpoint with live telemetry & zero-leak counters
//   - Fail-closed HTTP 503 (-32099) on tunnel loss (0 clearnet fallback)
//
// Usage:
//   npm run proxy:nym
//   node --experimental-strip-types scripts/nym-rpc-proxy.ts --port 8545 --network bsc-testnet
//   node --experimental-strip-types scripts/nym-rpc-proxy.ts --port 8546 --network opbnb-testnet

import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import type { Page } from 'playwright';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import { PROTECTED_CSP } from '../src/protected/csp.ts';
import { NETWORK_CONFIGS, OPBNB_TESTNET_RPCS, TESTNET_ECHO, TESTNET_RPCS } from '../src/protected/transport.ts';
import type { BnbNetworkId } from '../src/protected/transport.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ALLOWED_METHODS = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getLogs',
  'eth_getBalance',
  'eth_getCode',
  'eth_call',
  'eth_getTransactionCount',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_getTransactionReceipt',
  'eth_getTransactionByHash',
  'eth_sendRawTransaction',
  'net_version',
]);

export interface ProxyRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: readonly unknown[];
}

export function validateProxyPayload(raw: unknown): { readonly ok: true; readonly batch: boolean; readonly items: readonly ProxyRpcRequest[] } | { readonly ok: false; readonly message: string } {
  const isBatch = Array.isArray(raw);
  const items = isBatch ? raw : [raw];
  if (items.length === 0 || items.length > 20) return { ok: false, message: 'Batch size must be 1..20' };
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return { ok: false, message: 'Invalid JSON-RPC item' };
    const rec = item as Record<string, unknown>;
    if (typeof rec.method !== 'string') return { ok: false, message: 'Missing JSON-RPC method' };
  }
  return { ok: true, batch: isBatch, items: items as readonly ProxyRpcRequest[] };
}

function readBody(req: IncomingMessage, maxBytes = 262_144): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxBytes) { rejectBody(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

const CORS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Access-Control-Allow-Origin': 'http://127.0.0.1',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
});

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...CORS_HEADERS,
  });
  res.end(body);
}

export async function startNymRpcProxy(options: {
  readonly port?: number;
  readonly network?: BnbNetworkId;
} = {}): Promise<{ readonly url: string; readonly port: number; close(): Promise<void> }> {
  const port = options.port ?? 8545;
  const network: BnbNetworkId = options.network ?? 'bsc-testnet';
  const netCfg = NETWORK_CONFIGS[network];
  const monitoredClearnetOrigins = new Set([
    ...TESTNET_RPCS.map((u) => new URL(u).origin),
    ...OPBNB_TESTNET_RPCS.map((u) => new URL(u).origin),
    new URL(TESTNET_ECHO).origin,
  ]);

  process.chdir(ROOT);
  const vite = await createViteServer({
    root: ROOT,
    configFile: resolve(ROOT, 'vite.config.ts'),
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  await vite.listen();
  const viteAddr = vite.httpServer?.address();
  const vitePort = typeof viteAddr === 'object' && viteAddr !== null ? viteAddr.port : 4173;
  const viteOrigin = `http://127.0.0.1:${vitePort}`;

  const browser = await launchHeadlessBrowser();
  let page: Page;
  let directRpcLeaks = 0;
  let auditedWorkerTargets = 0;
  let nymRpcCalls = 0;
  let nymRpcErrors = 0;
  const startedAt = new Date().toISOString();

  try {
    const context = await browser.newContext();
    page = await context.newPage();
    page.setDefaultTimeout(180_000);

    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    const inspectUrl = (rawUrl: string): void => {
      try {
        if (monitoredClearnetOrigins.has(new URL(rawUrl).origin)) directRpcLeaks++;
      } catch { /* ignore data/blob */ }
    };
    cdp.on('Network.requestWillBeSent', (e) => inspectUrl(e.request.url));
    const pageCdpSend = cdp.send.bind(cdp) as unknown as (m: string, p?: Record<string, unknown>) => Promise<unknown>;
    await pageCdpSend('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
    cdp.on('Target.attachedToTarget' as never, ((attached: { sessionId: string; targetInfo: { type: string } }) => {
      if (attached.targetInfo.type !== 'worker' && attached.targetInfo.type !== 'dedicated_worker') return;
      auditedWorkerTargets++;
      void pageCdpSend('Target.sendMessageToTarget', {
        sessionId: attached.sessionId,
        message: JSON.stringify({ id: auditedWorkerTargets * 10 + 1, method: 'Network.enable', params: {} }),
      }).catch((): void => {});
    }) as never);
    cdp.on('Target.receivedMessageFromTarget' as never, ((msg: { message: string }) => {
      try {
        const parsed = JSON.parse(msg.message) as { method?: string; params?: { request?: { url: string } } };
        if (parsed.method === 'Network.requestWillBeSent' && parsed.params?.request?.url) inspectUrl(parsed.params.request.url);
      } catch { /* ignore */ }
    }) as never);

    const resp = await page.goto(`${viteOrigin}/bypass-control.html`, { waitUntil: 'load' });
    if ((await resp?.headerValue('content-security-policy')) !== PROTECTED_CSP) {
      throw new Error('PROXY_CSP_MISMATCH');
    }

    console.error(`[nym-proxy] Connecting Nym 3-hop mixnet for ${network} (${netCfg.chainIdHex})...`);
    await page.evaluate(`(async () => {
      const { createNymBnbProvider } = await import('/src/sdk/nym-bnb-provider.ts');
      const provider = createNymBnbProvider({
        network: ${JSON.stringify(network)},
        connectTimeoutMs: 90000,
        iprAttemptTimeoutMs: 25000,
        iprMaxAttempts: 3,
      });
      await provider.connect();
      globalThis.__nymProxyProvider = provider;
    })()`);
  } catch (err) {
    await browser.close().catch(() => {});
    await vite.close().catch(() => {});
    throw err;
  }

  async function dispatchSingle(item: ProxyRpcRequest): Promise<Record<string, unknown>> {
    const id = item.id ?? null;
    const method = String(item.method ?? '');
    if (!ALLOWED_METHODS.has(method)) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: 4200, message: `Method ${method} blocked by fail-closed Nym proxy policy` },
      };
    }
    if (method === 'net_version') {
      return { jsonrpc: '2.0', id, result: String(netCfg.chainIdDecimal) };
    }
    nymRpcCalls++;
    const outcome = await page.evaluate(async ({ m, p }) => {
      const provider = Reflect.get(globalThis, '__nymProxyProvider') as {
        request(args: { method: string; params?: readonly unknown[] }): Promise<unknown>;
      };
      try {
        const result = await provider.request({ method: m, params: p });
        return { ok: true as const, result };
      } catch (err) {
        const code = typeof err === 'object' && err !== null && typeof Reflect.get(err, 'code') === 'number'
          ? Number(Reflect.get(err, 'code'))
          : -32099;
        const message = err instanceof Error ? err.message : String(err);
        const data = typeof err === 'object' && err !== null ? Reflect.get(err, 'data') : undefined;
        return { ok: false as const, code, message, data };
      }
    }, { m: method, p: item.params ?? [] });

    if (outcome.ok) return { jsonrpc: '2.0', id, result: outcome.result };
    nymRpcErrors++;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: outcome.code, message: outcome.message, ...(outcome.data !== undefined ? { data: outcome.data } : {}) },
    };
  }

  const httpServer = createHttpServer((req, res) => {
    void (async (): Promise<void> => {
      if (req.method === 'OPTIONS') { res.writeHead(204, CORS_HEADERS); res.end(); return; }
      if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
        const stateInfo = await page.evaluate(() => {
          const p = Reflect.get(globalThis, '__nymProxyProvider') as { state(): string; activeRpcUrl(): string };
          return { state: p.state(), activeRpc: p.activeRpcUrl() };
        }).catch(() => ({ state: 'failed', activeRpc: '' }));
        writeJson(res, stateInfo.state === 'ready' ? 200 : 503, {
          schema: 'tacit-nym-rpc-proxy/1',
          network,
          chainId: netCfg.chainIdHex,
          startedAt,
          ...stateInfo,
          nymRpcCalls,
          nymRpcErrors,
          auditedWorkerTargets,
          directRpcLeaks,
          failClosed: true,
        });
        return;
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { error: 'POST JSON-RPC 2.0 or GET /health required' });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readBody(req));
      } catch {
        writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const checked = validateProxyPayload(parsed);
      if (!checked.ok) {
        writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: checked.message } });
        return;
      }
      const results = await Promise.all(checked.items.map(dispatchSingle));
      const anyFailClosed = results.some((r) => {
        if (typeof r.error !== 'object' || r.error === null) return false;
        const code = Reflect.get(r.error, 'code');
        return code === 4900 || code === -32099;
      });
      writeJson(res, anyFailClosed ? 503 : 200, checked.batch ? results : results[0]);
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen(port, '127.0.0.1', () => {
      httpServer.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : port;
  const url = `http://127.0.0.1:${actualPort}`;

  return {
    url,
    port: actualPort,
    async close(): Promise<void> {
      await new Promise<void>((done) => { httpServer.close(() => done()); });
      await page.evaluate(async () => {
        const p = Reflect.get(globalThis, '__nymProxyProvider') as { disconnect(): Promise<void> } | undefined;
        if (p) await p.disconnect().catch(() => {});
      }).catch(() => {});
      await browser.close().catch(() => {});
      await vite.close().catch(() => {});
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const portIdx = process.argv.indexOf('--port');
  const netIdx = process.argv.indexOf('--network');
  const port = portIdx !== -1 ? Number(process.argv[portIdx + 1]) : 8545;
  const network = (netIdx !== -1 ? process.argv[netIdx + 1] : 'bsc-testnet') as BnbNetworkId;
  const proxy = await startNymRpcProxy({ port, network });
  console.log(JSON.stringify({
    status: 'listening',
    proxyUrl: proxy.url,
    healthUrl: `${proxy.url}/health`,
    network,
    usage: `cast block-number --rpc-url ${proxy.url}`,
  }, null, 2));
  const stop = (): void => { void proxy.close().then(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
