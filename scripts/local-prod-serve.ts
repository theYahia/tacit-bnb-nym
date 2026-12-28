// Local production static server for dist/ with exact HTTP CSP, worker CSP,
// binary MIME headers, immutable asset caching, and optional Brotli/gzip CDN
// compression emulation (--compress).
//
// Usage:
//   npm run prod:serve
//   npm run prod:serve -- --port 4180 --compress

import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { isProtectedDocumentPath, PROTECTED_CSP, SECURITY_HEADERS, workerCsp } from '../src/protected/csp.ts';

const ROOT = resolve(import.meta.dirname, '..');
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.zkey': 'application/octet-stream',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.css', '.json', '.svg', '.wasm']);

export interface LocalProdServerOptions {
  readonly distDir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly compress?: boolean;
}

export interface RunningLocalProdServer {
  readonly server: Server;
  readonly origin: string;
  readonly port: number;
  close(): Promise<void>;
}

export async function startLocalProdServer(options: LocalProdServerOptions = {}): Promise<RunningLocalProdServer> {
  const distDir = resolve(options.distDir ?? resolve(ROOT, 'dist'));
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4180;
  const compress = options.compress ?? false;
  const compressedCache = new Map<string, { readonly encoding: 'br' | 'gzip'; readonly body: Buffer }>();

  const server = createServer((req, res) => {
    void (async (): Promise<void> => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }
      const rawPath = (req.url ?? '/').split('?')[0];
      const relPath = rawPath === '/' ? '/index.html' : rawPath;
      const safePath = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '').replace(/^\/+/, '');
      const fullPath = resolve(distDir, safePath);
      if (fullPath !== distDir && !fullPath.startsWith(distDir + sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      let body: Buffer;
      try {
        body = await readFile(fullPath);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = extname(fullPath).toLowerCase();
      const headers: Record<string, string> = {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        ...SECURITY_HEADERS,
      };
      if (isProtectedDocumentPath(relPath)) {
        headers['Content-Security-Policy'] = PROTECTED_CSP;
        headers['Cache-Control'] = 'no-store';
      } else {
        const wPolicy = workerCsp(relPath);
        if (wPolicy !== null) {
          headers['Content-Security-Policy'] = wPolicy;
          headers['Cache-Control'] = 'no-store';
        } else if (relPath.startsWith('/assets/') && (ext === '.wasm' || ext === '.zkey')) {
          headers['Cache-Control'] = 'public, max-age=31536000, immutable';
        } else if (relPath.startsWith('/assets/')) {
          headers['Cache-Control'] = 'public, max-age=31536000, immutable';
        } else {
          headers['Cache-Control'] = 'no-store';
        }
      }

      let payload = body;
      const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
      if (compress && COMPRESSIBLE_EXTS.has(ext)) {
        const preferBr = acceptEncoding.includes('br');
        const preferGzip = !preferBr && acceptEncoding.includes('gzip');
        const enc = preferBr ? 'br' : preferGzip ? 'gzip' : null;
        if (enc !== null) {
          const cacheKey = `${fullPath}:${enc}`;
          let cached = compressedCache.get(cacheKey);
          if (!cached) {
            const compressed = enc === 'br'
              ? brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
              : gzipSync(body, { level: 6 });
            cached = { encoding: enc, body: compressed };
            compressedCache.set(cacheKey, cached);
          }
          payload = cached.body;
          headers['Content-Encoding'] = cached.encoding;
          headers['Vary'] = 'Accept-Encoding';
        }
      }
      headers['Content-Length'] = String(payload.byteLength);
      res.writeHead(200, headers);
      if (req.method === 'HEAD') res.end();
      else res.end(payload);
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : requestedPort;
  const origin = `http://${host}:${actualPort}`;
  return {
    server,
    origin,
    port: actualPort,
    close: async (): Promise<void> => {
      await new Promise<void>((done) => { server.close(() => { done(); }); });
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const portIdx = process.argv.indexOf('--port');
  const port = portIdx !== -1 ? Number(process.argv[portIdx + 1]) : 4180;
  const compress = process.argv.includes('--compress');
  const running = await startLocalProdServer({ port, compress });
  console.log(JSON.stringify({
    status: 'listening',
    origin: running.origin,
    compress,
    routes: {
      console: `${running.origin}/`,
      bsc97: `${running.origin}/bsc97.html`,
      bypassControl: `${running.origin}/bypass-control.html`,
      preflight: `${running.origin}/preflight.html`,
      protected: `${running.origin}/protected.html`,
    },
  }, null, 2));
  const stop = (): void => { void running.close().then(() => { process.exit(0); }); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
