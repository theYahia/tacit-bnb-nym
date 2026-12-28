export const PROTECTED_CSP: string = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self' https://validator.nymtech.net wss:",
  "worker-src 'self' blob:",
  "img-src 'self' data:",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

export const PROOF_WORKER_CSP: string = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; base-uri 'none'; object-src 'none'";

// No external carriers are authorized by the local source stage; live policy needs exact accepted endpoints.
export const SDK_WORKER_CSP: string = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src blob:; base-uri 'none'; object-src 'none'";

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), interest-cohort=()',
});

export function isProtectedDocumentPath(url: string | undefined): boolean {
  const path = url?.split('?')[0];
  return path === '/' || path === '/index.html' || path === '/protected.html' || path === '/bypass-control.html' || path === '/bsc97.html';
}

export function workerCsp(url: string | undefined): string | null {
  const path = url?.split('?')[0];
  if (path === undefined || !/\.(js|ts)$/.test(path)) return null;
  if (path.includes('sdk-worker')) return SDK_WORKER_CSP;
  return path.includes('production-worker') ? PROOF_WORKER_CSP : null;
}
