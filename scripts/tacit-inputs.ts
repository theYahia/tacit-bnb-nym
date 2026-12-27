import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { TACIT_ARTIFACTS, TACIT_REVISION, verifyArtifactBytes, verifyProductionManifest } from '../src/tacit/artifacts.ts';

async function main(): Promise<void> {
  const [destination, ...extra] = process.argv.slice(2);
  if (!destination || extra.length) throw new Error('Usage: node --experimental-strip-types scripts/tacit-inputs.ts <new-workspace-directory>');
  const root = resolve(destination);
  const project = resolve('.');
  if (!root.startsWith(`${resolve(project, 'evidence', 'tacit-g1')}${sep}`)) throw new Error('Inputs must remain under project evidence/tacit-g1');
  await mkdir(root, { recursive: false });
  const base = `https://raw.githubusercontent.com/z0r0z/tacit/${TACIT_REVISION}/`;
  const paths = ['LICENSE', 'contracts/foundry.toml', 'contracts/deployments/evm-pool.json',
    'dapp/evm-pool/pin.json', ...TACIT_ARTIFACTS.map((artifact) => artifact.path)];
  const files: { path: string; bytes: number; sha256: string; locator: string }[] = [];
  try {
    for (const path of paths) {
      const response = await fetch(`${base}${path}`, { redirect: 'error', signal: AbortSignal.timeout(120000) });
      if (!response.ok) throw new Error(`Input HTTP ${response.status}: ${path}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const artifact = TACIT_ARTIFACTS.find((item) => item.path === path);
      if (artifact) {
        if (artifact.bytes !== undefined && artifact.bytes !== bytes.byteLength) throw new Error(`Input size mismatch: ${path}`);
        await verifyArtifactBytes(bytes, artifact.sha256);
      }
      if (path === 'dapp/evm-pool/pin.json') verifyProductionManifest(JSON.parse(new TextDecoder().decode(bytes)));
      await mkdir(dirname(resolve(root, 'upstream', path)), { recursive: true });
      await writeFile(resolve(root, 'upstream', path), bytes, { flag: 'wx' });
      const stored = await readFile(resolve(root, 'upstream', path));
      if (!Buffer.from(bytes).equals(stored)) throw new Error(`Stored bytes changed: ${path}`);
      files.push({ path, bytes: bytes.byteLength, sha256: createHash('sha256').update(stored).digest('hex'), locator: `${base}${path}` });
    }
    await writeFile(resolve(root, 'inputs.json'), `${JSON.stringify({ checkedAt: new Date().toISOString(), revision: TACIT_REVISION,
      question: 'Materialize pinned public production inputs without private runtime data', method: 'Pinned HTTPS GET; declared artifact pins; exclusive write; readback equality',
      status: 'partial', files, limitations: ['Only initial public inputs; dependency/circuit/build closure remains open', 'Hash identity is not ceremony honesty or deployed correspondence'],
      nextVerification: 'Export production zkey VK and verifier with qualified snarkjs; freeze selected source closure' }, null, 2)}\n`, { flag: 'wx' });
    process.stdout.write(`Materialized ${files.length} public pinned files; ${root}\n`);
  } catch (error: unknown) {
    await writeFile(resolve(root, 'input-failure.json'), `${JSON.stringify({ checkedAt: new Date().toISOString(), status: 'failed', files,
      error: error instanceof Error ? error.message : 'Input collection failed' }, null, 2)}\n`, { flag: 'wx' });
    throw error;
  }
}

try { await main(); } catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Input collection failed'}\n`);
  process.exitCode = 1;
}
