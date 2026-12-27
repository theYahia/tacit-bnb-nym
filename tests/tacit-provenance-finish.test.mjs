import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { normalizePathComments, safePath, selectedLock } from '../scripts/tacit-provenance-finish.mjs';

test('path normalization changes only two exact browser path comments', () => {
  const text = '// a/node_modules/ffjavascript/build/browser.esm.js\nconst path="secret/node_modules/ffjavascript/build/browser.esm.js";\n// b/node_modules/snarkjs/build/browser.esm.js\n';
  const normalized = normalizePathComments(text);
  assert.ok(normalized.includes('const path="secret/node_modules/ffjavascript/build/browser.esm.js";'));
  assert.throws(() => normalizePathComments(text + '// c/node_modules/snarkjs/build/browser.esm.js\n'), /exactly two/);
  assert.throws(() => normalizePathComments('code'), /exactly two/);
});
test('source selection rejects archive escape and unsafe drive paths', () => {
  for (const path of ['../a', '/a', 'C:/a', 'a\\b', 'a//b', 'a/./b']) assert.throws(() => safePath(path), /Unsafe/);
  assert.equal(safePath('src/main.js'), 'src/main.js');
});
test('minimal lock preserves exact nested resolution and cycles', () => {
  const original = { packages: { 'node_modules/a': { version: '1', dependencies: { b: '2' }, integrity: 'exact' },
    'node_modules/a/node_modules/b': { version: '2', dependencies: { a: '1' } }, 'node_modules/b': { version: '9' } } };
  const result = selectedLock(original, ['a']);
  assert.equal(result.lock.packages['node_modules/a'].integrity, 'exact');
  assert.equal(result.lock.packages['node_modules/a/node_modules/b'].version, '2');
  assert.equal(result.lock.packages['node_modules/b'], undefined);
  assert.throws(() => selectedLock({ packages: {} }, ['a']), /Missing lock/);
});
