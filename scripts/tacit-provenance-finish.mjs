import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir, cp } from 'node:fs/promises';
import { resolve, dirname, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = resolve('evidence/tacit-g1/20261218-finish-b');
const prior = resolve('evidence/tacit-g1/20261218-closure-b');
export function sha(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
export function safePath(path) {
  if (!path || path.startsWith('/') || path.includes('\\') || path.includes(':') || path.split('/').some(part => part === '..' || part === '.' || !part)) throw new Error(`Unsafe path ${path}`);
  return path;
}
export function normalizePathComments(text) {
  const pattern = /^\/\/ .*node_modules\/(ffjavascript|snarkjs)\/build\/browser\.esm\.js$/gm;
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 2 || new Set(matches.map(item => item[1])).size !== 2) throw new Error('Expected exactly two known path comments');
  return text.replace(pattern, '// PATH-ONLY-BUILD-BANNER');
}
export function selectedLock(original, selected) {
  const packages = {};
  function visit(path) {
    if (packages[path]) return;
    const item = original.packages[path];
    if (!item) throw new Error(`Missing lock entry ${path}`);
    packages[path] = item;
    for (const name of Object.keys({ ...item.dependencies, ...item.optionalDependencies })) {
      let parent = path;
      let candidate;
      while (parent) {
        const possible = `${parent}/node_modules/${name}`;
        if (original.packages[possible]) { candidate = possible; break; }
        const index = parent.lastIndexOf('/node_modules/');
        parent = index >= 0 ? parent.slice(0, index) : '';
      }
      candidate ??= `node_modules/${name}`;
      visit(candidate);
    }
  }
  const dependencies = {};
  for (const name of selected) { dependencies[name] = original.packages[`node_modules/${name}`]?.version; visit(`node_modules/${name}`); }
  const manifest = { name: 'tacit-preferred-browser-build', version: '1.0.0', private: true, type: 'module', dependencies };
  return { manifest, lock: { name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true,
    packages: { '': { ...manifest, dependencies }, ...packages } } };
}
async function save(path, bytes) {
  const target = resolve(root, safePath(path));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes, { flag: 'wx' });
  return { path, bytes: Buffer.byteLength(bytes), sha256: sha(bytes) };
}
async function json(path, value) { return await save(path, JSON.stringify(value, null, 2) + '\n'); }
const acquisitions = [];
let total = 0;
async function acquire(url, path, limit = 1_000_000) {
  const record = { url, path, limit, checkedAt: new Date().toISOString() };
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'tacit-source-closure' } });
    record.httpStatus = response.status;
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      total += chunk.length;
      if (size > limit || total > 30_000_000) throw new Error(`Acquisition bound exceeded: file${size}/${limit}, aggregate${total}/30000000`);
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    Object.assign(record, await save(path, bytes), { status: 'acquired' });
    acquisitions.push(record);
    return bytes;
  } catch (error) { Object.assign(record, { status: 'failed', error: error.message }); acquisitions.push(record); throw error; }
}
function command(executable, args, cwd = process.cwd()) {
  const result = spawnSync(executable, args, { cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 8_000_000 });
  return { executable, args, cwd, exitCode: result.status, error: result.error?.message ?? null, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
async function run(label, executable, args, cwd) {
  const result = command(executable, args, cwd);
  const stdout = await save(`verification/${label}.stdout.txt`, result.stdout);
  const stderr = await save(`verification/${label}.stderr.txt`, result.stderr);
  const receipt = { ...result, stdout, stderr };
  await json(`verification/${label}.json`, receipt);
  if (result.exitCode !== 0) throw new Error(`${label} exit${result.exitCode}: ${result.error ?? result.stderr.slice(-1000)}`);
  return receipt;
}
async function tree(repo, revision, label) {
  const bytes = await acquire(`https://api.github.com/repos/${repo}/git/trees/${revision}?recursive=1`, `acquisition/${label}-tree.json`, 4_000_000);
  const data = JSON.parse(bytes);
  if (data.truncated || !Array.isArray(data.tree)) throw new Error('Incomplete Git tree');
  return data.tree;
}
async function rawTree(repo, revision, entries, prefix, filter) {
  for (const entry of entries.filter(filter)) {
    if (entry.type !== 'blob' || entry.mode === '120000') continue;
    safePath(entry.path);
    const bytes = await acquire(`https://raw.githubusercontent.com/${repo}/${revision}/${entry.path}`, `${prefix}/${entry.path}`);
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (blob !== entry.sha) throw new Error(`Git blob mismatch ${entry.path}`);
    acquisitions.at(-1).gitBlob = blob;
  }
}
async function prepare() {
  const archive = 'delivery/preferred-source/ffjavascript-0.3.1-d5dae76856d4bf46c1a0273da05a9bc75ac95db4.tar.gz';
  const bytes = await readFile(resolve(prior, archive));
  if (sha(bytes) !== 'e93da193d46df7a2920e7fdb5b9f1dec32e3ea96cee162c48bb11fe97433a939') throw new Error('Retained ffjavascript archive changed');
  await save('delivery/ffjavascript-preferred.tar.gz', bytes);
  const listing = command('tar', ['-tzf', resolve(prior, archive)]);
  if (listing.exitCode !== 0) throw new Error(listing.stderr);
  const files = listing.stdout.split(/\r?\n/).filter(path => path && !path.endsWith('/'));
  for (const path of files) {
    safePath(path);
    const local = path.slice(path.indexOf('/') + 1);
    if (!/^(src\/|main\.js$|package(-lock)?\.json$|rollup.*\.js$|COPYING$)/.test(local)) continue;
    const item = spawnSync('tar', ['-xOf', resolve(prior, archive), path], { timeout: 30000, maxBuffer: 4_000_000 });
    if (item.status !== 0) throw new Error(String(item.stderr));
    await save(`source/ffjavascript/${safePath(local)}`, item.stdout);
  }
  const metadata = JSON.parse(await readFile(resolve(prior, 'delivery/metadata/snarkjs-0.7.6.json')));
  const entries = await tree('iden3/snarkjs', metadata.gitHead, 'snarkjs');
  await rawTree('iden3/snarkjs', metadata.gitHead, entries, 'source/snarkjs', entry => /^(src\/|main\.js$|config\/|package(-lock)?\.json$|COPYING$)/.test(entry.path));
  for (const name of ['ffjavascript', 'snarkjs']) {
    const lockBytes = await readFile(resolve(root, `source/${name}/package-lock.json`));
    const manifest = JSON.parse(await readFile(resolve(root, `source/${name}/package.json`)));
    const selected = [...Object.keys(manifest.dependencies), '@rollup/plugin-commonjs', '@rollup/plugin-node-resolve', '@rollup/plugin-replace', 'rollup'];
    const result = selectedLock(JSON.parse(lockBytes), selected);
    await json(`build/${name}/package.json`, result.manifest);
    await json(`build/${name}/package-lock.json`, result.lock);
    await json(`build/${name}/selection.json`, { originalLockSha256: sha(lockBytes), selected, packageCount: Object.keys(result.lock.packages).length, method: 'Exact lock records; no lifecycle scripts, unrelated dev dependencies omitted' });
    async function copy(directory, prefix = '') {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const local = prefix + entry.name;
        if (entry.isDirectory()) await copy(resolve(directory, entry.name), `${local}/`);
        else if (!/^package(-lock)?\.json$/.test(local)) await save(`build/${name}/${local}`, await readFile(resolve(directory, entry.name)));
      }
    }
    await copy(resolve(root, `source/${name}`));
  }
}
async function buildBrowser(posix = false, historicalNoble = false) {
  const results = [];
  for (const [name, config] of [['ffjavascript', 'rollup.browser.esm.config.js'], ['snarkjs', 'config/rollup.browser.esm.config.js']]) {
    if (posix && name !== 'snarkjs') continue;
    const cwd = resolve(root, `build/${name}`);
    let recipe = resolve(cwd, config);
    if (posix) {
      const original = await readFile(recipe, 'utf8');
      const importLine = 'import { O_TRUNC, O_CREAT, O_RDWR, O_EXCL, O_RDONLY } from "constants";';
      if (!original.includes(importLine)) throw new Error('Unknown constants recipe');
      const derivative = original.replace(importLine, 'const O_TRUNC = 1024, O_CREAT = 512, O_RDWR = 2, O_EXCL = 128, O_RDONLY = 0;');
      await save(`build/snarkjs/config/rollup.browser.posix${historicalNoble ? '05' : ''}.config.js`, derivative);
      recipe = resolve(cwd, `config/rollup.browser.posix${historicalNoble ? '05' : ''}.config.js`);
      process.env.BROWSER = 'true';
    }
    const module = await import(pathToFileURL(recipe).href);
    const { rollup, VERSION } = await import(pathToFileURL(resolve(cwd, 'node_modules/rollup/dist/es/rollup.js')).href);
    const options = Array.isArray(module.default) ? module.default[0] : module.default;
    if (historicalNoble) {
      const oldNoble = resolve(root, 'build/historical-noble');
      await cp(resolve(prior, 'sandbox/build/node_modules/@noble/hashes'), oldNoble, { recursive: true, errorOnExist: true, force: false });
      const manifest = JSON.parse(await readFile(resolve(oldNoble, 'package.json')));
      if (manifest.version !== '1.4.0') throw new Error('Unexpected historical noble version');
      options.plugins.unshift({ name: 'explicit-historical-noble1.4.0', resolveId(id) {
        if (id.startsWith('@noble/hashes/')) return resolve(oldNoble, `esm/${id.slice('@noble/hashes/'.length)}.js`);
        return null;
      } });
    }
    const oldCwd = process.cwd();
    let output;
    let graph;
    try {
      process.chdir(cwd);
      const bundle = await rollup(options);
      graph = [...bundle.watchFiles];
      output = await bundle.generate(options.output[0] ?? options.output);
      await bundle.close();
    } finally { process.chdir(oldCwd); }
    const chunk = output.output.find(item => item.type === 'chunk');
    if (!chunk) throw new Error('No browser output');
    const published = await readFile(resolve(prior, `sandbox/build/node_modules/${name}/build/browser.esm.js`));
    const built = Buffer.from(chunk.code);
    await save(`rebuilt/${historicalNoble ? '05' : posix ? '04' : '03'}-${name}-browser.esm.js`, built);
    const inputs = [];
    for (const path of graph) {
      if (path.startsWith('\0')) { inputs.push({ virtualModule: path, source: 'Rollup plugin-generated; not a filesystem input' }); continue; }
      const bytes = await readFile(path);
      inputs.push({ path: relative(root, path).replaceAll('\\', '/'), bytes: bytes.length, sha256: sha(bytes) });
    }
    const result = { name, compiler: VERSION, config, preferredSource: `source/${name}`, outputSha256: sha(built), publishedSha256: sha(published), exactMatch: built.equals(published), bytes: built.length, inputs };
    results.push(result);
  }
  await json(`preferred-build-result-${historicalNoble ? '05' : posix ? '04' : '03'}.json`, { checkedAt: new Date().toISOString(), results, historicalDependency: historicalNoble ? 'Explicit historical noble-hashes1.4.0 alias; source gitHead lock declares1.7.1. This is a source/dependency discrepancy, NOT original-lock reproduction.' : null, platformRecipe: posix ? 'Explicit Linux constants1024/512/2/128/0 and BROWSER=true; separate source recipe derivative, NOT path-comment normalization' : 'Unmodified source recipe on Windows; BROWSER unset', pathNormalization: 'NONE: raw Rollup prebundles compared byte-for-byte', status: results.every(item => item.exactMatch) ? 'exact-prebundles-match' : 'mismatch', legalAcceptance: false });
  console.log(JSON.stringify(results.map(({ inputs, ...item }) => ({ ...item, inputCount: inputs.length }))));
}
async function main() {
  const mode = process.argv[2];
  try {
    if (mode === 'prepare') await prepare();
    else if (mode === 'virtual' || mode === 'virtual02') {
      const original = JSON.parse(await readFile(resolve(root, 'source/snarkjs/package-lock.json')));
      const selected = selectedLock(original, ['@rollup/plugin-virtual', 'rollup']);
      await json(`build/${mode}/package.json`, selected.manifest);
      await json(`build/${mode}/package-lock.json`, selected.lock);
      await run(`install-${mode}`, 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd ci --ignore-scripts --no-audit --no-fund --fetch-retries=0 --fetch-timeout=30000'], resolve(root, `build/${mode}`));
      await cp(resolve(root, `build/${mode}/node_modules/@rollup/plugin-virtual`), resolve(root, 'build/snarkjs/node_modules/@rollup/plugin-virtual'), { recursive: true, errorOnExist: true, force: false });
    }
    else if (mode === 'build') await buildBrowser();
    else if (mode === 'build04') await buildBrowser(true);
    else if (mode === 'build05') await buildBrowser(true, true);
    else if (mode === 'test') await run('targeted-tests', process.execPath, ['--experimental-strip-types', '--test', 'tests/tacit-provenance.test.ts', 'tests/tacit-provenance-finish.test.mjs']);
    else throw new Error('Use prepare, build or test');
  } finally {
    if (acquisitions.length) await json(`acquisition/${mode}-receipt.json`, { checkedAt: new Date().toISOString(), limits: { requestMs: 30000, defaultFileBytes: 1_000_000, treeBytes: 4_000_000, aggregateBytes: 30_000_000, redirects: 'reject' }, transferredBytes: total, acquisitions });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
