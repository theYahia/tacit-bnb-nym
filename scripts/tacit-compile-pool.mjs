import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const [directory, tooling, ...extra] = process.argv.slice(2);
if (!directory || !tooling || extra.length) throw new Error('Usage: node scripts/tacit-compile-pool.mjs <run-directory> <installed-tooling-root>');
const require = createRequire(import.meta.url);
const solc = require(resolve(tooling, 'node_modules/solc'));
const { keccak256 } = require(resolve(tooling, 'node_modules/js-sha3'));
if (!solc.version().startsWith('0.8.36+')) throw new Error('Exact solc 0.8.36 required');
const sources = {};
for (const path of ['src/TacitEvmPool.sol', 'src/TransactVerifier.sol']) sources[path] = { content: await readFile(resolve(directory, 'upstream/contracts', path), 'utf8') };
const library = await readFile(resolve(tooling, 'node_modules/solady/src/utils/SafeTransferLib.sol'));
const notice = await readFile(resolve(tooling, 'node_modules/solady/LICENSE.txt'));
const reference = await fetch('https://raw.githubusercontent.com/Vectorized/solady/v0.1.26/src/utils/SafeTransferLib.sol', { redirect: 'error', signal: AbortSignal.timeout(60000) });
if (!reference.ok || !library.equals(Buffer.from(await reference.arrayBuffer()))) throw new Error('Solady npm/tag source mismatch');
await mkdir(resolve(directory, 'dependencies/solady'), { recursive: true });
await writeFile(resolve(directory, 'dependencies/solady/SafeTransferLib.sol'), library, { flag: 'wx' });
await writeFile(resolve(directory, 'dependencies/solady/LICENSE.txt'), notice, { flag: 'wx' });
sources['solady/utils/SafeTransferLib.sol'] = { content: library.toString('utf8') };
const settings = { viaIR: true, optimizer: { enabled: true, runs: 1 }, evmVersion: 'prague', metadata: { bytecodeHash: 'none', appendCBOR: false },
  outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences'] } } };
const input = { language: 'Solidity', sources, settings };
const output = JSON.parse(solc.compile(JSON.stringify(input)));
if (output.errors?.some((error) => error.severity === 'error')) throw new Error(JSON.stringify(output.errors));
const verifier = output.contracts['src/TransactVerifier.sol'].TransactVerifier;
const actual = `0x${keccak256(Buffer.from(verifier.evm.bytecode.object, 'hex'))}`;
const manifest = JSON.parse(await readFile(resolve(directory, 'upstream/contracts/deployments/evm-pool.json'), 'utf8'));
const receipt = { checkedAt: new Date().toISOString(), question: 'Build minimal immutable native pool and production verifier with qualified Solady', status: 'partial',
  compiler: solc.version(), settings, contracts: output.contracts, verifierInitKeccak: actual, manifestVerifierInitKeccak: manifest.verifierInitCodeHash,
  verifierInitMatchesManifest: actual === manifest.verifierInitCodeHash, librarySha256: createHash('sha256').update(library).digest('hex'),
  sourceInput: input, diagnostics: output.errors ?? [], limitations: ['Prague build is not qualified BSC97 EVM acceptance', 'Manifest names historical commit 4da68246; source revision is pinned current candidate', 'No local deployment or production proof acceptance established'] };
await writeFile(resolve(directory, 'pool-build.json'), `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ compiler: receipt.compiler, verifierInitKeccak: actual, manifestVerifierInitKeccak: receipt.manifestVerifierInitKeccak,
  verifierInitMatchesManifest: receipt.verifierInitMatchesManifest, poolRuntimeBytes: output.contracts['src/TacitEvmPool.sol'].TacitEvmPool.evm.deployedBytecode.object.length / 2,
  status: 'partial', diagnostics: receipt.diagnostics }, null, 2));
