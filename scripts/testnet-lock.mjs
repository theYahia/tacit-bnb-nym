import { open, readFile, unlink, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';

export function requireDeadLocalOwner(owner, probe = (pid) => process.kill(pid, 0)) {
  if (!owner || owner.schema !== 1 || owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
      typeof owner.token !== 'string' || !/^[0-9a-f-]{36}$/.test(owner.token)) throw new Error('Unknown lock owner; recovery refused');
  try { probe(owner.pid); }
  catch (error) {
    if (error?.code === 'ESRCH') return;
    throw new Error('Lock owner liveness unknown; recovery refused');
  }
  throw new Error('Lock owner is active; recovery refused');
}

export async function acquireRunLock(directory) {
  const path = join(directory, 'execution.lock');
  const file = await open(path, 'wx', 0o600);
  const owner = { schema: 1, host: hostname(), pid: process.pid, token: randomUUID() };
  try { await file.writeFile(JSON.stringify(owner)); await file.sync(); }
  finally { await file.close(); }
  return async () => {
    const current = JSON.parse(await readFile(path, 'utf8'));
    if (current.token !== owner.token) throw new Error('Lock ownership changed; release refused');
    await unlink(path);
  };
}

export async function recoverRunLock(directory, probe) {
  const guardPath = join(directory, 'execution-recovery.lock');
  const guard = await open(guardPath, 'wx', 0o600);
  try {
    const path = join(directory, 'execution.lock');
    if ((await lstat(path)).isSymbolicLink()) throw new Error('Linked lock; recovery refused');
    const bytes = await readFile(path, 'utf8');
    requireDeadLocalOwner(JSON.parse(bytes), probe);
    if (await readFile(path, 'utf8') !== bytes) throw new Error('Lock changed; recovery refused');
    await unlink(path);
  } finally { await guard.close(); await unlink(guardPath); }
}
