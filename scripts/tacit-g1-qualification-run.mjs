import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TACIT_ARTIFACTS, TACIT_PRODUCTION_PINS, TACIT_REVISION, verifyExportedVerifier, verifyProductionManifest, verifyVerificationKey } from '../src/tacit/artifacts.ts';
import { countOpcodes, EXISTING_PTAU, inspectContainer, qualifyIdentity, requireVerificationSuccess } from './tacit-g1-qualification.ts';

const app = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(app, 'evidence/tacit-g1/20261218-closure-a');
const prior = resolve(app, 'evidence/tacit-g1/20261218-local-01');
const circuit = resolve(app, 'evidence/tacit-g1/circuit-20261218');
const continuation = resolve(app, 'evidence/tacit-g1/20261218-continuation-g1');
const tools = process.env.TACIT_TOOLING_DIR || resolve(tmpdir(), 'tacit-tooling-20261218');
const acquisitionURL = 'https://ipfs.io/ipfs/bafybeie73kd3suqjeshnitj6pmr3qxf6ckjbwxxuqyaaixk77ezeoohtau';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const receipt = { schemaVersion: 1, startedAt: new Date().toISOString(), revision: TACIT_REVISION,
  question: 'Qualify existing production artifact correspondence and exact PTAU without new ceremony or substitution',
  status: 'partial', checks: [], commands: [], inputs: [], acquisitions: [], historicalEvidence: [],
  applicability: 'Pinned local Tacit candidate only; not ceremony honesty, legal acceptance, BSC97, Nym or release qualification',
  operations: { newCeremony: false, DEVSubstitution: false, BSC97: false, secrets: false, spending: false, git: false, driveD: false, globalBuild: false, sharedEdits: false } };
async function save(name, value) {
  await writeFile(resolve(root, name), typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}
async function input(path, expected) {
  const bytes = await readFile(path);
  if (expected) qualifyIdentity(bytes, expected);
  receipt.inputs.push({ path, bytes: bytes.length, sha256: sha(bytes), status: expected ? 'fresh-identity-qualified' : 'identity-recorded' });
  return bytes;
}
async function check(id, operation) {
  try { const result = await operation(); receipt.checks.push({ id, status: 'passed', result }); return result; }
  catch (error) { receipt.checks.push({ id, status: 'blocked-or-failed', error: String(error) }); return null; }
}
async function command(name, executable, args, timeout = 300000) {
  const startedAt = new Date().toISOString();
  const result = spawnSync(executable, args, { cwd: app, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  await save(`${name}.stdout.txt`, result.stdout ?? ''); await save(`${name}.stderr.txt`, result.stderr ?? '');
  receipt.commands.push({ name, executable, args, cwd: app, startedAt, finishedAt: new Date().toISOString(), timeoutMs: timeout,
    exitStatus: result.status, signal: result.signal, error: result.error ? String(result.error) : null,
    stdout: `${name}.stdout.txt`, stderr: `${name}.stderr.txt` });
  process.stdout.write(`${name}: exit=${result.status}\n${result.stdout ?? ''}${result.stderr ?? ''}\n`);
  if (result.error || result.status !== 0) throw new Error(`${name}: command failed ${result.status} ${result.error ?? ''}`);
  return result.stdout ?? '';
}
async function acquire() {
  const record = { url: acquisitionURL, method: 'GET', requestsAttempted: 1, redirects: 'error', timeoutMs: 90000,
    capBytes: EXISTING_PTAU.bytes, source: 'Existing genesis.json exact immutable CID; new HTTPS gateway, not a filename/power substitute',
    priorFailedEndpointsRetried: false, startedAt: new Date().toISOString(), bytes: 0, bodyComplete: false };
  receipt.acquisitions.push(record);
  const parts = [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), record.timeoutMs);
  try {
    const response = await fetch(acquisitionURL, { redirect: 'error', signal: controller.signal });
    record.httpStatus = response.status; record.contentType = response.headers.get('content-type');
    record.contentLength = response.headers.get('content-length');
    if (!response.body) throw new Error('Missing response body');
    const cap = response.ok ? record.capBytes : 65536;
    for await (const part of response.body) {
      if (record.bytes + part.length > cap) { controller.abort(); throw new Error('Response size bound exceeded'); }
      record.bytes += part.length; parts.push(Buffer.from(part));
    }
    record.bodyComplete = true;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = Buffer.concat(parts);
    record.identity = qualifyIdentity(bytes, EXISTING_PTAU);
    record.sections = inspectContainer(bytes, 'ptau');
    await save('powersOfTau28_hez_final_16.ptau', bytes); record.artifact = 'powersOfTau28_hez_final_16.ptau'; record.status = 'full-identity-qualified';
    return resolve(root, record.artifact);
  } catch (error) {
    record.status = 'failed'; record.error = String(error);
    const bytes = Buffer.concat(parts);
    record.sha256 = sha(bytes);
    if (bytes.length) { await save('gateway-response.bin', bytes); record.artifact = 'gateway-response.bin'; }
    return null;
  } finally { clearTimeout(timeout); record.finishedAt = new Date().toISOString(); }
}

await mkdir(root, { recursive: true });
try {
  // Exclusive start receipt prevents an unchanged failed acquisition from being repeated by this runner.
  await save('run-start.json', { startedAt: receipt.startedAt, acquisitionURL, noRepeat: 'Do not rerun this fixed-path runner; preserve failed and interrupted runs' });
  for (const path of ['evidence/tacit-g1/20261218-durable-research/research-receipt.json', 'evidence/tacit-g1/20261218-durable-research/s3-acquisition-result.json',
    'evidence/tacit-g1/circuit-20261218/summary.json', 'evidence/tacit-g1/20261218-continuation-g1/g1-result.json']) {
    const bytes = await input(resolve(app, path));
    receipt.historicalEvidence.push({ path, sha256: sha(bytes), applicability: 'Historical results read first; not newly executed compilation or contract tests' });
  }
  await check('production-artifacts', async () => {
    verifyProductionManifest(JSON.parse(await input(resolve(prior, 'upstream/dapp/evm-pool/pin.json'))));
    for (const artifact of TACIT_ARTIFACTS) {
      const bytes = await input(resolve(prior, 'upstream', artifact.path));
      qualifyIdentity(bytes, { bytes: artifact.bytes ?? bytes.length, sha256: artifact.sha256 });
      if (artifact.path.endsWith('.zkey')) receipt.zkeySections = inspectContainer(bytes, 'zkey');
    }
    return 'Fresh byte revalidation of all four pinned production artifacts and production manifest';
  });
  await check('historical-source-circuit-wasm-revalidated', async () => {
    const summary = JSON.parse(await readFile(resolve(circuit, 'summary.json')));
    const relevant = summary.files.filter((file) => file.path.startsWith('upstream/') || file.path.startsWith('build-a/') || file.path.startsWith('build-b/') || file.path === 'genesis.json');
    for (const file of relevant) await input(resolve(circuit, file.path), file);
    receipt.r1csSections = inspectContainer(await readFile(resolve(circuit, 'build-a/transact.r1cs')), 'r1cs');
    return { filesRevalidated: relevant.length, freshCompilation: false, historicalMethod: summary.method,
      result: 'Unchanged circuit include closure and both exact production R1CS/WASM outputs; source-to-zkey requires full PTAU verification' };
  });
  await check('historical-selected-build-correspondence-revalidated', async () => {
    const require = createRequire(import.meta.url);
    const { keccak256 } = require(resolve(tools, 'node_modules/js-sha3'));
    const old = JSON.parse(await input(resolve(continuation, 'bsc-compatibility.json')));
    const manifest = JSON.parse(await input(resolve(prior, 'upstream/contracts/deployments/evm-pool.json')));
    const builds = [];
    for (const target of ['prague', 'cancun']) {
      const build = JSON.parse(await input(resolve(continuation, `build-${target}.json`)));
      if (build.compiler !== '0.8.36+commit.8a079791.Emscripten.clang' || build.input.settings.evmVersion !== target
        || build.input.settings.viaIR !== true || build.input.settings.optimizer.runs !== 1
        || build.input.settings.optimizer.enabled !== true || build.input.settings.metadata.bytecodeHash !== 'none'
        || build.input.settings.metadata.appendCBOR !== false) throw new Error('Selected compiler/settings mismatch');
      for (const [name, source] of Object.entries(build.input.sources)) {
        const path = name.startsWith('src/') ? resolve(prior, 'upstream/contracts', name) : resolve(prior, 'dependencies/solady/SafeTransferLib.sol');
        const bytes = await input(path);
        if (source.content !== bytes.toString('utf8')) throw new Error(`Historical build source changed: ${name}`);
      }
      const expected = old.builds.find((item) => item.target === target);
      if (!expected) throw new Error('Missing historical build identity');
      const contracts = [];
      for (const name of ['TacitEvmPool', 'TransactVerifier']) {
        const contract = build.output.contracts[`src/${name}.sol`][name];
        const init = contract.evm.bytecode.object, runtime = contract.evm.deployedBytecode.object;
        const initKeccak = `0x${keccak256(Buffer.from(init, 'hex'))}`, runtimeTemplateKeccak = `0x${keccak256(Buffer.from(runtime, 'hex'))}`;
        const reference = expected.contracts.find((item) => item.name === name);
        if (!reference || reference.initKeccak !== initKeccak || reference.runtimeTemplateKeccak !== runtimeTemplateKeccak) throw new Error('Historical bytecode correspondence changed');
        if (name === 'TransactVerifier' && initKeccak !== manifest.verifierInitCodeHash) throw new Error('Verifier manifest mismatch');
        contracts.push({ name, initKeccak, runtimeTemplateKeccak, initBytes: init.length / 2, runtimeBytes: runtime.length / 2,
          runtimeOpcodes: countOpcodes(runtime), immutableReferences: contract.evm.deployedBytecode.immutableReferences });
      }
      builds.push({ target, compiler: build.compiler, contracts });
    }
    return { freshCompilation: false, builds, limits: ['Linear opcode scan is not reachability', 'Immutable runtime templates are not deployed runtime', 'Generic Forge DEV/mock tests remain historical regression', 'No running BSC97 client/gas/precompile qualification'] };
  });
  await check('fresh-production-zkey-vk-verifier-export', async () => {
    const cli = resolve(tools, 'node_modules/snarkjs/build/cli.cjs');
    const metadata = JSON.parse(await input(resolve(tools, 'node_modules/snarkjs/package.json')));
    if (metadata.version !== '0.7.6') throw new Error('Exact snarkjs0.7.6 required');
    await input(cli);
    const zkey = resolve(prior, 'upstream/dapp/evm-pool/transact_final.zkey');
    qualifyIdentity(await readFile(zkey), { bytes: 28558285, sha256: TACIT_PRODUCTION_PINS.zkey_sha256 });
    await command('export-vk', process.execPath, [cli, 'zkey', 'export', 'verificationkey', zkey, resolve(root, 'exported-vk.json')]);
    await command('export-verifier', process.execPath, [cli, 'zkey', 'export', 'solidityverifier', zkey, resolve(root, 'ExportedVerifier.sol')]);
    const vk = await input(resolve(root, 'exported-vk.json'));
    await verifyVerificationKey(JSON.parse(vk), TACIT_PRODUCTION_PINS.vk_hash);
    if (!vk.equals(await readFile(resolve(prior, 'upstream/dapp/evm-pool/transact_vk.json')))) throw new Error('Exported VK bytes differ');
    const verifier = await input(resolve(root, 'ExportedVerifier.sol'));
    verifyExportedVerifier(verifier.toString('utf8'), await readFile(resolve(prior, 'upstream/contracts/src/TransactVerifier.sol'), 'utf8'));
    return { byteIdenticalVk: true, semanticVkSha256: TACIT_PRODUCTION_PINS.vk_hash, verifierDifference: 'Only Groth16Verifier -> TransactVerifier contract declaration',
      limitation: 'Exports do not verify zkey circuit/PTAU relationship or ceremony honesty' };
  });
  const ptau = await acquire();
  if (ptau) {
    await check('existing-ptau-transcript-and-zkey-verification', async () => {
      if (receipt.checks.some((item) => item.status !== 'passed')) throw new Error('Prerequisite qualification failed');
      const cli = resolve(tools, 'node_modules/snarkjs/build/cli.cjs');
      const tauLog = await command('powersoftau-verify', process.execPath, [cli, 'powersoftau', 'verify', ptau], 600000);
      requireVerificationSuccess(0, tauLog, 'Powers of Tau Ok!');
      const zkeyLog = await command('existing-zkey-verify', process.execPath, [cli, 'zkey', 'verify', resolve(circuit, 'build-a/transact.r1cs'), ptau,
        resolve(prior, 'upstream/dapp/evm-pool/transact_final.zkey'), '-v'], 600000);
      requireVerificationSuccess(0, zkeyLog, 'ZKey Ok!');
      return 'Existing zkey verified against exact full existing PTAU and reproduced production R1CS; no contributed ceremony or replacement key';
    });
  } else receipt.checks.push({ id: 'existing-ptau-transcript-and-zkey-verification', status: 'not-executed', reason: 'No full identity-qualified PTAU from one new gateway attempt; no fallback or unchanged retry' });
  await check('qualification-tests', async () => await command('qualification-tests', process.execPath, ['--experimental-strip-types', '--test', 'tests/tacit-g1-qualification.test.ts']));
  await check('application-tests', async () => await command('application-tests', 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd test']));
  await check('typecheck', async () => await command('typecheck', 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd run typecheck']));
  receipt.remaining = ['Full existing PTAU and existing-zkey transcript verification if unavailable', 'Contributor entropy destruction and ex-ante beacon trust',
    'Exact vendor/legal/source delivery acceptance (Agent B)', 'Unchanged upstream RPC suite failure', 'Final protected G2 integration and actual BSC97/Nym gates'];
  if (receipt.checks.some((item) => item.status === 'blocked-or-failed')) process.exitCode = 1;
} catch (error) { receipt.error = String(error); process.exitCode = 1; }
finally {
  receipt.finishedAt = new Date().toISOString();
  await save(`qualification-result-${Date.now()}.json`, receipt);
  process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
}
