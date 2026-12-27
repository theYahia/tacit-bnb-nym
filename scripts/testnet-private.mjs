import { homedir } from 'node:os';
import { join, resolve, basename, dirname } from 'node:path';
import { mkdir, readFile, open, rename, copyFile, lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import runtime from '../prover/pool.cjs';
import { recoverRunLock } from './testnet-lock.mjs';

export const PRIVATE_ROOT = join(homedir(), '.local', 'share', 'kilo', 'bnb-nym-private');
export const PROVER_ROOT = join(PRIVATE_ROOT, 'prover-20261218');
export const EXPERIMENT = join(homedir(), 'AppData', 'Local', 'Temp', 'kilo', 'tornado-local-20261218');
const hashes = {
  'tornado.json': '3ddd61dbff09caeec82d8edde95c674a3c34f9e66b1fe9f2c8783e72fe536f98',
  'tornadoProvingKey.bin': '8e2d2f22beafb5a9666daebca57b13f8029c3656c65fcfbcc86e2418fa16a3af',
  'ETHTornado.json': '5370c25ecfb57c366ea306c08961217f28c9ae1d2744e33c060d52e393ac4f35',
  'Verifier.sol': 'a2fd9a12dc008ae95e1f9da2968e7d017617e804f22aa0491d2e8a91d965a824',
};

export async function verifyArtifacts(directory) {
  for (const [file, digest] of Object.entries(hashes)) {
    const bytes = await readFile(join(directory, file));
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error(`Artifact mismatch: ${file}`);
  }
}

export async function privateRun(runId) {
  if (!/^run-[0-9a-f-]{36}$/.test(runId) || basename(runId) !== runId) throw new Error('Invalid unique run ID');
  const directory = resolve(PRIVATE_ROOT, runId);
  await verifyPrivatePath(directory);
  return directory;
}

async function verifyPrivatePath(directory) {
  if (directory.toLowerCase().includes('onedrive')) throw new Error('Private directory must not be synced');
  for (let current = directory; current !== dirname(current); current = dirname(current)) {
    if ((await lstat(current)).isSymbolicLink()) throw new Error('Private path must not traverse links or junctions');
  }
  if ((await realpath(directory)).toLowerCase() !== resolve(directory).toLowerCase()) throw new Error('Private path redirected');
}

export async function savePrivate(directory, name, data, exclusive = false) {
  const target = join(directory, name);
  const temporary = exclusive ? target : `${target}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(data, null, 2)); await file.sync(); }
  finally { await file.close(); }
  if (!exclusive) await rename(temporary, target);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'recover-lock' && args.length === 2 && args[0] === '--run') {
    await recoverRunLock(await privateRun(args[1]));
    console.log(JSON.stringify({ status: 'dead-local-owner-lock-recovered', runId: args[1], transactionsSent: 0 }));
    return;
  }
  if (command === 'setup' && args.length === 0) {
    await verifyArtifacts(EXPERIMENT);
    await mkdir(PROVER_ROOT, { recursive: true, mode: 0o700 });
    await verifyPrivatePath(PROVER_ROOT);
    for (const file of [...Object.keys(hashes), 'artifact-manifest.json', 'package.json', 'package-lock.json']) {
      await copyFile(join(EXPERIMENT, file), join(PROVER_ROOT, file));
    }
    // The verified experiment lock pins the legacy stack; lifecycle scripts are never allowed.
    const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: PROVER_ROOT, stdio: 'inherit', shell: process.platform === 'win32', timeout: 240000,
    });
    if (result.error || result.status !== 0) throw new Error('Isolated prover npm ci failed');
    await verifyArtifacts(PROVER_ROOT);
    console.log(JSON.stringify({ status: 'isolated-prover-ready', path: PROVER_ROOT, lifecycleScripts: false }));
    return;
  }
  if (command === 'attest' && args.length === 3 && args[0] === '--run' && args[2] === '--free-faucet-only') {
    const directory = await privateRun(args[1]);
    const state = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'));
    const attestation = { runId: args[1], chainId: 97, sender: state.sender, freeFaucetOnly: true, noPurchases: true };
    await savePrivate(directory, 'faucet-attestation.json', attestation, true);
    console.log(JSON.stringify({ status: 'user-faucet-origin-attestation-recorded', ...attestation,
      warning: 'This does not verify balance or authorize mainnet; run still requires Nym balance/budget checks' }));
    return;
  }
  if (command !== 'prep' || args.join(' ') !== '--chain-id 97') throw new Error('Use: setup OR prep --chain-id 97 OR attest --run run-UUID --free-faucet-only');
  await verifyArtifacts(PROVER_ROOT);
  const engine = runtime(PROVER_ROOT);
  const runId = `run-${randomUUID()}`;
  const directory = join(PRIVATE_ROOT, runId);
  await mkdir(directory, { recursive: false, mode: 0o700 });
  await verifyPrivatePath(directory);
  const accounts = engine.accounts();
  const note = engine.note();
  await savePrivate(directory, 'secrets.json', { accounts, note }, true);
  const record = { schema: 1, runId, createdUtc: new Date().toISOString(), chainId: 97,
    denominationWei: '10000000000000000', maxAggregateGasWei: '50000000000000000',
    funding: 'UNFUNDED: free faucet tokens only; no purchases or external faucet interaction performed',
    sender: accounts.sender.address, recipient: accounts.recipient.address, otherRecipient: accounts.otherRecipient.address,
    minimumSenderFundingWei: '60000000000000000', transactions: [], spentWei: '0' };
  await savePrivate(directory, 'state.json', record, true);
  await savePrivate(directory, 'funding-request.json', record, true);
  console.log(JSON.stringify({ ...record, privateDirectory: directory, safety: 'No RPC or public transaction executed; secrets never printed' }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) { console.error(error instanceof Error ? error.message : 'Private preparation failed'); process.exitCode = 1; }
}
