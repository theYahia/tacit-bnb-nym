declare module '*tacit-deps.min.js' {
  export function keccak_256(message: Uint8Array): Uint8Array<ArrayBuffer>;
  export function bytesToHex(bytes: Uint8Array): string;
  export function hexToBytes(hex: string): Uint8Array<ArrayBuffer>;
  interface RecoveredGasPoint {
    toRawBytes(compressed: boolean): Uint8Array;
  }
  interface GasSignature {
    readonly r: bigint;
    readonly s: bigint;
    recoverPublicKey(digest: Uint8Array): RecoveredGasPoint;
  }
  export const secp: {
    readonly CURVE: { readonly n: bigint };
    readonly Signature: new (r: bigint, s: bigint, recovery: number) => GasSignature;
    readonly verify: (signature: GasSignature, digest: Uint8Array, publicKey: Uint8Array) => boolean;
    getPublicKey(privateKey: Uint8Array, compressed: boolean): Uint8Array<ArrayBuffer>;
    signAsync(digest: Uint8Array, privateKey: Uint8Array, options?: { readonly lowS?: boolean }): Promise<{ readonly r: bigint; readonly s: bigint; readonly recovery: number }>;
  };
}
