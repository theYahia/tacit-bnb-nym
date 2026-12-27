import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertRelayedReconciliation, decryptRelayedOperationRecord, encryptRelayedOperationRecord,
  parseRelayedOperationRecord, relayedOperationPayloadDigest, relayedRecordFingerprint,
  serializeRelayedOperationRecord } from '../src/protected/relayed-operation-recovery.ts';
import type { RelayedOperationRecord, RelayedSpendPayload } from '../src/protected/submission-owners.ts';
import { parseRecoveryRecord, decryptRecoveryRecord } from '../src/tacit/user-recovery.ts';

const POOL = '0x' + '11'.repeat(20);
const HASH = '0x' + '44'.repeat(32);
const BLOCK_HASH = '0x' + '55'.repeat(32);
const RELEASE = '0x' + '33'.repeat(32);
const SIGNALS = Object.freeze(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']);
const PASSWORD = ['synthetic', 'relayed', 'v3', 'test', 'only'].join('-');

function payload(kind: 'payment' | 'exit' = 'payment'): RelayedSpendPayload {
  return Object.freeze({
    version: 1, kind, chainId: '97', pool: POOL,
    recipient: kind === 'payment' ? 'bp1' + 'q'.repeat(156) : POOL,
    amountWei: '1000000000000000000', feeWei: '0',
    extDataHash: '0x' + '22'.repeat(32), publicSignals: SIGNALS,
    calldata: '0xabca2b04' + 'ab'.repeat(200), expiration: '999',
  });
}

function stageFor(value: RelayedSpendPayload, stage: 'prepared' | 'submitted' | 'mined' | 'reverted') {
  const digest = relayedOperationPayloadDigest(value);
  if (stage === 'prepared') return { type: 'prepared' as const, digest };
  if (stage === 'submitted') return { type: 'submitted' as const, digest, hash: HASH };
  return { type: 'mined' as const, digest, hash: HASH, state: {
    status: stage === 'reverted' ? 'reverted' as const : 'confirmed' as const, hash: HASH, reservationWei: '1000',
    blockHash: BLOCK_HASH, blockNumber: '0x1', feeWei: '100' } };
}

function record(kind: 'payment' | 'exit' = 'payment', stage: 'prepared' | 'submitted' | 'mined' | 'reverted' = 'prepared'): RelayedOperationRecord {
  return {
    version: 3, protocolVersion: '1.0.0', chainId: '97', pool: POOL, operation: 'relay-op-1', kind,
    applicationReleaseHash: RELEASE, payload: payload(kind), stage: stageFor(payload(kind), stage),
  };
}

test('parse and canonical serialize round-trip returns a deeply immutable record', (): void => {
  const value = record();
  const parsed = parseRelayedOperationRecord(JSON.stringify(value));
  assert.deepEqual(parsed, value);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.payload), true);
  assert.equal(Object.isFrozen(parsed.payload.publicSignals), true);
  assert.equal(Object.isFrozen(parsed.stage), true);
  assert.equal(serializeRelayedOperationRecord(parsed), serializeRelayedOperationRecord(value));
  assert.equal(Reflect.set(parsed, 'operation', 'other'), false);
  assert.equal(Reflect.set(Object(parsed.payload), 'amountWei', '1'), false);
});

test('payload digest is stable and changes with every proof-bound field', (): void => {
  const base = payload();
  const digest = relayedOperationPayloadDigest(base);
  assert.equal(digest, relayedOperationPayloadDigest(payload()));
  assert.match(digest, /^[0-9a-f]{64}$/);
  const variants: RelayedSpendPayload[] = [
    { ...base, recipient: 'bp1' + 'p'.repeat(156) },
    { ...base, amountWei: '2000000000000000000' },
    { ...base, feeWei: '1' },
    { ...base, calldata: '0xabca2b04' + 'cd'.repeat(200) },
    { ...base, publicSignals: (['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '12']) as readonly string[] },
    { ...base, extDataHash: '0x' + '23'.repeat(32) },
  ];
  for (const variant of variants) assert.notEqual(relayedOperationPayloadDigest(variant), digest);
});

for (const kind of ['payment', 'exit'] as const) {
  for (const stage of ['prepared', 'submitted', 'mined', 'reverted'] as const) {
    test(`encrypted ${kind}/${stage} v3 roundtrip retains exact immutable intent`, async (): Promise<void> => {
      const original = parseRelayedOperationRecord(record(kind, stage));
      const encoded = await encryptRelayedOperationRecord(original, PASSWORD);
      assert.deepEqual(await decryptRelayedOperationRecord(encoded, PASSWORD), original);
      const envelope: unknown = JSON.parse(encoded);
      assert.equal(Reflect.get(Object(envelope), 'v'), 3);
      assert.equal(Reflect.get(Object(envelope), 'iterations'), 210000);
      assert.equal(encoded.includes(original.payload.recipient), false);
      assert.equal(encoded.includes('publicSignals'), false);
      assert.equal(encoded.includes('sourceLeaves'), false);
    });
  }
}

test('encryption uses fresh salt and iv and binds the full record scope', async (): Promise<void> => {
  const value = parseRelayedOperationRecord(record());
  const first = await encryptRelayedOperationRecord(value, PASSWORD);
  const second = await encryptRelayedOperationRecord(value, PASSWORD);
  assert.notEqual(first, second);
  assert.deepEqual(await decryptRelayedOperationRecord(first, PASSWORD), value);
  assert.deepEqual(await decryptRelayedOperationRecord(second, PASSWORD), value);
});

test('wrong passphrase, tampered envelope and changed crypto metadata fail closed', async (): Promise<void> => {
  const encoded = await encryptRelayedOperationRecord(parseRelayedOperationRecord(record()), PASSWORD);
  await assert.rejects(decryptRelayedOperationRecord(encoded, 'another-synthetic-passphrase'), /RELAYED_RECOVERY_DECRYPTION_FAILED/);
  for (const field of ['salt', 'iv', 'ciphertext']) {
    const envelope: unknown = JSON.parse(encoded);
    const bytes: unknown = Reflect.get(Object(envelope), field);
    assert.equal(typeof bytes, 'string');
    if (typeof bytes !== 'string') throw new Error('fixture');
    Reflect.set(Object(envelope), field, (bytes[0] === '0' ? '1' : '0') + bytes.slice(1));
    await assert.rejects(decryptRelayedOperationRecord(JSON.stringify(envelope), PASSWORD), /RELAYED_RECOVERY_DECRYPTION_FAILED/);
  }
  for (const [field, value] of [['v', 2], ['v', 1], ['iterations', 209999], ['kdf', 'other'], ['salt', '00'], ['iv', '00'],
    ['ciphertext', '00'], ['extra', 'forbidden']]) {
    const envelope: unknown = JSON.parse(encoded);
    Reflect.set(Object(envelope), String(field), value);
    await assert.rejects(decryptRelayedOperationRecord(JSON.stringify(envelope), PASSWORD));
  }
});

test('altered proof-bound root, recipient, amount and calldata cannot satisfy the stage digest', (): void => {
  const mutatePayload = (mutate: (value: RelayedSpendPayload) => RelayedSpendPayload): void => {
    const value: unknown = JSON.parse(JSON.stringify(record()));
    Reflect.set(Object(value), 'payload', mutate(Reflect.get(Object(value), 'payload') as RelayedSpendPayload));
    assert.throws(() => parseRelayedOperationRecord(value), /INVALID_RELAYED_OPERATION_RECORD/);
  };
  mutatePayload((p): RelayedSpendPayload => ({ ...p, recipient: 'bp1' + 'p'.repeat(156) }));
  mutatePayload((p): RelayedSpendPayload => ({ ...p, amountWei: '2000000000000000000' }));
  mutatePayload((p): RelayedSpendPayload => ({ ...p, calldata: '0xabca2b04' + 'cd'.repeat(200) }));
  mutatePayload((p): RelayedSpendPayload => ({ ...p, publicSignals: (['9' as string, '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']) as readonly string[] }));
});

test('mined stage must bind a consistent confirmed/reverted broadcast with the same hash', (): void => {
  assert.doesNotThrow(() => parseRelayedOperationRecord(record('payment', 'mined')));
  const changedStateHash = JSON.parse(JSON.stringify(record('payment', 'mined')));
  changedStateHash.stage.state.hash = HASH.replace('44', '45');
  assert.throws(() => parseRelayedOperationRecord(changedStateHash), /INVALID_RELAYED_OPERATION_RECORD/);
  const idleState = JSON.parse(JSON.stringify(record('payment', 'mined')));
  idleState.stage.state.status = 'idle';
  assert.throws(() => parseRelayedOperationRecord(idleState));
  const changedStageHash = JSON.parse(JSON.stringify(record('payment', 'mined')));
  changedStageHash.stage.hash = HASH.replace('44', '45');
  assert.throws(() => parseRelayedOperationRecord(changedStageHash), /INVALID_RELAYED_OPERATION_RECORD/);
  const staleSubmittedDigest = JSON.parse(JSON.stringify(record('payment', 'submitted')));
  staleSubmittedDigest.stage.digest = '0'.repeat(64);
  assert.throws(() => parseRelayedOperationRecord(staleSubmittedDigest), /INVALID_RELAYED_OPERATION_RECORD/);
});

test('lost or unknown submission reconciles the same operation and digest only', (): void => {
  const value = parseRelayedOperationRecord(record('payment', 'prepared'));
  assert.doesNotThrow(() => assertRelayedReconciliation(value, { operation: 'relay-op-1', digest: value.stage.digest }));
  assert.throws(() => assertRelayedReconciliation(value, { operation: 'relay-op-2', digest: value.stage.digest }),
    /RELAYED_RECONCILIATION_IDENTITY_MISMATCH/);
  assert.throws(() => assertRelayedReconciliation(value, { operation: 'relay-op-1', digest: '1'.repeat(64) }),
    /RELAYED_RECONCILIATION_IDENTITY_MISMATCH/);
  // A differing payload cannot form a valid record at all (its stage digest would not match),
  // so a mismatched intent can never be resubmitted or silently reproved under the same operation id.
  assert.throws(() => parseRelayedOperationRecord({ ...record('payment', 'prepared'),
    payload: { ...payload(), amountWei: '2000000000000000000' } }));
});

test('v3 is isolated from PPD-UR/1 v1/v2 and never reinterprets either direction', async (): Promise<void> => {
  const v3 = parseRelayedOperationRecord(record());
  assert.throws(() => parseRecoveryRecord(JSON.parse(JSON.stringify(v3))), /INVALID_RECOVERY_RECORD/);
  assert.throws(() => parseRelayedOperationRecord({ version: 1 }), /INVALID_RELAYED_OPERATION_RECORD/);
  assert.throws(() => parseRelayedOperationRecord({ version: 2 }), /INVALID_RELAYED_OPERATION_RECORD/);
  const v3Ciphertext = await encryptRelayedOperationRecord(v3, PASSWORD);
  await assert.rejects(decryptRecoveryRecord(v3Ciphertext, PASSWORD), /INVALID_RECOVERY_ENVELOPE/);
  await assert.rejects(decryptRelayedOperationRecord('{"v":1,"kdf":"PBKDF2-SHA256","iterations":210000,"salt":"00","iv":"00","ciphertext":"00"}', PASSWORD),
    /INVALID_RELAYED_RECOVERY_ENVELOPE/);
});

test('nested extras, notes, witness, keys and accessor fields are rejected', (): void => {
  for (const path of ['', 'payload', 'stage']) {
    for (const extra of ['notes', 'witness', 'privateKey', 'raw', 'extra']) {
      const value: RelayedOperationRecord = JSON.parse(JSON.stringify(record()));
      const target = path === '' ? (value as unknown as Record<string, unknown>) :
        path === 'payload' ? value.payload as unknown as Record<string, unknown> : value.stage as unknown as Record<string, unknown>;
      Reflect.set(target, extra, 'forbidden');
      assert.throws(() => parseRelayedOperationRecord(value));
    }
  }
  const accessor = JSON.parse(JSON.stringify(record()));
  Object.defineProperty(accessor, 'operation', { enumerable: true, get: (): string => 'payment' });
  assert.throws(() => parseRelayedOperationRecord(accessor));
});

test('malformed and oversized records are bounded before crypto', async (): Promise<void> => {
  for (const value of [null, [], {}, '{', 'x'.repeat(1024 * 1024 + 1)]) {
    assert.throws(() => parseRelayedOperationRecord(value));
  }
  for (const password of ['short', 'x'.repeat(1025)]) {
    await assert.rejects(encryptRelayedOperationRecord(parseRelayedOperationRecord(record()), password), /INVALID_RELAYED_RECOVERY_PASSPHRASE/);
  }
  for (const value of ['{', 'x'.repeat(2 * 1024 * 1024 + 1024), JSON.stringify({ v: 3 })]) {
    await assert.rejects(decryptRelayedOperationRecord(value, PASSWORD));
  }
});

test('fingerprint is a stable exact-readback identity that differs from the payload digest', (): void => {
  const value = parseRelayedOperationRecord(record());
  assert.equal(relayedRecordFingerprint(value), relayedRecordFingerprint(parseRelayedOperationRecord(JSON.parse(JSON.stringify(value)))));
  const other = parseRelayedOperationRecord({ ...record(), operation: 'relay-op-2' });
  assert.notEqual(relayedRecordFingerprint(other), relayedRecordFingerprint(value));
  assert.notEqual(relayedRecordFingerprint(value), value.stage.digest);
});
