import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('actual private browser seam uses controlled send and reconcile, not a parallel broadcast controller', async () => {
  const source = await readFile(new URL('../scripts/tacit-browser-core.mjs', import.meta.url), 'utf8');
  assert.match(source, /import \{ ControlledSigner \}/);
  assert.match(source, /new PublicReleaseLedger\(/);
  assert.match(source, /await controlledSigner\(\)\.send\(/);
  assert.match(source, /await controlledSigner\(\)\.reconcile\(/);
  assert.doesNotMatch(source, /new SingleBroadcast\(/);
});

test('local crash recovery explicitly disables signing and exposes only public capped ledger evidence', async () => {
  const source = await readFile(new URL('../scripts/tacit-browser-core.mjs', import.meta.url), 'utf8');
  assert.match(source, /LOCAL_RECOVERY_RECONCILE_ONLY/);
  assert.match(source, /ledgerSnapshot/);
  assert.match(source, /recoverPublicKey\(digest\)/);
  const runner = await readFile(new URL('../scripts/tacit-local.mjs', import.meta.url), 'utf8');
  assert.match(runner, /controlled-ledger-before-reorg\.json/);
  assert.match(runner, /eth_getBalance', 'eth_getTransactionReceipt/);
});
