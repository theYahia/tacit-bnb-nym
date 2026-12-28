import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGGREGATE3_SELECTOR,
  buildPoolSnapshotCalls,
  decodeAggregate3Result,
  decodePoolSnapshot,
  encodeAggregate3,
  encodeErc20BalanceOf,
  encodeGetEthBalance,
  MULTICALL3_ADDRESS,
} from '../src/bnb/multicall3.ts';

function word(v: bigint): string {
  return v.toString(16).padStart(64, '0');
}

function encodeSyntheticAggregate3Return(items: readonly { success: boolean; returnData: string }[]): string {
  const tuples = items.map((item) => {
    const raw = item.returnData.startsWith('0x') ? item.returnData.slice(2) : item.returnData;
    const padded = raw.padEnd(Math.ceil(raw.length / 64) * 64, '0');
    return word(item.success ? 1n : 0n) + word(64n) + word(BigInt(raw.length / 2)) + padded;
  });
  let off = BigInt(items.length) * 32n;
  const offsets: string[] = [];
  for (const t of tuples) {
    offsets.push(word(off));
    off += BigInt(t.length / 2);
  }
  return '0x' + word(32n) + word(BigInt(items.length)) + offsets.join('') + tuples.join('');
}

test('Multicall3 encodes aggregate3 calldata with exact selector and dynamic tuple offsets', () => {
  const calls = buildPoolSnapshotCalls({
    pool: '0x1ec65568986f5379a4e9f41696fda1849e4cbaf3',
    exitRecipient: '0x1eb61ec0b51e87a880bc3b7ca162216bf17f9fd4',
    checkpointRoot: '0x1f7fbac037282d001aed8fc1227c0d64541b403a32f5ce4d512d891d956a6024',
  });
  assert.equal(calls.length, 5);
  assert.equal(calls[3].target, MULTICALL3_ADDRESS);
  assert.equal(calls[3].callData, encodeGetEthBalance('0x1ec65568986f5379a4e9f41696fda1849e4cbaf3'));
  const calldata = encodeAggregate3(calls);
  assert.ok(calldata.startsWith('0x' + AGGREGATE3_SELECTOR));
  // Word 0 after selector = 0x20, Word 1 = 5 calls
  assert.equal(BigInt('0x' + calldata.slice(10, 74)), 32n);
  assert.equal(BigInt('0x' + calldata.slice(74, 138)), 5n);
});

test('Multicall3 switches balance calls to ERC20 balanceOf when BEP-20 tokenAddress is supplied', () => {
  const token = '0x' + 'aa'.repeat(20);
  const pool = '0x' + 'bb'.repeat(20);
  const exit = '0x' + 'cc'.repeat(20);
  const calls = buildPoolSnapshotCalls({
    pool,
    exitRecipient: exit,
    checkpointRoot: '0x' + '11'.repeat(32),
    tokenAddress: token,
  });
  assert.equal(calls[3].target, token);
  assert.equal(calls[3].callData, encodeErc20BalanceOf(pool));
  assert.equal(calls[4].target, token);
  assert.equal(calls[4].callData, encodeErc20BalanceOf(exit));
});

test('Multicall3 decodes aggregate3 return payload into typed PoolSnapshot', () => {
  const root = '1f7fbac037282d001aed8fc1227c0d64541b403a32f5ce4d512d891d956a6024';
  const raw = encodeSyntheticAggregate3Return([
    { success: true, returnData: '0x' + root + word(4n) },
    { success: true, returnData: '0x' + word(1n) },
    { success: true, returnData: '0x' + word(4n) },
    { success: true, returnData: '0x' + word(700_000_000_000_000n) },
    { success: true, returnData: '0x' + word(300_000_000_000_000n) },
  ]);
  const decoded = decodeAggregate3Result(raw);
  assert.equal(decoded.length, 5);
  const snap = decodePoolSnapshot(decoded);
  assert.equal(snap.root, '0x' + root);
  assert.equal(snap.leavesCount, 4n);
  assert.equal(snap.checkpointRootKnown, true);
  assert.equal(snap.checkpointRootSize, 4n);
  assert.equal(snap.poolBalanceWei, 700_000_000_000_000n);
  assert.equal(snap.exitBalanceWei, 300_000_000_000_000n);
});

test('Multicall3 decoder fails closed on malformed hex or failed required subcall', () => {
  assert.throws(() => decodeAggregate3Result('0x1234'), /MULTICALL3_DECODE_INVALID/);
  const bad = encodeSyntheticAggregate3Return([
    { success: false, returnData: '0x' },
    { success: true, returnData: '0x' + word(1n) },
    { success: true, returnData: '0x' + word(4n) },
    { success: true, returnData: '0x' + word(1n) },
    { success: true, returnData: '0x' + word(1n) },
  ]);
  assert.throws(() => decodePoolSnapshot(decodeAggregate3Result(bad)), /MULTICALL3_SNAPSHOT_CALL_FAILED/);
});
