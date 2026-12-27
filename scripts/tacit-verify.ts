import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TACIT_ARTIFACTS, TACIT_REVISION, verifyArtifactBytes, verifyProductionManifest, verifyVerificationKey } from '../src/tacit/artifacts.ts';

async function main(): Promise<void> {
  const [manifestPath, sourceRoot, ...extra] = process.argv.slice(2);
  if (!manifestPath || !sourceRoot || extra.length > 0) throw new Error('Usage: npm.cmd run tacit:verify -- <upstream-pin-json> <pinned-source-root> OR --upstream <new-receipt-json>');
  const upstream = manifestPath === '--upstream';
  const base = `https://raw.githubusercontent.com/z0r0z/tacit/${TACIT_REVISION}/`;
  async function load(path: string): Promise<Uint8Array<ArrayBuffer>> {
    if (!upstream) return new Uint8Array(await readFile(resolve(sourceRoot, path)));
    const response = await fetch(`${base}${path}`, { redirect: 'error', signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Pinned artifact HTTP ${response.status}: ${path}`);
    return new Uint8Array(await response.arrayBuffer());
  }
  const manifest: unknown = JSON.parse(upstream
    ? new TextDecoder().decode(await load('dapp/evm-pool/pin.json'))
    : await readFile(resolve(manifestPath), 'utf8'));
  verifyProductionManifest(manifest);
  const artifacts: { path: string; bytes: number; sha256: string }[] = [];
  let vkHash: string | undefined;
  for (const artifact of TACIT_ARTIFACTS) {
    const bytes = await load(artifact.path);
    if (artifact.bytes !== undefined && bytes.byteLength !== artifact.bytes) throw new Error(`Artifact size mismatch: ${artifact.path}`);
    const sha256 = await verifyArtifactBytes(bytes, artifact.sha256);
    if (artifact.path.endsWith('transact_vk.json')) {
      const vk: unknown = JSON.parse(new TextDecoder().decode(bytes));
      vkHash = await verifyVerificationKey(vk, '43d11e6e1607e1ea7f3980c9bca91beed95e2e80d173d0873189e99d402e5757');
    }
    artifacts.push({ path: artifact.path, bytes: bytes.byteLength, sha256 });
  }
  const receipt = `${JSON.stringify({
    checkedAt: new Date().toISOString(), revision: TACIT_REVISION,
    source: upstream ? base : 'Caller-supplied local files; repository revision not authenticated',
    method: 'Exact-byte SHA-256; production pin declaration equality',
    status: 'partial', artifacts, vkHash,
    limitations: ['Circuit hash declaration not independently derived', 'Zkey to VK derivation and verifier compilation/runtime identity not checked',
      'License, ceremony provenance, browser proof and BSC97 gates remain open'],
  }, null, 2)}\n`;
  if (upstream) await writeFile(resolve(sourceRoot), receipt, { flag: 'wx' });
  process.stdout.write(receipt);
}

try { await main(); } catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Tacit verification failed'}\n`);
  process.exitCode = 1;
}
