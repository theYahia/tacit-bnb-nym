declare module '*evm-pool-zk.js' {
  export type PrivatePoint = readonly [bigint, bigint];
  export interface PrivateZkWallet {
    readonly a: bigint;
    readonly n: bigint;
    readonly A: PrivatePoint;
    readonly N: PrivatePoint;
  }
  export interface PrivateInput {
    readonly v: bigint;
    readonly rho: bigint;
    readonly sk: bigint;
    readonly nk: bigint;
    readonly index: number;
  }
  export interface PrivateOutput {
    readonly v: bigint;
    readonly npk: bigint;
    readonly rho: bigint;
  }
  export interface PrivateWalletZk {
    walletKeys(seed: Uint8Array, network: 'mainnet'): PrivateZkWallet;
    outputKeys(A: PrivatePoint, N: PrivatePoint, s: Uint8Array): { readonly npk: bigint; readonly rho: bigint };
    ownedKeys(wallet: PrivateZkWallet, s: Uint8Array): PrivateOutput & { readonly sk: bigint; readonly nk: bigint };
    leafOf(asset: bigint, value: bigint, npk: bigint, rho: bigint): bigint;
    nullifier(nk: bigint, leaf: bigint, index: number): bigint;
    tree(leaves: readonly bigint[]): { readonly root: bigint };
    buildWitness(request: WitnessRequest): { readonly input: unknown; readonly publicSignals: readonly string[] };
  }
  export interface PrivateZkOptions {
    readonly poseidon: (values: readonly bigint[]) => bigint;
  }
  export function makeEvmPoolZk<T extends PrivateZkOptions>(options: T): PrivateWalletZk;
  export interface PrivateExtData {
    readonly chainId: bigint;
    readonly pool: string;
    readonly recipient: string;
    readonly extAmount: bigint;
    readonly relayer: string;
    readonly fee: bigint;
    readonly memo0: string | Uint8Array;
    readonly memo1: string | Uint8Array;
  }
  export function extDataHash(data: PrivateExtData): bigint;
}
declare module '*evm-pool-wallet.js' {
  import type { PrivatePoint, PrivateWalletZk, PrivateZkWallet, PrivateOutput } from '*evm-pool-zk.js';
  export interface PrivateSecpPoint {
    multiply(scalar: bigint): PrivateSecpPoint;
    toRawBytes(compressed: boolean): Uint8Array;
  }
  export interface PrivateRecipient {
    readonly V: PrivateSecpPoint;
    readonly A: PrivatePoint;
    readonly N: PrivatePoint;
  }
  export interface EvmPoolKeys extends PrivateRecipient {
    readonly v: bigint;
    readonly zkWallet: PrivateZkWallet;
    readonly address: string;
    readonly pool: { decodeAddress(address: string): PrivateRecipient };
  }
  export interface OpenedPrivateNote extends PrivateOutput {
    readonly sk: bigint;
    readonly nk: bigint;
    readonly s: Uint8Array;
  }
  export function evmPoolKeys(zk: PrivateWalletZk, identity: Uint8Array): EvmPoolKeys;
  export function recipientOf(keys: EvmPoolKeys, address: string): PrivateRecipient;
  export function sealNote(zk: PrivateWalletZk, options: { readonly to: PrivateRecipient; readonly value: bigint; readonly asset: bigint; readonly e?: bigint }): PrivateOutput & { readonly leaf: bigint; readonly memo: Uint8Array };
  export function openNote(zk: PrivateWalletZk, keys: EvmPoolKeys, item: { readonly memo: string | Uint8Array; readonly leaf: bigint; readonly asset: bigint }): OpenedPrivateNote | null;
  export function paymentKey(keys: EvmPoolKeys, options: { readonly chainId: bigint; readonly nf: bigint; readonly k: number; readonly attempt?: number }): bigint;
  export function verifyPayment(zk: PrivateWalletZk, keys: EvmPoolKeys, item: { readonly to: string; readonly e: bigint; readonly memo: string | Uint8Array; readonly leaf: bigint; readonly asset: bigint }): bigint | null;
}
