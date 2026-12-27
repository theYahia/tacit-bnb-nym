// Node-side relay runtime: the concrete primitives that turn the typed loopback
// relay (loopback-relay.ts) into a real submitter against disposable Anvil
// chain1337. The relay owns the gas account and signs legacy transactions; the
// browser never obtains the raw RPC channel or the gas key. Test adapter only.

import { secp, keccak_256, bytesToHex } from '../../vendor/tacit/dapp/vendor/tacit-deps.min.js';
import type { LoopbackRelayChain, LoopbackRelaySigner } from './loopback-relay.ts';

export interface RelayGasConfig {
  readonly pool: string;
  readonly chainId: bigint;
  readonly gasPrice: bigint;
  readonly gasLimit: bigint;
}

type RlpLeaf = Uint8Array<ArrayBuffer>;
type RlpNode = RlpLeaf | readonly RlpNode[];

function bytes(value: string): RlpLeaf {
  const raw = value.slice(2);
  return Uint8Array.from(raw.match(/.{2}/g) ?? [], (pair: string): number => Number.parseInt(pair, 16));
}
function integer(value: bigint): RlpLeaf {
  if (value === 0n) return new Uint8Array();
  const raw = value.toString(16);
  return bytes('0x' + (raw.length % 2 ? '0' : '') + raw);
}
function concat(parts: readonly RlpLeaf[]): RlpLeaf {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}
function isLeaf(value: RlpNode): value is RlpLeaf { return value instanceof Uint8Array; }
function rlp(value: RlpNode): RlpLeaf {
  const list = !isLeaf(value);
  const content = list ? concat(value.map((item: RlpNode): RlpLeaf => rlp(item))) : value;
  if (!list && content.length === 1 && content[0] < 128) return content;
  const base = list ? 192 : 128;
  return content.length <= 55 ? concat([Uint8Array.of(base + content.length), content]) :
    concat([Uint8Array.of(base + 55 + integer(BigInt(content.length)).length), integer(BigInt(content.length)), content]);
}

export function relayAddressFromSecret(secret: Uint8Array<ArrayBuffer>): string {
  if (secret.length !== 32) throw new Error('INVALID_RELAY_KEY');
  const publicKey = secp.getPublicKey(secret, false);
  return '0x' + bytesToHex(keccak_256(publicKey.slice(1)).slice(12));
}

export interface LegacyTransaction {
  readonly chainId: bigint;
  readonly to: string;
  readonly nonce: bigint;
  readonly value: bigint;
  readonly gasLimit: bigint;
  readonly gasPrice: bigint;
  readonly data: string;
}

export async function signLegacyTransaction(transaction: LegacyTransaction, secret: Uint8Array<ArrayBuffer>): Promise<string> {
  const fields: RlpLeaf[] = [integer(transaction.nonce), integer(transaction.gasPrice), integer(transaction.gasLimit),
    bytes(transaction.to), integer(transaction.value), bytes(transaction.data)];
  const digest = keccak_256(rlp([...fields, integer(transaction.chainId), new Uint8Array(), new Uint8Array()]));
  const signature = await secp.signAsync(digest, secret, { lowS: true });
  return '0x' + bytesToHex(rlp([...fields, integer(transaction.chainId * 2n + 35n + BigInt(signature.recovery)),
    integer(signature.r), integer(signature.s)]));
}

export function makeRelayGasSigner(secret: Uint8Array<ArrayBuffer>, config: RelayGasConfig): LoopbackRelaySigner {
  relayAddressFromSecret(secret);
  if (!/^0x[0-9a-f]{40}$/.test(config.pool)) throw new Error('INVALID_RELAY_POOL');
  return {
    async sign(input: { readonly nonce: bigint; readonly calldata: string }): Promise<string> {
      return await signLegacyTransaction({
        chainId: config.chainId, to: config.pool, nonce: input.nonce, value: 0n,
        gasLimit: config.gasLimit, gasPrice: config.gasPrice, data: input.calldata,
      }, secret);
    },
  };
}

export function makeAnvilRelayChain(rpcUrl: string): LoopbackRelayChain {
  let id = 0;
  async function rpc(method: string, params: readonly unknown[]): Promise<unknown> {
    const response = await fetch(rpcUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(30000) });
    const value = await response.json() as { readonly error?: unknown; readonly result?: unknown };
    if (!response.ok || value.error !== undefined) throw new Error('ANVIL_RPC_FAILURE');
    return value.result;
  }
  return {
    async chainId(): Promise<string> { return String(await rpc('eth_chainId', [])); },
    async nextNonce(owner: string): Promise<bigint> {
      return BigInt(String(await rpc('eth_getTransactionCount', [owner, 'pending'])));
    },
    async submit(raw: string): Promise<string | null> {
      return String(await rpc('eth_sendRawTransaction', [raw]));
    },
    async receipt(hash: string): Promise<{ readonly status: 'confirmed' | 'reverted' | 'pending' | 'unknown' } | null> {
      const receipt = await rpc('eth_getTransactionReceipt', [hash]) as { readonly status?: string } | null;
      if (receipt === null) return { status: 'pending' };
      if (receipt.status === '0x1') return { status: 'confirmed' };
      if (receipt.status === '0x0') return { status: 'reverted' };
      return { status: 'unknown' };
    },
  };
}
