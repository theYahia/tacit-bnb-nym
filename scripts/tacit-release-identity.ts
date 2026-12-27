import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface FileIdentity {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export async function identifyFiles(root: string, paths: readonly string[]): Promise<readonly FileIdentity[]> {
  const inputs = [...paths].sort();
  if (!inputs.length) throw new Error('IDENTITY_INPUT_EMPTY_REFUSED');
  const admitted = new Set<string>();
  for (const path of inputs) {
    if (!path || path.includes('\\') || /[:\x00-\x1f]/.test(path)
      || path.split('/').some((part) => !part || part === '..' || part === '.' || /[. ]$/.test(part))) {
      throw new Error('IDENTITY_PATH_REFUSED');
    }
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    if ([...admitted].some((prior) => key === prior || key.startsWith(`${prior}/`) || prior.startsWith(`${key}/`))) {
      throw new Error('IDENTITY_INPUT_OVERLAP_REFUSED');
    }
    admitted.add(key);
  }
  if ((await lstat(resolve(root))).isSymbolicLink()) throw new Error('IDENTITY_SYMLINK_REFUSED');
  for (const path of inputs) {
    const parts = path.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      if ((await lstat(resolve(root, ...parts.slice(0, index)))).isSymbolicLink()) throw new Error('IDENTITY_SYMLINK_REFUSED');
    }
  }
  const files: FileIdentity[] = [];
  async function visit(path: string): Promise<void> {
    const absolute = resolve(root, path);
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink()) throw new Error('IDENTITY_SYMLINK_REFUSED');
    if (stat.isDirectory()) {
      for (const name of (await readdir(absolute)).sort()) await visit(`${path}/${name}`);
    } else if (stat.isFile()) {
      const bytes = await readFile(absolute);
      files.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    } else throw new Error('IDENTITY_SPECIAL_FILE_REFUSED');
  }
  for (const path of inputs) await visit(path);
  return files.sort((left, right) => left.path.localeCompare(right.path, 'en'));
}

export function identityDigest(files: readonly FileIdentity[]): string {
  return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}
