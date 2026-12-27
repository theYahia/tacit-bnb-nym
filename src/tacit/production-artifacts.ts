import { TACIT_ARTIFACTS, verifyArtifactBytes, verifyVerificationKey } from './artifacts.ts';

export async function loadProductionArtifact(url: string, path: string, origin: string,
  send: typeof fetch = fetch): Promise<Uint8Array<ArrayBuffer>> {
  const target = new URL(url, origin);
  const pin = TACIT_ARTIFACTS.find((artifact) => artifact.path === path);
  if (!pin || target.origin !== origin || target.username || target.password) throw new Error('ARTIFACT_SCOPE');
  const response = await send(target.href, { redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('ARTIFACT_HTTP');
  const declared = response.headers.get('content-length');
  if (declared !== null && pin.bytes !== undefined && Number(declared) !== pin.bytes) throw new Error('ARTIFACT_SIZE');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (pin.bytes !== undefined && bytes.byteLength !== pin.bytes) throw new Error('ARTIFACT_SIZE');
  await verifyArtifactBytes(bytes, pin.sha256);
  return bytes;
}

export async function loadProductionVerificationKey(url: string, origin: string): Promise<unknown> {
  const bytes = await loadProductionArtifact(url, 'dapp/evm-pool/transact_vk.json', origin);
  const vk: unknown = JSON.parse(new TextDecoder().decode(bytes));
  await verifyVerificationKey(vk, '43d11e6e1607e1ea7f3980c9bca91beed95e2e80d173d0873189e99d402e5757');
  return vk;
}

export function encodeProductionProof(value: unknown): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'object' || value === null || Reflect.get(value, 'protocol') !== 'groth16' || Reflect.get(value, 'curve') !== 'bn128') throw new Error('PROOF_ENCODING');
  const a: unknown = Reflect.get(value, 'pi_a');
  const b: unknown = Reflect.get(value, 'pi_b');
  const c: unknown = Reflect.get(value, 'pi_c');
  if (!Array.isArray(a) || !Array.isArray(b) || !Array.isArray(c) || !Array.isArray(b[0]) || !Array.isArray(b[1])) throw new Error('PROOF_ENCODING');
  const limbs: unknown[] = [a[0], a[1], b[0][0], b[0][1], b[1][0], b[1][1], c[0], c[1]];
  const wire = new Uint8Array(256);
  for (const [index, limb] of limbs.entries()) {
    if (typeof limb !== 'string' || !/^(0|[1-9][0-9]*)$/.test(limb)) throw new Error('PROOF_ENCODING');
    let remaining = BigInt(limb);
    if (remaining >= 21888242871839275222246405745257275088696311157297823662689037894645226208583n) throw new Error('PROOF_ENCODING');
    for (let offset = 31; offset >= 0; offset--) { wire[index * 32 + offset] = Number(remaining & 255n); remaining >>= 8n; }
  }
  return wire;
}
