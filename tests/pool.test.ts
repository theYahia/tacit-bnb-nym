import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DENOMINATION, GAS_BUDGET, requireTestnet, reserveGas, requireFunding, validateReceipt } from '../src/bnb/safety.ts';

test('pool refuses mainnet, numeric chain IDs and malformed chain values', () => {
  requireTestnet('0x61');
  for (const chain of ['0x38', 56, 97, '97', undefined, null]) assert.throws(() => requireTestnet(chain));
});

test('pool denomination is exactly .01 tBNB and aggregate gas cap exactly .05 tBNB', () => {
  assert.equal(DENOMINATION, 10n ** 16n);
  assert.equal(GAS_BUDGET, 5n * 10n ** 16n);
  assert.equal(reserveGas(10n, 20n, 30n, 40n), 1200n);
  assert.equal(reserveGas(0n, 0n, GAS_BUDGET, 1n), GAS_BUDGET);
  assert.throws(() => reserveGas(1n, 0n, GAS_BUDGET, 1n), /budget/);
  assert.throws(() => reserveGas(0n, 1n, GAS_BUDGET, 1n), /budget/);
  assert.throws(() => reserveGas(-1n, 0n, 1n, 1n));
  assert.throws(() => reserveGas(0n, 0n, 0n, 1n));
  assert.throws(() => reserveGas(0n, 0n, 1n, 0n));
});

test('pool full funding check reserves both value and maximum transaction fees', () => {
  requireFunding(DENOMINATION + GAS_BUDGET, GAS_BUDGET);
  assert.throws(() => requireFunding(DENOMINATION + GAS_BUDGET - 1n, GAS_BUDGET));
  assert.throws(() => requireFunding(100n * GAS_BUDGET, GAS_BUDGET + 1n));
  assert.throws(() => requireFunding(0n, 0n));
});

test('pool success evidence requires mined successful matching receipt with actual fee data', () => {
  const hash = '0x' + 'a'.repeat(64);
  const receipt = { transactionHash: hash, blockHash: '0x' + 'b'.repeat(64), status: '0x1', blockNumber: '0x1', gasUsed: '0x10', effectiveGasPrice: '0x20', logs: [] };
  assert.deepEqual(validateReceipt(receipt, hash), receipt);
  for (const bad of [null, {}, { ...receipt, status: '0x0' }, { ...receipt, transactionHash: '0xdef' },
    { ...receipt, blockNumber: null }, { ...receipt, effectiveGasPrice: undefined },
    { ...receipt, gasUsed: '-1' }, { ...receipt, gasUsed: '0x00' }, { ...receipt, gasUsed: '0x0' },
    { ...receipt, effectiveGasPrice: '-0x1' }, { ...receipt, blockNumber: 'garbage' },
    { ...receipt, blockHash: '0xabc' }, { ...receipt, logs: undefined }]) {
    assert.throws(() => validateReceipt(bad, hash));
  }
});
