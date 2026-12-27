// Pin-exact reuse of the upstream "encrypted identity-key envelope"
// (dapp/recover/core.js encryptPrivkey/decryptPrivkey at revision
// a956fa4ee9c221f31c1aaa9e451611e6c346001e). A Tacit identity is a single
// 32-byte key and everything else (EVM-pool keys, balances, notes, deposit
// addresses) derives from it, so restoring identity in a fresh context means
// recovering exactly these 32 bytes. This envelope is the ONLY accepted
// identity-backup format: PBKDF2-SHA256 (600000 iterations) derives a 256-bit
// key, AES-256-GCM (no AAD) encrypts the raw 32-byte key, and the saved map is
// { v:1, kdf:'pbkdf2', iter, salt, iv, ct, pub }. decryptPrivkey refuses any
// plaintext that is not exactly 32 bytes. The `pub` field records the
// secp256k1 public half of the identity scalar; the EVM-pool wallet ignores it
// and derives from the 32-byte key alone, so a valid scalar is required only
// while encrypting, not while deriving pool identity.
//
// This is deliberately distinct from `src/tacit/user-recovery.ts` (PPD-UR/1
// operation records), `src/protected/relayed-operation-recovery.ts` (PPD-R/3),
// and upstream `sealState/openState` (view-level state, needs the key already).

import { secp, bytesToHex, hexToBytes } from '../../vendor/tacit/dapp/vendor/tacit-deps.min.js';

export const IDENTITY_ENVELOPE_VERSION: number = 1;
export const IDENTITY_ENVELOPE_PBKDF2_ITER: number = 600000;
export const IDENTITY_KEY_BYTES: number = 32;
const MIN_ACCEPTED_ITER = 100000;
const MAX_ACCEPTED_ITER = 5000000;

// deriveBits path identical to upstream deriveKdf: a raw 256-bit PBKDF2 output
// imported as an AES-GCM key, never exported, so the passphrase is not retained.
async function deriveKeyBytes(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const base = await globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await globalThis.crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base, 256));
}

// Exactly upstream encryptPrivkey: the 32-byte identity key is the plaintext.
export async function encryptIdentityEnvelope(privateKey: Uint8Array<ArrayBuffer>, passphrase: string): Promise<string> {
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== IDENTITY_KEY_BYTES) {
    throw new Error('IDENTITY_ENVELOPE_KEY_LENGTH');
  }
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await globalThis.crypto.subtle.importKey('raw', await deriveKeyBytes(passphrase, salt, IDENTITY_ENVELOPE_PBKDF2_ITER), 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, privateKey));
  // An invalid secret (outside [1, n-1]) cannot produce a public half; the
  // upstream pair fails the same way, so callers must supply a valid scalar.
  return JSON.stringify({
    v: IDENTITY_ENVELOPE_VERSION,
    kdf: 'pbkdf2',
    iter: IDENTITY_ENVELOPE_PBKDF2_ITER,
    salt: bytesToHex(salt),
    iv: bytesToHex(iv),
    ct: bytesToHex(ciphertext),
    pub: bytesToHex(secp.getPublicKey(privateKey, true)),
  });
}

// Exactly upstream decryptPrivkey: returns the raw 32-byte identity key, or a
// single indistinguishable failure for a wrong passphrase or damaged data.
export async function decryptIdentityEnvelope(raw: string, passphrase: string): Promise<Uint8Array> {
  let envelope: unknown;
  try { envelope = JSON.parse(raw); } catch { throw new Error('IDENTITY_ENVELOPE_MALFORMED'); }
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) throw new Error('IDENTITY_ENVELOPE_MALFORMED');
  const fields = envelope as Record<string, unknown>;
  if (fields.v !== IDENTITY_ENVELOPE_VERSION || fields.kdf !== 'pbkdf2') throw new Error('IDENTITY_ENVELOPE_UNSUPPORTED');
  const iter = typeof fields.iter === 'number' && Number.isInteger(fields.iter) && fields.iter >= MIN_ACCEPTED_ITER
    ? Math.min(fields.iter, MAX_ACCEPTED_ITER) : IDENTITY_ENVELOPE_PBKDF2_ITER;
  if (typeof fields.salt !== 'string' || typeof fields.iv !== 'string' || typeof fields.ct !== 'string') throw new Error('IDENTITY_ENVELOPE_MALFORMED');
  try {
    const key = await globalThis.crypto.subtle.importKey('raw', await deriveKeyBytes(passphrase, hexToBytes(fields.salt), iter), 'AES-GCM', false, ['decrypt']);
    const plaintext = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: hexToBytes(fields.iv) }, key, hexToBytes(fields.ct)));
    if (plaintext.length !== IDENTITY_KEY_BYTES) throw new Error();
    return plaintext;
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'IDENTITY_ENVELOPE_MALFORMED') throw error;
    throw new Error('IDENTITY_ENVELOPE_WRONG_PASSPHRASE_OR_DAMAGED');
  }
}
