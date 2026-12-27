import assert from 'node:assert/strict';
import { test } from 'node:test';
import { payoutCalldata } from '../src/protected/production-payout.ts';
import { ProductionPrivateWallet } from '../src/tacit/private-payout.ts';
import type { PrivatePayoutBuild } from '../src/tacit/private-payout.ts';
import type { ProductionHistory } from '../src/tacit/production-core.ts';
import type { WorkerProof } from '../src/tacit/proof-worker.ts';
import { makeEvmPoolZk, poolAsset } from '../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivateZkOptions } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote } from '../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { assertLoopbackCalldataBinding, loopbackRelayDigest } from '../src/protected/loopback-relay.ts';
import type { LoopbackRelayPayload } from '../src/protected/loopback-relay.ts';

const pool = '0x' + '12'.repeat(20);
const ZERO = '0x' + '00'.repeat(20);
const TIP = '0x' + '34'.repeat(32);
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

function seededHistory(keys: ReturnType<typeof evmPoolKeys>, asset: bigint, values: readonly bigint[]): ProductionHistory {
  const leaves: bigint[] = [];
  const outputs: { leaf: bigint; index: number; memo: string }[] = [];
  for (const [index, value] of values.entries()) {
    const note = sealNote(zk, { to: keys, value, asset, e: BigInt(100 + index) });
    leaves.push(note.leaf, 0n);
    outputs.push({ leaf: note.leaf, index: index * 2, memo: '0x' + Buffer.from(note.memo).toString('hex') },
      { leaf: 0n, index: index * 2 + 1, memo: '0x' });
  }
  return { leaves, outputs, spent: new Set<string>(), tipHash: TIP, transacts: [] };
}

function relayPayload(kind: 'payment' | 'exit', build: PrivatePayoutBuild, recipient: string, amountWei: bigint,
  calldata: string): LoopbackRelayPayload {
  return Object.freeze({
    kind,
    pool: pool.toLowerCase(),
    recipient,
    amountWei: amountWei.toString(),
    feeWei: '0',
    extDataHash: '0x' + build.request.extDataHash.toString(16).padStart(64, '0'),
    publicSignals: build.publicSignals,
    calldata,
    expiration: '999',
  });
}

test('real production payment calldata with change satisfies the loopback relay calldata binding', async (): Promise<void> => {
  const asset = poolAsset({ chainId: 97n, pool, token: ZERO });
  const identity = new Uint8Array(32).fill(11);
  const keys = evmPoolKeys(zk, identity);
  const recipient = new ProductionPrivateWallet(new Uint8Array(32).fill(22));
  const wallet = new ProductionPrivateWallet(identity);
  const request = { recipient: recipient.address(), amount: '0.0000000000000007', amountWei: 700n };
  const source = seededHistory(keys, asset, [600n, 500n]);
  const build = wallet.build(source, request, 'payment', pool, 0n);
  const proof: WorkerProof = { wire: new Uint8Array(256), publicSignals: build.publicSignals };
  const calldata = payoutCalldata(pool, build, proof);
  const payload = relayPayload('payment', build, request.recipient, request.amountWei, calldata);
  assert.doesNotThrow(() => assertLoopbackCalldataBinding(payload));
  assert.match(await loopbackRelayDigest(payload), /^[0-9a-f]{64}$/);
  assert.equal(build.quote.changeWei, 400n);
});

test('real production exit calldata satisfies the loopback relay calldata binding', async (): Promise<void> => {
  const asset = poolAsset({ chainId: 97n, pool, token: ZERO });
  const identity = new Uint8Array(32).fill(11);
  const keys = evmPoolKeys(zk, identity);
  const wallet = new ProductionPrivateWallet(identity);
  const exitRecipient = '0x' + '56'.repeat(20);
  const request = { recipient: exitRecipient, amount: '0.0000000000000007', amountWei: 700n };
  const source = seededHistory(keys, asset, [700n]);
  const build = wallet.build(source, request, 'exit', pool, 0n);
  const proof: WorkerProof = { wire: new Uint8Array(256), publicSignals: build.publicSignals };
  const calldata = payoutCalldata(pool, build, proof);
  const payload = relayPayload('exit', build, exitRecipient, request.amountWei, calldata);
  assert.doesNotThrow(() => assertLoopbackCalldataBinding(payload));
  assert.match(await loopbackRelayDigest(payload), /^[0-9a-f]{64}$/);
  assert.equal(build.quote.changeWei, 0n);
});

test('an altered production proof-bound recipient breaks the relay calldata binding', async (): Promise<void> => {
  const asset = poolAsset({ chainId: 97n, pool, token: ZERO });
  const identity = new Uint8Array(32).fill(11);
  const keys = evmPoolKeys(zk, identity);
  const wallet = new ProductionPrivateWallet(identity);
  const exitRecipient = '0x' + '56'.repeat(20);
  const request = { recipient: exitRecipient, amount: '0.0000000000000007', amountWei: 700n };
  const source = seededHistory(keys, asset, [700n]);
  const build = wallet.build(source, request, 'exit', pool, 0n);
  const proof: WorkerProof = { wire: new Uint8Array(256), publicSignals: build.publicSignals };
  const calldata = payoutCalldata(pool, build, proof);
  const altered = relayPayload('exit', build, '0x' + '78'.repeat(20), request.amountWei, calldata);
  assert.throws(() => assertLoopbackCalldataBinding(altered), /LOOPBACK_CALLDATA_BINDING_MISMATCH/);
});

test('chain1337 parameterization re-binds pool asset and extDataHash off the hardcoded chain97', async (): Promise<void> => {
  const identity = new Uint8Array(32).fill(11);
  const keys = evmPoolKeys(zk, identity);
  const recipient = new ProductionPrivateWallet(new Uint8Array(32).fill(22));
  const request = { recipient: recipient.address(), amount: '0.0000000000000007', amountWei: 700n };
  const source97 = seededHistory(keys, poolAsset({ chainId: 97n, pool, token: ZERO }), [600n, 500n]);
  const source1337 = seededHistory(keys, poolAsset({ chainId: 1337n, pool, token: ZERO }), [600n, 500n]);
  const build97 = new ProductionPrivateWallet(identity).build(source97, request, 'payment', pool, 0n, 97n);
  const build1337 = new ProductionPrivateWallet(identity).build(source1337, request, 'payment', pool, 0n, 1337n);
  assert.notEqual(build97.request.asset, build1337.request.asset);
  assert.notEqual(build97.request.extDataHash, build1337.request.extDataHash);
  assert.equal(build1337.request.asset, poolAsset({ chainId: 1337n, pool, token: ZERO }));
  const proof: WorkerProof = { wire: new Uint8Array(256), publicSignals: build1337.publicSignals };
  const calldata = payoutCalldata(pool, build1337, proof, 1337n);
  const payload = relayPayload('payment', build1337, request.recipient, request.amountWei, calldata);
  assert.doesNotThrow(() => assertLoopbackCalldataBinding(payload));
  // Mixing the chain97 asset into a chain1337 build refuses (wrong asset cannot open any note).
  assert.throws(() => new ProductionPrivateWallet(identity).build(source97, request, 'payment', pool, 0n, 1337n), /PRIVATE_INSUFFICIENT/);
  // payoutCalldata must only accept the exact chainId the build was parameterized for.
  assert.throws(() => payoutCalldata(pool, build1337, proof, 97n), /PAYOUT_EXTDATA_BINDING/);
});
