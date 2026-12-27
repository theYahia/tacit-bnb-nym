import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlledSigner } from '../src/tacit/signer.ts';
import type { SignableTransaction, SignerCaps, UserOperationContinuity } from '../src/tacit/signer.ts';
import { PublicReleaseLedger } from '../src/tacit/release-ledger.ts';
import { SigningAdmission } from '../src/tacit/signing-admission.ts';
import type { SigningAdmissionEnvironment, SigningLocks } from '../src/tacit/signing-admission.ts';
import type { SigningAdmissionScope, SigningAdmissionReleaseBinding, SigningAdmissionSuccessEvidence,
  SigningAdmissionPolicyV2 } from '../src/tacit/signing-admission.ts';

const sender = `0x${'a'.repeat(40)}`;
const recipient = `0x${'b'.repeat(40)}`;
const hash = `0x${'c'.repeat(64)}`;
const namespace = `97:${sender}`;
const caps: SignerCaps = { chainId: '97', sender, allowedRecipients: [recipient], allowDeployment: false,
  maxGas: 100n, maxGasPrice: 10n, maxValue: 1000n, maxFee: 1000n, totalFee: 10000n, totalValue: 5000n, maxTransactions: 10 };
const tx: SignableTransaction = { chainId: '97', sender, to: recipient, nonce: '0', value: '100', gasLimit: '10',
  pricing: { type: 'legacy', gasPrice: '2' }, data: '0x1234' };

function environment(): { readonly env: SigningAdmissionEnvironment; readonly records: Map<string, string>; readonly held: Set<string> } {
  const records = new Map<string, string>();
  const held = new Set<string>();
  const locks: SigningLocks = {
    async request(name, options, callback) {
      assert.deepEqual(options, { mode: 'exclusive', ifAvailable: true });
      if (held.has(name)) return await callback(null);
      held.add(name);
      try { return await callback({ name, mode: 'exclusive' }); }
      finally { held.delete(name); }
    },
  };
  return { env: { locks, storage: { getItem: (key): string | null => records.get(key) ?? null,
    setItem: (key, value): void => { records.set(key, value); } } }, records, held };
}

function fixture(admission: SigningAdmission, hook: (phase: string) => Promise<void> = async (): Promise<void> => {}): {
  readonly signer: ControlledSigner; readonly events: string[]; readonly continuity: UserOperationContinuity;
  readonly broadcast: { readonly hashSigned: () => string; readonly sendRaw: () => Promise<string>;
    readonly readReceipt: () => Promise<null>; readonly readBlockHash: () => Promise<null> };
} {
  const records = new Map<string, string>(); const anchors = new Map<string, string>(); const events: string[] = [];
  const ledger = new PublicReleaseLedger({ getItem: (key) => records.get(key) ?? null, setItem: (key, value): void => { records.set(key, value); } },
    { chainId: '97', pool: recipient, release: 'synthetic' }, caps,
    { assertExclusive: (): void => {}, readAnchor: (key) => anchors.get(key) ?? null, writeAnchor: (key, value): void => { anchors.set(key, value); } });
  const continuity: UserOperationContinuity = {
    persistIntent: async (): Promise<void> => { events.push('intent'); await hook('intent'); },
    persistSignedHash: async (): Promise<void> => { events.push('hash'); await hook('hash'); },
  };
  const signer = new ControlledSigner({ readBalance: async (): Promise<bigint> => { await hook('balance'); return 10000n; },
    sign: async (): Promise<string> => { events.push('sign'); await hook('sign'); return '0x1234'; },
    inspectSigned: async () => { events.push('inspect'); await hook('inspect'); return { transaction: tx, hash }; } }, caps, ledger);
  signer.bindOperationContinuity('pay', continuity, admission);
  return { signer, events, continuity, broadcast: { hashSigned: (): string => hash,
    sendRaw: async (): Promise<string> => { events.push('send'); await hook('send'); return hash; },
    readReceipt: async (): Promise<null> => null, readBlockHash: async (): Promise<null> => null } };
}

test('separate signers and ledgers contend on chain+sender before any competitor signature', async (): Promise<void> => {
  const shared = environment(); const gate = Promise.withResolvers<void>(); const entered = Promise.withResolvers<void>();
  const first = fixture(new SigningAdmission(shared.env), async (phase): Promise<void> => {
    if (phase === 'sign') { entered.resolve(); await gate.promise; }
  });
  const second = fixture(new SigningAdmission(shared.env));
  const pending = first.signer.broadcast('pay', 'positive', tx, first.broadcast);
  await entered.promise;
  await assert.rejects(second.signer.send('pay', 'positive', tx, second.broadcast), /SIGNING_ADMISSION_BUSY/);
  assert.deepEqual(second.events, []);
  gate.resolve(); await pending;
  assert.deepEqual(first.events, ['intent', 'sign', 'inspect', 'hash', 'send']);
});

test('unavailable locks or persistent storage fail closed without signing', async (): Promise<void> => {
  const shared = environment();
  for (const env of [{ locks: null, storage: shared.env.storage }, { locks: shared.env.locks, storage: null },
    { locks: shared.env.locks, storage: { getItem: (): never => { throw new Error('STORAGE_DENIED'); }, setItem: (): void => {} } },
    { locks: shared.env.locks, storage: { getItem: (): null => null, setItem: (): void => {} } }]) {
    const f = fixture(new SigningAdmission(env));
    await assert.rejects(f.signer.broadcast('pay', 'positive', tx, f.broadcast));
    assert.deepEqual(f.events, []);
  }
});

test('released lock and new admission do not automatically take over unresolved marker', async (): Promise<void> => {
  const shared = environment();
  const first = fixture(new SigningAdmission(shared.env), async (phase): Promise<void> => {
    if (phase === 'intent') throw new Error('INTENT_WRITE_UNKNOWN');
  });
  await assert.rejects(first.signer.broadcast('pay', 'positive', tx, first.broadcast), /INTENT_WRITE_UNKNOWN/);
  assert.equal(shared.held.size, 0); assert.equal(shared.records.size, 1);
  const reloaded = fixture(new SigningAdmission(shared.env));
  await assert.rejects(reloaded.signer.broadcast('pay', 'positive', tx, reloaded.broadcast), /SIGNING_ADMISSION_UNRESOLVED/);
  assert.deepEqual(reloaded.events, []);
  assert.ok(!JSON.stringify([...shared.records]).includes('1234'));
});

test('admission spans every awaited signing and sole-send phase with durable marker already present', async (): Promise<void> => {
  for (const blockedPhase of ['intent', 'sign', 'inspect', 'hash', 'send']) {
    const shared = environment(); const gate = Promise.withResolvers<void>(); const entered = Promise.withResolvers<void>();
    const first = fixture(new SigningAdmission(shared.env), async (phase): Promise<void> => {
      assert.equal(shared.held.size, 1); assert.equal(shared.records.size, 1);
      if (phase === blockedPhase) { entered.resolve(); await gate.promise; }
    });
    const competitor = fixture(new SigningAdmission(shared.env));
    const pending = first.signer.broadcast('pay', 'positive', tx, first.broadcast);
    await entered.promise;
    await assert.rejects(competitor.signer.broadcast('pay', 'positive', tx, competitor.broadcast), /SIGNING_ADMISSION_BUSY/);
    assert.deepEqual(competitor.events, []); gate.resolve(); await pending;
    await assert.rejects(first.signer.broadcast('pay', 'positive', tx, first.broadcast));
    assert.equal(first.events.filter((event) => event === 'send').length, 1);
    assert.equal(shared.records.size, 1);
  }
});

test('late persistent ownership loss prevents signing or sole broadcast send', async (): Promise<void> => {
  for (const lostPhase of ['balance', 'intent', 'sign', 'inspect', 'hash']) {
    const shared = environment();
    const f = fixture(new SigningAdmission(shared.env), async (phase): Promise<void> => {
      if (phase === lostPhase) for (const key of shared.records.keys()) shared.records.set(key, 'foreign-unresolved');
    });
    await assert.rejects(f.signer.broadcast('pay', 'positive', tx, f.broadcast), /SIGNING_ADMISSION_OWNERSHIP_LOST/);
    assert.equal(f.events.includes('send'), false);
    if (lostPhase === 'balance' || lostPhase === 'intent') assert.equal(f.events.includes('sign'), false);
  }
});

test('ownership loss during accepted send remains unresolved without a second send', async (): Promise<void> => {
  const shared = environment(); const f = fixture(new SigningAdmission(shared.env), async (phase): Promise<void> => {
    if (phase === 'send') for (const key of shared.records.keys()) shared.records.set(key, 'foreign-unresolved');
  });
  await assert.rejects(f.signer.send('pay', 'positive', tx, f.broadcast), /SIGNING_ADMISSION_OWNERSHIP_LOST/);
  assert.equal(f.signer.snapshot('pay').status, 'unknown');
  await assert.rejects(f.signer.broadcast('pay', 'positive', tx, f.broadcast), /SIGNING_ADMISSION_UNRESOLVED/);
  assert.equal(f.events.filter((event) => event === 'send').length, 1);
});

test('bound public prepare cannot expose raw bytes; immutable binding captures exact continuity', async (): Promise<void> => {
  const shared = environment(); const f = fixture(new SigningAdmission(shared.env));
  await assert.rejects(f.signer.prepare('pay', 'positive', tx), /SIGNING_ADMISSION_PREPARE_FORBIDDEN/);
  assert.deepEqual(f.events, []); assert.equal(shared.records.size, 0);
  assert.throws(() => f.signer.bindOperationContinuity('pay', f.continuity, new SigningAdmission(shared.env)), /SIGNING_ADMISSION_BINDING/);
  await assert.rejects(f.signer.broadcast('other', 'positive', tx, f.broadcast), /SIGNING_ADMISSION_REQUIRED/);
  await f.signer.send('pay', 'positive', tx, f.broadcast);
  assert.deepEqual(f.events, ['intent', 'sign', 'inspect', 'hash', 'send']);
});

test('bound continuity and admission methods cannot be replaced after installation', async (): Promise<void> => {
  const shared = environment(); const admission = new SigningAdmission(shared.env);
  const f = fixture(admission);
  Object.defineProperty(f.continuity, 'persistIntent', { value: async (): Promise<never> => { throw new Error('REPLACED'); } });
  Object.defineProperty(f.continuity, 'persistSignedHash', { value: async (): Promise<never> => { throw new Error('REPLACED'); } });
  Object.defineProperty(admission, 'run', { value: async (): Promise<never> => { throw new Error('REPLACED'); } });
  await f.signer.broadcast('pay', 'positive', tx, f.broadcast);
  assert.deepEqual(f.events, ['intent', 'sign', 'inspect', 'hash', 'send']);
});

test('signing, inspection, hash backup and send failures quarantine separate replacement ledgers', async (): Promise<void> => {
  for (const failedPhase of ['sign', 'inspect', 'hash', 'send']) {
    const shared = environment(); const first = fixture(new SigningAdmission(shared.env), async (phase): Promise<void> => {
      if (phase === failedPhase) throw new Error('UNKNOWN_EFFECT');
    });
    await assert.rejects(first.signer.broadcast('pay', 'positive', tx, first.broadcast), /UNKNOWN_EFFECT/);
    const replacement = fixture(new SigningAdmission(shared.env));
    await assert.rejects(replacement.signer.send('pay', 'positive', tx, replacement.broadcast), /SIGNING_ADMISSION_UNRESOLVED/);
    assert.deepEqual(replacement.events, []);
    assert.equal(shared.held.size, 0);
    assert.equal(first.events.filter((event) => event === 'send').length, failedPhase === 'send' ? 1 : 0);
  }
});

test('default nonbrowser admission and malformed lock grants never authorize a signature', async (): Promise<void> => {
  const defaultFixture = fixture(new SigningAdmission());
  await assert.rejects(defaultFixture.signer.send('pay', 'positive', tx, defaultFixture.broadcast), /SIGNING_ADMISSION_UNAVAILABLE/);
  assert.deepEqual(defaultFixture.events, []);
  const shared = environment();
  for (const lock of [null, { name: 'foreign', mode: 'exclusive' }, { name: `tacit-signing-v1:${namespace}`, mode: 'shared' }]) {
    const locks: SigningLocks = { async request(_name, _options, callback) { return await callback(lock); } };
    const f = fixture(new SigningAdmission({ locks, storage: shared.env.storage }));
    await assert.rejects(f.signer.broadcast('pay', 'positive', tx, f.broadcast), /SIGNING_ADMISSION_(BUSY|UNAVAILABLE)/);
    assert.deepEqual(f.events, []);
  }
  assert.equal(shared.records.size, 0);
});

test('shipped unbound synthetic API cannot acquire a late production binding', async (): Promise<void> => {
  const records = new Map<string, string>(); const anchors = new Map<string, string>(); let signs = 0;
  const ledger = new PublicReleaseLedger({ getItem: (key) => records.get(key) ?? null, setItem: (key, value): void => { records.set(key, value); } },
    { chainId: '97', pool: recipient, release: 'synthetic' }, caps,
    { assertExclusive: (): void => {}, readAnchor: (key) => anchors.get(key) ?? null, writeAnchor: (key, value): void => { anchors.set(key, value); } });
  const signer = new ControlledSigner({ readBalance: async (): Promise<bigint> => 10000n,
    sign: async (): Promise<string> => { signs++; return '0x1234'; }, inspectSigned: async () => ({ transaction: tx, hash }) }, caps, ledger);
  await assert.rejects(signer.prepare('pay', 'positive', { ...tx, data: '0x1' }), /INVALID_TRANSACTION_DATA/);
  assert.throws(() => signer.bindOperationContinuity('pay', { persistIntent: async (): Promise<void> => {},
    persistSignedHash: async (): Promise<void> => {} }, new SigningAdmission(environment().env)), /SIGNING_ADMISSION_BINDING/);
  assert.equal(signs, 0);
});

test('browser production unbound entry paths require installed admission', async (): Promise<void> => {
  const records = new Map<string, string>(); const anchors = new Map<string, string>(); let signs = 0;
  const ledger = new PublicReleaseLedger({ getItem: (key) => records.get(key) ?? null, setItem: (key, value): void => { records.set(key, value); } },
    { chainId: '97', pool: recipient, release: 'synthetic' }, caps,
    { assertExclusive: (): void => {}, readAnchor: (key) => anchors.get(key) ?? null, writeAnchor: (key, value): void => { anchors.set(key, value); } });
  const signer = new ControlledSigner({ readBalance: async (): Promise<bigint> => 10000n,
    sign: async (): Promise<string> => { signs++; return '0x1234'; }, inspectSigned: async () => ({ transaction: tx, hash }) }, caps, ledger);
  const deps = { hashSigned: (): string => hash, sendRaw: async (): Promise<string> => hash,
    readReceipt: async (): Promise<null> => null, readBlockHash: async (): Promise<null> => null };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  try {
    await assert.rejects(signer.prepare('pay', 'positive', tx), /SIGNING_ADMISSION_REQUIRED/);
    await assert.rejects(signer.broadcast('pay', 'positive', tx, deps), /SIGNING_ADMISSION_REQUIRED/);
    await assert.rejects(signer.send('pay', 'positive', tx, deps), /SIGNING_ADMISSION_REQUIRED/);
    assert.equal(signs, 0);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'window');
    else Object.defineProperty(globalThis, 'window', previous);
  }
});

test('namespace is canonical chain+sender; escaped guard cannot authorize later work', async (): Promise<void> => {
  const shared = environment(); const admission = new SigningAdmission(shared.env); let calls = 0;
  for (const invalid of ['097:' + sender, namespace + ':policy', '97:' + sender.toUpperCase(), '0:' + sender]) {
    await assert.rejects(admission.run(invalid, async (): Promise<void> => { calls++; }), /SIGNING_ADMISSION_NAMESPACE/);
  }
  let escaped: (() => void) | undefined;
  await admission.run(namespace, async (assertOwned): Promise<void> => { escaped = assertOwned; assertOwned(); });
  assert.equal(calls, 0);
  assert.ok(escaped); assert.throws(escaped, /SIGNING_ADMISSION_OWNERSHIP_LOST/);
});

const v2Scope: SigningAdmissionScope = { chainId: '97', pool: recipient, runtimeHash: hash, artifactHash: hash,
  applicationReleaseHash: hash, executionPolicyHash: hash };
const v2Key = `tacit-signing-v2:${namespace}`;
const lockKey = `tacit-signing-v1:${namespace}`;
function success(b: SigningAdmissionReleaseBinding): SigningAdmissionSuccessEvidence {
  return { ...b, status: 'success', receiptBlockNumber: '4', receiptBlockHash: hash,
    finalizedBlockNumber: '5', finalizedBlockHash: `0x${'d'.repeat(64)}` };
}
function policy(qualifySuccess: SigningAdmissionPolicyV2['qualifySuccess'] = async (_b, e) => e): SigningAdmissionPolicyV2 {
  return { scope: v2Scope, qualifySuccess };
}
async function signed(admission: SigningAdmission, id = 'payment-1', nonce = '0'): Promise<SigningAdmissionReleaseBinding> {
  return await admission.runOperation(namespace, { operation: id, nonce, scope: v2Scope }, async (context) => {
    context.assertOwned(); context.bindSignedHash(hash);
    return { operation: id, nonce, scope: v2Scope, generation: context.generation, hash };
  });
}

test('v2 explicit qualified success opens only a new operation and retains all terminal identities', async (): Promise<void> => {
  const shared = environment(); let qualifications = 0;
  const p = policy(async (_b, e) => { qualifications++; return e; });
  const first = new SigningAdmission(shared.env, p); const b1 = await signed(first);
  assert.equal(b1.generation, '0');
  assert.deepEqual(await new SigningAdmission(shared.env, p).readOperation(namespace), b1);
  await assert.rejects(signed(first, 'payment-2', '1'), /UNRESOLVED/);
  await first.releaseOperation(namespace, b1, success(b1));
  assert.equal(qualifications, 2); assert.equal(await first.readOperation(namespace), null);
  const firstTombstone = shared.records.get(`${v2Key}:terminal:payment-1`);
  assert.ok(firstTombstone);
  const second = new SigningAdmission(shared.env, p); const b2 = await signed(second, 'payment-2', '1');
  assert.equal(b2.generation, '1');
  await second.releaseOperation(namespace, b2, success(b2));
  assert.equal(shared.records.get(`${v2Key}:terminal:payment-1`), firstTombstone);
  for (const old of ['payment-1', 'payment-2']) await assert.rejects(signed(first, old, '2'), /TERMINAL/);
  await assert.rejects(first.releaseOperation(namespace, b1, success(b1)), /OWNERSHIP_LOST/);
  const third = await signed(new SigningAdmission(shared.env, p), 'exit-3', '2');
  assert.equal(third.generation, '2'); assert.equal(shared.records.size, 4);
});

test('v2 policy is explicit synthetic-only and cannot weaken default v1 quarantine', async (): Promise<void> => {
  const shared = environment(); const old = new SigningAdmission(shared.env);
  await assert.rejects(signed(old), /V2_REQUIRED/);
  assert.throws(() => new SigningAdmission(undefined, policy()), /SYNTHETIC_ONLY/);
  const admitted = new SigningAdmission(shared.env, policy());
  await assert.rejects(admitted.runOperation(`56:${sender}`, { operation: 'pay', nonce: '0', scope: v2Scope }, async () => {}), /NAMESPACE/);
  await assert.rejects(admitted.runOperation(namespace, { operation: 'pay', nonce: '0',
    scope: { ...v2Scope, executionPolicyHash: `0x${'e'.repeat(64)}` } }, async () => {}), /SCOPE/);
  await old.run(namespace, async () => {});
  await assert.rejects(signed(admitted), /UNRESOLVED/);
  const other = environment(); const v2 = new SigningAdmission(other.env, policy());
  const b = await signed(v2); await v2.releaseOperation(namespace, b, success(b));
  await assert.rejects(new SigningAdmission(other.env).run(namespace, async () => {}), /UNRESOLVED/);
});

test('v2 rejects forged evidence identities and no caller success flag substitutes for independent qualification', async (): Promise<void> => {
  const shared = environment(); let calls = 0;
  const admission = new SigningAdmission(shared.env, policy(async () => { calls++; return null; }));
  const b = await signed(admission); const original = shared.records.get(v2Key);
  const e = success(b);
  for (const bad of [{ ...e, operation: 'foreign' }, { ...e, nonce: '1' }, { ...e, generation: '1' },
    { ...e, hash: `0x${'e'.repeat(64)}` }, { ...e, scope: { ...v2Scope, applicationReleaseHash: `0x${'e'.repeat(64)}` } },
    { ...e, finalizedBlockNumber: '3' }]) {
    await assert.rejects(admission.releaseOperation(namespace, b, bad), /EVIDENCE_MISMATCH|NOT_FINALIZED/);
  }
  assert.equal(calls, 0);
  await assert.rejects(admission.releaseOperation(namespace, b, e), /NOT_QUALIFIED/);
  assert.equal(calls, 1); assert.equal(shared.records.get(v2Key), original); assert.equal(shared.records.size, 2);
});

test('v2 unknown, revert and reorg never release and canonical anchor is qualified again under lock', async (): Promise<void> => {
  for (const status of ['unknown', 'reverted', 'reorg']) {
    const shared = environment(); const admission = new SigningAdmission(shared.env, policy()); const b = await signed(admission);
    const bad: unknown = { ...success(b), status };
    const release = admission.releaseOperation.bind(admission);
    // Exercise the runtime boundary without lying to the static evidence type.
    await assert.rejects(async () => { await Reflect.apply(release, undefined, [namespace, b, bad]); }, /NOT_SUCCESS/);
    assert.equal(shared.records.size, 2);
  }
  const shared = environment(); let calls = 0;
  const admission = new SigningAdmission(shared.env, policy(async (_b, e) => {
    calls++;
    assert.equal(shared.held.has(lockKey), calls === 2);
    return calls === 1 ? e : { ...e, finalizedBlockHash: `0x${'e'.repeat(64)}` };
  }));
  const b = await signed(admission);
  await assert.rejects(admission.releaseOperation(namespace, b, success(b)), /NOT_QUALIFIED/);
  assert.equal(calls, 2); assert.equal(shared.records.size, 2);
  await assert.rejects(signed(new SigningAdmission(shared.env, policy()), 'next'), /UNRESOLVED/);
});

test('v2 storage change during either qualifier invalidates release without terminal write', async (): Promise<void> => {
  for (const changedCall of [1, 2]) {
    const shared = environment(); let calls = 0;
    const admission = new SigningAdmission(shared.env, policy(async (_b, e) => {
      if (++calls === changedCall) shared.records.set(v2Key, 'foreign-marker');
      return e;
    }));
    const b = await signed(admission);
    await assert.rejects(admission.releaseOperation(namespace, b, success(b)), /OWNERSHIP_LOST/);
    assert.equal(shared.records.size, 2); assert.equal(shared.records.get(v2Key), 'foreign-marker');
  }
});

test('v2 terminal tombstone and generation marker must both read back before admission opens', async (): Promise<void> => {
  for (const failedWrite of ['tombstone', 'generation']) {
    const shared = environment(); let dropping = false;
    const storage = { getItem: (key: string): string | null => shared.records.get(key) ?? null,
      setItem: (key: string, value: string): void => {
        if (dropping && (failedWrite === 'tombstone' ? key.includes(':terminal:') : key === v2Key)) return;
        shared.records.set(key, value);
      } };
    const admission = new SigningAdmission({ locks: shared.env.locks, storage }, policy()); const b = await signed(admission);
    dropping = true;
    await assert.rejects(admission.releaseOperation(namespace, b, success(b)), /OWNERSHIP_LOST/);
    dropping = false;
    await assert.rejects(signed(new SigningAdmission(shared.env, policy()), 'next'), /UNRESOLVED/);
    assert.equal(shared.records.has(`${v2Key}:terminal:payment-1`), failedWrite === 'generation');
  }
});

test('v2 retained tombstone tampering and partial rollback never revive an old operation', async (): Promise<void> => {
  const shared = environment(); const admission = new SigningAdmission(shared.env, policy()); const b = await signed(admission);
  await admission.releaseOperation(namespace, b, success(b));
  const terminal = shared.records.get(v2Key); assert.ok(terminal);
  shared.records.delete(v2Key);
  await assert.rejects(signed(admission), /TERMINAL/);
  shared.records.set(v2Key, terminal); shared.records.set(`${v2Key}:terminal:payment-1`, 'foreign-terminal');
  await assert.rejects(signed(admission, 'next'), /OWNERSHIP_LOST/);
  await assert.rejects(admission.readOperation(namespace), /OWNERSHIP_LOST/);
});

test('v2 separate instances share the v1 Web Lock through signing and release qualification', async (): Promise<void> => {
  const shared = environment(); const gate = Promise.withResolvers<void>(); const entered = Promise.withResolvers<void>();
  const first = new SigningAdmission(shared.env, policy()); const second = new SigningAdmission(shared.env, policy());
  const pending = first.runOperation(namespace, { operation: 'pay', nonce: '0', scope: v2Scope }, async (context) => {
    context.bindSignedHash(hash); entered.resolve(); await gate.promise;
    return { operation: 'pay', nonce: '0', scope: v2Scope, generation: context.generation, hash };
  });
  await entered.promise;
  await assert.rejects(signed(second, 'other'), /BUSY/);
  await assert.rejects(new SigningAdmission(shared.env).run(namespace, async () => {}), /BUSY/);
  await assert.rejects(second.readOperation(namespace), /BUSY/);
  gate.resolve(); const b = await pending;
  const releaseGate = Promise.withResolvers<void>(); const qualifying = Promise.withResolvers<void>(); let calls = 0;
  const releasing = new SigningAdmission(shared.env, policy(async (_b, e) => {
    if (++calls === 2) { qualifying.resolve(); await releaseGate.promise; }
    return e;
  })).releaseOperation(namespace, b, success(b));
  await qualifying.promise;
  await assert.rejects(signed(second, 'other'), /BUSY/);
  releaseGate.resolve(); await releasing;
  assert.equal((await signed(second, 'other', '1')).generation, '1');
});

test('v2 signed marker readback and escaped ownership guards fail closed', async (): Promise<void> => {
  const shared = environment(); let escaped: (() => void) | undefined; let bind: ((hash: string) => void) | undefined;
  const admission = new SigningAdmission(shared.env, policy());
  await admission.runOperation(namespace, { operation: 'pay', nonce: '0', scope: v2Scope }, async (context) => {
    escaped = context.assertOwned; bind = context.bindSignedHash;
    context.bindSignedHash(hash); assert.throws(() => context.bindSignedHash(hash), /HASH_ALREADY_BOUND/);
  });
  assert.ok(escaped); assert.ok(bind);
  const escapedBind = bind;
  assert.throws(escaped, /OWNERSHIP_LOST/); assert.throws(() => escapedBind(hash), /OWNERSHIP_LOST/);
  const other = environment(); let writes = 0;
  const faulty = new SigningAdmission({ locks: other.env.locks, storage: { getItem: (key) => other.records.get(key) ?? null,
    setItem: (key, value): void => { if (++writes <= 2) other.records.set(key, value); } } }, policy());
  await assert.rejects(signed(faulty), /OWNERSHIP_LOST/);
  assert.equal(await new SigningAdmission(other.env, policy()).readOperation(namespace), null);
  await assert.rejects(signed(new SigningAdmission(other.env, policy()), 'next'), /UNRESOLVED/);
});

test('v2 missing or changed generation fence and lost active marker stay quarantined', async (): Promise<void> => {
  for (const change of ['lost-marker', 'lost-fence', 'changed-fence']) {
    const shared = environment(); const admission = new SigningAdmission(shared.env, policy());
    await signed(admission);
    if (change === 'lost-marker') shared.records.delete(v2Key);
    else if (change === 'lost-fence') shared.records.delete(`${v2Key}:generation`);
    else shared.records.set(`${v2Key}:generation`, '5');
    await assert.rejects(admission.readOperation(namespace), /OWNERSHIP_LOST/);
    await assert.rejects(signed(new SigningAdmission(shared.env, policy()), 'next'), /OWNERSHIP_LOST|UNRESOLVED/);
  }
});

test('exact terminal read distinguishes empty intent and terminal and preserves all historical bindings', async (): Promise<void> => {
  const shared = environment(); const admission = new SigningAdmission(shared.env, policy());
  assert.deepEqual(await admission.readOperationResult(namespace), { status: 'empty', generation: '0' });
  await admission.runOperation(namespace, { operation: 'intent', nonce: '0', scope: v2Scope }, async () => {});
  const intent = await admission.readOperationResult(namespace); assert.equal(intent.status, 'unresolved');
  if (intent.status !== 'unresolved') throw new Error('TEST_INTENT'); assert.equal(intent.hash, null);
  const other = environment(); const exact = new SigningAdmission(other.env, policy()); const first = await signed(exact);
  await exact.releaseOperation(namespace, first, success(first));
  const before = [...other.records];
  assert.deepEqual(await exact.readTerminalOperation(namespace, first), success(first)); assert.deepEqual([...other.records], before);
  const second = await signed(exact, 'payment-2', '1'); await exact.releaseOperation(namespace, second, success(second));
  assert.deepEqual(await exact.readTerminalOperation(namespace, first), success(first));
  const result = await exact.readOperationResult(namespace); assert.equal(result.status, 'terminal'); assert.equal(result.generation, '2');
  for (const wrong of [{ ...first, nonce: '1' }, { ...first, generation: '1' }, { ...first, hash: '0x' + 'e'.repeat(64) }])
    await assert.rejects(exact.readTerminalOperation(namespace, wrong), /EVIDENCE_MISMATCH/);
  await assert.rejects(signed(exact), /TERMINAL/);
  other.records.set(`${v2Key}:terminal:payment-1`, 'changed');
  await assert.rejects(exact.readTerminalOperation(namespace, first), /OWNERSHIP_LOST/);
});

test('terminal read never blesses incomplete generation or detached tombstone', async (): Promise<void> => {
  for (const missing of [v2Key, `${v2Key}:generation`, `${v2Key}:terminal:payment-1`]) {
    const shared = environment(); const admission = new SigningAdmission(shared.env, policy()); const b = await signed(admission);
    await admission.releaseOperation(namespace, b, success(b)); shared.records.delete(missing);
    await assert.rejects(admission.readTerminalOperation(namespace, b), /OWNERSHIP_LOST/);
  }
});
