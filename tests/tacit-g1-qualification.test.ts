import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { countOpcodes, EXISTING_PTAU, inspectContainer, qualifyIdentity, requireVerificationSuccess } from '../scripts/tacit-g1-qualification.ts';

const sample = Buffer.from('public synthetic artifact');
const identity = { bytes: sample.length, sha256: createHash('sha256').update(sample).digest('hex'), blake2b512: createHash('blake2b512').update(sample).digest('hex') };
test('qualification requires full size and both independent digests', () => {
  assert.deepEqual(qualifyIdentity(sample, identity), identity);
  assert.throws(() => qualifyIdentity(sample.subarray(1), identity), /size/);
  assert.throws(() => qualifyIdentity(Buffer.from('Public synthetic artifact'), identity), /SHA256/);
  assert.throws(() => qualifyIdentity(sample, { ...identity, blake2b512: '0'.repeat(128) }), /BLAKE2b512/);
});
test('known XML or partial response cannot qualify as the existing production PTAU', () => {
  assert.throws(() => qualifyIdentity(Buffer.from('<Error>AccessDenied</Error>'), EXISTING_PTAU), /size/);
  assert.throws(() => qualifyIdentity(sample, { ...identity, bytes: NaN }), /Invalid artifact/);
  assert.throws(() => qualifyIdentity(sample, { ...identity, sha256: 'not-a-digest' }), /Invalid artifact/);
});
function container(): Buffer {
  const bytes = Buffer.alloc(27);
  bytes.write('ptau'); bytes.writeUInt32LE(1, 4); bytes.writeUInt32LE(1, 8);
  bytes.writeUInt32LE(1, 12); bytes.writeBigUInt64LE(3n, 16); bytes.write('abc', 24);
  return bytes;
}
test('binary container checks magic version sections exact termination', () => {
  assert.deepEqual(inspectContainer(container(), 'ptau'), [{ id: 1, offset: 24, bytes: 3 }]);
  assert.throws(() => inspectContainer(container(), 'zkey'), /header/);
  const wrongVersion = container(); wrongVersion.writeUInt32LE(2, 4);
  assert.throws(() => inspectContainer(wrongVersion, 'ptau'), /header/);
  assert.throws(() => inspectContainer(container().subarray(0, 26), 'ptau'), /Truncated/);
  assert.throws(() => inspectContainer(Buffer.concat([container(), Buffer.from([0])]), 'ptau'), /Trailing/);
});
test('binary parser rejects huge lengths zero counts and duplicate section IDs', () => {
  const huge = container(); huge.writeBigUInt64LE(2n ** 63n, 16);
  assert.throws(() => inspectContainer(huge, 'ptau'), /Truncated/);
  const zero = container(); zero.writeUInt32LE(0, 8);
  assert.throws(() => inspectContainer(zero, 'ptau'), /count/);
  const duplicate = Buffer.concat([container(), container().subarray(12)]); duplicate.writeUInt32LE(2, 8);
  assert.throws(() => inspectContainer(duplicate, 'ptau'), /duplicate/);
});
test('opcode scan does not mistake PUSH immediate data for new fork opcodes', () => {
  assert.deepEqual(countOpcodes('655f5c5d5e494a5f5d'), { PUSH0: 1, TLOAD: 0, TSTORE: 1, MCOPY: 0, BLOBHASH: 0, BLOBBASEFEE: 0 });
  assert.throws(() => countOpcodes('0x5f'), /Invalid/);
});
test('zero exit or log marker alone is not cryptographic verification', () => {
  requireVerificationSuccess(0, 'ZKey Ok!', 'ZKey Ok!');
  assert.throws(() => requireVerificationSuccess(1, 'ZKey Ok!', 'ZKey Ok!'), /did not confirm/);
  assert.throws(() => requireVerificationSuccess(0, 'unknown', 'ZKey Ok!'), /did not confirm/);
  assert.throws(() => requireVerificationSuccess(null, 'ZKey Ok!', 'ZKey Ok!'), /did not confirm/);
});
test('PTAU contribution success is not whole-file verification success', () => {
  assert.throws(() => requireVerificationSuccess(0, 'Powers Of tau file OK!', 'Powers Of tau file OK!'), /did not confirm/);
  assert.throws(() => requireVerificationSuccess(0, 'Powers Of tau file OK!\n[ERROR] snarkJS: tauG1 section. Powers do not match', 'Powers of Tau Ok!'), /did not confirm/);
  requireVerificationSuccess(0, '\u001b[32m[INFO]\u001b[0m snarkJS: Powers of Tau Ok!\n', 'Powers of Tau Ok!');
});
test('verification requires an exact final success record without contradictory errors', () => {
  assert.throws(() => requireVerificationSuccess(0, 'not ZKey Ok!', 'ZKey Ok!'), /did not confirm/);
  assert.throws(() => requireVerificationSuccess(0, 'ZKey Ok!\nlater failure', 'ZKey Ok!'), /did not confirm/);
  assert.throws(() => requireVerificationSuccess(0, '[ERROR] snarkJS: failed\nZKey Ok!', 'ZKey Ok!'), /did not confirm/);
  assert.throws(() => requireVerificationSuccess(0, 'anything', ''), /did not confirm/);
});
