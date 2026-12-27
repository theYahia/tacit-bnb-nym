import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProductionPrivateWallet, verifyPublicExitHistory } from '../src/tacit/private-payout.ts';
import type { PrivatePayoutBuild, PublicExitHistoryEvent } from '../src/tacit/private-payout.ts';
import type { ProductionHistory } from '../src/tacit/production-core.ts';
import type { PayoutRequest } from '../src/protected/payout-desk.ts';
import { makeEvmPoolZk, poolAsset, extDataHash } from '../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivateZkOptions } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, recipientOf, sealNote, paymentKey, verifyPayment } from '../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

const POOL = '0x1111111111111111111111111111111111111111';
const PUBLIC = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
const TIP = '0x' + 'aa'.repeat(32);
const ASSET = poolAsset({ chainId: 97n, pool: POOL, token: ZERO });
const zk = makeEvmPoolZk<PrivateZkOptions>({ poseidon(values): bigint {
  switch (values.length) {
    case 2: return poseidon2(values);
    case 3: return poseidon3(values);
    case 4: return poseidon4(values);
    case 5: return poseidon5(values);
    case 7: return poseidon7(values);
    default: throw new Error('POSEIDON_ARITY');
  }
} });
const aliceIdentity = new Uint8Array(32).fill(11);
const bobIdentity = new Uint8Array(32).fill(22);
const aliceKeys = evmPoolKeys(zk, aliceIdentity);
const bobKeys = evmPoolKeys(zk, bobIdentity);
const bob = new ProductionPrivateWallet(bobIdentity);

function request(recipient: string, value: bigint): PayoutRequest {
  return { recipient, amountWei: value, amount: (value / 10n ** 18n).toString() + '.' + (value % 10n ** 18n).toString().padStart(18, '0') };
}
function history(values: readonly bigint[], to: string = aliceKeys.address): ProductionHistory {
  const leaves: bigint[] = [];
  const outputs: { leaf: bigint; index: number; memo: string }[] = [];
  for (const [index, value] of values.entries()) {
    const note = sealNote(zk, { to: recipientOf(aliceKeys, to), value, asset: ASSET, e: BigInt(index + 100) });
    leaves.push(note.leaf, 0n);
    outputs.push({ leaf: note.leaf, index: index * 2, memo: '0x' + Buffer.from(note.memo).toString('hex') },
      { leaf: 0n, index: index * 2 + 1, memo: '0x' });
  }
  return { leaves, outputs, spent: new Set(), tipHash: TIP, transacts: [] };
}
function landed(original: ProductionHistory, build: PrivatePayoutBuild): ProductionHistory {
  const leaf0 = build.publicSignals[9];
  const leaf1 = build.publicSignals[10];
  assert.notEqual(leaf0, undefined);
  assert.notEqual(leaf1, undefined);
  if (leaf0 === undefined || leaf1 === undefined) throw new Error('TEST_SIGNALS');
  return { leaves: [...original.leaves, BigInt(leaf0), BigInt(leaf1)], tipHash: TIP, transacts: original.transacts,
    spent: new Set([...original.spent, ...build.publicSignals.slice(7, 9).filter((nf) => nf !== '0')]),
    outputs: [...original.outputs, { index: original.leaves.length, leaf: BigInt(leaf0), memo: build.extData.memo0 },
      { index: original.leaves.length + 1, leaf: BigInt(leaf1), memo: build.extData.memo1 }] };
}

test('synthetic identity is copied, private address interoperates with real upstream keys', () => {
  const input = new Uint8Array(aliceIdentity);
  const wallet = new ProductionPrivateWallet(input);
  input.fill(99);
  assert.equal(wallet.address(), aliceKeys.address);
  assert.match(wallet.address(), /^bp1/);
  assert.throws(() => new ProductionPrivateWallet(new Uint8Array(31)), /PRIVATE_IDENTITY/);
});

test('opens real sealed notes with value and position-bound nullifier; wrong wallet, asset, memo and leaf fail', () => {
  const wallet = new ProductionPrivateWallet(aliceIdentity);
  const original = history([1000n]);
  const output = original.outputs[0];
  if (output === undefined) throw new Error('TEST_OUTPUT');
  const opened = wallet.open(output, ASSET);
  assert.equal(opened?.value, 1000n);
  assert.equal(bob.open(output, ASSET), null);
  assert.equal(wallet.open(output, ASSET + 1n), null);
  assert.equal(wallet.open({ ...output, leaf: output.leaf + 1n }, ASSET), null);
  assert.equal(wallet.open({ ...output, memo: output.memo.slice(0, -2) + 'ff' }, ASSET), null);
  assert.equal(wallet.open({ ...output, memo: '0x' }, ASSET), null);
  assert.equal(wallet.open({ ...output, index: -1 }, ASSET), null);
  assert.notEqual(wallet.open({ ...output, index: 2 }, ASSET)?.nullifier, opened?.nullifier);
});

test('real witness conserves two-input private payment and encrypted owned change', () => {
  const wallet = new ProductionPrivateWallet(aliceIdentity);
  const original = history([600n, 500n]);
  const build = wallet.build(original, request(bob.address(), 700n), 'payment', POOL, 0n);
  assert.deepEqual(build.quote, { balanceWei: 1100n, feeWei: 0n, changeWei: 400n });
  assert.equal(build.extData.recipient, ZERO);
  assert.equal(build.extData.extAmount, 0n);
  assert.equal(build.request.extDataHash, extDataHash({ chainId: 97n, pool: POOL, ...build.extData }));
  assert.deepEqual(zk.buildWitness(build.request).publicSignals, build.publicSignals);
  const canonical = landed(original, build);
  const payment = canonical.outputs[original.leaves.length];
  const change = canonical.outputs[original.leaves.length + 1];
  if (payment === undefined || change === undefined) throw new Error('TEST_OUTPUT');
  assert.equal(bob.open(payment, ASSET)?.value, 700n);
  assert.equal(wallet.open(payment, ASSET), null);
  assert.equal(wallet.open(change, ASSET)?.value, 400n);
  assert.equal(build.verifyEffect(canonical), true);
  assert.equal(build.verifyEffect(original), false);
});

test('payment effect requires exact canonical memo, leaf, insertion index and every input nullifier', () => {
  const wallet = new ProductionPrivateWallet(aliceIdentity);
  const original = history([600n, 500n]);
  const build = wallet.build(original, request(bob.address(), 700n), 'payment', POOL, 0n);
  const canonical = landed(original, build);
  assert.equal(build.verifyEffect({ ...canonical, spent: new Set(build.publicSignals.slice(7, 8)) }), false);
  assert.equal(build.verifyEffect({ ...canonical, outputs: canonical.outputs.map((output) =>
    output.index === original.leaves.length ? { ...output, memo: '0x' } : output) }), false);
  assert.equal(build.verifyEffect({ ...canonical, outputs: canonical.outputs.map((output) =>
    output.index === original.leaves.length ? { ...output, index: output.index + 2 } : output) }), false);
  const wrong = history([700n], aliceKeys.address).outputs[0];
  if (wrong === undefined) throw new Error('TEST_OUTPUT');
  assert.equal(build.verifyEffect({ ...canonical,
    leaves: canonical.leaves.map((leaf, index) => index === original.leaves.length ? wrong.leaf : leaf),
    outputs: canonical.outputs.map((output) => output.index === original.leaves.length ? { ...wrong, index: output.index } : output) }), false);
  assert.equal(build.verifyEffect({ ...canonical, leaves: canonical.leaves.map((leaf, index) => index === 0 ? leaf + 1n : leaf) }), false);
});

test('upstream paymentKey and verifyPayment reject wrong recipient and ephemeral key', () => {
  const e = paymentKey(aliceKeys, { chainId: 97n, nf: 17n, k: 0 });
  const note = sealNote(zk, { to: recipientOf(aliceKeys, bob.address()), value: 700n, asset: ASSET, e });
  const payment = { to: bob.address(), e, memo: note.memo, leaf: note.leaf, asset: ASSET };
  assert.equal(verifyPayment(zk, aliceKeys, payment), 700n);
  assert.equal(verifyPayment(zk, aliceKeys, { ...payment, to: aliceKeys.address }), null);
  assert.equal(verifyPayment(zk, aliceKeys, { ...payment, e: e + 1n }), null);
  assert.notEqual(e, paymentKey(aliceKeys, { chainId: 97n, nf: 17n, k: 0, attempt: 1 }));
});

test('repeated preparations never reuse payment or change memo ephemeral key', () => {
  const wallet = new ProductionPrivateWallet(aliceIdentity);
  const original = history([1000n]);
  const keys = new Set<string>();
  for (let index = 0; index < 6; index++) {
    const build = wallet.build(original, request(bob.address(), 700n + BigInt(index)), 'payment', POOL, 0n);
    for (const memo of [build.extData.memo0, build.extData.memo1]) {
      const key = memo.slice(0, 68);
      assert.equal(keys.has(key), false);
      keys.add(key);
    }
  }
});

test('request, witness and caller history mutations cannot alter retained effect or quote', () => {
  const wallet = new ProductionPrivateWallet(aliceIdentity);
  const original = history([1000n]);
  const submitted = request(bob.address(), 700n);
  const build = wallet.build(original, submitted, 'payment', POOL, 0n);
  const canonical = landed(original, build);
  const snapshot = build.request;
  Reflect.set(submitted, 'recipient', aliceKeys.address);
  Reflect.set(submitted, 'amountWei', 1n);
  Reflect.set(snapshot, 'extDataHash', 0n);
  Reflect.set(snapshot.inputs, '0', null);
  Reflect.set(snapshot.outputs, '0', null);
  Reflect.set(snapshot.leaves, '0', 0n);
  Reflect.set(original.leaves, '0', 0n);
  assert.equal(build.verifyEffect(canonical), true);
  assert.notEqual(build.request.extDataHash, 0n);
  assert.notEqual(build.request.inputs[0], null);
  assert.notEqual(build.request.outputs[0], null);
  assert.notEqual(build.request.leaves[0], 0n);
  assert.equal(Reflect.set(build.extData, 'memo0', '0x'), false);
  assert.equal(Reflect.set(build.quote, 'feeWei', 999n), false);
  assert.equal(Reflect.set(build.publicSignals, '9', '0'), false);
});

test('full exit consumes entire one/two-note balance with zero outputs and no private payment claim', () => {
  const wallet = new ProductionPrivateWallet(aliceIdentity);
  for (const values of [[1000n], [600n, 400n]]) {
    const original = history(values);
    const build = wallet.build(original, request(PUBLIC, 1000n), 'exit', POOL, 0n);
    assert.deepEqual(build.quote, { balanceWei: 1000n, feeWei: 0n, changeWei: 0n });
    assert.deepEqual(build.request.outputs, [null, null]);
    assert.equal(build.extData.extAmount, -1000n);
    assert.equal(build.extData.recipient, PUBLIC);
    assert.equal(build.extData.memo0, '0x');
    assert.equal(build.extData.memo1, '0x');
    assert.deepEqual(build.publicSignals.slice(9), ['0', '0']);
    assert.deepEqual(zk.buildWitness(build.request).publicSignals, build.publicSignals);
    assert.equal(build.verifyEffect(original), false);
  }
  assert.throws(() => wallet.build(history([1000n]), request(PUBLIC, 500n), 'exit', POOL, 0n), /PRIVATE_FULL_EXIT/);
  assert.throws(() => wallet.build(history([400n, 300n, 300n]), request(PUBLIC, 1000n), 'exit', POOL, 0n), /PRIVATE_FULL_EXIT/);
});

test('input selection ignores spent and foreign notes, refuses insufficiency and max2 coverage', () => {
  const wallet = new ProductionPrivateWallet(aliceIdentity);
  const original = history([1000n, 900n, 800n]);
  const first = original.outputs[0];
  if (first === undefined) throw new Error('TEST_OUTPUT');
  const opened = wallet.open(first, ASSET);
  if (opened === null) throw new Error('TEST_NOTE');
  const available = { ...original, spent: new Set([opened.nullifier.toString()]) };
  const build = wallet.build(available, request(bob.address(), 1500n), 'payment', POOL, 0n);
  assert.equal(build.quote.balanceWei, 1700n);
  assert.throws(() => wallet.build(available, request(bob.address(), 1800n), 'payment', POOL, 0n), /PRIVATE_INSUFFICIENT/);
  assert.throws(() => wallet.build(original, request(bob.address(), 2400n), 'payment', POOL, 0n), /PRIVATE_MAX2/);
  assert.throws(() => wallet.build(history([1000n], bob.address()), request(bob.address(), 700n), 'payment', POOL, 0n), /PRIVATE_INSUFFICIENT/);
  assert.throws(() => wallet.build(history([]), request(bob.address(), 1n), 'payment', POOL, 0n), /PRIVATE_INSUFFICIENT/);
});

test('zero-change payment preserves null second output and exact fee/memo hash binding', () => {
  const wallet = new ProductionPrivateWallet(aliceIdentity);
  const original = history([1000n]);
  const build = wallet.build(original, request(bob.address(), 1000n), 'payment', POOL, 0n);
  assert.equal(build.quote.changeWei, 0n);
  assert.equal(build.request.outputs[1], null);
  assert.equal(build.extData.memo1, '0x');
  assert.equal(build.verifyEffect(landed(original, build)), true);
  for (const patch of [{ recipient: PUBLIC }, { extAmount: 1n }, { fee: 11n }, { memo0: '0x' }, { memo1: '0x00' }]) {
    assert.notEqual(extDataHash({ chainId: 97n, pool: POOL, ...build.extData, ...patch }), build.request.extDataHash);
  }
});

test('rejects wrong recipient class, invalid values, identity-independent scope and malformed history', () => {
  const wallet = new ProductionPrivateWallet(aliceIdentity);
  const original = history([1000n]);
  assert.throws(() => wallet.build(original, request(PUBLIC, 700n), 'payment', POOL, 0n), /PRIVATE_RECIPIENT/);
  assert.throws(() => wallet.build(original, request('bp1invalid', 700n), 'payment', POOL, 0n));
  assert.throws(() => wallet.build(original, request(bob.address(), 1000n), 'exit', POOL, 0n), /PRIVATE_RECIPIENT/);
  assert.throws(() => wallet.build(original, request(ZERO, 1000n), 'exit', POOL, 0n), /PRIVATE_RECIPIENT/);
  assert.throws(() => wallet.build(original, request(bob.address(), 700n), 'payment', ZERO, 0n), /PRIVATE_REQUEST/);
  assert.throws(() => wallet.build(original, request(bob.address(), 700n), 'payment', POOL, -1n), /PRIVATE_REQUEST/);
  assert.throws(() => wallet.build(original, request(bob.address(), 700n), 'payment', POOL, 10n), /PRIVATE_RELAYER_REQUIRED/);
  assert.throws(() => wallet.build(original, request(bob.address(), 0n), 'payment', POOL, 0n), /PRIVATE_REQUEST/);
  assert.throws(() => wallet.build(original, { ...request(bob.address(), 700n), amount: '1' }, 'payment', POOL, 0n), /PRIVATE_REQUEST/);
  assert.throws(() => wallet.build({ ...original, outputs: original.outputs.slice(0, 1) }, request(bob.address(), 700n), 'payment', POOL, 0n), /PRIVATE_HISTORY/);
  assert.throws(() => wallet.build({ ...original, outputs: original.outputs.map((output) => ({ ...output, index: 0 })) }, request(bob.address(), 700n), 'payment', POOL, 0n), /PRIVATE_HISTORY/);
});

function exitEvent(leaves: readonly bigint[]): PublicExitHistoryEvent {
  const firstIndex = BigInt(leaves.length);
  const newRoot = zk.tree(leaves).root;
  const word = (value: bigint): string => value.toString(16).padStart(64, '0');
  return { address: POOL, blockHash: TIP, blockNumber: '0x10', transactionHash: '0x' + 'bb'.repeat(32),
    transactionIndex: '0x2', logIndex: '0x3', firstIndex, newRoot,
    data: '0x' + word(0n) + word(0n) + word(firstIndex) + word(newRoot) + '0'.repeat(384),
    topics: ['0x' + 'cc'.repeat(32), '0x' + word(17n), '0x' + word(0n)] };
}

test('exit history binds unchanged event-time head before later inserts, not witness or final head', () => {
  const original = history([1000n]);
  const atExit = history([1000n, 900n]);
  const final = history([1000n, 900n, 800n]);
  const event = exitEvent(atExit.leaves);
  assert.notEqual(event.newRoot, zk.tree(original.leaves).root);
  assert.notEqual(event.newRoot, zk.tree(final.leaves).root);
  assert.equal(verifyPublicExitHistory({ ...final, transacts: [event] }, event, original.leaves), true);
  const exact = exitEvent(original.leaves);
  assert.equal(verifyPublicExitHistory({ ...original, transacts: [exact] }, exact, original.leaves), true);
});

test('exit history rejects absent, duplicate, moved or mismatched canonical event evidence', () => {
  const original = history([1000n]);
  const event = exitEvent(original.leaves);
  const canonical = { ...original, transacts: [event] };
  assert.equal(verifyPublicExitHistory({ ...canonical, transacts: [] }, event, original.leaves), false);
  assert.equal(verifyPublicExitHistory({ ...canonical, transacts: [event, event] }, event, original.leaves), false);
  for (const patch of [{ transactionIndex: '0x4' }, { logIndex: '0x4' }, { blockNumber: '0x11' },
    { transactionHash: '0x' + 'dd'.repeat(32) }, { address: PUBLIC },
    { blockHash: '0x' + 'dd'.repeat(32) }, { transactionIndex: '0x02' }, { logIndex: '-1' },
    { topics: [...event.topics].reverse() }, { data: event.data + '00' }]) {
    assert.equal(verifyPublicExitHistory(canonical, { ...event, ...patch }, original.leaves), false);
  }
});

test('exit history rejects invented insertion indices, roots, output insertion and altered witness prefix', () => {
  const original = history([1000n]);
  const final = history([1000n, 900n]);
  const event = exitEvent(original.leaves);
  for (const firstIndex of [-2n, 0n, 3n, 6n, 2n ** 32n + 2n]) {
    const invented = { ...event, firstIndex };
    assert.equal(verifyPublicExitHistory({ ...final, transacts: [invented] }, invented, original.leaves), false);
  }
  const word = (value: bigint): string => value.toString(16).padStart(64, '0');
  const wrongRoot = { ...event, newRoot: zk.tree(final.leaves).root,
    data: event.data.slice(0, 194) + word(zk.tree(final.leaves).root) + event.data.slice(258) };
  assert.equal(verifyPublicExitHistory({ ...final, transacts: [wrongRoot] }, wrongRoot, original.leaves), false);
  const insertion = { ...event, data: '0x' + word(1n) + event.data.slice(66) };
  assert.equal(verifyPublicExitHistory({ ...final, transacts: [insertion] }, insertion, original.leaves), false);
  assert.equal(verifyPublicExitHistory({ ...final, transacts: [event] }, event,
    original.leaves.map((leaf, index) => index === 0 ? leaf + 1n : leaf)), false);
  assert.equal(verifyPublicExitHistory({ ...final, tipHash: '0x' + 'dd'.repeat(32), transacts: [event] },
    event, original.leaves), false);
});
