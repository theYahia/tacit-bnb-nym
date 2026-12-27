export interface SigningLocks {
  request<T>(name: string, options: { readonly mode: 'exclusive'; readonly ifAvailable: true },
    callback: (lock: { readonly name: string; readonly mode: string } | null) => Promise<T>): Promise<T>;
}
export interface SigningAdmissionEnvironment {
  readonly locks: SigningLocks | null;
  readonly storage: { readonly getItem: (key: string) => string | null; readonly setItem: (key: string, value: string) => void } | null;
}

export interface SigningAdmissionScope {
  readonly chainId: '97'; readonly pool: string; readonly runtimeHash: string; readonly artifactHash: string;
  readonly applicationReleaseHash: string; readonly executionPolicyHash: string;
}
export interface SigningAdmissionOperation {
  readonly operation: string; readonly nonce: string; readonly scope: SigningAdmissionScope;
}
export interface SigningAdmissionReleaseBinding extends SigningAdmissionOperation {
  readonly generation: string; readonly hash: string;
}
export interface SigningAdmissionSuccessEvidence extends SigningAdmissionReleaseBinding {
  readonly status: 'success'; readonly receiptBlockNumber: string; readonly receiptBlockHash: string;
  readonly finalizedBlockNumber: string; readonly finalizedBlockHash: string;
}
export interface SigningAdmissionPolicyV2 {
  readonly scope: SigningAdmissionScope;
  readonly qualifySuccess: (binding: SigningAdmissionReleaseBinding, evidence: SigningAdmissionSuccessEvidence) =>
    Promise<SigningAdmissionSuccessEvidence | null>;
}
export interface SigningAdmissionOperationContext {
  readonly generation: string; readonly assertOwned: () => void; readonly bindSignedHash: (hash: string) => void;
  readonly history: readonly SigningAdmissionReleaseBinding[];
}
export type SigningAdmissionOperationResult =
  | { readonly status: 'empty'; readonly generation: '0' }
  | { readonly status: 'unresolved'; readonly generation: string; readonly operation: SigningAdmissionOperation; readonly hash: string | null }
  | { readonly status: 'terminal'; readonly generation: string; readonly evidence: SigningAdmissionSuccessEvidence };
interface AdmissionHistory {
  readonly binding: SigningAdmissionReleaseBinding; readonly evidence: SigningAdmissionSuccessEvidence;
}
type AdmissionState = {
  readonly version: 2; readonly generation: string; readonly history: readonly AdmissionHistory[];
} & ({ readonly status: 'unresolved'; readonly operation: SigningAdmissionOperation; readonly owner: string; readonly hash: string | null } |
  { readonly status: 'terminal'; readonly terminal: AdmissionHistory });

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== keys.length) {
    throw new Error('SIGNING_ADMISSION_INVALID');
  }
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) throw new Error('SIGNING_ADMISSION_INVALID');
    result[key] = descriptor.value;
  }
  return result;
}
function text(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('SIGNING_ADMISSION_INVALID');
  return value;
}
function digest(value: unknown): string { return text(value, /^0x[0-9a-f]{64}$/); }
function quantity(value: unknown): string { return text(value, /^(?:0|[1-9][0-9]{0,77})$/); }
function scope(value: unknown): SigningAdmissionScope {
  const f = fields(value, ['chainId', 'pool', 'runtimeHash', 'artifactHash', 'applicationReleaseHash', 'executionPolicyHash']);
  if (f.chainId !== '97') throw new Error('SIGNING_ADMISSION_SCOPE');
  return Object.freeze({ chainId: '97', pool: text(f.pool, /^0x[0-9a-f]{40}$/), runtimeHash: digest(f.runtimeHash),
    artifactHash: digest(f.artifactHash), applicationReleaseHash: digest(f.applicationReleaseHash), executionPolicyHash: digest(f.executionPolicyHash) });
}
function operation(value: unknown): SigningAdmissionOperation {
  const f = fields(value, ['operation', 'nonce', 'scope']);
  return Object.freeze({ operation: text(f.operation, /^[a-z0-9-]{1,64}$/), nonce: quantity(f.nonce), scope: scope(f.scope) });
}
function binding(value: unknown): SigningAdmissionReleaseBinding {
  const f = fields(value, ['operation', 'nonce', 'scope', 'generation', 'hash']);
  return Object.freeze({ ...operation({ operation: f.operation, nonce: f.nonce, scope: f.scope }), generation: quantity(f.generation), hash: digest(f.hash) });
}
function evidence(value: unknown): SigningAdmissionSuccessEvidence {
  const f = fields(value, ['operation', 'nonce', 'scope', 'generation', 'hash', 'status', 'receiptBlockNumber',
    'receiptBlockHash', 'finalizedBlockNumber', 'finalizedBlockHash']);
  if (f.status !== 'success') throw new Error('SIGNING_ADMISSION_NOT_SUCCESS');
  const receiptBlockNumber = quantity(f.receiptBlockNumber); const finalizedBlockNumber = quantity(f.finalizedBlockNumber);
  if (BigInt(finalizedBlockNumber) < BigInt(receiptBlockNumber)) throw new Error('SIGNING_ADMISSION_NOT_FINALIZED');
  return Object.freeze({ ...binding({ operation: f.operation, nonce: f.nonce, scope: f.scope, generation: f.generation, hash: f.hash }),
    status: 'success', receiptBlockNumber, receiptBlockHash: digest(f.receiptBlockHash), finalizedBlockNumber,
    finalizedBlockHash: digest(f.finalizedBlockHash) });
}
function same(left: unknown, right: unknown): boolean { return JSON.stringify(left) === JSON.stringify(right); }
function history(value: unknown): AdmissionHistory {
  const f = fields(value, ['binding', 'evidence']); const b = binding(f.binding); const e = evidence(f.evidence);
  if (!same(b, binding({ operation: e.operation, nonce: e.nonce, scope: e.scope, generation: e.generation, hash: e.hash }))) {
    throw new Error('SIGNING_ADMISSION_INVALID');
  }
  return Object.freeze({ binding: b, evidence: e });
}
function state(raw: string): AdmissionState {
  const parsed: unknown = JSON.parse(raw);
  const tag = typeof parsed === 'object' && parsed !== null ? Object.getOwnPropertyDescriptor(parsed, 'status')?.value : undefined;
  const f = fields(parsed, ['version', 'generation', 'history', 'status', ...(tag === 'unresolved' ? ['operation', 'owner', 'hash'] : ['terminal'])]);
  if (f.version !== 2 || !Array.isArray(f.history)) throw new Error('SIGNING_ADMISSION_INVALID');
  const entries: readonly AdmissionHistory[] = Object.freeze(f.history.map((item: unknown) => history(item)));
  if (new Set(entries.map((entry) => entry.binding.operation)).size !== entries.length) throw new Error('SIGNING_ADMISSION_INVALID');
  const generation = quantity(f.generation);
  if (entries.some((entry) => BigInt(entry.binding.generation) >= BigInt(generation))) throw new Error('SIGNING_ADMISSION_INVALID');
  if (tag === 'unresolved') return Object.freeze({ version: 2, generation, history: entries, status: 'unresolved',
    operation: operation(f.operation), owner: text(f.owner, /^[a-z0-9-]{1,64}$/), hash: f.hash === null ? null : digest(f.hash) });
  if (tag !== 'terminal') throw new Error('SIGNING_ADMISSION_INVALID');
  const terminal = history(f.terminal);
  if (!same(entries.at(-1), terminal) || BigInt(terminal.binding.generation) + 1n !== BigInt(generation)) throw new Error('SIGNING_ADMISSION_INVALID');
  return Object.freeze({ version: 2, generation, history: entries, status: 'terminal', terminal });
}

export class SigningAdmission {
  private readonly environment: SigningAdmissionEnvironment;
  private readonly policy: SigningAdmissionPolicyV2 | null;
  constructor(environment?: SigningAdmissionEnvironment, policy?: SigningAdmissionPolicyV2) {
    let browser: SigningAdmissionEnvironment = { locks: null, storage: null };
    if (environment === undefined && typeof window !== 'undefined') {
      try { browser = { locks: window.navigator.locks ?? null, storage: window.localStorage }; }
      catch { /* An unavailable browser mechanism must remain closed. */ }
    }
    const selected = environment ?? browser;
    this.environment = Object.freeze({ locks: selected.locks === null ? null : Object.freeze({ request: selected.locks.request.bind(selected.locks) }),
      storage: selected.storage === null ? null : Object.freeze({ getItem: selected.storage.getItem.bind(selected.storage),
         setItem: selected.storage.setItem.bind(selected.storage) }) });
    if (policy !== undefined && environment === undefined) throw new Error('SIGNING_ADMISSION_SYNTHETIC_ONLY');
    this.policy = policy === undefined ? null : Object.freeze({ scope: scope(policy.scope), qualifySuccess: policy.qualifySuccess.bind(policy) });
  }
  async run<T>(namespace: string, callback: (assertOwned: () => void) => Promise<T>): Promise<T> {
    if (!/^[1-9][0-9]*:0x[0-9a-f]{40}$/.test(namespace)) throw new Error('SIGNING_ADMISSION_NAMESPACE');
    const { locks, storage } = this.environment;
    if (locks === null || storage === null) throw new Error('SIGNING_ADMISSION_UNAVAILABLE');
    const key = `tacit-signing-v1:${namespace}`;
    return await locks.request(key, { mode: 'exclusive', ifAvailable: true }, async (lock): Promise<T> => {
      if (lock === null) throw new Error('SIGNING_ADMISSION_BUSY');
      if (lock.name !== key || lock.mode !== 'exclusive') throw new Error('SIGNING_ADMISSION_UNAVAILABLE');
      if (storage.getItem(`tacit-signing-v2:${namespace}`) !== null || storage.getItem(`tacit-signing-v2:${namespace}:generation`) !== null) {
        throw new Error('SIGNING_ADMISSION_UNRESOLVED');
      }
      if (storage.getItem(key) !== null) throw new Error('SIGNING_ADMISSION_UNRESOLVED');
      const marker = JSON.stringify({ version: 1, status: 'unresolved', owner: crypto.randomUUID() });
      // Never clear an intent that may have signed or sent, even after a clean callback exit.
      storage.setItem(key, marker);
      let active = true;
      const assertOwned = (): void => {
        if (!active || storage.getItem(key) !== marker) throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      };
      try { assertOwned(); const result = await callback(assertOwned); assertOwned(); return result; }
      finally { active = false; }
    });
  }

  async runOperation<T>(namespace: string, requested: SigningAdmissionOperation,
    callback: (context: SigningAdmissionOperationContext) => Promise<T>): Promise<T> {
    const op = operation(requested); this.assertScope(namespace, op.scope);
    const { locks, storage } = this.environment;
    if (locks === null || storage === null) throw new Error('SIGNING_ADMISSION_UNAVAILABLE');
    const key = `tacit-signing-v2:${namespace}`; const lockKey = `tacit-signing-v1:${namespace}`;
    return await locks.request(lockKey, { mode: 'exclusive', ifAvailable: true }, async (lock): Promise<T> => {
      this.assertLock(lock, lockKey);
      if (storage.getItem(lockKey) !== null) throw new Error('SIGNING_ADMISSION_UNRESOLVED');
      const raw = storage.getItem(key); const previous = raw === null ? null : state(raw);
      if (previous?.status === 'unresolved') throw new Error('SIGNING_ADMISSION_UNRESOLVED');
      if (previous !== null) this.assertTombstones(namespace, previous.history);
      if (storage.getItem(`${key}:terminal:${op.operation}`) !== null || previous?.history.some((entry) => entry.binding.operation === op.operation)) {
        throw new Error('SIGNING_ADMISSION_TERMINAL');
      }
      const generation = previous?.generation ?? '0';
      if (previous === null) {
        if (storage.getItem(`${key}:generation`) !== null) throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
        storage.setItem(`${key}:generation`, generation);
      }
      if (storage.getItem(`${key}:generation`) !== generation) throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      let current: AdmissionState = { version: 2, generation, history: previous?.history ?? [], status: 'unresolved',
        operation: op, owner: crypto.randomUUID(), hash: null };
      let marker = JSON.stringify(current); storage.setItem(key, marker); let active = true;
      const assertOwned = (): void => {
        if (!active || storage.getItem(lockKey) !== null || storage.getItem(key) !== marker ||
            storage.getItem(`${key}:generation`) !== generation) throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
        this.assertTombstones(namespace, current.history);
      };
      const bindSignedHash = (hash: string): void => {
        assertOwned(); const signedHash = digest(hash);
        if (current.status !== 'unresolved' || current.hash !== null) throw new Error('SIGNING_ADMISSION_HASH_ALREADY_BOUND');
        current = { ...current, hash: signedHash }; marker = JSON.stringify(current); storage.setItem(key, marker); assertOwned();
      };
      try { assertOwned(); const result = await callback(Object.freeze({ generation, assertOwned, bindSignedHash,
        history: Object.freeze(current.history.map((entry) => entry.binding)) })); assertOwned(); return result; }
      finally { active = false; }
    });
  }

  async releaseOperation(namespace: string, requested: SigningAdmissionReleaseBinding,
    supplied: SigningAdmissionSuccessEvidence): Promise<void> {
    const b = binding(requested); const e = evidence(supplied); this.assertScope(namespace, b.scope);
    if (!same(b, binding({ operation: e.operation, nonce: e.nonce, scope: e.scope, generation: e.generation, hash: e.hash }))) {
      throw new Error('SIGNING_ADMISSION_EVIDENCE_MISMATCH');
    }
    const policy = this.policy; const { locks, storage } = this.environment;
    if (policy === null || locks === null || storage === null) throw new Error('SIGNING_ADMISSION_UNAVAILABLE');
    const key = `tacit-signing-v2:${namespace}`; const lockKey = `tacit-signing-v1:${namespace}`;
    const before = storage.getItem(key);
    if (before === null) throw new Error('SIGNING_ADMISSION_UNRESOLVED');
    const retained = state(before);
    if (retained.status !== 'unresolved' || retained.generation !== b.generation || retained.hash !== b.hash ||
        !same(retained.operation, operation({ operation: b.operation, nonce: b.nonce, scope: b.scope }))) {
      throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
    }
    const qualify = async (): Promise<void> => {
      const qualified = await policy.qualifySuccess(b, e);
      if (qualified === null || !same(evidence(qualified), e)) throw new Error('SIGNING_ADMISSION_NOT_QUALIFIED');
    };
    await qualify();
    await locks.request(lockKey, { mode: 'exclusive', ifAvailable: true }, async (lock): Promise<void> => {
      this.assertLock(lock, lockKey);
      const assertRetained = (): void => {
        if (storage.getItem(lockKey) !== null || storage.getItem(key) !== before || storage.getItem(`${key}:generation`) !== b.generation ||
            storage.getItem(`${key}:terminal:${b.operation}`) !== null) {
          throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
        }
        this.assertTombstones(namespace, retained.history);
      };
      assertRetained(); await qualify(); assertRetained();
      const terminal: AdmissionHistory = { binding: b, evidence: e }; const tombstone = JSON.stringify(terminal);
      storage.setItem(`${key}:terminal:${b.operation}`, tombstone);
      if (storage.getItem(`${key}:terminal:${b.operation}`) !== tombstone || storage.getItem(key) !== before || storage.getItem(lockKey) !== null ||
          storage.getItem(`${key}:generation`) !== b.generation) {
        throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      }
      const next: AdmissionState = { version: 2, generation: (BigInt(b.generation) + 1n).toString(), status: 'terminal',
        history: [...retained.history, terminal], terminal };
      storage.setItem(`${key}:generation`, next.generation);
      if (storage.getItem(`${key}:generation`) !== next.generation || storage.getItem(key) !== before || storage.getItem(lockKey) !== null) {
        throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      }
      const marker = JSON.stringify(next); storage.setItem(key, marker);
      if (storage.getItem(key) !== marker || storage.getItem(lockKey) !== null || storage.getItem(`${key}:generation`) !== next.generation) {
        throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      }
      this.assertTombstones(namespace, next.history);
    });
  }

  async readOperation(namespace: string): Promise<SigningAdmissionReleaseBinding | null> {
    const result = await this.readOperationResult(namespace);
    return result.status !== 'unresolved' || result.hash === null ? null : binding({ ...result.operation, generation: result.generation, hash: result.hash });
  }

  async readOperationResult(namespace: string): Promise<SigningAdmissionOperationResult> {
    const policy = this.policy;
    if (policy === null) throw new Error('SIGNING_ADMISSION_V2_REQUIRED');
    this.assertScope(namespace, policy.scope);
    const { locks, storage } = this.environment;
    if (locks === null || storage === null) throw new Error('SIGNING_ADMISSION_UNAVAILABLE');
    const key = `tacit-signing-v2:${namespace}`; const lockKey = `tacit-signing-v1:${namespace}`;
    return await locks.request(lockKey, { mode: 'exclusive', ifAvailable: true }, async (lock): Promise<SigningAdmissionOperationResult> => {
      this.assertLock(lock, lockKey);
      if (storage.getItem(lockKey) !== null) throw new Error('SIGNING_ADMISSION_UNRESOLVED');
      const raw = storage.getItem(key);
      if (raw === null) {
        if (storage.getItem(`${key}:generation`) !== null) throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
        return Object.freeze({ status: 'empty', generation: '0' });
      }
      const retained = state(raw); this.assertTombstones(namespace, retained.history);
      if (storage.getItem(`${key}:generation`) !== retained.generation) throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      if (retained.status === 'unresolved') this.assertScope(namespace, retained.operation.scope);
      if (storage.getItem(key) !== raw) throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      return retained.status === 'terminal' ? Object.freeze({ status: 'terminal', generation: retained.generation, evidence: retained.terminal.evidence }) :
        Object.freeze({ status: 'unresolved', generation: retained.generation, operation: retained.operation, hash: retained.hash });
    });
  }

  async readTerminalOperation(namespace: string, requested: SigningAdmissionReleaseBinding): Promise<SigningAdmissionSuccessEvidence | null> {
    const expected = binding(requested); this.assertScope(namespace, expected.scope);
    const { locks, storage } = this.environment;
    if (locks === null || storage === null) throw new Error('SIGNING_ADMISSION_UNAVAILABLE');
    const key = `tacit-signing-v2:${namespace}`; const lockKey = `tacit-signing-v1:${namespace}`;
    return await locks.request(lockKey, { mode: 'exclusive', ifAvailable: true }, async (lock): Promise<SigningAdmissionSuccessEvidence | null> => {
      this.assertLock(lock, lockKey);
      if (storage.getItem(lockKey) !== null) throw new Error('SIGNING_ADMISSION_UNRESOLVED');
      const raw = storage.getItem(key);
      if (raw === null) {
        if (storage.getItem(`${key}:generation`) !== null || storage.getItem(`${key}:terminal:${expected.operation}`) !== null)
          throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
        return null;
      }
      const retained = state(raw); this.assertTombstones(namespace, retained.history);
      if (storage.getItem(`${key}:generation`) !== retained.generation) throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      const terminal = retained.history.find((entry) => entry.binding.operation === expected.operation);
      if (terminal === undefined) {
        if (storage.getItem(`${key}:terminal:${expected.operation}`) !== null) throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
        return null;
      }
      if (!same(terminal.binding, expected)) throw new Error('SIGNING_ADMISSION_EVIDENCE_MISMATCH');
      if (storage.getItem(key) !== raw || storage.getItem(`${key}:generation`) !== retained.generation)
        throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      return terminal.evidence;
    });
  }

  private assertScope(namespace: string, expected: SigningAdmissionScope): void {
    if (!/^97:0x[0-9a-f]{40}$/.test(namespace)) throw new Error('SIGNING_ADMISSION_NAMESPACE');
    if (this.policy === null) throw new Error('SIGNING_ADMISSION_V2_REQUIRED');
    if (!same(this.policy.scope, expected)) throw new Error('SIGNING_ADMISSION_SCOPE');
  }
  private assertLock(lock: { readonly name: string; readonly mode: string } | null, key: string): void {
    if (lock === null) throw new Error('SIGNING_ADMISSION_BUSY');
    if (lock.name !== key || lock.mode !== 'exclusive') throw new Error('SIGNING_ADMISSION_UNAVAILABLE');
  }
  private assertTombstones(namespace: string, entries: readonly AdmissionHistory[]): void {
    const storage = this.environment.storage;
    if (storage === null) throw new Error('SIGNING_ADMISSION_UNAVAILABLE');
    for (const entry of entries) {
      this.assertScope(namespace, entry.binding.scope);
      if (storage.getItem(`tacit-signing-v2:${namespace}:terminal:${entry.binding.operation}`) !== JSON.stringify(entry)) {
        throw new Error('SIGNING_ADMISSION_OWNERSHIP_LOST');
      }
    }
  }
}
