import { build, version } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve('evidence/tacit-g1/20261218-closure-b');
const consumed = await readFile(resolve('evidence/tacit-g1/20261218-local-01/snarkjs-browser.js'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const entry = resolve(root, 'sandbox/build/node_modules/snarkjs/build/browser.esm.js');
const output = await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', write: false,
  legalComments: 'inline', metafile: true, outfile: resolve(root, 'rebuilt/snarkjs-browser-02.js') });
const rebuilt = output.outputFiles[0].text;
const original = consumed.toString('utf8');
const stripPaths = text => text.replace(/^\/\/ .*node_modules\/(ffjavascript|snarkjs)\/build\/browser\.esm\.js$/gm, '// PATH-ONLY-BUILD-BANNER');
const canonicalMatch = stripPaths(rebuilt) === stripPaths(original);
// Reinsert only the two observed historical path banners, not code bytes.
const historical = [...original.matchAll(/^\/\/ .*node_modules\/(ffjavascript|snarkjs)\/build\/browser\.esm\.js$/gm)];
let restored = rebuilt;
for (const match of historical) {
  const expression = new RegExp(`^// .*node_modules/${match[1]}/build/browser\\.esm\\.js$`, 'm');
  restored = restored.replace(expression, match[0]);
}
await mkdir(resolve(root, 'rebuilt'), { recursive: true });
await writeFile(resolve(root, 'rebuilt/snarkjs-browser-02.js'), rebuilt, { flag: 'wx' });
await writeFile(resolve(root, 'rebuilt/snarkjs-browser-02-historical-banners.js'), restored, { flag: 'wx' });
await writeFile(resolve(root, 'rebuilt/snarkjs-browser-02.meta.json'), JSON.stringify(output.metafile, null, 2) + '\n', { flag: 'wx' });
const result = { checkedAt: new Date().toISOString(), compiler: version, source: 'SRI-qualified snarkjs0.7.6/browser.esm.js + ffjavascript0.3.1/browser.esm.js',
  options: { bundle: true, format: 'esm', platform: 'browser', minify: false, legalComments: 'inline' },
  consumedSha256: sha(consumed), rebuiltSha256: sha(Buffer.from(rebuilt)), consumedBytes: consumed.length,
  canonicalOnlyBannerMatch: canonicalMatch, historicalBannerRestoredSha256: sha(Buffer.from(restored)),
  exactAfterOnlyBannerRestoration: restored === original, historicalPathBanners: historical.map(match => match[0]),
  legalComments: { emitted: 'esbuild inline legal comments; no injected legal claim', sourceLicense: 'GPL-3.0 from exact package COPYING' },
  limitations: ['Historical absolute Temp path comments reconstructed only for identity comparison; no Temp access or source substitution.',
    'Compiler0.28.2 is existing project dependency, not upstream Tacit build compiler0.24.2.',
    'Source archive -> published Rollup browser ESM correspondence still requires separate reproduction and full transitive preferred-source closure.'] };
await writeFile(resolve(root, 'snarkjs-reproduction-02.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(result));
