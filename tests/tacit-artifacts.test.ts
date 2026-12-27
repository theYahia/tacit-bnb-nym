import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TACIT_PRODUCTION_PINS, verifyArtifactBytes, verifyExportedVerifier, verifyProductionManifest, verifyVerificationKey } from '../src/tacit/artifacts.ts';
import { createHash } from 'node:crypto';

test('Tacit artifact verification hashes exact bytes and rejects tampering', async () => {
  const bytes = new TextEncoder().encode('abc');
  const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.equal(await verifyArtifactBytes(bytes, expected), expected);
  await assert.rejects(verifyArtifactBytes(new TextEncoder().encode('abd'), expected), /mismatch/);
  await assert.rejects(verifyArtifactBytes(bytes, '0'.repeat(64)), /mismatch/);
});

test('semantic VK hashes big-endian coordinates in snarkjs G2 order, not JSON bytes', async () => {
  const vk = { protocol: 'groth16', curve: 'bn128', nPublic: 11, vk_alpha_1: ['1', '2', '1'],
    vk_beta_2: [['3', '4'], ['5', '6'], ['1', '0']],
    vk_gamma_2: [['7', '8'], ['9', '10'], ['1', '0']],
    vk_delta_2: [['11', '12'], ['13', '14'], ['1', '0']],
    IC: Array.from({ length: 12 }, (_, i) => [String(15 + i * 2), String(16 + i * 2), '1']) };
  const bytes = Buffer.concat(Array.from({ length: 38 }, (_, i) => Buffer.from(BigInt(i + 1).toString(16).padStart(64, '0'), 'hex')));
  const hash = createHash('sha256').update(bytes).digest('hex');
  assert.equal(await verifyVerificationKey(vk, hash), hash);
  await assert.rejects(verifyVerificationKey({ ...vk, vk_beta_2: [['4', '3'], ['6', '5']] }, hash), /mismatch/);
  await assert.rejects(verifyVerificationKey({ ...vk, IC: vk.IC.slice(1) }, hash), /count/);
  for (const coordinate of ['-1', '01', '0x12', '1.2', '9'.repeat(79), String(2n ** 256n)]) {
    await assert.rejects(verifyVerificationKey({ ...vk, vk_alpha_1: [coordinate, '2'] }, hash));
  }
  for (const malformed of [null, [], {}, { ...vk, nPublic: 10 }, { ...vk, protocol: 'plonk' }, { ...vk, vk_gamma_2: null }]) {
    await assert.rejects(verifyVerificationKey(malformed, hash));
  }
});

test('Tacit verifier refuses empty bytes and malformed or unpinned digest', async () => {
  await assert.rejects(verifyArtifactBytes(new Uint8Array(), '0'.repeat(64)), /empty/);
  await assert.rejects(verifyArtifactBytes(new Uint8Array([1]), ''), /digest/);
  await assert.rejects(verifyArtifactBytes(new Uint8Array([1]), '0x' + '0'.repeat(64)), /digest/);
});

test('production manifest pins must all agree; partial and DEV manifests fail closed', () => {
  const manifest = { ...TACIT_PRODUCTION_PINS };
  assert.doesNotThrow(() => verifyProductionManifest(manifest));
  for (const field of Object.keys(manifest)) {
    assert.throws(() => verifyProductionManifest({ ...manifest, [field]: '0'.repeat(64) }), /mismatch/);
    const incomplete: Record<string, unknown> = { ...manifest };
    delete incomplete[field];
    assert.throws(() => verifyProductionManifest(incomplete), /missing/);
  }
  for (const invalid of [null, [], 'manifest', { circuit_hash: manifest.circuit_hash }]) {
    assert.throws(() => verifyProductionManifest(invalid));
  }
});

test('exported verifier permits only the upstream contract-name substitution', () => {
  const generated = 'pragma solidity >=0.7.0 <0.9.0;\ncontract Groth16Verifier { uint constant r = 1; }';
  const pinned = generated.replace('Groth16Verifier', 'TransactVerifier');
  assert.doesNotThrow(() => verifyExportedVerifier(generated, pinned));
  assert.throws(() => verifyExportedVerifier(generated.replace('r = 1', 'r = 2'), pinned), /differs/);
  assert.throws(() => verifyExportedVerifier(generated + '\n// additional source', pinned), /differs/);
  assert.throws(() => verifyExportedVerifier(generated + '\ncontract Groth16Verifier { }', pinned), /declaration/);
  assert.throws(() => verifyExportedVerifier(pinned, pinned), /declaration/);
});
