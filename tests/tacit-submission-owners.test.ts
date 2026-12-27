import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRelayedSpendPayload, relayedSpendCanTransition, relayedSpendTerminal,
  serializeRelayedSpendBinding } from '../src/protected/submission-owners.ts';
import type { RelayedSpendPayload } from '../src/protected/submission-owners.ts';

const pool = '0x' + '11'.repeat(20);
const signals = Object.freeze(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']);

function validPayload(): RelayedSpendPayload {
  const value: RelayedSpendPayload = {
    version: 1, kind: 'payment', chainId: '97', pool,
    recipient: 'bp1' + 'q'.repeat(156), amountWei: '1000000000000000000', feeWei: '0',
    extDataHash: '0x' + '22'.repeat(32), publicSignals: signals,
    calldata: '0xabca2b04' + 'ab'.repeat(200), expiration: '999',
  };
  return Object.freeze(value);
}

function raw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1, kind: 'payment', chainId: '97', pool,
    recipient: 'bp1' + 'q'.repeat(156), amountWei: '1000000000000000000', feeWei: '0',
    extDataHash: '0x' + '22'.repeat(32), publicSignals: [...signals],
    calldata: '0xabca2b04' + 'ab'.repeat(200), expiration: '999',
    ...overrides,
  };
}

test('relayed spend state machine permits only the documented transitions', (): void => {
  assert.equal(relayedSpendCanTransition('accepted', 'queued'), true);
  assert.equal(relayedSpendCanTransition('queued', 'simulated'), true);
  assert.equal(relayedSpendCanTransition('simulated', 'signed'), true);
  assert.equal(relayedSpendCanTransition('signed', 'submission-unknown'), true);
  assert.equal(relayedSpendCanTransition('submission-unknown', 'pending'), true);
  assert.equal(relayedSpendCanTransition('submission-unknown', 'mined'), true);
  assert.equal(relayedSpendCanTransition('pending', 'mined'), true);
  assert.equal(relayedSpendCanTransition('mined', 'confirmed'), true);
  assert.equal(relayedSpendCanTransition('mined', 'failed'), true);
  assert.equal(relayedSpendCanTransition('simulated', 'rejected'), true);
  assert.equal(relayedSpendCanTransition('accepted', 'rejected'), true);
  for (const pair of [['accepted', 'signed'], ['accepted', 'confirmed'], ['queued', 'signed'],
    ['signed', 'pending'], ['submission-unknown', 'confirmed'], ['pending', 'confirmed'],
    ['mined', 'rejected'], ['confirmed', 'failed'], ['rejected', 'queued'], ['failed', 'accepted']] as const) {
    assert.equal(relayedSpendCanTransition(pair[0], pair[1]), false, `${pair[0]} -> ${pair[1]}`);
  }
});

test('only confirmed, rejected and failed are relayed-terminal', (): void => {
  for (const status of ['accepted', 'queued', 'simulated', 'pending', 'submission-unknown', 'mined'] as const) {
    assert.equal(relayedSpendTerminal(status), false, status);
  }
  for (const status of ['confirmed', 'rejected', 'failed'] as const) {
    assert.equal(relayedSpendTerminal(status), true, status);
  }
});

test('binding serialization is stable and changes with any proof-bound field', (): void => {
  const first = serializeRelayedSpendBinding(validPayload());
  const second = serializeRelayedSpendBinding(validPayload());
  assert.equal(first, second);
  const higherAmount: RelayedSpendPayload = { ...validPayload(), amountWei: '2000000000000000000' };
  const withFee: RelayedSpendPayload = { ...validPayload(), feeWei: '1' };
  const otherCalldata: RelayedSpendPayload = { ...validPayload(), calldata: '0xabca2b04' + 'cd'.repeat(200) };
  assert.equal(serializeRelayedSpendBinding(higherAmount) !== first, true);
  assert.equal(serializeRelayedSpendBinding(withFee) !== first, true);
  assert.equal(serializeRelayedSpendBinding(otherCalldata) !== first, true);
  assert.match(first, /"publicSignals":\["1","2","3","4","5","6","7","8","9","10","11"\]/);
});

test('relayed payload parser accepts canonical payment and exit payloads', (): void => {
  const parsed = parseRelayedSpendPayload(raw());
  assert.equal(parsed.kind, 'payment');
  assert.equal(parsed.chainId, '97');
  assert.equal(parsed.pool, pool);
  assert.equal(parsed.amountWei, '1000000000000000000');
  assert.equal(Object.isFrozen(parsed.publicSignals), true);
  const exit = parseRelayedSpendPayload(raw({ kind: 'exit', recipient: pool }));
  assert.equal(exit.kind, 'exit');
  assert.equal(exit.recipient, pool);
});

test('relayed payload parser rejects malformed or out-of-contract input', (): void => {
  for (const bad of [null, [], 7, 'payload', { ...raw(), extra: true }]) {
    assert.throws(() => parseRelayedSpendPayload(bad));
  }
  assert.throws(() => parseRelayedSpendPayload(raw({ version: 2 })));
  assert.throws(() => parseRelayedSpendPayload(raw({ chainId: '56' })));
  assert.throws(() => parseRelayedSpendPayload(raw({ kind: 'swap' })));
  assert.throws(() => parseRelayedSpendPayload(raw({ amountWei: '0' })));
  assert.throws(() => parseRelayedSpendPayload(raw({ recipient: '0x' + '12'.repeat(20) })));
  assert.throws(() => parseRelayedSpendPayload(raw({
    publicSignals: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  })));
  assert.throws(() => parseRelayedSpendPayload(raw({ calldata: '0xbaad' + 'ab'.repeat(200) })));
  assert.throws(() => parseRelayedSpendPayload(raw({ calldata: '0xabca2b04' })));
  assert.throws(() => parseRelayedSpendPayload(raw({ feeWei: `${1n << 120n}` })));
  assert.throws(() => parseRelayedSpendPayload(raw({ kind: 'exit', recipient: '0x' + 'AA'.repeat(20) })));
});
