import { spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const [directory, tooling] = process.argv.slice(2);
if (!directory || !tooling) throw new Error('Existing run and qualified temporary tooling required');
const root = resolve(directory);
const cwd = resolve(root, 'upstream');
const loader = resolve('scripts/tacit-test-loader.mjs');
const files = ['tests/evm-pool-wallet-rpc.test.mjs', 'tests/evm-pool-inctree.test.mjs', 'tests/evm-pool-scan.test.mjs', 'tests/evm-pool-wallet-points.test.mjs'];
const results = [];
for (const [name, args] of [['regression', ['--loader', loader, '--test', ...files]], ['payment', ['tests/evm-pool-payment-proof.mjs']]]) {
  const result = spawnSync(process.execPath, args, { cwd, env: { ...process.env, TACIT_TEST_TOOLING: resolve(tooling) }, encoding: 'utf8', timeout: 120000, maxBuffer: 10000000 });
  await writeFile(resolve(root, `upstream-${name}.stdout.txt`), result.stdout, { flag: 'wx' });
  await writeFile(resolve(root, `upstream-${name}.stderr.txt`), result.stderr, { flag: 'wx' });
  results.push({ executable: process.execPath, args, cwd, exitCode: result.status, stdout: `upstream-${name}.stdout.txt`, stderr: `upstream-${name}.stderr.txt` });
  console.log(`${name}: exit ${result.status}`);
}
await mkdir(resolve(root, 'tooling'), { recursive: true });
const inventory = [];
for (const file of ['package.json', 'package-lock.json', 'node_modules/snarkjs/COPYING']) {
  const bytes = await readFile(resolve(tooling, file));
  const target = file === 'node_modules/snarkjs/COPYING' ? 'snarkjs-COPYING' : file;
  await writeFile(resolve(root, 'tooling', target), bytes, { flag: 'wx' });
  inventory.push({ path: target, sha256: createHash('sha256').update(bytes).digest('hex') });
}
await writeFile(resolve(root, 'upstream-tests.json'), JSON.stringify({ checkedAt: new Date().toISOString(), question: 'Do selected unchanged pinned upstream regressions pass?',
  status: results.every((result) => result.exitCode === 0) ? 'passed' : 'failed', results, tooling: inventory,
  priorAttempts: ['No poseidon-lite resolver:4 failed collection', 'Explicit poseidon resolver only:2 passed/2 collection failed', 'Qualified dependencies:3 passed/1 wallet RPC failure at mock fetch test637'],
  limitations: ['DEV evm-pool-zk test not executed or substituted; production browser proofs separate', 'Forge contract suite not yet executed', 'Upstream RPC failure remains unresolved; no full-G1-green claim'] }, null, 2) + '\n', { flag: 'wx' });
