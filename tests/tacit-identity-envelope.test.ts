import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encryptIdentityEnvelope, decryptIdentityEnvelope,
  IDENTITY_ENVELOPE_VERSION, IDENTITY_ENVELOPE_PBKDF2_ITER, IDENTITY_KEY_BYTES } from '../src/tacit/identity-envelope.ts';
import { makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys } from '../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { secp, bytesToHex, hexToBytes } from '../vendor/tacit/dapp/vendor/tacit-deps.min.js';

// Verbatim reference of the pinned upstream pair (dapp/recover/core.js
// encryptPrivkey/decryptPrivkey, revision a956fa4ee9c221f31c1aaa9e451611e6c346001e).
// It is independent of src/tacit/identity-envelope.ts and proves the local
// module reuses the upstream format rather than inventing a compatible-looking one.
async function upstreamDeriveKdf(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const base = await globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await globalThis.crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base, 256));
}
async function upstreamEncryptPrivkey(priv: Uint8Array<ArrayBuffer>, passphrase: string): Promise<string> {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await globalThis.crypto.subtle.importKey('raw', await upstreamDeriveKdf(passphrase, salt, IDENTITY_ENVELOPE_PBKDF2_ITER), 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, priv));
  return JSON.stringify({ v: 1, kdf: 'pbkdf2', iter: IDENTITY_ENVELOPE_PBKDF2_ITER, salt: bytesToHex(salt), iv: bytesToHex(iv), ct: bytesToHex(ct), pub: bytesToHex(secp.getPublicKey(priv, true)) });
}
async function upstreamDecryptPrivkey(raw: string, passphrase: string): Promise<Uint8Array<ArrayBuffer>> {
  let envelope: { v?: unknown; kdf?: unknown; iter?: unknown; salt?: unknown; iv?: unknown; ct?: unknown };
  try { envelope = JSON.parse(raw) as typeof envelope; } catch { throw new Error('Saved wallet data is malformed.'); }
  if (envelope.v !== 1 || envelope.kdf !== 'pbkdf2') throw new Error('This saved wallet format is not supported.');
  const iter = typeof envelope.iter === 'number' && Number.isInteger(envelope.iter) && envelope.iter >= 100000 ? Math.min(envelope.iter, 5000000) : IDENTITY_ENVELOPE_PBKDF2_ITER;
  const saltText = envelope.salt; const ivText = envelope.iv; const ctText = envelope.ct;
  if (typeof saltText !== 'string' || typeof ivText !== 'string' || typeof ctText !== 'string') throw new Error('Saved wallet data is malformed.');
  try {
    const key = await globalThis.crypto.subtle.importKey('raw', await upstreamDeriveKdf(passphrase, hexToBytes(saltText), iter), 'AES-GCM', false, ['decrypt']);
    const out = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: hexToBytes(ivText) }, key, hexToBytes(ctText)));
    if (out.length !== IDENTITY_KEY_BYTES) throw new Error();
    return out;
  } catch { throw new Error('Wrong passphrase or damaged saved wallet data.'); }
}

const P: Record<number, (values: readonly bigint[]) => bigint> = { 2: poseidon2, 3: poseidon3, 4: poseidon4, 5: poseidon5, 7: poseidon7 };
const zk = makeEvmPoolZk<{ readonly poseidon: (values: readonly bigint[]) => bigint }>({ poseidon: (values: readonly bigint[]): bigint => P[values.length](values) });
const SCOPE_CURVE_ORDER = secp.CURVE.n;
const PASS = ['locally', 'synthetic', 'identity', 'envelope', 'only'].join('-');

function randomIdentityScalar(): Uint8Array<ArrayBuffer> {
  for (;;) {
    const raw = globalThis.crypto.getRandomValues(new Uint8Array(32));
    let value = 0n;
    for (const byte of raw) value = (value << 8n) | BigInt(byte);
    if (value > 0n && value < SCOPE_CURVE_ORDER) return raw;
  }
}

function identityFingerprint(keys: ReturnType<typeof evmPoolKeys>): string {
  return JSON.stringify({ address: keys.address, v: keys.v.toString(), A: keys.A.map((value: bigint): string => value.toString()), N: keys.N.map((value: bigint): string => value.toString()) });
}

test('round-trip restores the exact 32-byte identity key', async (): Promise<void> => {
  const key = randomIdentityScalar();
  const envelope = await encryptIdentityEnvelope(key, PASS);
  const restored = await decryptIdentityEnvelope(envelope, PASS);
  assert.equal(restored.length, IDENTITY_KEY_BYTES);
  assert.deepEqual([...restored], [...key]);
});

test('envelope shape matches the pinned upstream v1 format', async (): Promise<void> => {
  const key = randomIdentityScalar();
  const parsed = JSON.parse(await encryptIdentityEnvelope(key, PASS)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), ['ct', 'iter', 'iv', 'kdf', 'pub', 'salt', 'v']);
  assert.equal(parsed.v, IDENTITY_ENVELOPE_VERSION);
  assert.equal(parsed.kdf, 'pbkdf2');
  assert.equal(parsed.iter, IDENTITY_ENVELOPE_PBKDF2_ITER);
  assert.equal(typeof parsed.salt, 'string');
  assert.equal(typeof parsed.iv, 'string');
  assert.equal(typeof parsed.ct, 'string');
  assert.equal(hexToBytes(parsed.salt as string).length, 16);
  assert.equal(hexToBytes(parsed.iv as string).length, 12);
  // 32-byte plaintext plus a 16-byte GCM tag.
  assert.equal(hexToBytes(parsed.ct as string).length, IDENTITY_KEY_BYTES + 16);
  assert.equal(parsed.pub, bytesToHex(secp.getPublicKey(key, true)));
});

test('fresh-context restore re-derives the identical EVM-pool identity with no PQ root', async (): Promise<void> => {
  const key = randomIdentityScalar();
  const before = evmPoolKeys(zk, key);
  const envelope = await encryptIdentityEnvelope(key, PASS);
  // A fresh derivation from the decrypted key alone must reproduce the wallet;
  // the EVM-pool flow depends on no post-quantum root.
  const restored = await decryptIdentityEnvelope(envelope, PASS);
  const after = evmPoolKeys(zk, restored);
  assert.equal(identityFingerprint(before), identityFingerprint(after));
  assert.equal(before.address, after.address);
  assert.equal('pq' in after, false);
  assert.equal('kemHash' in after, false);
});

test('local module and pinned upstream reference interop in both directions', async (): Promise<void> => {
  const key = randomIdentityScalar();
  const mine = await encryptIdentityEnvelope(key, PASS);
  const theirs = await upstreamEncryptPrivkey(key, PASS);
  assert.deepEqual([...await decryptIdentityEnvelope(theirs, PASS)], [...key]);
  assert.deepEqual([...await upstreamDecryptPrivkey(mine, PASS)], [...key]);
});

test('wrong passphrase is rejected with a single indistinguishable failure', async (): Promise<void> => {
  const key = randomIdentityScalar();
  const envelope = await encryptIdentityEnvelope(key, PASS);
  await assert.rejects(decryptIdentityEnvelope(envelope, PASS + '-wrong'), (error: unknown): boolean =>
    error instanceof Error && error.message === 'IDENTITY_ENVELOPE_WRONG_PASSPHRASE_OR_DAMAGED');
});

test('corrupt or substituted envelope fails closed, never yields the expected identity silently', async (): Promise<void> => {
  const key = randomIdentityScalar();
  const envelope = await encryptIdentityEnvelope(key, PASS);
  const parsed = JSON.parse(envelope) as Record<string, string | number>;
  // Flip one ciphertext hex nibble.
  const tampered = { ...parsed, ct: (parsed.ct as string).slice(0, -1) + ((parsed.ct as string).endsWith('0') ? 'f' : '0') };
  await assert.rejects(decryptIdentityEnvelope(JSON.stringify(tampered), PASS), /IDENTITY_ENVELOPE_WRONG_PASSPHRASE_OR_DAMAGED/);
  // Unsupported version and kdf are refused before decrypting.
  await assert.rejects(decryptIdentityEnvelope(JSON.stringify({ ...parsed, v: 2 }), PASS), (error: unknown): boolean =>
    error instanceof Error && error.message === 'IDENTITY_ENVELOPE_UNSUPPORTED');
  await assert.rejects(decryptIdentityEnvelope(JSON.stringify({ ...parsed, kdf: 'argon2id' }), PASS), (error: unknown): boolean =>
    error instanceof Error && error.message === 'IDENTITY_ENVELOPE_UNSUPPORTED');
  // Malformed input is refused as malformed, not as a wrong passphrase.
  await assert.rejects(decryptIdentityEnvelope('not json', PASS), (error: unknown): boolean =>
    error instanceof Error && error.message === 'IDENTITY_ENVELOPE_MALFORMED');
  await assert.rejects(decryptIdentityEnvelope('[]', PASS), (error: unknown): boolean =>
    error instanceof Error && error.message === 'IDENTITY_ENVELOPE_MALFORMED');
  // A substituted envelope (another identity, same passphrase) restores a
  // different identity; it can never pretend to be the expected one.
  const other = randomIdentityScalar();
  const substituted = await encryptIdentityEnvelope(other, PASS);
  const restored = await decryptIdentityEnvelope(substituted, PASS);
  assert.notDeepEqual([...restored], [...key]);
  assert.notEqual(identityFingerprint(evmPoolKeys(zk, restored)), identityFingerprint(evmPoolKeys(zk, key)));
});

test('the pub field is informational: altering it does not change the restored key', async (): Promise<void> => {
  const key = randomIdentityScalar();
  const envelope = await encryptIdentityEnvelope(key, PASS);
  const parsed = JSON.parse(envelope) as Record<string, string | number>;
  const altered = { ...parsed, pub: bytesToHex(secp.getPublicKey(randomIdentityScalar(), true)) };
  const restored = await decryptIdentityEnvelope(JSON.stringify(altered), PASS);
  assert.deepEqual([...restored], [...key]);
  assert.equal(identityFingerprint(evmPoolKeys(zk, restored)), identityFingerprint(evmPoolKeys(zk, key)));
});

test('encryption rejects keys that are not exactly 32 bytes', async (): Promise<void> => {
  await assert.rejects(encryptIdentityEnvelope(new Uint8Array(31), PASS), (error: unknown): boolean =>
    error instanceof Error && error.message === 'IDENTITY_ENVELOPE_KEY_LENGTH');
  await assert.rejects(encryptIdentityEnvelope(new Uint8Array(33), PASS), (error: unknown): boolean =>
    error instanceof Error && error.message === 'IDENTITY_ENVELOPE_KEY_LENGTH');
});

test('a genuinely fresh process restores the same identity from the envelope', async (): Promise<void> => {
  const key = randomIdentityScalar();
  const expected = identityFingerprint(evmPoolKeys(zk, key));
  const helper = fileURLToPath(new URL('./identity-envelope-fresh-context.ts', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'tacit-identity-'));
  const input = join(directory, 'envelope.json');
  try {
    writeFileSync(input, JSON.stringify({ envelope: await encryptIdentityEnvelope(key, PASS), passphrase: PASS }));
    const stdout = execFileSync(process.execPath, ['--experimental-strip-types', helper, input], { encoding: 'utf8', timeout: 60000 });
    const result = JSON.parse(stdout) as { address: string; v: string; A: string[]; N: string[]; pq: boolean };
    assert.equal(JSON.stringify({ address: result.address, v: result.v, A: result.A, N: result.N }), expected);
    assert.equal(result.pq, false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
