import { keccak_256, secp } from '../../vendor/tacit/dapp/vendor/tacit-deps.min.js';
import type { InspectedTransaction } from './signer.ts';

const MAX_BYTES = 131072;
const UINT256_MAX = (1n << 256n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;

function hex(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (byte): string => byte.toString(16).padStart(2, '0')).join('');
}

function integer(bytes: Uint8Array, maximum: bigint): bigint {
  if (bytes.length > 33 || bytes[0] === 0) throw new Error('LEGACY_INTEGER_ENCODING');
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  if (value > maximum) throw new Error('LEGACY_INTEGER_RANGE');
  return value;
}

function integerBytes(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array();
  const text = value.toString(16);
  const padded = text.length % 2 === 0 ? text : '0' + text;
  return Uint8Array.from(padded.match(/../g) ?? [], (pair): number => Number.parseInt(pair, 16));
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((sum, part): number => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}

function encodeItem(bytes: Uint8Array, list: boolean): Uint8Array {
  if (!list && bytes.length === 1 && bytes[0] < 128) return bytes;
  const base = list ? 192 : 128;
  return bytes.length <= 55 ? concatenate([Uint8Array.of(base + bytes.length), bytes]) :
    concatenate([Uint8Array.of(base + 55 + integerBytes(BigInt(bytes.length)).length), integerBytes(BigInt(bytes.length)), bytes]);
}

// Inspection only: no enrollment, key creation, signature generation or broadcast capability.
export async function inspectLegacyEip155Transaction(raw: string): Promise<InspectedTransaction> {
  if (typeof raw !== 'string' || raw.length > 2 + MAX_BYTES * 2 || !/^0x(?:[0-9a-fA-F]{2})+$/.test(raw))
    throw new Error('LEGACY_RAW_BYTES');
  const bytes = Uint8Array.from(raw.slice(2).match(/../g) ?? [], (pair): number => Number.parseInt(pair, 16));
  if (bytes[0] < 192) throw new Error('LEGACY_ONLY_UNSUPPORTED_TRANSACTION');
  function item(offset: number, boundary: number, list: boolean): { readonly start: number; readonly end: number } {
    const prefix = bytes[offset];
    if (offset >= boundary || prefix === undefined || (prefix >= 192) !== list) throw new Error('LEGACY_RLP_KIND');
    if (prefix < 128) return { start: offset, end: offset + 1 };
    const base = list ? 192 : 128;
    let length = prefix - base;
    let start = offset + 1;
    if (length > 55) {
      const count = length - 55;
      if (count > 4 || start + count > boundary || bytes[start] === 0) throw new Error('LEGACY_RLP_LENGTH');
      length = 0;
      for (const byte of bytes.slice(start, start + count)) length = length * 256 + byte;
      start += count;
      if (length <= 55) throw new Error('LEGACY_RLP_NONCANONICAL');
    }
    const end = start + length;
    if (end > boundary || !list && length === 1 && bytes[start] < 128) throw new Error('LEGACY_RLP_NONCANONICAL');
    return { start, end };
  }
  const outer = item(0, bytes.length, true);
  if (outer.end !== bytes.length) throw new Error('LEGACY_RLP_TRAILING');
  const fields: Uint8Array[] = [];
  let offset = outer.start;
  while (offset < outer.end) {
    if (fields.length === 9) throw new Error('LEGACY_RLP_FIELDS');
    const field = item(offset, outer.end, false);
    fields.push(bytes.slice(field.start, field.end));
    offset = field.end;
  }
  if (fields.length !== 9) throw new Error('LEGACY_RLP_FIELDS');
  const [nonceBytes, priceBytes, gasBytes, toBytes, valueBytes, dataBytes, vBytes, rBytes, sBytes] = fields;
  const nonce = integer(nonceBytes, UINT64_MAX - 1n);
  const gasPrice = integer(priceBytes, UINT256_MAX);
  const gasLimit = integer(gasBytes, UINT64_MAX);
  const value = integer(valueBytes, UINT256_MAX);
  const v = integer(vBytes, UINT256_MAX * 2n + 36n);
  const r = integer(rBytes, secp.CURVE.n - 1n);
  const s = integer(sBytes, secp.CURVE.n >> 1n);
  if (toBytes.length !== 0 && toBytes.length !== 20) throw new Error('LEGACY_RECIPIENT_LENGTH');
  if (gasLimit === 0n) throw new Error('LEGACY_GAS_LIMIT');
  if (v < 37n) throw new Error('LEGACY_EIP155_CHAIN_REQUIRED');
  if (r === 0n || s === 0n) throw new Error('LEGACY_SIGNATURE_SCALAR');
  const chainId = (v - 35n) / 2n;
  const recovery = Number((v - 35n) % 2n);
  const unsigned = [...fields.slice(0, 6), integerBytes(chainId), new Uint8Array(), new Uint8Array()];
  const digest = keccak_256(encodeItem(concatenate(unsigned.map((field): Uint8Array => encodeItem(field, false))), true));
  let publicKey: Uint8Array;
  try {
    const signature = new secp.Signature(r, s, recovery);
    publicKey = signature.recoverPublicKey(digest).toRawBytes(false);
    if (publicKey.length !== 65 || publicKey[0] !== 4 || !secp.verify(signature, digest, publicKey)) throw new Error('INVALID_RECOVERY');
  } catch { throw new Error('LEGACY_SIGNATURE_RECOVERY'); }
  return Object.freeze({ hash: hex(keccak_256(bytes)), transaction: Object.freeze({
    chainId: chainId.toString(), sender: hex(keccak_256(publicKey.slice(1)).slice(12)),
    to: toBytes.length === 0 ? null : hex(toBytes), nonce: nonce.toString(), value: value.toString(),
    gasLimit: gasLimit.toString(), pricing: Object.freeze({ type: 'legacy', gasPrice: gasPrice.toString() }), data: hex(dataBytes),
  }) });
}
