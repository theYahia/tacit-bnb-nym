export const TACIT_REVISION: string = 'a956fa4ee9c221f31c1aaa9e451611e6c346001e';
export const TACIT_PRODUCTION_PINS: Readonly<Record<string, string | number>> = Object.freeze({
  system: 'groth16-bn254',
  circuit_hash: 'b0a246d1790151c722e42ccfa89450cb96c7f5a9f4b70a2162b7d9fc79b6ddb3',
  vk_hash: '43d11e6e1607e1ea7f3980c9bca91beed95e2e80d173d0873189e99d402e5757',
  vk_sha256: 'f3e36ac06ad59428003b90abd80b807180badeb06c3960c50b060ebc59b626b3',
  wasm: 'transact.wasm', wasm_bytes: 4916992,
  wasm_sha256: '02dd5e84970e5bc629a7a3cd4d7eae5fc9ca05579fa22c9b39b5ea70c8d8a6c1',
  zkey: 'transact_final.zkey', zkey_bytes: 28558285,
  zkey_sha256: '40758061a0786fb0bdc5e5dec4c354bbf85fc106f7412716e25e781af4e79c4b',
  vk: 'transact_vk.json', verifier: 'TransactVerifier.sol',
  verifier_sha256: '78d6a432bf95502b0c3f1ffba041970014d054b998b48ebdeb02dc757cf0c0cb',
});

export const TACIT_ARTIFACTS: readonly { readonly path: string; readonly sha256: string; readonly bytes?: number }[] = Object.freeze([
  { path: 'dapp/evm-pool/transact.wasm', sha256: '02dd5e84970e5bc629a7a3cd4d7eae5fc9ca05579fa22c9b39b5ea70c8d8a6c1', bytes: 4916992 },
  { path: 'dapp/evm-pool/transact_final.zkey', sha256: '40758061a0786fb0bdc5e5dec4c354bbf85fc106f7412716e25e781af4e79c4b', bytes: 28558285 },
  { path: 'dapp/evm-pool/transact_vk.json', sha256: 'f3e36ac06ad59428003b90abd80b807180badeb06c3960c50b060ebc59b626b3' },
  { path: 'contracts/src/TransactVerifier.sol', sha256: '78d6a432bf95502b0c3f1ffba041970014d054b998b48ebdeb02dc757cf0c0cb' },
]);

// These are declared upstream pins, not proof of ceremony provenance or deployment identity.
export function verifyProductionManifest(value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Tacit production manifest');
  for (const [field, expected] of Object.entries(TACIT_PRODUCTION_PINS)) {
    if (!(field in value)) throw new Error(`Tacit production manifest missing ${field}`);
    const actual: unknown = Reflect.get(value, field);
    if (actual !== expected) throw new Error(`Tacit production manifest ${field} mismatch`);
  }
}

export async function verifyArtifactBytes(bytes: Uint8Array<ArrayBuffer>, expectedSha256: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) throw new Error('Invalid pinned SHA-256 digest');
  if (bytes.byteLength === 0) throw new Error('Tacit artifact is empty');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const actual = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== expectedSha256) throw new Error('Tacit artifact SHA-256 mismatch');
  return actual;
}

export async function verifyVerificationKey(value: unknown, expectedHash: string): Promise<string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Tacit verification key');
  if (Reflect.get(value, 'protocol') !== 'groth16' || Reflect.get(value, 'curve') !== 'bn128' || Reflect.get(value, 'nPublic') !== 11) throw new Error('Wrong Tacit verification key system');
  const limbs: bigint[] = [];
  function point(pointValue: unknown): void {
    if (!Array.isArray(pointValue) || pointValue.length < 2) throw new Error('Invalid verification key point');
    for (const coordinate of pointValue.slice(0, 2)) {
      if (typeof coordinate !== 'string' || !/^(0|[1-9][0-9]*)$/.test(coordinate) || coordinate.length > 78) throw new Error('Invalid verification key coordinate');
      const limb = BigInt(coordinate);
      if (limb >= 21888242871839275222246405745257275088696311157297823662689037894645226208583n) throw new Error('Verification key coordinate out of BN254 field');
      limbs.push(limb);
    }
  }
  point(Reflect.get(value, 'vk_alpha_1'));
  for (const field of ['vk_beta_2', 'vk_gamma_2', 'vk_delta_2']) {
    const g: unknown = Reflect.get(value, field);
    if (!Array.isArray(g) || g.length < 2) throw new Error('Invalid verification key G2 point');
    point(g[0]); point(g[1]);
  }
  const ic: unknown = Reflect.get(value, 'IC');
  if (!Array.isArray(ic) || ic.length !== 12) throw new Error('Invalid verification key IC count');
  for (const p of ic) point(p);
  const bytes = new Uint8Array(limbs.length * 32);
  for (const [index, limb] of limbs.entries()) {
    let remaining = limb;
    for (let offset = 31; offset >= 0; offset--) {
      bytes[index * 32 + offset] = Number(remaining & 255n);
      remaining >>= 8n;
    }
  }
  return await verifyArtifactBytes(bytes, expectedHash);
}

export function verifyExportedVerifier(exported: string, pinned: string): void {
  const declaration = 'contract Groth16Verifier {';
  if (exported.split(declaration).length !== 2 || !pinned.includes('contract TransactVerifier {')) throw new Error('Invalid exported verifier declaration');
  if (exported.replace(declaration, 'contract TransactVerifier {') !== pinned) throw new Error('Exported verifier differs beyond contract name');
}
