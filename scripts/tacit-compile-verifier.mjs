import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { verifyExportedVerifier } from '../src/tacit/artifacts.ts';

const [directory, compilerPackage, ...extra] = process.argv.slice(2);
if (!directory || !compilerPackage || extra.length) throw new Error('Usage: node --experimental-strip-types scripts/tacit-compile-verifier.mjs <run-directory> <installed-solc-package>');
const solc = createRequire(import.meta.url)(resolve(compilerPackage));
if (!solc.version().startsWith('0.8.36+')) throw new Error('Exact upstream Solidity 0.8.36 required');
const root = resolve(directory);
const upstream = await readFile(resolve(root, 'upstream/contracts/src/TransactVerifier.sol'), 'utf8');
const exported = await readFile(resolve(root, 'ExportedVerifier.sol'), 'utf8');
verifyExportedVerifier(exported, upstream);
const settings = { viaIR: true, optimizer: { enabled: true, runs: 1 }, evmVersion: 'prague',
  metadata: { bytecodeHash: 'none', appendCBOR: false }, outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } } };
const input = { language: 'Solidity', sources: { 'src/TransactVerifier.sol': { content: upstream } }, settings };
const output = JSON.parse(solc.compile(JSON.stringify(input)));
if (output.errors?.some((error) => error.severity === 'error')) throw new Error(JSON.stringify(output.errors));
const compiled = output.contracts['src/TransactVerifier.sol'].TransactVerifier;
const digest = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const receipt = { checkedAt: new Date().toISOString(), question: 'Compile pinned production verifier with exact compiler and explicit settings',
  compiler: solc.version(), settings, status: 'partial', abi: compiled.abi, creation: compiled.evm.bytecode.object,
  runtime: compiled.evm.deployedBytecode.object, creationSha256: digest(compiled.evm.bytecode.object), runtimeSha256: digest(compiled.evm.deployedBytecode.object),
  diagnostics: output.errors ?? [], limitations: ['Prague explicitly chosen as solc 0.8.36 default, not qualified BSC97 EVM target', 'Manifest init code Keccak correspondence and pool compilation remain open', 'Compilation does not establish proof acceptance or runtime deployment'] };
await writeFile(resolve(root, 'verifier-build.json'), `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ compiler: receipt.compiler, status: receipt.status, creationBytes: receipt.creation.length / 2,
  runtimeBytes: receipt.runtime.length / 2, creationSha256: receipt.creationSha256, runtimeSha256: receipt.runtimeSha256, diagnostics: receipt.diagnostics }, null, 2));
