import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { payoutCalldata, ProductionPayoutPreparation, PAYOUT_TRANSACT_TOPIC, verifyPublicExitEvidence } from '../src/protected/production-payout.ts';
import { ProductionPrivateWallet } from '../src/tacit/private-payout.ts';
import type { PrivatePayoutBuild } from '../src/tacit/private-payout.ts';
import { PayoutRuntime } from '../src/protected/payout-runtime.ts';
import type { protectedTacit } from '../src/protected/tacit.ts';
import type { ProductionHistory } from '../src/tacit/production-core.ts';
import type { WorkerProof } from '../src/tacit/proof-worker.ts';
import { extDataHash, publicAmount, makeEvmPoolZk, poolAsset } from '../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivateZkOptions, WitnessRequest } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote } from '../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { ControlledSigner } from '../src/tacit/signer.ts';
import { PublicReleaseLedger } from '../src/tacit/release-ledger.ts';
import type { SignableTransaction } from '../src/tacit/signer.ts';

const pool = '0x' + '12'.repeat(20);
const history: ProductionHistory = { leaves: [], outputs: [], spent: new Set(), tipHash: '0x' + '34'.repeat(32), transacts: [] };
const request = { recipient: '0x' + '56'.repeat(20), amount: '1', amountWei: 10n ** 18n };
const historyZk = makeEvmPoolZk<PrivateZkOptions>({ poseidon(values): bigint {
  switch (values.length) {
    case 2: return poseidon2(values);
    case 3: return poseidon3(values);
    case 4: return poseidon4(values);
    case 5: return poseidon5(values);
    case 7: return poseidon7(values);
    default: throw new Error('POSEIDON_ARITY');
  }
} });

test('actual production entry has no enrolled wallet or authority and refuses before RPC or proof', async (): Promise<void> => {
  let calls = 0;
  const api: typeof protectedTacit = {
    signing: 'blocked', async authenticate(): Promise<void> { calls++; }, cancel(): void {}, status(): 'idle' { return 'idle'; },
    async recover(): Promise<never> { calls++; throw new Error('UNEXPECTED'); },
    async preparePayment(): Promise<never> { calls++; throw new Error('UNEXPECTED'); },
    async prepareExit(): Promise<never> { calls++; throw new Error('UNEXPECTED'); },
    async history(): Promise<ProductionHistory> { calls++; return history; },
    async prove(): Promise<never> { calls++; throw new Error('UNEXPECTED'); },
  };
  const runtime = new PayoutRuntime(new ProductionPayoutPreparation(api));
  await assert.rejects(runtime.prepare(request, 'exit'), /WALLET_AND_QUALIFIED_HISTORY/);
  await assert.rejects(runtime.recover(), /WALLET_AND_QUALIFIED_HISTORY/);
  await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/);
  assert.equal(calls, 0);
  const entry = readFileSync(new URL('../src/protected/app.ts', import.meta.url), 'utf8');
  assert.match(entry, /new ProductionPayoutPreparation\(protectedTacit\)/);
});

test('calldata carries exact authenticated proof limbs signals extData and memo offsets', (): void => {
  const publicSignals = Array.from({ length: 11 }, (_, index) => String(index + 1));
  const extData = { recipient: request.recipient, extAmount: -1n, relayer: '0x' + '00'.repeat(20), fee: 0n, memo0: '0x1234', memo1: '0xab' };
  const hash = extDataHash({ chainId: 97n, pool, ...extData });
  publicSignals[4] = publicAmount(-1n, 0n).toString();
  publicSignals[5] = hash.toString();
  const build: PrivatePayoutBuild = {
    request: { asset: 7n, leaves: [], inputs: [null, null], outputs: [null, null], extAmount: -1n, fee: 0n, extDataHash: hash },
    quote: { balanceWei: 1n, feeWei: 0n, changeWei: 0n }, publicSignals,
    extData,
    verifyEffect(): boolean { return false; },
  };
  const wire = new Uint8Array(256);
  for (let index = 0; index < 8; index++) wire[(index + 1) * 32 - 1] = index + 1;
  const proof: WorkerProof = { wire, publicSignals };
  const data = payoutCalldata(pool, build, proof);
  assert.equal(data.slice(0, 10), '0xabca2b04');
  const word = (index: number): bigint => BigInt('0x' + data.slice(10 + index * 64, 10 + (index + 1) * 64));
  assert.deepEqual(Array.from({ length: 8 }, (_, index) => word(index)), [1n, 2n, 4n, 3n, 6n, 5n, 7n, 8n]);
  assert.deepEqual(Array.from({ length: 11 }, (_, index) => word(index + 8)), publicSignals.map(BigInt));
  assert.equal(word(19), BigInt(request.recipient));
  assert.equal(word(20), (1n << 256n) - 1n);
  assert.equal(word(23), 800n);
  assert.equal(word(24), 864n);
  assert.equal(word(25), 2n);
  assert.equal(word(27), 1n);
  assert.throws(() => payoutCalldata(pool, build, { wire, publicSignals: publicSignals.map((value, index) => index === 5 ? '99' : value) }), /PROOF_BINDING/);
  assert.throws(() => payoutCalldata(pool, { ...build, extData: { ...extData, recipient: pool } }, proof), /EXTDATA_BINDING/);
});

test('production preparation refuses unsupported wallet balance rather than inventing a quote', async (): Promise<void> => {
  const wallet = new ProductionPrivateWallet(new Uint8Array(32).fill(1));
  let proofCalls = 0;
  const api: typeof protectedTacit = {
    signing: 'blocked', async authenticate(): Promise<void> {}, cancel(): void {}, status(): 'idle' { return 'idle'; },
    async recover(): Promise<never> { throw new Error('NOT_USED'); },
    async preparePayment(): Promise<never> { throw new Error('NOT_USED'); },
    async prepareExit(_config, build): Promise<never> { build(history); proofCalls++; throw new Error('UNEXPECTED'); },
    async history(): Promise<ProductionHistory> { return history; }, async prove(): Promise<never> { throw new Error('NOT_USED'); },
  };
  const adapter = new ProductionPayoutPreparation(api, wallet, { pool, feeWei: 0n, fromBlock: '0x0', headSelector: '0x12345678', transactTopic: '0x' + '78'.repeat(32) });
  await assert.rejects(adapter.prepare(request, 'exit'));
  assert.equal(proofCalls, 0);
});

test('injected controlled exit binds calldata, fences lost sends and requires exact canonical effect', async (): Promise<void> => {
  for (const lost of [false, true]) {
    const wallet = new ProductionPrivateWallet(new Uint8Array(32).fill(1));
    const extData = { recipient: request.recipient, extAmount: -request.amountWei, relayer: '0x' + '00'.repeat(20),
      fee: 0n, memo0: '0x', memo1: '0x' };
    const hashExt = extDataHash({ chainId: 97n, pool, ...extData });
    const signals = ['1', '2', '3', '4', publicAmount(extData.extAmount, 0n).toString(), hashExt.toString(), '6', '7', '0', '0', '0'];
    const originalLeaves = [11n, 12n];
    const build: PrivatePayoutBuild = { request: { asset: 1n, leaves: originalLeaves, inputs: [null, null], outputs: [null, null],
      extAmount: extData.extAmount, fee: 0n, extDataHash: hashExt },
      quote: { balanceWei: request.amountWei, feeWei: 0n, changeWei: 0n }, extData, publicSignals: signals,
      verifyEffect(): boolean { return false; } };
    Reflect.set(wallet, 'build', (): PrivatePayoutBuild => build);
    const proof: WorkerProof = { wire: new Uint8Array(256), publicSignals: signals };
    const api: typeof protectedTacit = {
      signing: 'blocked', async authenticate(): Promise<void> {}, cancel(): void {}, status(): 'idle' { return 'idle'; },
      async recover(): Promise<never> { throw new Error('NOT_USED'); }, async preparePayment(): Promise<never> { throw new Error('NOT_USED'); },
      async prepareExit(_config, builder): Promise<WorkerProof> { builder(history); return proof; },
      async history(): Promise<ProductionHistory> { return history; }, async prove(): Promise<never> { throw new Error('NOT_USED'); },
    };
    const sender = '0x' + 'aa'.repeat(20);
    const hash = '0x' + 'bb'.repeat(32);
    const blockHash = '0x' + 'cc'.repeat(32);
    const records = new Map<string, string>();
    const anchors = new Map<string, string>();
    const caps = { chainId: '97', sender, allowedRecipients: [pool], allowDeployment: false,
      maxGas: 100n, maxGasPrice: 10n, maxValue: 0n, maxFee: 1000n, totalFee: 1000n, totalValue: 0n, maxTransactions: 1 };
    const ledger = new PublicReleaseLedger({ getItem: (key): string | null => records.get(key) ?? null,
      setItem: (key, value): void => { records.set(key, value); } }, { chainId: '97', pool, release: 'bridge-test' }, caps,
      { assertExclusive(): void {}, readAnchor: (key): string | null => anchors.get(key) ?? null,
        writeAnchor: (key, value): void => { anchors.set(key, value); } });
    const transaction = { chainId: '97', sender, to: pool, nonce: '0', value: '0', gasLimit: '10',
      pricing: { type: 'legacy', gasPrice: '2' } } satisfies Omit<SignableTransaction, 'data'>;
    let signed: SignableTransaction = { ...transaction, data: '0x' };
    let sends = 0;
    let reads = 0;
    let validEffect = false;
    let canonical = true;
    let lateReorg = false;
    let effectThrows = false;
    const signer = new ControlledSigner({ async readBalance(): Promise<bigint> { return 100n; },
      async sign(tx): Promise<string> { signed = tx; return '0x1234'; },
      async inspectSigned(): Promise<{ transaction: SignableTransaction; hash: string }> { return { transaction: signed, hash }; } }, caps, ledger);
    const runtime = new PayoutRuntime(new ProductionPayoutPreparation(api, wallet, {
      pool, feeWei: 0n, fromBlock: '0x0', headSelector: '0x12345678', transactTopic: '0x' + '78'.repeat(32),
    }, { signer, operationId: 'exit', transaction, dependencies: {
      hashSigned(): string { return hash; }, async sendRaw(): Promise<string> { sends++; if (lost) throw new Error('LOST_RESPONSE'); return hash; },
      async readReceipt(): Promise<unknown> { reads++; return { transactionHash: hash, status: '0x1', blockHash, blockNumber: '0x1',
        gasUsed: '0x3', effectiveGasPrice: '0x2', from: sender, to: pool, logs: [] }; },
      async readBlockHash(): Promise<string> { return canonical ? blockHash : hash; },
    }, async readEffect() {
      if (effectThrows) throw new Error('EFFECT_READ_FAILED');
      if (lateReorg) canonical = false;
      const publicExit = exitEvidence(hash, blockHash, pool, signed.data, signals,
        validEffect ? request.amountWei : 1n, request.recipient);
      return { history: exitHistory(publicExit, originalLeaves), publicExit };
    } }));
    await runtime.prepare(request, 'exit');
    runtime.cancel();
    await runtime.prepare(request, 'exit');
    assert.equal(reads, 0);
    if (lost) await assert.rejects(runtime.execute(), /LOST_RESPONSE/); else await runtime.execute();
    assert.equal(reads, 0);
    assert.equal(signed.data, payoutCalldata(pool, build, proof));
    assert.equal(runtime.state().status, 'unknown');
    await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/);
    assert.equal(sends, 1);
    await assert.rejects(runtime.reconcile(), /EFFECT_UNVERIFIED/);
    await assert.rejects(signer.reconcile('exit', { hashSigned: (): string => hash,
      sendRaw: async (): Promise<string> => hash,
      readReceipt: async (): Promise<unknown> => ({ transactionHash: hash, status: '0x1', blockHash, blockNumber: '0x1',
        gasUsed: '0x3', effectiveGasPrice: '0x2', from: sender, to: pool, logs: [] }),
      readBlockHash: async (): Promise<string> => blockHash }), /EFFECT_UNVERIFIED/);
    assert.equal(runtime.state().status, 'unknown');
    assert.equal(ledger.snapshot()[0]?.state.status, 'unknown');
    assert.equal(ledger.totals().reservedFeeWei, 20n);
    await assert.rejects(signer.prepare('next', 'positive', { ...transaction, nonce: '1', data: '0x' }), /UNRECONCILED/);
    validEffect = true;
    effectThrows = true;
    await assert.rejects(runtime.reconcile(), /EFFECT_READ_FAILED/);
    assert.equal(ledger.snapshot()[0]?.state.status, 'unknown');
    effectThrows = false;
    lateReorg = true;
    await assert.rejects(runtime.reconcile(), /EFFECT_UNVERIFIED/);
    assert.equal(ledger.snapshot()[0]?.state.status, 'unknown');
    assert.equal(ledger.totals().reservedFeeWei, 20n);
    lateReorg = false;
    canonical = true;
    await runtime.reconcile();
    assert.equal(runtime.state().status, 'confirmed');
    assert.equal(ledger.totals().spentFeeWei, 6n);
    canonical = false;
    await assert.rejects(runtime.reconcile(), /REORG/);
    assert.equal(runtime.state().status, 'unknown');
    assert.equal(ledger.totals().reservedFeeWei, 20n);
    assert.equal(sends, 1);
  }
});

function exitEvidence(hash: string, blockHash: string, pool: string, input: string, signals: readonly string[],
  amount: bigint, recipient: string, atExit: readonly bigint[] = [11n, 12n]) {
  const word = (value: bigint): string => BigInt.asUintN(256, value).toString(16).padStart(64, '0');
  const log = { address: pool, removed: false, transactionHash: hash, blockHash, blockNumber: '0x1',
    transactionIndex: '0x2', logIndex: '0x3',
    topics: [PAYOUT_TRANSACT_TOPIC, '0x' + word(BigInt(signals[7])), '0x' + word(BigInt(signals[8]))],
    data: '0x' + [0n, 0n, BigInt(atExit.length), historyZk.tree(atExit).root, BigInt(recipient), -amount, 0n, 0n, 320n, 352n, 0n, 0n].map(word).join('') };
  return { receipt: { transactionHash: hash, status: '0x1', blockHash, blockNumber: '0x1', gasUsed: '0x3',
    effectiveGasPrice: '0x2', from: '0x' + 'aa'.repeat(20), to: pool, transactionIndex: '0x2', logs: [log] },
    transaction: { hash, blockHash, blockNumber: '0x1', transactionIndex: '0x2', to: pool, input } };
}

function exitHistory(evidence: ReturnType<typeof exitEvidence>, leaves: readonly bigint[]): ProductionHistory {
  const log = evidence.receipt.logs[0];
  if (log === undefined) throw new Error('TEST_LOG');
  return { leaves, outputs: leaves.map((leaf, index) => ({ leaf, index, memo: '0x' })),
    spent: new Set(log.topics.slice(1).map((nf) => BigInt(nf).toString()).filter((nf) => nf !== '0')),
    tipHash: log.blockHash, transacts: [{ ...log, firstIndex: BigInt('0x' + log.data.slice(130, 194)),
      newRoot: BigInt('0x' + log.data.slice(194, 258)) }] };
}

test('public exit evidence requires unique exact transaction event and bound calldata, not assertions', (): void => {
  const hash = '0x' + 'bb'.repeat(32), blockHash = '0x' + 'cc'.repeat(32);
  const signals = ['1','2','3','4','5','6','7','7','0','0','0'];
  const build: PrivatePayoutBuild = { request: { asset: 1n, leaves: [11n,12n], inputs: [], outputs: [],
    extAmount: -700n, fee: 0n, extDataHash: 6n }, quote: { balanceWei: 700n, feeWei: 0n, changeWei: 0n },
    publicSignals: signals, extData: { recipient: request.recipient, extAmount: -700n, relayer: '0x' + '00'.repeat(20),
      fee: 0n, memo0: '0x', memo1: '0x' }, verifyEffect(): boolean { return false; } };
  const state = { status: 'confirmed', hash, blockHash, blockNumber: '0x1', reservationWei: '20', feeWei: '6' } satisfies import('../src/tacit/broadcast.ts').BroadcastState;
  const evidence = exitEvidence(hash, blockHash, pool, '0x1234', signals, 700n, request.recipient);
  const canonical = exitHistory(evidence, build.request.leaves);
  assert.equal(verifyPublicExitEvidence(evidence, state, pool, build, '0x1234', canonical), true);
  for (const invalid of [
    exitEvidence(hash, blockHash, pool, '0x1234', signals, 701n, request.recipient),
    exitEvidence(hash, blockHash, pool, '0x1234', signals, 700n, pool),
    { ...evidence, transaction: { ...evidence.transaction, input: '0x5678' } },
    { ...evidence, receipt: { ...evidence.receipt, logs: [] } },
    { ...evidence, receipt: { ...evidence.receipt, logs: [...evidence.receipt.logs, ...evidence.receipt.logs] } },
    { ...evidence, receipt: { ...evidence.receipt, logs: evidence.receipt.logs.map(log => ({ ...log, removed: true })) } },
    { ...evidence, receipt: { ...evidence.receipt, logs: evidence.receipt.logs.map(log => ({ ...log, transactionHash: blockHash })) } },
    { ...evidence, receipt: { ...evidence.receipt, logs: evidence.receipt.logs.map(log => ({ ...log, data: log.data + '00' })) } },
    { ...evidence, transaction: { ...evidence.transaction, transactionIndex: '0x4' } },
    { ...evidence, receipt: { ...evidence.receipt, transactionIndex: '0x4' } },
    { ...evidence, transaction: { ...evidence.transaction, blockNumber: '0x2' } },
    { ...evidence, receipt: { ...evidence.receipt, logs: evidence.receipt.logs.map(log => ({ ...log, transactionIndex: '0x4' })) } },
    { ...evidence, receipt: { ...evidence.receipt, logs: evidence.receipt.logs.map(log => ({ ...log, logIndex: '0x4' })) } },
    { ...evidence, receipt: { ...evidence.receipt, logs: evidence.receipt.logs.map(log => ({ ...log, logIndex: '0x03' })) } },
  ]) assert.equal(verifyPublicExitEvidence(invalid, state, pool, build, '0x1234', canonical), false);
  for (const invalid of [{ ...canonical, transacts: [] }, { ...canonical, transacts: [...canonical.transacts, ...canonical.transacts] },
    { ...canonical, spent: new Set<string>() }, { ...canonical, tipHash: hash }]) {
    assert.equal(verifyPublicExitEvidence(evidence, state, pool, build, '0x1234', invalid), false);
  }
  const atExit = [...build.request.leaves, 13n, 14n];
  const later = [...atExit, 15n, 16n];
  const intervening = exitEvidence(hash, blockHash, pool, '0x1234', signals, 700n, request.recipient, atExit);
  assert.equal(verifyPublicExitEvidence(intervening, state, pool, build, '0x1234', exitHistory(intervening, later)), true);
  for (const [offset, value] of [[130, 3n], [130, 8n], [194, historyZk.tree(later).root]] satisfies readonly (readonly [number, bigint])[]) {
    const corrupted = { ...intervening, receipt: { ...intervening.receipt, logs: intervening.receipt.logs.map(log =>
      ({ ...log, data: log.data.slice(0, offset) + value.toString(16).padStart(64, '0') + log.data.slice(offset + 64) })) } };
    assert.equal(verifyPublicExitEvidence(corrupted, state, pool, build, '0x1234', exitHistory(corrupted, later)), false);
  }
});

test('local injected payment bridge retains real wallet build/effects; not a real final lifecycle', async (): Promise<void> => {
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
  const asset = poolAsset({ chainId: 97n, pool, token: '0x' + '00'.repeat(20) });
  const identity = new Uint8Array(32).fill(11);
  const keys = evmPoolKeys(zk, identity);
  const recipient = new ProductionPrivateWallet(new Uint8Array(32).fill(22));
  const paymentRequest = { recipient: recipient.address(), amount: '0.0000000000000007', amountWei: 700n };
  for (const lost of [false, true]) {
    const wallet = new ProductionPrivateWallet(identity);
    const source = { leaves: new Array<bigint>(), outputs: new Array<{ leaf: bigint; index: number; memo: string }>(),
      spent: new Set<string>(), tipHash: history.tipHash, transacts: [] };
    for (const [index, value] of [600n, 500n].entries()) {
      const note = sealNote(zk, { to: keys, value, asset, e: BigInt(100 + index) });
      source.leaves.push(note.leaf, 0n);
      source.outputs.push({ leaf: note.leaf, index: index * 2, memo: '0x' + Buffer.from(note.memo).toString('hex') },
        { leaf: 0n, index: index * 2 + 1, memo: '0x' });
    }
    let witness: WitnessRequest | undefined;
    let proof: WorkerProof | undefined;
    let proofCalls = 0;
    const api: typeof protectedTacit = {
      signing: 'blocked', async authenticate(): Promise<void> {}, cancel(): void {}, status(): 'idle' { return 'idle'; },
      async recover(): Promise<never> { throw new Error('NOT_USED'); },
      async preparePayment(_config, builder): Promise<WorkerProof> {
        witness = builder(source);
        proofCalls++;
        proof = { wire: new Uint8Array(256), publicSignals: zk.buildWitness(witness).publicSignals };
        return proof;
      },
      async prepareExit(): Promise<never> { throw new Error('NOT_USED'); },
      async history(): Promise<ProductionHistory> { return source; }, async prove(): Promise<never> { throw new Error('NOT_USED'); },
    };
    const sender = '0x' + 'aa'.repeat(20);
    const hash = '0x' + 'bb'.repeat(32);
    const blockHash = '0x' + 'cc'.repeat(32);
    const records = new Map<string, string>();
    const anchors = new Map<string, string>();
    const caps = { chainId: '97', sender, allowedRecipients: [pool], allowDeployment: false,
      maxGas: 100n, maxGasPrice: 10n, maxValue: 0n, maxFee: 1000n, totalFee: 1000n, totalValue: 0n, maxTransactions: 1 };
    const ledger = new PublicReleaseLedger({ getItem: (key): string | null => records.get(key) ?? null,
      setItem: (key, value): void => { records.set(key, value); } }, { chainId: '97', pool, release: 'real-wallet-payment-test' }, caps,
      { assertExclusive(): void {}, readAnchor: (key): string | null => anchors.get(key) ?? null,
        writeAnchor: (key, value): void => { anchors.set(key, value); } });
    const transaction = { chainId: '97', sender, to: pool, nonce: '0', value: '0', gasLimit: '10',
      pricing: { type: 'legacy', gasPrice: '2' } } satisfies Omit<SignableTransaction, 'data'>;
    let signed: SignableTransaction = { ...transaction, data: '0x' };
    let signs = 0;
    let sends = 0;
    let reads = 0;
    let effects = 0;
    let canonical = true;
    let lateReorg = false;
    let effect: ProductionHistory = source;
    const signer = new ControlledSigner({ async readBalance(): Promise<bigint> { return 100n; },
      async sign(tx): Promise<string> { signs++; signed = tx; return '0x1234'; },
      async inspectSigned(): Promise<{ transaction: SignableTransaction; hash: string }> { return { transaction: signed, hash }; } }, caps, ledger);
    const runtime = new PayoutRuntime(new ProductionPayoutPreparation(api, wallet, {
      pool, feeWei: 0n, fromBlock: '0x0', headSelector: '0x12345678', transactTopic: '0x' + '78'.repeat(32),
    }, { signer, operationId: 'payment', transaction, recoveryIdentity: { runtimeHash: blockHash, artifactHash: hash }, dependencies: {
      hashSigned(): string { return hash; },
      async sendRaw(): Promise<string> { sends++; if (lost) throw new Error('LOST_RESPONSE'); return hash; },
      async readReceipt(): Promise<unknown> { reads++; return { transactionHash: hash, status: '0x1', blockHash, blockNumber: '0x1',
        gasUsed: '0x3', effectiveGasPrice: '0x2', from: sender, to: pool, logs: [] }; },
      async readBlockHash(): Promise<string> { return canonical ? blockHash : hash; },
    }, async readEffect() { effects++; if (lateReorg) canonical = false; return { history: effect, publicExit: null }; } }));
    await assert.rejects(runtime.prepare({ ...paymentRequest, amountWei: 701n }, 'payment'), /REQUEST_INVALID/);
    assert.equal(proofCalls, 0);
    await runtime.prepare(paymentRequest, 'payment');
    assert.equal(proofCalls, 1);
    assert.equal(signs, 0);
    const generated = runtime.recoveryRecord();
    assert.notEqual(generated, null);
    if (generated === null) throw new Error('TEST_RECORD');
    assert.equal(generated.operation, 'payment');
    assert.equal(generated.expectation.recipient, paymentRequest.recipient);
    assert.equal(generated.expectation.amountWei, '700');
    assert.equal(generated.expectation.changeWei, '400');
    assert.deepEqual(generated.expectation.sourceLeaves, source.leaves.map(String));
    assert.equal(generated.stage.type, 'intent');
    assert.equal(JSON.stringify(generated).includes('witness'), false);
    assert.equal(JSON.stringify(generated).includes('privateKey'), false);
    const review = runtime.state();
    assert.equal(review.status, 'review');
    if (review.status !== 'review' || witness === undefined || proof === undefined) throw new Error('TEST_PREPARATION');
    assert.equal(review.request.recipient, recipient.address());
    assert.deepEqual(review.quote, { balanceWei: 1100n, feeWei: 0n, changeWei: 400n });
    assert.equal(review.quote.balanceWei, paymentRequest.amountWei + review.quote.feeWei + review.quote.changeWei);
    const valueOf = (item: unknown): unknown => typeof item === 'object' && item !== null ? Reflect.get(item, 'v') : undefined;
    assert.deepEqual(witness.inputs.map(valueOf), [600n, 500n]);
    assert.deepEqual(witness.outputs.map(valueOf), [700n, 400n]);
    assert.equal(witness.extAmount, 0n);
    assert.equal(witness.fee, 0n);
    const expectedNullifiers = source.outputs.filter((output) => output.leaf !== 0n).map((output) => {
      const opened = wallet.open(output, asset);
      if (opened === null) throw new Error('TEST_SOURCE_NOTE');
      return opened.nullifier.toString();
    });
    assert.deepEqual(proof.publicSignals.slice(7, 9), expectedNullifiers);
    if (lost) await assert.rejects(runtime.execute(), /LOST_RESPONSE/); else await runtime.execute();
    assert.deepEqual(runtime.state(), { status: 'unknown', hash });
    assert.equal(reads, 0);
    assert.equal(effects, 0);
    assert.equal(signed.chainId, '97');
    assert.equal(signed.to, pool);
    assert.equal(signed.value, '0');
    const word = (index: number): bigint => BigInt('0x' + signed.data.slice(10 + index * 64, 10 + (index + 1) * 64));
    const memo = (slot: number): string => {
      const offset = 10 + Number(word(23 + slot)) * 2;
      const length = Number(BigInt('0x' + signed.data.slice(offset, offset + 64)));
      return '0x' + signed.data.slice(offset + 64, offset + 64 + length * 2);
    };
    assert.deepEqual(Array.from({ length: 11 }, (_, index) => word(index + 8).toString()), proof.publicSignals);
    assert.equal(word(19), 0n);
    assert.equal(word(20), 0n);
    assert.equal(word(22), 0n);
    const inserted = proof.publicSignals.slice(9, 11).map((leaf, slot) => ({
      leaf: BigInt(leaf), index: source.leaves.length + slot, memo: memo(slot),
    }));
    const landed: ProductionHistory = { leaves: [...source.leaves, ...inserted.map((output) => output.leaf)],
      outputs: [...source.outputs, ...inserted], spent: new Set(expectedNullifiers), tipHash: blockHash, transacts: [] };
    const payment = inserted[0];
    const change = inserted[1];
    if (payment === undefined || change === undefined) throw new Error('TEST_OUTPUTS');
    assert.equal(recipient.open(payment, asset)?.value, 700n);
    assert.equal(wallet.open(payment, asset), null);
    assert.equal(wallet.open(change, asset)?.value, 400n);
    assert.equal(recipient.open(change, asset), null);
    const replacePayment = (to: Parameters<typeof sealNote>[1]['to'], value: bigint): ProductionHistory => {
      const note = sealNote(zk, { to, value, asset, e: 300n });
      const replacement = { ...payment, leaf: note.leaf, memo: '0x' + Buffer.from(note.memo).toString('hex') };
      return { ...landed, leaves: landed.leaves.map((leaf, index) => index === payment.index ? replacement.leaf : leaf),
        outputs: landed.outputs.map((output) => output.index === payment.index ? replacement : output) };
    };
    for (const [label, invalid] of [
      ['wrong recipient', replacePayment(keys, 700n)],
      ['wrong amount', replacePayment(evmPoolKeys(zk, new Uint8Array(32).fill(22)), 701n)],
      ['wrong memo', { ...landed, outputs: landed.outputs.map((output) => output.index === payment.index ? { ...output, memo: '0x' } : output) }],
      ['missing spent nullifier', { ...landed, spent: new Set(expectedNullifiers.slice(0, 1)) }],
      ['stale prefix', { ...landed, leaves: landed.leaves.map((leaf, index) => index === 0 ? leaf + 1n : leaf),
        outputs: landed.outputs.map((output) => output.index === 0 ? { ...output, leaf: output.leaf + 1n } : output) }],
      ['wrong tip', { ...landed, tipHash: history.tipHash }],
    ] satisfies readonly (readonly [string, ProductionHistory])[]) {
      effect = invalid;
      await assert.rejects(runtime.reconcile(), /EFFECT_UNVERIFIED/, label);
      assert.deepEqual(runtime.state(), { status: 'unknown', hash }, label);
      assert.equal(ledger.snapshot()[0]?.state.status, 'unknown', label);
      assert.equal(ledger.totals().reservedFeeWei, 20n, label);
      assert.equal(ledger.totals().spentFeeWei, 0n, label);
      await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/, label);
      assert.equal(sends, 1, label);
    }
    effect = landed;
    lateReorg = true;
    await assert.rejects(runtime.reconcile(), /EFFECT_UNVERIFIED/);
    assert.equal(ledger.snapshot()[0]?.state.status, 'unknown');
    assert.equal(ledger.totals().reservedFeeWei, 20n);
    lateReorg = false;
    canonical = true;
    await runtime.reconcile();
    assert.equal(runtime.state().status, 'confirmed');
    assert.equal(ledger.snapshot()[0]?.state.status, 'confirmed');
    assert.equal(ledger.totals().spentFeeWei, 6n);
    canonical = false;
    await assert.rejects(runtime.reconcile(), /REORG/);
    assert.deepEqual(runtime.state(), { status: 'unknown', hash });
    assert.equal(ledger.totals().reservedFeeWei, 20n);
    runtime.cancel();
    await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/);
    assert.equal(signs, 1);
    assert.equal(sends, 1);
  }
});
