import assert from 'node:assert/strict';
import { test } from 'node:test';
import { independentIdentity, safeOutbound } from '../scripts/tacit-independent-inventory.ts';

test('independent inventory refuses traversal, drive escape and duplicate paths', async () => {
  for (const path of ['../secret', 'C:/secret', '/secret', 'src/../secret', 'src\\secret', 'src//secret']) {
    await assert.rejects(independentIdentity(process.cwd(), [path]), /INDEPENDENT_PATH_REFUSED/);
  }
  await assert.rejects(independentIdentity(process.cwd(), ['package.json', 'package.json']), /INDEPENDENT_DUPLICATE_PATH/);
});
test('same-origin blob worker stays local opaque and is not a production HTTP worker path', () => {
  assert.deepEqual(safeOutbound('blob:http://127.0.0.1:4198/synthetic-id', 'http://127.0.0.1:4198'),
    { category: 'blob-worker', locator: 'blob:withheld' });
});
test('independent inventory discards query, credential and unknown origin values', () => {
  const origin = 'http://127.0.0.1:4198';
  assert.deepEqual(safeOutbound('/assets/test.wasm?synthetic=private', origin), { category: 'same-origin', locator: '/assets/test.wasm' });
  const external = safeOutbound('https://synthetic-user:synthetic-pass@unlisted.invalid/path?synthetic=private', origin);
  assert.equal(external.category, 'unclassified-external');
  assert.doesNotMatch(JSON.stringify(external), /synthetic|unlisted|private/);
  assert.equal(safeOutbound('https://validator.nymtech.net/api/v1?private=synthetic', origin).locator, 'https://validator.nymtech.net');
});
