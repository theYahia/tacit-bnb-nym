import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectLegacyEip155Transaction } from '../src/tacit/legacy-gas-inspection.ts';
import type { SignerDependencies } from '../src/tacit/signer.ts';

// Public EIP-155 specification example; never generate signatures in these tests.
const R = '28ef61340bd939bc2195fe537567866003e1a15d3c71ff63e1590620aa636276';
const S = '67cbe9d8997f761aecb703304b3800ccf555c9f3dc64214b297fb1966a3b6d83';
const FIELDS = ['09', '04a817c800', '5208', '35'.repeat(20), '0de0b6b3a7640000', '', '25', R, S];
const RAW = '0xf86c098504a817c800825208943535353535353535353535353535353535353535880de0b6b3a76400008025a0' + R + 'a0' + S;

function item(value: string, list = false): string {
  const length = value.length / 2;
  if (!list && length === 1 && Number.parseInt(value, 16) < 128) return value;
  const base = list ? 192 : 128;
  if (length <= 55) return (base + length).toString(16) + value;
  const size = length.toString(16).padStart(length.toString(16).length + length.toString(16).length % 2, '0');
  return (base + 55 + size.length / 2).toString(16) + size + value;
}
function transaction(overrides: Readonly<Record<number, string>> = {}): string {
  return '0x' + item(FIELDS.map((value, index): string => item(overrides[index] ?? value)).join(''), true);
}

test('public EIP155 example recovers known sender and exact immutable ControlledSigner fields', async (): Promise<void> => {
  const inspect: SignerDependencies['inspectSigned'] = inspectLegacyEip155Transaction;
  assert.equal(transaction(), RAW);
  const result = await inspect(RAW);
  assert.deepEqual(result.transaction, { chainId: '1', sender: '0x9d8a62f656a8d1615c1294fd71e9cfb3e4855a4f',
    to: '0x' + '35'.repeat(20), nonce: '9', value: '1000000000000000000', gasLimit: '21000',
    pricing: { type: 'legacy', gasPrice: '20000000000' }, data: '0x' });
  assert.equal(result.hash, '0x33469b22e9f636356c4160a87eb19df52b7412e8eac32a4a55ffe88ea8350788');
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.transaction) && Object.isFrozen(result.transaction.pricing));
  assert.deepEqual(await inspect('0x' + RAW.slice(2).toUpperCase()), result);
});

test('reject unsupported envelopes, malformed hex, oversized and truncated raw bytes', async (): Promise<void> => {
  for (const raw of ['', '0x', '0x0', '0xgg', '0x01' + RAW.slice(2), '0x02' + RAW.slice(2),
    '0x03' + RAW.slice(2), '0x04' + RAW.slice(2), '0x80', RAW.slice(0, -2), RAW + '00', '0x' + 'ff'.repeat(131073)]) {
    await assert.rejects(inspectLegacyEip155Transaction(raw), /LEGACY_/);
  }
});

test('reject noncanonical RLP lengths, nested fields, field counts and integer zero padding', async (): Promise<void> => {
  for (const raw of ['0xf9006c' + RAW.slice(6), '0xf80180', '0xf805' + '80'.repeat(5), '0xff' + 'ff'.repeat(8),
    '0x' + item('c0' + FIELDS.slice(1).map((value): string => item(value)).join(''), true),
    '0x' + item(FIELDS.slice(1).map((value): string => item(value)).join(''), true),
    '0x' + item(FIELDS.map((value): string => item(value)).join('') + '80', true),
    '0x' + item('8109' + FIELDS.slice(1).map((value): string => item(value)).join(''), true),
    '0x' + item('b80109' + FIELDS.slice(1).map((value): string => item(value)).join(''), true),
    '0x' + item(FIELDS.slice(0, 5).map((value): string => item(value)).join('') + 'b90038' + 'ab'.repeat(56) +
      FIELDS.slice(6).map((value): string => item(value)).join(''), true),
    transaction({ 0: '00' }), transaction({ 1: '0004a817c800' }), transaction({ 6: '0025' }), transaction({ 7: '00' + R })]) {
    await assert.rejects(inspectLegacyEip155Transaction(raw), /LEGACY_/);
  }
});

test('reject scalar, chain, recipient and numeric boundary violations before accepting inspection', async (): Promise<void> => {
  const order = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';
  const highS = (BigInt('0x' + order) - BigInt('0x' + S)).toString(16);
  const variants: readonly Readonly<Record<number, string>>[] = [{ 6: '1b' }, { 6: '1c' }, { 6: '23' }, { 6: '24' }, { 7: '' }, { 8: '' },
    { 7: order }, { 8: highS }, { 3: '35'.repeat(19) }, { 3: '35'.repeat(21) }, { 2: '' },
    { 0: 'ff'.repeat(8) }, { 2: '01' + '00'.repeat(8) }, { 1: '01' + '00'.repeat(32) },
    { 4: '01' + '00'.repeat(32) }, { 6: '03' + '00'.repeat(32) }, { 7: '07' }];
  for (const overrides of variants) {
    await assert.rejects(inspectLegacyEip155Transaction(transaction(overrides)), /LEGACY_/, JSON.stringify(overrides));
  }
});

test('valid public scalar fixture supports creation and calldata without implying expected sender authority', async (): Promise<void> => {
  const result = await inspectLegacyEip155Transaction(transaction({ 3: '', 5: 'ab'.repeat(56), 7: '01', 8: '01' }));
  assert.equal(result.transaction.to, null);
  assert.equal(result.transaction.data, '0x' + 'ab'.repeat(56));
  assert.match(result.transaction.sender, /^0x[0-9a-f]{40}$/);
  // A changed signed payload recovers another sender; scope comparison belongs to ControlledSigner.
  const changed = await inspectLegacyEip155Transaction(transaction({ 0: '0a' }));
  assert.notEqual(changed.transaction.sender, '0x9d8a62f656a8d1615c1294fd71e9cfb3e4855a4f');
});

test('canonical zero fields and maximum supported quantities inspect without network fee qualification', async (): Promise<void> => {
  const max = (1n << 256n) - 1n;
  const result = await inspectLegacyEip155Transaction(transaction({ 0: '', 1: '',
    2: 'ff'.repeat(8), 3: '00'.repeat(20), 4: 'ff'.repeat(32), 5: '00',
    6: (max * 2n + 36n).toString(16).padStart(66, '0'), 7: '01', 8: '01' }));
  assert.equal(result.transaction.chainId, max.toString());
  assert.equal(result.transaction.nonce, '0');
  assert.equal(result.transaction.value, max.toString());
  assert.equal(result.transaction.gasLimit, ((1n << 64n) - 1n).toString());
  assert.deepEqual(result.transaction.pricing, { type: 'legacy', gasPrice: '0' });
  assert.equal(result.transaction.to, '0x' + '00'.repeat(20));
  assert.equal(result.transaction.data, '0x00');
});
