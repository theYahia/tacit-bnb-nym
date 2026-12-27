import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('vite local-integration mode is compile-time and keeps default output distinct', async () => {
  const config = await readFile(new URL('../vite.config.ts', import.meta.url), 'utf8');
  assert.match(config, /mode === 'local-integration'/);
  assert.match(config, /__PPD_LOCAL_INTEGRATION__/);
  assert.match(config, /outDir: localIntegration \? 'dist-local' : 'dist'/);
  assert.match(config, /JSON\.stringify\(localIntegration \? 'true' : 'false'\)/);
});

test('protected app activates local integration only behind the compile-time flag', async () => {
  const app = await readFile(new URL('../src/protected/app.ts', import.meta.url), 'utf8');
  assert.match(app, /if \(localIntegrationEnabled\(\)\)/);
  assert.match(app, /from '\.\/local-integration\.ts'/);
  // No URL parameter or storage key can flip the mode at runtime.
  assert.doesNotMatch(app, /URLSearchParams\(location\.search\)\.get\('local'/);
});

test('local-integration module never derives activation from URL or storage', async () => {
  const source = await readFile(new URL('../src/protected/local-integration.ts', import.meta.url), 'utf8');
  assert.match(source, /__PPD_LOCAL_INTEGRATION__ === 'true'/);
  assert.doesNotMatch(source, /localStorage/);
  assert.doesNotMatch(source, /sessionStorage/);
  assert.doesNotMatch(source, /location\.search/);
});

test('launcher serves typed relay endpoints and local config only, never raw sign or arbitrary RPC', async () => {
  const launcher = await readFile(new URL('../scripts/tacit-local-launcher.mjs', import.meta.url), 'utf8');
  assert.match(launcher, /createRelayHttpHandler/);
  assert.match(launcher, /requestIsLoopback/);
  assert.match(launcher, /path\.startsWith\('\/relay\/'\)/);
  assert.match(launcher, /'\/local\/config'/);
  assert.doesNotMatch(launcher, /relay\/sign/);
  assert.doesNotMatch(launcher, /eth_sendRawTransaction/);
  assert.doesNotMatch(launcher, /'\/rpc'/);
});
