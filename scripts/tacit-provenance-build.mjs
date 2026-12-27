import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';

const root = resolve('evidence/tacit-g1/20261218-closure-b');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const mode = process.argv[2];
const sandbox = resolve(root, 'sandbox');
const source = resolve(root, 'source/tacit');
const main = ['@noble/hashes', '@noble/secp256k1', '@scure/base', 'poseidon-lite', 'snarkjs', 'esbuild'];
const pq = ['@noble/post-quantum'];

if (mode === 'prepare') {
  const receipts = [];
  for (const [label, selected] of [['build', main], ['build/pq', pq]]) {
    const originalBytes = await readFile(resolve(source, label, 'package-lock.json'));
    const original = JSON.parse(originalBytes);
    const packages = {};
    const visit = path => {
      if (packages[path]) return;
      const item = original.packages[path];
      if (!item) throw new Error(`Missing exact lock entry ${path}`);
      packages[path] = item;
      for (const name of Object.keys({ ...item.dependencies, ...item.optionalDependencies })) {
        let candidate = `${path}/node_modules/${name}`;
        if (!original.packages[candidate]) candidate = `node_modules/${name}`;
        if (!original.packages[candidate]) throw new Error(`Cannot resolve locked dependency ${path} -> ${name}`);
        visit(candidate);
      }
    };
    const dependencies = {};
    for (const name of selected) {
      const path = `node_modules/${name}`;
      dependencies[name] = original.packages[path].version;
      visit(path);
    }
    const manifest = { name: `tacit-provenance-${label.replace('/', '-')}`, version: '1.0.0', private: true, type: 'module', dependencies };
    const lock = { name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true,
      packages: { '': { name: manifest.name, version: manifest.version, dependencies }, ...packages } };
    const target = resolve(sandbox, label);
    await mkdir(target, { recursive: true });
    await writeFile(resolve(target, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    await writeFile(resolve(target, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n', { flag: 'wx' });
    for (const file of label === 'build' ? ['entry.mjs', 'entry-mixer.mjs', 'entry-poseidon.mjs'] : ['entry.mjs']) {
      await copyFile(resolve(source, label, file), resolve(target, file));
    }
    receipts.push({ label, originalLockSha256: sha(originalBytes), selected, packageCount: Object.keys(packages).length,
      method: 'Exact locked entries retained without changing version, resolved URL or integrity. Unreachable wallet/service dependencies omitted. No lifecycle scripts.' });
  }
  await writeFile(resolve(root, 'lock-selection.json'), JSON.stringify(receipts, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(receipts));
} else if (mode === 'build') {
  const require = createRequire(resolve(sandbox, 'build/package.json'));
  const { build, version } = require('esbuild');
  if (version !== '0.24.2') throw new Error(`Unexpected compiler ${version}`);
  const results = [];
  for (const [name, entry, platform, external] of [
    ['deps', 'build/entry.mjs', undefined, []],
    ['mixer', 'build/entry-mixer.mjs', 'browser', ['fastfile', 'ejs', 'logplease', 'r1csfile', 'web-worker', 'fs', 'os', 'crypto', 'readline', 'path']],
    ['poseidon', 'build/entry-poseidon.mjs', 'neutral', []],
    ['pq', 'build/pq/entry.mjs', undefined, []],
  ]) {
    try {
      const outputs = [];
      for (const run of [1, 2]) {
        const outfile = resolve(root, `rebuilt/${run}/tacit-${name}.min.js`);
        const result = await build({ entryPoints: [resolve(sandbox, entry)], bundle: true, format: 'esm', target: 'es2020',
          minify: true, legalComments: 'inline', outfile, write: false, logLevel: 'silent', metafile: true,
          ...(platform ? { platform } : {}), external });
        const bytes = result.outputFiles[0].contents;
        await mkdir(dirname(outfile), { recursive: true });
        await writeFile(outfile, bytes, { flag: 'wx' });
        await writeFile(`${outfile}.meta.json`, JSON.stringify(result.metafile, null, 2) + '\n', { flag: 'wx' });
        outputs.push({ run, sha256: sha(bytes), bytes: bytes.length, outfile });
      }
      const shippedPath = resolve('evidence/tacit-g1/20261218-local-01/upstream/dapp/vendor', `tacit-${name}.min.js`);
      const shipped = await readFile(shippedPath);
      results.push({ name, compiler: version, outputs, shipped: { sha256: sha(shipped), bytes: shipped.length },
        repeatable: outputs[0].sha256 === outputs[1].sha256, exactShippedMatch: outputs[0].sha256 === sha(shipped) });
    } catch (error) {
      results.push({ name, status: 'failed', error: error.message });
    }
  }
  const published = await readFile(resolve(sandbox, 'build/node_modules/snarkjs/build/snarkjs.min.js'));
  const consumed = await readFile(resolve('evidence/tacit-g1/20261218-local-01/snarkjs-browser.js'));
  results.push({ name: 'snarkjs-browser', source: 'snarkjs@0.7.6/build/snarkjs.min.js', publishedSha256: sha(published),
    consumedSha256: sha(consumed), bytes: consumed.length, exactShippedMatch: sha(published) === sha(consumed) });
  await writeFile(resolve(root, 'vendor-build-result.json'), JSON.stringify({ checkedAt: new Date().toISOString(), node: process.version,
    question: 'Do exact pinned recipes and dependency locks reproduce the consumed bundle bytes?', results,
    limitations: ['PQ upstream has no compiler in its own lock; explicit parent build compiler0.24.2 selected.',
      'Same-host double build is deterministic evidence, not independent-platform or signed upstream provenance.',
      'Metafile records actual bundled graph; external package entries are not incorporated code.',
      'No global upstream/application build or original vendor overwrite.'] }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(results));
} else {
  throw new Error('Use prepare or build');
}
