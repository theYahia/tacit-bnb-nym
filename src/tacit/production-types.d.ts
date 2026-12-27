declare module '*evm-pool-zk.js' {
  export function poolAsset(options: { readonly chainId: bigint; readonly pool: string; readonly token: string }): bigint;
  export function extDataHash(options: { readonly chainId: bigint; readonly pool: string; readonly recipient: string; readonly extAmount: bigint;
    readonly relayer: string; readonly fee: bigint; readonly memo0: string; readonly memo1: string }): bigint;
  export function publicAmount(extAmount: bigint, fee: bigint): bigint;
  export interface WitnessRequest {
    readonly asset: bigint;
    readonly leaves: readonly bigint[];
    readonly inputs: readonly unknown[];
    readonly outputs: readonly unknown[];
    readonly extAmount: bigint;
    readonly fee: bigint;
    readonly extDataHash: bigint;
  }
  export function makeEvmPoolZk(options: { readonly poseidon: (values: readonly bigint[]) => bigint }): {
    buildWitness(request: WitnessRequest): { readonly input: unknown; readonly publicSignals: readonly string[] };
    tree(leaves: readonly bigint[]): { readonly root: bigint };
  };
}
declare module '*tacit-poseidon.min.js' {
  export function poseidon2(values: readonly bigint[]): bigint;
  export function poseidon3(values: readonly bigint[]): bigint;
  export function poseidon4(values: readonly bigint[]): bigint;
  export function poseidon5(values: readonly bigint[]): bigint;
  export function poseidon7(values: readonly bigint[]): bigint;
}
declare module '*snarkjs-browser.js' {
  export const curves: {
    getCurveFromName(name: string, options: { readonly singleThread: boolean }): Promise<unknown>;
  };
  export const groth16: {
    fullProve(input: unknown, wasm: Uint8Array, zkey: Uint8Array, logger: undefined, witnessOptions: undefined,
      options: { readonly singleThread: boolean }): Promise<{ readonly proof: unknown; readonly publicSignals: readonly string[] }>;
    verify(vk: unknown, signals: readonly string[], proof: unknown): Promise<boolean>;
  };
}
declare module '*?url' { const url: string; export default url; }
