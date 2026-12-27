import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlledSigner } from '../src/tacit/signer.ts';
import type { SignableTransaction, SignerCaps, SignerDependencies } from '../src/tacit/signer.ts';
import { PublicReleaseLedger } from '../src/tacit/release-ledger.ts';

const sender = `0x${'a'.repeat(40)}`; const recipient = `0x${'b'.repeat(40)}`; const hash = `0x${'c'.repeat(64)}`;
const caps: SignerCaps = { chainId: '1337', sender, allowedRecipients: [recipient], allowDeployment: true,
  maxGas: 100n, maxGasPrice: 10n, maxValue: 1000n, maxFee: 1000n, totalFee: 10000n, totalValue: 5000n, maxTransactions: 10 };
const tx: SignableTransaction = { chainId: '1337', sender, to: recipient, nonce: '0', value: '100', gasLimit: '10', pricing: { type: 'legacy', gasPrice: '2' }, data: '0x1234' };
function setup(overrides: Partial<SignerDependencies> = {}): { signer: ControlledSigner; ledger: PublicReleaseLedger; events: string[] } {
  const records = new Map<string, string>(); const anchors = new Map<string, string>(); const events: string[] = [];
  const ledger = new PublicReleaseLedger({ getItem: (key) => records.get(key) ?? null, setItem: (key, value) => { events.push('record'); records.set(key, value); } },
    { chainId: '1337', pool: recipient, release: 'test' }, caps,
    { assertExclusive: (): void => {}, readAnchor: (key) => anchors.get(key) ?? null, writeAnchor: (key, value) => { events.push('anchor'); anchors.set(key, value); } });
  const dependencies: SignerDependencies = { readBalance: async () => 10000n, sign: async () => { events.push('sign'); return '0x1234'; },
    inspectSigned: async () => { events.push('inspect'); return { transaction: tx, hash }; }, ...overrides };
  return { signer: new ControlledSigner(dependencies, caps, ledger), ledger, events };
}
test('controlled signer verifies signed fields and durably reserves public hash before returning bytes', async () => {
  const { signer, ledger, events } = setup();
  assert.deepEqual(await signer.prepare('fund', 'funding', tx), { raw: '0x1234', hash, reservationWei: 20n });
  assert.deepEqual(events, ['sign', 'inspect', 'record', 'anchor']);
  assert.equal(ledger.snapshot()[0]?.state.status, 'unknown');
  assert.ok(!JSON.stringify(ledger.snapshot()).includes('1234'));
  await assert.rejects(signer.prepare('other', 'positive', { ...tx, nonce: '1' }), /UNRECONCILED/);
});
test('scope, individual caps and malformed data reject before signing', async () => {
  for (const candidate of [{ ...tx, chainId: '97' }, { ...tx, sender: recipient }, { ...tx, to: sender }, { ...tx, gasLimit: '101' },
    { ...tx, value: '1001' }, { ...tx, data: '0x1' }, { ...tx, pricing: { type: 'legacy', gasPrice: '11' } }] satisfies readonly SignableTransaction[]) {
    const { signer, events } = setup();
    await assert.rejects(signer.prepare('send', 'positive', candidate)); assert.deepEqual(events, []);
  }
});
test('signed sender/chain/value/nonce/target/pricing/calldata substitutions cannot reserve', async () => {
  for (const candidate of [{ ...tx, sender: recipient }, { ...tx, chainId: '97' }, { ...tx, value: '101' }, { ...tx, nonce: '1' },
    { ...tx, to: sender }, { ...tx, pricing: { type: 'legacy', gasPrice: '3' } }, { ...tx, data: '0xabcd' }] satisfies readonly SignableTransaction[]) {
    const { signer, ledger } = setup({ inspectSigned: async () => ({ transaction: candidate, hash }) });
    await assert.rejects(signer.prepare('send', 'positive', tx), /MISMATCH/); assert.equal(ledger.snapshot().length, 0);
  }
});
test('signing/inspection failures, malformed raw and hash cannot create a sendable reservation', async () => {
  for (const override of [{ sign: async (): Promise<string> => { throw new Error('SIGN_FAIL'); } },
    { sign: async (): Promise<string> => '0x1' }, { inspectSigned: async () => ({ transaction: tx, hash: '0x12' }) },
    { inspectSigned: async (): Promise<never> => { throw new Error('INSPECT_FAIL'); } }]) {
    const { signer, ledger } = setup(override); await assert.rejects(signer.prepare('send', 'positive', tx)); assert.equal(ledger.snapshot().length, 0);
  }
});
test('concurrent preparations cannot race aggregate release reservations', async () => {
  const { signer, events } = setup(); const first = signer.prepare('send', 'positive', tx);
  await assert.rejects(signer.prepare('next', 'positive', { ...tx, nonce: '1' }), /BUSY/);
  await first; assert.equal(events.filter((event) => event === 'sign').length, 1);
});
test('deployment is explicitly allowed only for deployment kind and null recipient', async () => {
  const deployment = { ...tx, to: null, value: '0' };
  const { signer } = setup({ inspectSigned: async () => ({ transaction: deployment, hash }) });
  assert.equal((await signer.prepare('deploy', 'deployment', deployment)).reservationWei, 20n);
  await assert.rejects(setup().signer.prepare('deploy', 'deployment', tx), /SCOPE/);
  await assert.rejects(setup().signer.prepare('fund', 'funding', deployment), /SCOPE/);
});

test('insufficient balance and balance RPC failure prevent signing and do not fabricate funding', async () => {
  for (const readBalance of [async (): Promise<bigint> => 119n, async (): Promise<bigint> => { throw new Error('BALANCE_UNAVAILABLE'); }]) {
    const { signer, ledger, events } = setup({ readBalance });
    await assert.rejects(signer.prepare('fund', 'funding', tx));
    assert.equal(ledger.snapshot().length, 0); assert.deepEqual(events, []);
  }
});

test('caller calldata mutation during balance read cannot replace signed intent', async () => {
  const mutable = { ...tx };
  let signedData = '';
  const { signer } = setup({ readBalance: async () => { mutable.data = '0xabcd'; return 10000n; },
    sign: async (requested) => { signedData = requested.data; return '0x1234'; } });
  await signer.prepare('send', 'positive', mutable);
  assert.equal(signedData, '0x1234');
});

test('integrated controlled send binds reservation, one send and actual receipt without raw in ledger', async () => {
  const { signer, ledger } = setup();
  let sends = 0;
  const deps = { hashSigned: (): string => hash, sendRaw: async (): Promise<string> => { sends++; return hash; },
    readReceipt: async (): Promise<unknown> => ({ transactionHash: hash, status: '0x1', blockHash: `0x${'d'.repeat(64)}`, blockNumber: '0x1', gasUsed: '0x3', effectiveGasPrice: '0x2', from: sender, to: recipient, logs: [] }),
    readBlockHash: async (): Promise<string> => `0x${'d'.repeat(64)}` };
  const state = await signer.send('send', 'positive', tx, deps);
  assert.equal(state.status, 'confirmed');
  assert.equal(ledger.totals().spentFeeWei, 6n);
  await assert.rejects(signer.send('send', 'positive', tx, deps));
  assert.equal(sends, 1);
});

test('controlled broadcast returns unknown without reading a receipt, then reconciles separately', async (): Promise<void> => {
  const { signer, ledger } = setup();
  let sends = 0;
  let reads = 0;
  const deps = { hashSigned: (): string => hash, sendRaw: async (): Promise<string> => { sends++; return hash; },
    readReceipt: async (): Promise<unknown> => { reads++; return null; }, readBlockHash: async (): Promise<unknown> => null };
  assert.equal(signer.snapshot('send').status, 'idle');
  assert.equal((await signer.broadcast('send', 'positive', tx, deps)).status, 'unknown');
  assert.equal(signer.snapshot('send').status, 'unknown');
  assert.equal(ledger.snapshot()[0]?.state.status, 'unknown');
  assert.equal(reads, 0);
  await assert.rejects(signer.broadcast('send', 'positive', tx, deps));
  assert.equal(sends, 1);
  assert.equal((await signer.reconcile('send', deps)).status, 'unknown');
  assert.equal(reads, 1);
});

test('integrated send loss keeps public reservation and prevents retry', async () => {
  const { signer, ledger } = setup();
  let sends = 0;
  const deps = { hashSigned: (): string => hash, sendRaw: async (): Promise<never> => { sends++; throw Error('LOST_RESPONSE'); },
    readReceipt: async (): Promise<unknown> => null, readBlockHash: async (): Promise<unknown> => null };
  await assert.rejects(signer.send('send', 'positive', tx, deps), /LOST_RESPONSE/);
  assert.equal(ledger.snapshot()[0]?.state.status, 'unknown');
  await assert.rejects(signer.send('send', 'positive', tx, deps));
  assert.equal(sends, 1);
});

test('inspected hash is captured once for validation, reservation and returned bytes', async () => {
  let reads = 0;
  const { signer, ledger } = setup({ inspectSigned: async () => ({ transaction: tx,
    get hash(): string { return reads++ === 0 ? hash : `0x${'d'.repeat(64)}`; } }) });
  const prepared = await signer.prepare('send', 'positive', tx);
  assert.equal(prepared.hash, hash);
  assert.equal(ledger.snapshot()[0]?.state.hash, hash);
  assert.equal(reads, 1);
});

test('caller dependency mutation during balance read cannot replace the signer', async () => {
  let replacements = 0;
  const overrides = { readBalance: async (): Promise<bigint> => {
    dependencies.sign = async (): Promise<string> => { replacements++; return '0x1234'; };
    return 10000n;
  } };
  const { ledger } = setup();
  const dependencies = { readBalance: overrides.readBalance, sign: async (): Promise<string> => '0x1234',
    inspectSigned: async () => ({ transaction: tx, hash }) };
  const signer = new ControlledSigner(dependencies, caps, ledger);
  await signer.prepare('send', 'positive', tx);
  assert.equal(replacements, 0);
});

test('caller broadcast dependency mutation during preparation cannot replace the send', async () => {
  let sends = 0; let replacements = 0;
  const dependencies = { hashSigned: (): string => hash, sendRaw: async (): Promise<string> => { sends++; return hash; },
    readReceipt: async (): Promise<unknown> => null, readBlockHash: async (): Promise<unknown> => null };
  const { signer } = setup({ readBalance: async () => {
    dependencies.sendRaw = async (): Promise<string> => { replacements++; return hash; };
    return 10000n;
  } });
  await signer.send('send', 'positive', tx, dependencies);
  assert.equal(sends, 1);
  assert.equal(replacements, 0);
});
test('user intent is acknowledged before signing and exact hash before sole send', async (): Promise<void> => {
  const f = setup();
  const order: string[] = [];
  const signer = new ControlledSigner({ readBalance: async (): Promise<bigint> => 10000n,
    sign: async (): Promise<string> => { order.push('sign'); return '0x1234'; },
    inspectSigned: async () => ({ transaction: tx, hash }) }, caps, f.ledger, {
    persistIntent: async (operation, kind, transaction, reservation): Promise<void> => {
      assert.equal(operation, 'send'); assert.equal(kind, 'positive'); assert.deepEqual(transaction, tx);
      assert.equal(reservation, 20n); order.push('intent');
    },
    persistSignedHash: async (_operation, actualHash): Promise<void> => { assert.equal(actualHash, hash); order.push('hash'); },
  });
  await signer.broadcast('send', 'positive', tx, { hashSigned: (): string => hash,
    sendRaw: async (): Promise<string> => { order.push('send'); return hash; },
    readReceipt: async (): Promise<unknown> => null, readBlockHash: async (): Promise<unknown> => null });
  assert.deepEqual(order, ['intent', 'sign', 'hash', 'send']);
});
test('user intent or hash write failure blocks signing retry and network send', async (): Promise<void> => {
  for (const failure of ['intent', 'hash']) {
    const f = setup();
    let signs = 0;
    let sends = 0;
    const signer = new ControlledSigner({ readBalance: async (): Promise<bigint> => 10000n,
      sign: async (): Promise<string> => { signs++; return '0x1234'; },
      inspectSigned: async () => ({ transaction: tx, hash }) }, caps, f.ledger, {
      persistIntent: async (): Promise<void> => { if (failure === 'intent') throw new Error('USER_WRITE_FAILED'); },
      persistSignedHash: async (): Promise<void> => { throw new Error('USER_WRITE_FAILED'); },
    });
    const deps = { hashSigned: (): string => hash, sendRaw: async (): Promise<string> => { sends++; return hash; },
      readReceipt: async (): Promise<unknown> => null, readBlockHash: async (): Promise<unknown> => null };
    await assert.rejects(signer.broadcast('send', 'positive', tx, deps), /USER_WRITE_FAILED/);
    await assert.rejects(signer.broadcast('other', 'positive', tx, deps), /USER_OPERATION_UNRESOLVED/);
    assert.equal(signs, failure === 'intent' ? 0 : 1);
    assert.equal(sends, 0);
    assert.equal(f.ledger.snapshot().length, failure === 'intent' ? 0 : 1);
  }
});
test('user continuity preserves receiver and captured methods', async (): Promise<void> => {
  const f = setup();
  const events: string[] = [];
  const continuity = { events,
    async persistIntent(): Promise<void> { this.events.push('intent'); },
    async persistSignedHash(): Promise<void> { this.events.push('hash'); },
  };
  const signer = new ControlledSigner({ readBalance: async (): Promise<bigint> => 10000n,
    sign: async (): Promise<string> => '0x1234', inspectSigned: async () => ({ transaction: tx, hash }) }, caps, f.ledger, continuity);
  continuity.persistIntent = async (): Promise<void> => { throw new Error('REPLACED'); };
  await signer.prepare('send', 'positive', tx);
  assert.deepEqual(continuity.events, ['intent', 'hash']);
});

test('inspection failure quarantines shared-ledger signers before another signature', async (): Promise<void> => {
  const f = setup();
  let signs = 0;
  const dependencies: SignerDependencies = { readBalance: async (): Promise<bigint> => 10000n,
    sign: async (): Promise<string> => { signs++; return '0x1234'; },
    inspectSigned: async (): Promise<never> => { throw new Error('INSPECT_LOST'); } };
  const first = new ControlledSigner(dependencies, caps, f.ledger);
  const second = new ControlledSigner(dependencies, caps, f.ledger);
  await assert.rejects(first.prepare('first', 'positive', tx), /INSPECT_LOST/);
  await assert.rejects(second.prepare('second', 'positive', tx), /UNRESOLVED/);
  await assert.rejects(first.prepare('third', 'positive', tx), /UNRESOLVED/);
  assert.equal(signs, 1);
});

test('two signer instances sharing one ledger admit only one signature across awaits', async (): Promise<void> => {
  const f = setup();
  const gate = Promise.withResolvers<string>();
  let signs = 0;
  const dependencies: SignerDependencies = { readBalance: async (): Promise<bigint> => 10000n,
    sign: async (): Promise<string> => { signs++; return await gate.promise; },
    inspectSigned: async () => ({ transaction: tx, hash }) };
  const first = new ControlledSigner(dependencies, caps, f.ledger);
  const second = new ControlledSigner(dependencies, caps, f.ledger);
  const pending = first.prepare('first', 'positive', tx);
  await assert.rejects(second.prepare('second', 'positive', tx), /UNRESOLVED/);
  gate.resolve('0x1234');
  await pending;
  assert.equal(signs, 1);
});
