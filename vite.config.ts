import { defineConfig } from 'vite';
import type { Plugin, PreviewServer, ViteDevServer, UserConfig } from 'vite';
import { isProtectedDocumentPath, PROTECTED_CSP, SECURITY_HEADERS, workerCsp } from './src/protected/csp.ts';
import { consumedGraphPlugin } from './scripts/tacit-consumed-graph.ts';
import { identifyFiles, identityDigest } from './scripts/tacit-release-identity.ts';
import { RELEASE_IDENTITY_INPUTS } from './scripts/tacit-identity-inputs.ts';

function protectedHeaders(): Plugin {
  const configure = (server: ViteDevServer | PreviewServer): void => {
    server.middlewares.use((request, response, next) => {
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) response.setHeader(k, v);
      if (isProtectedDocumentPath(request.url)) {
        response.setHeader('Content-Security-Policy', PROTECTED_CSP);
        response.setHeader('Cache-Control', 'no-store');
      }
      const workerPolicy = workerCsp(request.url);
      if (workerPolicy !== null) {
        response.setHeader('Content-Security-Policy', workerPolicy);
        response.setHeader('Cache-Control', 'no-store');
      }
      next();
    });
  };
  return { name: 'protected-http-csp', configureServer: configure, configurePreviewServer: configure };
}

export default defineConfig(async ({ mode }): Promise<UserConfig> => {
  const localIntegration = mode === 'local-integration';
  const releaseHash = '0x' + identityDigest(await identifyFiles(process.cwd(), RELEASE_IDENTITY_INPUTS));
  return {
    define: {
      __PPD_APPLICATION_RELEASE_HASH__: JSON.stringify(releaseHash),
      __PPD_LOCAL_RELEASE_HASH__: JSON.stringify(releaseHash),
      __PPD_LOCAL_INTEGRATION__: JSON.stringify(localIntegration ? 'true' : 'false'),
    },
    plugins: [protectedHeaders(), consumedGraphPlugin('main')], server: { host: '127.0.0.1', port: 4173, strictPort: true, hmr: false },
    worker: { format: 'es', plugins: () => [consumedGraphPlugin('worker')] },
    preview: { host: '127.0.0.1', port: 4173, strictPort: true },
    build: {
      target: 'es2022',
      outDir: localIntegration ? 'dist-local' : 'dist',
      emptyOutDir: true,
      rollupOptions: { input: ['index.html', 'protected.html', 'bypass-control.html', 'bsc97.html', 'preflight.html'] },
    },
  };
});
