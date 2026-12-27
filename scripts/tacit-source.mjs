import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve, posix } from 'node:path';
import { TACIT_REVISION } from '../src/tacit/artifacts.ts';

const [directory, ...extra] = process.argv.slice(2);
if (!directory || extra.length) throw new Error('Usage: node --experimental-strip-types scripts/tacit-source.mjs <existing-run-directory>');
const root = resolve(directory, 'upstream');
const base = `https://raw.githubusercontent.com/z0r0z/tacit/${TACIT_REVISION}/`;
const queue = ['contracts/src/TacitEvmPool.sol', '.github/workflows/contracts-ci.yml', 'dapp/evm-pool-wallet.js',
  'dapp/evm-pool-zk-prover.js', 'dapp/vendor/tacit-poseidon.min.js',
  'tests/evm-pool-wallet-rpc.test.mjs', 'tests/evm-pool-inctree.test.mjs', 'tests/evm-pool-scan.test.mjs',
  'tests/evm-pool-wallet-points.test.mjs', 'tests/evm-pool-payment-proof.mjs'];
const visited = new Set();
const files = [];
for (const path of queue) {
  if (visited.has(path)) continue;
  if (visited.size >= 65 || !/^(dapp|tests|contracts|\.github)\//.test(path) || path.includes('..')) throw new Error('Source closure exceeds bounded scope');
  visited.add(path);
  const response = await fetch(`${base}${path}`, { redirect: 'error', signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error(`Source HTTP ${response.status}: ${path}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > 8000000) throw new Error('Source exceeds bounded file size');
  await mkdir(dirname(resolve(root, path)), { recursive: true });
  await writeFile(resolve(root, path), bytes, { flag: 'wx' });
  const text = new TextDecoder().decode(bytes);
  const imports = [];
  if (/\.(m?js)$/.test(path)) {
    for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      imports.push(specifier);
      if (specifier.startsWith('.')) queue.push(posix.normalize(posix.join(posix.dirname(path), specifier)));
    }
  }
  files.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), locator: `${base}${path}`, imports });
}
await writeFile(resolve(directory, 'source-closure.json'), `${JSON.stringify({ checkedAt: new Date().toISOString(), revision: TACIT_REVISION,
  question: 'Freeze exact static and literal dynamic imports for selected Pay core and regression sources', status: 'partial', files,
  limitations: ['Text import locator inventory is not runtime service activation or license closure', 'Computed imports and minified bundle provenance need separate qualification'] }, null, 2)}\n`, { flag: 'wx' });
console.log(`Saved ${files.length} pinned source files and explicit import closure`);
