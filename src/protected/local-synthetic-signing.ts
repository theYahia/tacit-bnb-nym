import { sha256 } from '../../vendor/tacit/dapp/vendor/tacit-deps.min.js';
import { parsePublicTransaction } from '../tacit/release-ledger.ts';
import type { InspectedTransaction, SignableTransaction } from '../tacit/signer.ts';

const encoder = new TextEncoder();
const LABEL = 'LOCAL_SYNTHETIC_TRANSACTION/1';

export function syntheticHash(bytes: Uint8Array): string {
  return '0x' + Array.from(sha256(bytes), (byte: number): string => byte.toString(16).padStart(2, '0')).join('');
}

export function syntheticDescriptorHash(descriptor: unknown): string {
  return syntheticHash(encoder.encode(JSON.stringify(descriptor)));
}

// Public model bytes, not an Ethereum signature or a key-based authentication claim.
export function encodeSyntheticTransaction(transaction: SignableTransaction): string {
  const { data, ...publicTransaction } = transaction;
  const parsed = parsePublicTransaction(publicTransaction);
  if (!/^0x(?:[0-9a-f]{2})*$/.test(data)) throw new Error('SYNTHETIC_TRANSACTION_DATA');
  const bytes = encoder.encode(JSON.stringify({ label: LABEL, transaction: { ...parsed, data } }));
  return '0x' + Array.from(bytes, (byte): string => byte.toString(16).padStart(2, '0')).join('');
}

export function inspectSyntheticTransaction(raw: string): InspectedTransaction {
  if (raw.length > 100000 || !/^0x(?:[0-9a-f]{2})+$/.test(raw)) throw new Error('SYNTHETIC_TRANSACTION_BYTES');
  const bytes = Uint8Array.from(raw.slice(2).match(/../g) ?? [], (pair): number => Number.parseInt(pair, 16));
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (typeof value !== 'object' || value === null || Reflect.get(value, 'label') !== LABEL ||
      Object.keys(value).sort().join(',') !== 'label,transaction') throw new Error('SYNTHETIC_TRANSACTION_LABEL');
  const tx: unknown = Reflect.get(value, 'transaction');
  if (typeof tx !== 'object' || tx === null) throw new Error('SYNTHETIC_TRANSACTION_FIELDS');
  const data: unknown = Reflect.get(tx, 'data');
  const fields = Object.fromEntries(Object.entries(tx).filter(([key]): boolean => key !== 'data'));
  const parsed = parsePublicTransaction(fields);
  if (typeof data !== 'string' || !/^0x(?:[0-9a-f]{2})*$/.test(data)) throw new Error('SYNTHETIC_TRANSACTION_DATA');
  const transaction = Object.freeze({ ...parsed, data });
  if (encodeSyntheticTransaction(transaction) !== raw) throw new Error('SYNTHETIC_TRANSACTION_NONCANONICAL');
  return Object.freeze({ transaction, hash: syntheticHash(bytes) });
}
