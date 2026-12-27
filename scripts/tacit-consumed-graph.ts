import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Plugin } from 'vite';
import type { OutputBundle } from 'rollup';

export interface ConsumedSource {
  readonly id: string;
  readonly path: string | null;
  readonly bytes: number | null;
  readonly sha256: string | null;
  readonly status: 'FILE' | 'VIRTUAL' | 'OUTSIDE_ROOT' | 'UNAVAILABLE' | 'GENERATED_ASSET_URL';
  readonly base?: ConsumedSource;
}

export async function consumedSource(root: string, id: string): Promise<ConsumedSource> {
  if (isAbsolute(id) && id.endsWith('?url') && !id.slice(0, -4).includes('?')) {
    const base = await consumedSource(root, id.slice(0, -4));
    if (base.status !== 'FILE') return { ...base, id: base.id + '?url' };
    return { id: base.id + '?url', path: null, bytes: null, sha256: null, status: 'GENERATED_ASSET_URL', base };
  }
  const virtual = id.includes('\0') || !isAbsolute(id);
  if (virtual) return { id, path: null, bytes: null, sha256: null, status: 'VIRTUAL' };
  const path = relative(root, id).replaceAll('\\', '/');
  if (path === '..' || path.startsWith('../') || isAbsolute(path)) {
    return { id: '[outside-root]', path: null, bytes: null, sha256: null, status: 'OUTSIDE_ROOT' };
  }
  try {
    const bytes = await readFile(id);
    return { id: path, path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), status: 'FILE' };
  } catch {
    return { id: path, path, bytes: null, sha256: null, status: 'UNAVAILABLE' };
  }
}

export function consumedGraphPlugin(kind: 'main' | 'worker', output = process.env.TACIT_CONSUMED_GRAPH): Plugin {
  let root = process.cwd();
  let snapshot: { readonly chunks: unknown[]; readonly assets: unknown[] } | undefined;
  const digest = (bytes: string | Uint8Array): { bytes: number; sha256: string } => ({
    bytes: typeof bytes === 'string' ? Buffer.byteLength(bytes) : bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  const persist = async (stage: string, bundle: OutputBundle): Promise<void> => {
    if (!output || !snapshot) return;
    const finalOutputs = Object.values(bundle).map(item => ({ fileName: item.fileName, type: item.type,
      ...digest(item.type === 'chunk' ? item.code : item.source) }));
    const entry = Object.values(bundle).find(item => item.type === 'chunk' && item.isEntry);
    if (kind === 'worker' && (!entry || !/^[a-zA-Z0-9_/-]+\.js$/.test(entry.fileName))) throw new Error('GRAPH_WORKER_IDENTITY_REFUSED');
    const path = kind === 'main' ? output : output.replace(/\.json$/, '-worker-' + entry?.fileName.replaceAll('/', '_') + '.json');
    await writeFile(resolve(root, path), JSON.stringify({ checkedAt: new Date().toISOString(), kind, stage,
      method: 'Post-ordered actual Rollup graph; write:false worker projections require exact final main asset match', ...snapshot, finalOutputs,
      limitations: ['Rendered membership is not exact upstream revision, source regeneration or legal acceptance',
        'Virtual and unavailable modules remain explicit; embedded WASM dependencies require separate correspondence'] }, null, 2) + '\n', { flag: 'wx' });
  };
  return {
    name: `tacit-consumed-graph-${kind}`,
    configResolved(config): void { root = config.root; },
    generateBundle: { order: 'post', async handler(_options, bundle, isWrite): Promise<void> {
      if (!output) return;
      if (!/^evidence\/[a-zA-Z0-9_/-]+\.json$/.test(output) || output.split('/').includes('..')) throw new Error('GRAPH_OUTPUT_REFUSED');
      const normalize = (id: string): string => id.includes('\0') || !isAbsolute(id) ? id : relative(root, id).replaceAll('\\', '/');
      const chunks = [];
      const assets = [];
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') {
          const bytes = typeof item.source === 'string' ? Buffer.from(item.source) : item.source;
          assets.push({ fileName: item.fileName, bytes: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            originalFileNames: item.originalFileNames.map(normalize) });
          continue;
        }
        const modules = [];
        for (const [id, rendered] of Object.entries(item.modules).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
          const info = this.getModuleInfo(id);
          modules.push({ ...await consumedSource(root, id), renderedLength: rendered.renderedLength,
            generated: typeof info?.code === 'string' ? digest(info.code) : null,
            originalLength: rendered.originalLength, renderedExports: rendered.renderedExports,
            removedExports: rendered.removedExports, importedIds: info?.importedIds.map(normalize) ?? [],
            dynamicallyImportedIds: info?.dynamicallyImportedIds.map(normalize) ?? [] });
        }
        chunks.push({ fileName: item.fileName, bytes: Buffer.byteLength(item.code),
          sha256: createHash('sha256').update(item.code).digest('hex'), imports: item.imports,
          dynamicImports: item.dynamicImports, modules, metadataAvailable: item.viteMetadata !== undefined,
          importedCss: [...(item.viteMetadata?.importedCss ?? [])], importedAssets: [...(item.viteMetadata?.importedAssets ?? [])] });
      }
      snapshot = { chunks, assets };
      if (!isWrite) await persist('generateBundle-write-false', bundle);
    } },
    async writeBundle(_options, bundle): Promise<void> {
      await persist('writeBundle', bundle);
    },
  };
}
