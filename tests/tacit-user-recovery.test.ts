import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRecoveryRecord, encryptRecoveryRecord, decryptRecoveryRecord } from '../src/tacit/user-recovery.ts';
import * as recovery from '../src/tacit/user-recovery.ts';
import { extDataHash, poolAsset, makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { OperationBackup, recoveryFingerprint } from '../src/tacit/operation-backup.ts';

const ZERO = '0x' + '0'.repeat(40);
const POOL = '0x' + '1'.repeat(40);
const HASH = '0x' + '2'.repeat(64);
const PASSWORD = ['synthetic', 'capsule', 'test', 'only'].join('-');
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const tree = makeEvmPoolZk({ poseidon: poseidon2 }).tree;

// Synthetic bech32m payload only; no wallet key or actual user data is generated.
function recipient(): string {
  const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const words = Array.from({ length: 156 }, () => 0);
  let checksum = 1;
  for (const word of [3, 3, 0, 2, 16, ...words, 0, 0, 0, 0, 0, 0]) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ word;
    for (const [index, generator] of [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].entries()) {
      if ((top >>> index) & 1) checksum ^= generator;
    }
  }
  checksum ^= 0x2bc830a3;
  return 'bp1' + words.map((word) => alphabet[word]).join('') +
    Array.from({ length: 6 }, (_, index) => alphabet[(checksum >>> (5 * (5 - index))) & 31]).join('');
}
function fixture(kind: 'payment' | 'exit' = 'payment', stage: 'intent' | 'signed' | 'confirmed' | 'reverted' = 'intent') {
  const outputMemo = '0x' + 'ab'.repeat(65);
  const outputs = kind === 'payment' ? [{ leaf: '5', memo: outputMemo }, { leaf: '6', memo: outputMemo }] :
    [{ leaf: '0', memo: '0x' }, { leaf: '0', memo: '0x' }];
  const ext = { recipient: kind === 'payment' ? ZERO : '0x' + '3'.repeat(40),
    extAmount: kind === 'payment' ? 0n : -700n, relayer: ZERO, fee: 0n, memo0: outputs[0].memo, memo1: outputs[1].memo };
  const sourceLeaves = ['9', '10'];
  const sourceRoot = tree(sourceLeaves.map(BigInt)).root.toString();
  const outputRoot = kind === 'payment' ? tree([...sourceLeaves, ...outputs.map((output) => output.leaf)].map(BigInt)).root.toString() : sourceRoot;
  const signals = [sourceRoot, sourceRoot, outputRoot, '2', ((ext.extAmount + FIELD) % FIELD).toString(),
    extDataHash({ chainId: 97n, pool: POOL, ...ext }).toString(),
    poolAsset({ chainId: 97n, pool: POOL, token: ZERO }).toString(), '7', '8', outputs[0].leaf, outputs[1].leaf];
  const word = (value: bigint): string => BigInt.asUintN(256, value).toString(16).padStart(64, '0');
  const memo = (value: string): string => word(BigInt((value.length - 2) / 2)) +
    value.slice(2).padEnd(Math.ceil((value.length - 2) / 64) * 64, '0');
  const first = memo(ext.memo0);
  const data = '0xabca2b04' + '0'.repeat(8 * 64) + signals.map((signal) => word(BigInt(signal))).join('') +
    word(BigInt(ext.recipient)) + word(ext.extAmount) + word(0n) + word(0n) + word(800n) +
    word(800n + BigInt(first.length / 2)) + first + memo(ext.memo1);
  return { version: 1, chainId: '97', pool: POOL, runtimeHash: HASH, artifactHash: '0x' + '4'.repeat(64),
    operation: 'synthetic-payment', kind, transaction: { chainId: '97', sender: '0x' + '5'.repeat(40), to: POOL,
      nonce: '0', value: '0', gasLimit: '100', pricing: { type: 'legacy', gasPrice: '2' }, data }, publicSignals: signals,
    expectation: { type: kind, recipient: kind === 'payment' ? recipient() : ext.recipient,
      amountWei: '700', changeWei: kind === 'payment' ? '400' : '0', sourceLeaves,
      outputs, inputNullifiers: ['7', '8'] }, stage: stage === 'intent' ? { type: 'intent' } : stage === 'signed' ?
      { type: 'signed', hash: HASH, reservationWei: '200' } : { type: 'mined', state: {
        status: stage, hash: HASH, reservationWei: '200', blockHash: HASH, blockNumber: '0x1', feeWei: '100' } } };
}

function boundFixture(kind: 'payment' | 'exit' = 'payment', stage: 'intent' | 'signed' | 'confirmed' | 'reverted' = 'intent') {
  return { ...fixture(kind, stage), version: 2, applicationReleaseHash: '0x' + '6'.repeat(64),
    executionPolicyHash: '0x' + '7'.repeat(64) };
}

function scopeFixture() {
  const value = boundFixture();
  return { chainId: '97', pool: value.pool, runtimeHash: value.runtimeHash, artifactHash: value.artifactHash,
    applicationReleaseHash: value.applicationReleaseHash, executionPolicyHash: value.executionPolicyHash };
}

test('legacy v1 is retained unchanged and never gains implicit application or policy scope', () => {
  const original = fixture();
  const record = parseRecoveryRecord(JSON.stringify(original));
  assert.deepEqual(record, original);
  assert.equal(record.version, 1);
  assert.equal(Object.hasOwn(record, 'applicationReleaseHash'), false);
  assert.equal(Object.hasOwn(record, 'executionPolicyHash'), false);
  assert.throws(() => recovery.assertRecoveryScope(record, { ...scopeFixture(), chainId: '97' }), /RECOVERY_SCOPE_MISMATCH/);
});

test('bound v2 retains exact mandatory identities across all stages and the unchanged v1 envelope', async () => {
  for (const kind of ['payment', 'exit'] as const) {
    for (const stage of ['intent', 'signed', 'confirmed', 'reverted'] as const) {
      const original = boundFixture(kind, stage);
      const record = parseRecoveryRecord(JSON.stringify(original));
      assert.deepEqual(record, original);
      recovery.assertRecoveryScope(record, { ...scopeFixture(), chainId: '97' });
      assert.equal(record.version, 2);
      assert.equal(record.applicationReleaseHash, original.applicationReleaseHash);
      assert.equal(record.executionPolicyHash, original.executionPolicyHash);
      const encrypted = await encryptRecoveryRecord(record, PASSWORD);
      const envelope: unknown = JSON.parse(encrypted);
      assert.equal(Reflect.get(Object(envelope), 'v'), 1);
      assert.deepEqual(await decryptRecoveryRecord(encrypted, PASSWORD), record);
    }
  }
});

test('bound v2 rejects missing, malformed, accessor identities and version downgrade without reinterpretation', () => {
  for (const field of ['applicationReleaseHash', 'executionPolicyHash']) {
    for (const invalid of [undefined, null, '', '0x' + '0'.repeat(64), '0x' + 'A'.repeat(64),
      '0x' + '1'.repeat(63), '1'.repeat(64), HASH + '00']) {
      const value = boundFixture();
      Reflect.set(value, field, invalid);
      assert.throws(() => parseRecoveryRecord(value), /INVALID_RECOVERY_RECORD/);
    }
    const missing = boundFixture();
    Reflect.deleteProperty(missing, field);
    assert.throws(() => parseRecoveryRecord(missing), /INVALID_RECOVERY_RECORD/);
    let invoked = false;
    const accessor = boundFixture();
    Object.defineProperty(accessor, field, { enumerable: true, get: () => { invoked = true; return HASH; } });
    assert.throws(() => parseRecoveryRecord(accessor), /INVALID_RECOVERY_RECORD/);
    assert.equal(invoked, false);
  }
  for (const version of [0, 1, 3, '2']) {
    const value = boundFixture();
    Reflect.set(value, 'version', version);
    assert.throws(() => parseRecoveryRecord(value), /INVALID_RECOVERY_RECORD/);
  }
  const upgraded = fixture();
  upgraded.version = 2;
  assert.throws(() => parseRecoveryRecord(upgraded), /INVALID_RECOVERY_RECORD/);
  const downgraded = boundFixture();
  downgraded.version = 1;
  Reflect.deleteProperty(downgraded, 'applicationReleaseHash');
  Reflect.deleteProperty(downgraded, 'executionPolicyHash');
  const legacy = parseRecoveryRecord(downgraded);
  assert.equal(legacy.version, 1);
  assert.throws(() => recovery.assertRecoveryScope(legacy, { ...scopeFixture(), chainId: '97' }), /RECOVERY_SCOPE_MISMATCH/);
});

test('scope assertion requires all six exact identities and no missing or malformed expected scope', () => {
  const record = parseRecoveryRecord(boundFixture());
  for (const field of ['chainId', 'pool', 'runtimeHash', 'artifactHash', 'applicationReleaseHash', 'executionPolicyHash']) {
    const foreign = { ...scopeFixture(), chainId: '97' as const };
    Reflect.set(foreign, field, field === 'chainId' ? '1' : '0x' + '8'.repeat(field === 'pool' ? 40 : 64));
    assert.throws(() => recovery.assertRecoveryScope(record, foreign), /RECOVERY_SCOPE_MISMATCH/);
    const missing = { ...scopeFixture(), chainId: '97' as const };
    Reflect.deleteProperty(missing, field);
    assert.throws(() => recovery.assertRecoveryScope(record, missing));
  }
  for (const field of ['runtimeHash', 'artifactHash', 'applicationReleaseHash', 'executionPolicyHash']) {
    for (const invalid of ['0x' + '0'.repeat(64), '0x' + 'A'.repeat(64), undefined]) {
      const expected = { ...scopeFixture(), chainId: '97' as const };
      Reflect.set(expected, field, invalid);
      assert.throws(() => recovery.assertRecoveryScope(record, expected));
    }
  }
  const accessor = { ...scopeFixture(), chainId: '97' as const };
  let invoked = false;
  Object.defineProperty(accessor, 'executionPolicyHash', { enumerable: true, get: () => { invoked = true; return HASH; } });
  assert.throws(() => recovery.assertRecoveryScope(record, accessor));
  assert.equal(invoked, false);
});

test('bound snapshots retain scope during encryption and assertion rereads a mutated expected scope', async () => {
  const original = boundFixture();
  const record = parseRecoveryRecord(original);
  const expected = { ...scopeFixture(), chainId: '97' as const };
  recovery.assertRecoveryScope(record, expected);
  const pending = encryptRecoveryRecord(record, PASSWORD);
  original.applicationReleaseHash = HASH;
  original.executionPolicyHash = HASH;
  assert.equal(Reflect.set(record, 'applicationReleaseHash', HASH), false);
  assert.equal(Reflect.set(record, 'executionPolicyHash', HASH), false);
  assert.equal(record.applicationReleaseHash, expected.applicationReleaseHash);
  assert.equal(record.executionPolicyHash, expected.executionPolicyHash);
  expected.executionPolicyHash = HASH;
  assert.throws(() => recovery.assertRecoveryScope(record, expected), /RECOVERY_SCOPE_MISMATCH/);
  assert.deepEqual(await decryptRecoveryRecord(await pending, PASSWORD), record);
});

for (const kind of ['payment', 'exit'] as const) {
  for (const stage of ['intent', 'signed', 'confirmed', 'reverted'] as const) {
    test(`encrypted ${kind}/${stage} roundtrip retains exact immutable intent`, async () => {
      const record = parseRecoveryRecord(fixture(kind, stage));
      const encoded = await encryptRecoveryRecord(record, PASSWORD);
      assert.deepEqual(await decryptRecoveryRecord(encoded, PASSWORD), record);
      assert.equal(encoded.includes(record.expectation.recipient), false);
      assert.equal(encoded.includes('sourceLeaves'), false);
      const envelope: unknown = JSON.parse(encoded);
      assert.equal(Reflect.get(Object(envelope), 'iterations'), 210000);
    });
  }
}

test('tampering, wrong passphrase and changed crypto metadata fail closed', async () => {
  const encoded = await encryptRecoveryRecord(parseRecoveryRecord(fixture()), PASSWORD);
  await assert.rejects(decryptRecoveryRecord(encoded, 'another-synthetic-passphrase'), /RECOVERY_DECRYPTION_FAILED/);
  for (const field of ['salt', 'iv', 'ciphertext']) {
    const envelope: unknown = JSON.parse(encoded);
    const bytes: unknown = Reflect.get(Object(envelope), field);
    assert.equal(typeof bytes, 'string');
    if (typeof bytes !== 'string') throw new Error('fixture');
    Reflect.set(Object(envelope), field, (bytes[0] === '0' ? '1' : '0') + bytes.slice(1));
    await assert.rejects(decryptRecoveryRecord(JSON.stringify(envelope), PASSWORD), /RECOVERY_DECRYPTION_FAILED/);
  }
  for (const [field, value] of [['v', 2], ['iterations', 209999], ['kdf', 'other'], ['salt', '00'], ['iv', '00'],
    ['ciphertext', '00'], ['extra', 'forbidden']]) {
    const envelope: unknown = JSON.parse(encoded);
    Reflect.set(Object(envelope), String(field), value);
    await assert.rejects(decryptRecoveryRecord(JSON.stringify(envelope), PASSWORD));
  }
});

test('all nesting rejects extras including notes, keys, raw and accessor fields', () => {
  for (const path of ['', 'transaction', 'transaction.pricing', 'expectation', 'expectation.outputs.0', 'stage']) {
    for (const extra of ['notes', 'raw', 'privateKey', 'witness', 'extra']) {
      const value = fixture();
      let target: object = value;
      for (const part of path.split('.').filter(Boolean)) target = Object(Reflect.get(target, part));
      Reflect.set(target, extra, 'forbidden');
      assert.throws(() => parseRecoveryRecord(value));
    }
  }
  const value = fixture();
  let invoked = false;
  Object.defineProperty(value, 'operation', { enumerable: true, get: () => { invoked = true; return 'payment'; } });
  assert.throws(() => parseRecoveryRecord(value));
  assert.equal(invoked, false);
  const symbol = fixture();
  Reflect.set(symbol, Symbol('secret'), 'forbidden');
  assert.throws(() => parseRecoveryRecord(symbol));
  const arrayGetter = fixture();
  Object.defineProperty(arrayGetter.publicSignals, '0', { enumerable: true, get: () => { invoked = true; return '1'; } });
  assert.throws(() => parseRecoveryRecord(arrayGetter));
  assert.equal(invoked, false);
});

test('parser rejects malformed quantities, scope, descriptor and calldata bindings', () => {
  const mutations: readonly ((value: ReturnType<typeof fixture>) => void)[] = [
    (v) => { v.chainId = '1'; }, (v) => { v.pool = ZERO; }, (v) => { v.transaction.chainId = '1'; },
    (v) => { v.transaction.to = ZERO; }, (v) => { v.transaction.value = '1'; }, (v) => { v.transaction.nonce = '01'; },
    (v) => { v.transaction.gasLimit = '0'; }, (v) => { v.transaction.pricing.gasPrice = '0'; },
    (v) => { v.transaction.nonce = (1n << 256n).toString(); }, (v) => { v.runtimeHash = 'not-a-hash'; },
    (v) => { v.publicSignals[0] = FIELD.toString(); }, (v) => { v.publicSignals.pop(); },
    (v) => { v.publicSignals[3] = '4'; }, (v) => { v.publicSignals[4] = '1'; },
    (v) => { v.publicSignals[5] = '1'; }, (v) => { v.publicSignals[6] = '1'; },
    (v) => { v.expectation.type = 'exit'; }, (v) => { v.expectation.recipient = 'bp1invalid'; },
    (v) => { v.expectation.amountWei = '0'; }, (v) => { v.expectation.amountWei = (1n << 120n).toString(); },
    (v) => { v.expectation.changeWei = '0'; }, (v) => { v.expectation.sourceLeaves.pop(); },
    (v) => { v.expectation.sourceLeaves = []; v.publicSignals[3] = '0'; },
    (v) => { v.expectation.inputNullifiers[0] = '8'; }, (v) => { v.expectation.outputs[0].leaf = '9'; },
    (v) => { v.expectation.outputs[0].memo = '0x12'; }, (v) => { v.transaction.data += '00'; },
    (v) => { v.transaction.data = '0x12345678' + v.transaction.data.slice(10); },
    (v) => { v.transaction.data = v.transaction.data.slice(0, -1) + '1'; },
  ];
  for (const mutate of mutations) { const value = fixture(); mutate(value); assert.throws(() => parseRecoveryRecord(value)); }
  for (const status of ['idle', 'unknown', 'invalid']) {
    const value = fixture('payment', 'confirmed');
    Reflect.set(Object(value.stage.state), 'status', status);
    assert.throws(() => parseRecoveryRecord(value));
  }
  for (const stage of ['signed', 'confirmed'] as const) {
    const value = fixture('payment', stage);
    Reflect.set(stage === 'signed' ? value.stage : Object(value.stage.state), 'reservationWei', '201');
    assert.throws(() => parseRecoveryRecord(value));
  }
  const exit = fixture('exit'); exit.expectation.changeWei = '1';
  assert.throws(() => parseRecoveryRecord(exit));
  for (const [field, changed] of [['hash', '0x0'], ['blockNumber', '0x01'], ['feeWei', '201'], ['feeWei', '0']]) {
    const value = fixture('payment', 'confirmed');
    Reflect.set(Object(value.stage.state), field, changed);
    assert.throws(() => parseRecoveryRecord(value));
  }
  const intent = fixture(); Reflect.set(intent.stage, 'hash', HASH);
  assert.throws(() => parseRecoveryRecord(intent));
});

test('immutable snapshots are independent of original nested references and async edits', async () => {
  const original = fixture();
  const parsed = parseRecoveryRecord(original);
  const encrypting = encryptRecoveryRecord(parsed, PASSWORD);
  original.expectation.outputs[0].memo = '0x'; original.expectation.sourceLeaves[0] = '100';
  original.transaction.pricing.gasPrice = '300'; original.publicSignals[0] = '999';
  assert.equal(parsed.expectation.outputs[0].memo.length, 132);
  assert.equal(parsed.expectation.sourceLeaves[0], '9');
  assert.equal(parsed.publicSignals[0], tree([9n, 10n]).root.toString());
  assert.equal(Reflect.set(parsed.transaction.pricing, 'gasPrice', '999'), false);
  assert.equal(Reflect.set(parsed.stage, 'type', 'signed'), false);
  assert.equal(Reflect.set(parsed.expectation.outputs[0], 'leaf', '999'), false);
  assert.equal(Reflect.set(parsed.expectation.sourceLeaves, '0', '999'), false);
  assert.deepEqual(await decryptRecoveryRecord(await encrypting, PASSWORD), parsed);
});

test('malformed and oversized data are bounded before crypto and parsing', async () => {
  for (const value of [null, [], {}, '{', 'x'.repeat(1024 * 1024 + 1)]) assert.throws(() => parseRecoveryRecord(value));
  const oversized = fixture(); oversized.expectation.sourceLeaves = Array.from({ length: 4098 }, () => '1');
  assert.throws(() => parseRecoveryRecord(oversized));
  const calldata = fixture(); calldata.transaction.data = '0xabca2b04' + '00'.repeat(16385);
  assert.throws(() => parseRecoveryRecord(calldata));
  for (const password of ['short', 'x'.repeat(1025)]) {
    await assert.rejects(encryptRecoveryRecord(parseRecoveryRecord(fixture()), password), /INVALID_RECOVERY_PASSPHRASE/);
  }
  for (const value of ['{', 'x'.repeat(2 * 1024 * 1024 + 1024), JSON.stringify({ v: 1 })]) {
    await assert.rejects(decryptRecoveryRecord(value, PASSWORD));
  }
  const encoded = await encryptRecoveryRecord(parseRecoveryRecord(fixture()), PASSWORD);
  for (const password of ['short', 'x'.repeat(1025)]) {
    await assert.rejects(decryptRecoveryRecord(encoded, password), /INVALID_RECOVERY_PASSPHRASE/);
  }
  const oversizedEnvelope: unknown = JSON.parse(encoded);
  Reflect.set(Object(oversizedEnvelope), 'ciphertext', '00'.repeat(1024 * 1024 + 17));
  await assert.rejects(decryptRecoveryRecord(JSON.stringify(oversizedEnvelope), PASSWORD));
  const sparse = fixture(); delete sparse.publicSignals[1]; assert.throws(() => parseRecoveryRecord(sparse));
  const extra = fixture(); Reflect.set(extra.expectation.sourceLeaves, 'notes', []);
  assert.throws(() => parseRecoveryRecord(extra));
});

test('encryption uses fresh salt and iv and supports bounded eip1559 public pricing', async () => {
  const value = fixture();
  Reflect.set(value.transaction, 'pricing', { type: 'eip1559', maxFeePerGas: '2', maxPriorityFeePerGas: '1' });
  const record = parseRecoveryRecord(value);
  const first = await encryptRecoveryRecord(record, PASSWORD);
  const second = await encryptRecoveryRecord(record, PASSWORD);
  assert.notEqual(first, second);
  assert.deepEqual(await decryptRecoveryRecord(first, PASSWORD), record);
  Reflect.set(value.transaction, 'pricing', { type: 'eip1559', maxFeePerGas: '2', maxPriorityFeePerGas: '3' });
  assert.throws(() => parseRecoveryRecord(value));
});

test('source and output roots reject mutations even with matching public calldata', () => {
  const bindSignals = (value: ReturnType<typeof fixture>): void => {
    const offset = 10 + 8 * 64;
    value.transaction.data = value.transaction.data.slice(0, offset) +
      value.publicSignals.map((signal) => BigInt(signal).toString(16).padStart(64, '0')).join('') +
      value.transaction.data.slice(offset + 11 * 64);
  };
  for (const kind of ['payment', 'exit'] as const) {
    for (const index of [0, 1, 2]) {
      const value = fixture(kind);
      value.publicSignals[index] = ((BigInt(value.publicSignals[index]) + 1n) % FIELD).toString();
      bindSignals(value);
      assert.throws(() => parseRecoveryRecord(value), /INVALID_RECOVERY_RECORD/);
    }
    for (const leaves of [['11', '10'], ['10', '9']]) {
      const value = fixture(kind);
      value.expectation.sourceLeaves = leaves;
      assert.throws(() => parseRecoveryRecord(value), /INVALID_RECOVERY_RECORD/);
    }
  }
  const payment = fixture();
  payment.publicSignals[2] = payment.publicSignals[0]; bindSignals(payment);
  assert.throws(() => parseRecoveryRecord(payment), /INVALID_RECOVERY_RECORD/);
  const exit = fixture('exit');
  exit.publicSignals[2] = tree([9n, 10n, 5n, 6n]).root.toString(); bindSignals(exit);
  assert.throws(() => parseRecoveryRecord(exit), /INVALID_RECOVERY_RECORD/);
});

test('backup requires exact authenticated readback and explicit independent-backup assertion', async () => {
  const record = parseRecoveryRecord(fixture());
  const backup = new OperationBackup(record);
  const exported = await backup.export(PASSWORD);
  assert.equal(exported.fingerprint, await recoveryFingerprint(record));
  assert.equal(exported.ciphertext.includes(record.expectation.recipient), false);
  const other = fixture(); other.operation = 'other-operation';
  await assert.rejects(backup.acknowledge({ ciphertext: await encryptRecoveryRecord(parseRecoveryRecord(other), PASSWORD),
    passphrase: PASSWORD, userConfirmedIndependentBackup: true }), /EXACT_READBACK/);
  assert.equal(await backup.acknowledge({ ciphertext: exported.ciphertext, passphrase: PASSWORD, userConfirmedIndependentBackup: true }), exported.fingerprint);
  await backup.persistIntent(record.operation, 'positive', record.transaction, 200n);
  await assert.rejects(backup.persistIntent(record.operation, 'positive', record.transaction, 200n), /UNRESOLVED/);
});

test('backup invalidation, changed intent and sign/hash gap never permit retry/send', async () => {
  const record = parseRecoveryRecord(fixture());
  for (const mutation of ['invalidate', 'transaction', 'operation', 'reservation']) {
    const backup = new OperationBackup(record);
    const exported = await backup.export(PASSWORD);
    await backup.acknowledge({ ciphertext: exported.ciphertext, passphrase: PASSWORD, userConfirmedIndependentBackup: true });
    if (mutation === 'invalidate') backup.invalidate();
    await assert.rejects(backup.persistIntent(mutation === 'operation' ? 'other' : record.operation, 'positive',
      mutation === 'transaction' ? { ...record.transaction, nonce: '1' } : record.transaction,
      mutation === 'reservation' ? 201n : 200n), /NOT_ACKNOWLEDGED/);
    await assert.rejects(backup.persistIntent(record.operation, 'positive', record.transaction, 200n), /UNRESOLVED/);
  }
  const backup = new OperationBackup(record);
  const exported = await backup.export(PASSWORD);
  await backup.acknowledge({ ciphertext: exported.ciphertext, passphrase: PASSWORD, userConfirmedIndependentBackup: true });
  await backup.persistIntent(record.operation, 'positive', record.transaction, 200n);
  await assert.rejects(backup.persistSignedHash(record.operation, HASH, 200n), /WRITER_UNAVAILABLE/);
  assert.equal(backup.record().stage.type, 'signed');
  await assert.rejects(backup.persistIntent(record.operation, 'positive', record.transaction, 200n), /UNRESOLVED/);
});

test('signed-hash writer must return exact current stage; stale intent backup fails', async () => {
  const record = parseRecoveryRecord(fixture());
  for (const stale of [false, true]) {
    const backup = new OperationBackup(record, async (signed) => ({
      ciphertext: await encryptRecoveryRecord(stale ? record : signed, PASSWORD), passphrase: PASSWORD,
      userConfirmedIndependentBackup: true }));
    const exported = await backup.export(PASSWORD);
    await backup.acknowledge({ ciphertext: exported.ciphertext, passphrase: PASSWORD, userConfirmedIndependentBackup: true });
    await backup.persistIntent(record.operation, 'positive', record.transaction, 200n);
    if (stale) await assert.rejects(backup.persistSignedHash(record.operation, HASH, 200n), /EXACT_READBACK/);
    else await backup.persistSignedHash(record.operation, HASH, 200n);
    assert.equal(backup.record().stage.type, 'signed');
  }
});

test('cancelled asynchronous readback cannot restore acknowledgement', async () => {
  const record = parseRecoveryRecord(fixture());
  const backup = new OperationBackup(record);
  const exported = await backup.export(PASSWORD);
  const pending = backup.acknowledge({ ciphertext: exported.ciphertext, passphrase: PASSWORD, userConfirmedIndependentBackup: true });
  backup.invalidate();
  await assert.rejects(pending, /EXACT_READBACK|STALE/);
  await assert.rejects(backup.persistIntent(record.operation, 'positive', record.transaction, 200n), /NOT_ACKNOWLEDGED/);
});

test('cancellation during intent fingerprint cannot release signing acknowledgement', async () => {
  const record = parseRecoveryRecord(fixture());
  const backup = new OperationBackup(record);
  const exported = await backup.export(PASSWORD);
  await backup.acknowledge({ ciphertext: exported.ciphertext, passphrase: PASSWORD, userConfirmedIndependentBackup: true });
  const pending = backup.persistIntent(record.operation, 'positive', record.transaction, 200n);
  backup.invalidate();
  await assert.rejects(pending, /STALE|NOT_ACKNOWLEDGED/);
  await assert.rejects(backup.persistIntent(record.operation, 'positive', record.transaction, 200n), /UNRESOLVED/);
});

test('cancellation during signed writer cannot revive a cancelled attempt', async () => {
  const record = parseRecoveryRecord(fixture());
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const backup = new OperationBackup(record, async (signed) => {
    const ciphertext = await encryptRecoveryRecord(signed, PASSWORD);
    entered.resolve();
    await release.promise;
    return { ciphertext, passphrase: PASSWORD, userConfirmedIndependentBackup: true };
  });
  const exported = await backup.export(PASSWORD);
  await backup.acknowledge({ ciphertext: exported.ciphertext, passphrase: PASSWORD, userConfirmedIndependentBackup: true });
  await backup.persistIntent(record.operation, 'positive', record.transaction, 200n);
  const pending = backup.persistSignedHash(record.operation, HASH, 200n);
  await entered.promise;
  backup.invalidate();
  release.resolve();
  await assert.rejects(pending, /STALE/);
  assert.equal(backup.record().stage.type, 'signed');
  await assert.rejects(backup.persistIntent(record.operation, 'positive', record.transaction, 200n), /UNRESOLVED/);
});
