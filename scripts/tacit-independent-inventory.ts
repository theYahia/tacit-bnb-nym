import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface IndependentIdentity {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export async function independentIdentity(root: string, paths: readonly string[]): Promise<readonly IndependentIdentity[]> {
  const result: IndependentIdentity[] = [];
  async function visit(path: string): Promise<void> {
    const file = resolve(root, path);
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) throw new Error('INDEPENDENT_SYMLINK_REFUSED');
    if (stat.isDirectory()) {
      for (const name of (await readdir(file)).sort()) await visit(`${path}/${name}`);
    } else if (stat.isFile()) {
      const bytes = await readFile(file);
      result.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    } else throw new Error('INDEPENDENT_SPECIAL_FILE_REFUSED');
  }
  for (const path of paths) {
    if (!path || /^[A-Za-z]:|^[/\\]/.test(path) || path.includes('\\') || path.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('INDEPENDENT_PATH_REFUSED');
    }
    await visit(path);
  }
  if (new Set(result.map((file) => file.path)).size !== result.length) throw new Error('INDEPENDENT_DUPLICATE_PATH');
  return result.sort((left, right) => left.path.localeCompare(right.path, 'en'));
}

export function independentDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function safeOutbound(input: string, applicationOrigin: string): { readonly category: string; readonly locator: string } {
  let url: URL;
  try { url = new URL(input, applicationOrigin); } catch { return { category: 'invalid', locator: independentDigest(input) }; }
  if (url.protocol === 'blob:') return { category: 'blob-worker', locator: 'blob:withheld' };
  if (url.protocol === 'data:') return { category: 'embedded', locator: 'data:withheld' };
  if (url.origin === applicationOrigin) return { category: 'same-origin', locator: url.pathname };
  if (url.origin === 'https://validator.nymtech.net') return { category: 'bootstrap-exception', locator: url.origin };
  if (url.origin === 'https://bsc-testnet-rpc.publicnode.com') return { category: 'rpc-destination', locator: url.origin };
  if (url.origin === 'https://api64.ipify.org') return { category: 'echo-destination', locator: url.origin };
  if (url.protocol === 'wss:') return { category: 'wss-carrier-or-bypass', locator: `withheld:${independentDigest(url.origin)}` };
  return { category: 'unclassified-external', locator: `withheld:${independentDigest(url.origin)}` };
}
