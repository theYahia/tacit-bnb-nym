import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanLogs } from '../src/bnb/logs.ts';

test('log scan splits RPC-limited ranges without missing or overlapping blocks', async () => {
  const covered: bigint[] = [];
  const result = await scanLogs(10n, 15n, async (from, to) => {
    if (to - from > 1n) throw new Error('limit exceeded');
    const blocks: bigint[] = [];
    for (let block = from; block <= to; block++) { covered.push(block); blocks.push(block); }
    return blocks;
  });
  assert.deepEqual(result, [10n, 11n, 12n, 13n, 14n, 15n]);
  assert.deepEqual(covered, result);
});

test('log scan never hides single-block RPC limits or transport failures', async () => {
  await assert.rejects(scanLogs(1n, 1n, async () => { throw new Error('limit exceeded'); }), /limit exceeded/);
  let calls = 0;
  await assert.rejects(scanLogs(1n, 10n, async () => { calls++; throw new Error('tunnel failed'); }), /tunnel failed/);
  assert.equal(calls, 1);
  await assert.rejects(scanLogs(2n, 1n, async () => []), /Invalid/);
});
