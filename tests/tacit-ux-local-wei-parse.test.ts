import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseLocalWeiAmount } from '../src/protected/local-lifecycle.ts';

test('parseLocalWeiAmount accepts positive whole wei without leading zeros', (): void => {
  assert.deepEqual(parseLocalWeiAmount('1000'), { ok: true, amount: 1000n });
  assert.deepEqual(parseLocalWeiAmount('300'), { ok: true, amount: 300n });
  assert.deepEqual(parseLocalWeiAmount(' 1000 '), { ok: true, amount: 1000n });
});

test('parseLocalWeiAmount accepts the local 1e18 wei ceiling', (): void => {
  assert.deepEqual(parseLocalWeiAmount('1000000000000000000'), { ok: true, amount: 10n ** 18n });
});

test('parseLocalWeiAmount rejects empty, zero, negative, decimal, hex and leading-zero input', (): void => {
  for (const value of ['', '0', '-5', '1.5', '0xff', '0100', 'abc']) {
    assert.equal(parseLocalWeiAmount(value).ok, false, value);
  }
});

test('parseLocalWeiAmount rejects amounts above the local ceiling', (): void => {
  assert.equal(parseLocalWeiAmount('1000000000000000001').ok, false);
});

test('parseLocalWeiAmount returns a human-readable reason when rejected', (): void => {
  const rejected = parseLocalWeiAmount('abc');
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.reason, /whole number/i);

  const oversize = parseLocalWeiAmount('1000000000000000001');
  assert.equal(oversize.ok, false);
  if (!oversize.ok) assert.match(oversize.reason, /ceiling/);
});
