// Single source of truth for the file set hashed into the application release
// identity. Vite (build time) and the local loopback launcher (serve time) must
// compute the same digest, so both import this list instead of duplicating it.

export const RELEASE_IDENTITY_INPUTS: readonly string[] = Object.freeze([
  'src', 'scripts', 'tests', 'vendor', 'prover', 'package.json', 'package-lock.json',
  'tsconfig.json', 'vite.config.ts', 'index.html', 'protected.html',
  'bypass-control.html', 'bsc97.html', 'preflight.html', 'README.md', 'USER-GUIDE.md',
]);
