import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TACIT_PRODUCTION_PINS, TACIT_REVISION, verifyExportedVerifier, verifyVerificationKey } from '../src/tacit/artifacts.ts';

async function main(): Promise<void> {
  const [directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length) throw new Error('Usage: node --experimental-strip-types scripts/tacit-derived.ts <run-directory>');
  const root = resolve(directory);
  const exportedBytes = await readFile(resolve(root, 'exported-vk.json'));
  const upstreamBytes = await readFile(resolve(root, 'upstream/dapp/evm-pool/transact_vk.json'));
  const expected = TACIT_PRODUCTION_PINS.vk_hash;
  if (typeof expected !== 'string') throw new Error('Missing semantic VK pin');
  const exported: unknown = JSON.parse(exportedBytes.toString('utf8'));
  const upstream: unknown = JSON.parse(upstreamBytes.toString('utf8'));
  await verifyVerificationKey(exported, expected);
  await verifyVerificationKey(upstream, expected);
  const verifier = await readFile(resolve(root, 'ExportedVerifier.sol'));
  const original = await readFile(resolve(root, 'upstream/contracts/src/TransactVerifier.sol'));
  verifyExportedVerifier(verifier.toString('utf8'), original.toString('utf8'));
  const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
  const receipt = { checkedAt: new Date().toISOString(), revision: TACIT_REVISION,
    question: 'Does production zkey export the pinned verification key and verifier?',
    method: 'snarkjs 0.7.6 installed CLI exports; independent semantic coordinate hash; exact byte comparison',
    status: 'partial', vkSemanticHash: expected, vkBytesEqual: exportedBytes.equals(upstreamBytes),
    verifierBytesEqual: verifier.equals(original), exportedVkSha256: digest(exportedBytes), upstreamVkSha256: digest(upstreamBytes),
    verifierDifference: 'Exact bytes identical after sole contract declaration rename Groth16Verifier -> TransactVerifier; no arithmetic or calldata differences',
    exportedVerifierSha256: digest(verifier), upstreamVerifierSha256: digest(original),
    limitations: ['Contract-name-only source correspondence is not bytecode correspondence', 'Circuit/R1CS/PTAU verification, license closure, compatible compilation and browser production flow not established'],
    nextVerification: 'Inspect generated verifier semantic differences and exact compiler/build/circuit inputs' };
  await writeFile(resolve(root, 'derivation-semantic.json'), `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' });
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
}

try { await main(); } catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Derivation verification failed'}\n`);
  process.exitCode = 1;
}
