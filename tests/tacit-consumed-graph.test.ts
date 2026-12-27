import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'vite';
import { consumedGraphPlugin, consumedSource } from '../scripts/tacit-consumed-graph.ts';

test('consumed graph binds actual source bytes and does not treat virtual modules as source', async () => {
  const root = process.cwd();
  const bytes = await readFile(resolve(root, 'src/protected/app.ts'));
  const identity = await consumedSource(root, resolve(root, 'src/protected/app.ts'));
  assert.equal(identity.status, 'FILE');
  assert.equal(identity.path, 'src/protected/app.ts');
  assert.equal(identity.bytes, bytes.length);
  assert.equal(identity.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal((await consumedSource(root, '\0virtual-module')).status, 'VIRTUAL');
});

test('consumed graph refuses outside-root reads and preserves missing source as unavailable', async () => {
  const root = process.cwd();
  assert.equal((await consumedSource(root, resolve(root, '../outside-root'))).status, 'OUTSIDE_ROOT');
  const missing = await consumedSource(root, resolve(root, 'src/nonexistent-consumed-module.ts'));
  assert.equal(missing.status, 'UNAVAILABLE');
  assert.equal(missing.sha256, null);
  assert.equal((await consumedSource(root, resolve(root, 'src/protected/app.ts?unknown'))).status, 'UNAVAILABLE');
  assert.equal((await consumedSource(root, resolve(root, '../outside-root?url'))).status, 'OUTSIDE_ROOT');
  assert.equal((await consumedSource(root, resolve(root, 'src/nonexistent-consumed-module.ts?url'))).status, 'UNAVAILABLE');
});

test('actual Vite graph captures final HTML CSS and generated asset wrappers after empty chunk removal', async () => {
  const scratch = await mkdtemp(resolve(tmpdir(), 'tacit-graph-'));
  const output = 'evidence/graph.json';
  try {
    await mkdir(resolve(scratch, 'evidence'));
    await writeFile(resolve(scratch, 'empty.html'), '<html><body></body></html>');
    await writeFile(resolve(scratch, 'index.html'), '<html><script type="module" src="/main.js"></script><body></body></html>');
    await writeFile(resolve(scratch, 'main.js'), "import './style.css'; import url from './asset.bin?url'; console.log(url); new Worker(new URL('./worker.js', import.meta.url), {type:'module'}); new Worker(new URL('./second-worker.js', import.meta.url), {type:'module'});");
    await writeFile(resolve(scratch, 'worker.js'), "import url from './asset.bin?url'; console.log(url);");
    await writeFile(resolve(scratch, 'second-worker.js'), "console.log('second independent worker');");
    await writeFile(resolve(scratch, 'style.css'), 'body { color: red }');
    await writeFile(resolve(scratch, 'asset.bin'), Buffer.alloc(5000, 7));
    await build({ configFile: false, root: scratch, logLevel: 'silent', plugins: [consumedGraphPlugin('main', output)],
      worker: { format: 'es', plugins: () => [consumedGraphPlugin('worker', output)] },
      build: { assetsInlineLimit: 0, rollupOptions: { input: [resolve(scratch, 'index.html'), resolve(scratch, 'empty.html')] } } });
    const graph = JSON.parse(await readFile(resolve(scratch, output), 'utf8'));
    assert.equal(graph.stage, 'writeBundle');
    for (const name of ['index.html', 'empty.html']) {
      const emitted = graph.finalOutputs.find((item: { fileName: string }) => item.fileName === name);
      assert.ok(emitted, name);
      const bytes = await readFile(resolve(scratch, 'dist', name));
      assert.equal(emitted.sha256, createHash('sha256').update(bytes).digest('hex'));
    }
    assert.ok(graph.assets.some((asset: { fileName: string }) => asset.fileName.endsWith('.css')));
    assert.ok(graph.chunks.some((chunk: { importedCss: string[] }) => chunk.importedCss.length > 0));
    const modules = graph.chunks.flatMap((chunk: { modules: unknown[] }) => chunk.modules);
    const wrapper = modules.find((module: { id: string }) => module.id === 'asset.bin?url');
    assert.equal(wrapper.status, 'GENERATED_ASSET_URL');
    assert.equal(wrapper.base.path, 'asset.bin');
    assert.equal(wrapper.base.bytes, 5000);
    assert.match(wrapper.generated.sha256, /^[a-f0-9]{64}$/);
    assert.ok(modules.some((module: { status: string; generated?: { sha256: string } }) => module.status === 'VIRTUAL' && module.generated?.sha256));
    assert.ok(!graph.chunks.some((chunk: { fileName: string }) => chunk.fileName.includes('empty-')));
    const workers = (await readdir(resolve(scratch, 'evidence'))).filter(name => name.startsWith('graph-worker-'));
    assert.equal(workers.length, 2);
    for (const name of workers) {
      const worker = JSON.parse(await readFile(resolve(scratch, 'evidence', name), 'utf8'));
      assert.equal(worker.stage, 'generateBundle-write-false');
      const projected = worker.finalOutputs.find((item: { type: string }) => item.type === 'chunk');
      assert.ok(graph.finalOutputs.some((item: { sha256: string; bytes: number }) => item.sha256 === projected.sha256 && item.bytes === projected.bytes));
    }
    const html = graph.finalOutputs.find((item: { fileName: string }) => item.fileName === 'index.html');
    await writeFile(resolve(scratch, 'dist/index.html'), 'changed emitted bytes');
    assert.notEqual(html.sha256, createHash('sha256').update(await readFile(resolve(scratch, 'dist/index.html'))).digest('hex'));
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
