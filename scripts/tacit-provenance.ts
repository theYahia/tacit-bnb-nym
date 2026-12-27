import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const revision = 'a956fa4ee9c221f31c1aaa9e451611e6c346001e';
export const evidence = 'evidence/tacit-g1/20261218-closure-b';
export function digest(bytes: Uint8Array, algorithm = 'sha256'): string {
  return createHash(algorithm).update(bytes).digest('hex');
}
export function gitBlob(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}
export function assertIdentity(bytes: Uint8Array, expected: string): void {
  if (digest(bytes) !== expected) throw new Error('Source identity mismatch');
}
export function safeRelative(path: string): string {
  if (!/^[a-zA-Z0-9_./-]+$/.test(path) || path.startsWith('/') || path.split('/').includes('..')) {
    throw new Error('Unsafe evidence path');
  }
  return path;
}
export async function boundedBytes(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (!response.body) throw new Error('Missing response body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.length;
      if (size > limit) {
        await reader.cancel();
        throw new Error(`Acquisition exceeds ${limit} bytes`);
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
export function legalComments(text: string): readonly string[] {
  return [...text.matchAll(/\/\*[\s\S]*?\*\//g)].map(match => match[0])
    .filter(comment => /license|copyright|SPDX|permission/i.test(comment));
}
export interface ClosureChecks {
  readonly exactBundleBuild: boolean;
  readonly preferredSourceBuild: boolean;
  readonly completeNotices: boolean;
  readonly sourceDelivery: boolean;
  readonly expertAcceptance: boolean;
}
export function provenanceClosed(checks: ClosureChecks): boolean {
  return checks.exactBundleBuild && checks.preferredSourceBuild && checks.completeNotices
    && checks.sourceDelivery && checks.expertAcceptance;
}

async function acquire(): Promise<void> {
  const paths = ['LICENSE', 'package.json', 'package-lock.json', 'build/build.mjs',
    'build/README.md', 'build/entry.mjs', 'build/entry-mixer.mjs', 'build/entry-poseidon.mjs',
    'build/package.json', 'build/package-lock.json', 'build/pq/build-pq.mjs',
    'build/pq/entry.mjs', 'build/pq/package.json', 'build/pq/package-lock.json'];
  const records: unknown[] = [];
  let total = 0;
  await mkdir(resolve(evidence), { recursive: true });
  for (const path of paths) {
    const url = `https://raw.githubusercontent.com/z0r0z/tacit/${revision}/${safeRelative(path)}`;
    try {
      const bytes = await boundedBytes(await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) }), 1_000_000);
      total += bytes.length;
      if (total > 8_000_000) throw new Error('Aggregate acquisition bound exceeded');
      const target = resolve(evidence, 'source/tacit', path);
      await mkdir(resolve(target, '..'), { recursive: true });
      await writeFile(target, bytes, { flag: 'wx' });
      records.push({ path, url, bytes: bytes.length, sha256: digest(bytes), gitBlob: gitBlob(bytes), status: 'acquired' });
    } catch (error: unknown) {
      records.push({ path, url, status: 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  }
  const bundles = [];
  for (const name of ['deps', 'mixer', 'poseidon', 'pq']) {
    const path = `dapp/vendor/tacit-${name}.min.js`;
    const bytes = await readFile(resolve('evidence/tacit-g1/20261218-local-01/upstream', path));
    bundles.push({ path, bytes: bytes.length, sha256: digest(bytes), gitBlob: gitBlob(bytes), legalComments: legalComments(bytes.toString('utf8')) });
  }
  await writeFile(resolve(evidence, 'acquisition.json'), JSON.stringify({ checkedAt: new Date().toISOString(), revision,
    question: 'Acquire complete pinned build inputs and independently inspect exact shipped minified bytes',
    limits: { perRequestMs: 30000, perFileBytes: 1_000_000, aggregateBytes: 8_000_000, redirects: 'reject', installOrExecution: false },
    records, bundles, totalBytes: total }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ acquired: records.length, totalBytes: total, bundles: bundles.length }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await acquire();
}
