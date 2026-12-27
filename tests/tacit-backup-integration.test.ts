import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProductionPayoutPreparation } from '../src/protected/production-payout.ts';
import { ProductionPrivateWallet } from '../src/tacit/private-payout.ts';
import { PayoutRuntime } from '../src/protected/payout-runtime.ts';
import { ControlledSigner } from '../src/tacit/signer.ts';
import type { SignableTransaction } from '../src/tacit/signer.ts';
import { PublicReleaseLedger } from '../src/tacit/release-ledger.ts';
import { SigningAdmission } from '../src/tacit/signing-admission.ts';
import { encryptRecoveryRecord } from '../src/tacit/user-recovery.ts';
import type { RecoveryScope } from '../src/tacit/user-recovery.ts';
import type { protectedTacit } from '../src/protected/tacit.ts';
import type { PrivatePayoutBuild } from '../src/tacit/private-payout.ts';
import type { ProductionHistory } from '../src/tacit/production-core.ts';
import { makeEvmPoolZk, extDataHash, poolAsset, publicAmount } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

const pool = '0x' + '12'.repeat(20);
const sender = '0x' + 'aa'.repeat(20);
const recipient = '0x' + '56'.repeat(20);
const hash = '0x' + 'bb'.repeat(32);
const block = '0x' + 'cc'.repeat(32);
const zero = '0x' + '00'.repeat(20);
const password = 'synthetic-integration-passphrase';
const scope: RecoveryScope = { chainId: '97', pool, runtimeHash: block, artifactHash: hash,
  applicationReleaseHash: '0x' + 'dd'.repeat(32), executionPolicyHash: '0x' + 'ee'.repeat(32) };

function fixture(mode: 'success' | 'missing-ack' | 'writer-failure' | 'wrong-readback' | 'cancel-sign') {
  const leaves = [11n, 12n];
  const tree = makeEvmPoolZk({ poseidon: (values: readonly bigint[]): bigint => poseidon2(values) });
  const root = tree.tree(leaves).root.toString();
  const ext = { recipient, extAmount: -700n, relayer: zero, fee: 0n, memo0: '0x', memo1: '0x' };
  const signals = [root, root, root, '2', publicAmount(-700n, 0n).toString(),
    extDataHash({ chainId: 97n, pool, ...ext }).toString(), poolAsset({ chainId: 97n, pool, token: zero }).toString(), '7', '8', '0', '0'];
  const history: ProductionHistory = { leaves, outputs: [], spent: new Set(), tipHash: block, transacts: [] };
  const build: PrivatePayoutBuild = { request: { asset: BigInt(signals[6] ?? '0'), leaves, inputs: [], outputs: [],
    extAmount: -700n, fee: 0n, extDataHash: BigInt(signals[5] ?? '0') }, quote: { balanceWei: 700n, feeWei: 0n, changeWei: 0n },
    extData: ext, publicSignals: signals, verifyEffect(): boolean { return false; } };
  const wallet = new ProductionPrivateWallet(new Uint8Array(32).fill(1));
  Reflect.set(wallet, 'build', (): PrivatePayoutBuild => build);
  const api: typeof protectedTacit = { signing: 'blocked', async authenticate(): Promise<void> {}, cancel(): void {}, status(): 'idle' { return 'idle'; },
    async recover(): Promise<never> { throw new Error('UNUSED'); }, async preparePayment(): Promise<never> { throw new Error('UNUSED'); },
    async prepareExit(_config, builder) { builder(history); return { wire: new Uint8Array(256), publicSignals: signals }; },
    async history(): Promise<ProductionHistory> { return history; }, async prove(): Promise<never> { throw new Error('UNUSED'); } };
  const caps = { chainId: '97', sender, allowedRecipients: [pool], allowDeployment: false,
    maxGas: 100n, maxGasPrice: 10n, maxValue: 0n, maxFee: 1000n, totalFee: 1000n, totalValue: 0n, maxTransactions: 1 };
  const records = new Map<string, string>();
  const anchors = new Map<string, string>();
  const ledger = new PublicReleaseLedger({ getItem: key => records.get(key) ?? null, setItem: (key, value) => { records.set(key, value); } },
    { chainId: '97', pool, release: 'integration' }, caps, { assertExclusive(): void {},
      readAnchor: key => anchors.get(key) ?? null, writeAnchor: (key, value) => { anchors.set(key, value); } });
  const transaction = { chainId: '97', sender, to: pool, nonce: '0', value: '0', gasLimit: '10', pricing: { type: 'legacy', gasPrice: '2' } } satisfies Omit<SignableTransaction, 'data'>;
  let signed: SignableTransaction = { ...transaction, data: '0x' };
  const calls: string[] = [];
  let runtime: PayoutRuntime;
  const signer = new ControlledSigner({ async readBalance(): Promise<bigint> { return 100n; },
    async sign(tx): Promise<string> { calls.push('sign'); signed = tx; if (mode === 'cancel-sign') runtime.cancel(); return '0x1234'; },
    async inspectSigned() { calls.push('inspect'); return { transaction: signed, hash }; } }, caps, ledger);
  const markers = new Map<string, string>();
  const admission = new SigningAdmission({ locks: { async request(name, options, callback) { return await callback({ name, mode: options.mode }); } },
    storage: { getItem: key => markers.get(key) ?? null, setItem: (key, value) => { markers.set(key, value); } } });
  runtime = new PayoutRuntime(new ProductionPayoutPreparation(api, wallet,
    { pool, feeWei: 0n, fromBlock: '0x0', headSelector: '0x12345678', transactTopic: '0x' + '78'.repeat(32) },
    { signer, operationId: 'integration', transaction, recoveryScope: scope, admission,
      async qualifyScope(): Promise<void> { calls.push('qualify'); },
      async saveSigned(record) { calls.push('signed-write'); if (mode === 'writer-failure') throw new Error('WRITE_FAILED');
        const material = mode === 'wrong-readback' ? { ...record, operation: 'foreign' } : record;
        return { ciphertext: await encryptRecoveryRecord(material, password), passphrase: password, userConfirmedIndependentBackup: true }; },
      dependencies: { hashSigned: (): string => hash, async sendRaw(): Promise<string> { calls.push('send'); return hash; },
        async readReceipt(): Promise<null> { return null; }, async readBlockHash(): Promise<string> { return block; } },
      async readEffect() { return { history, publicExit: null }; } }));
  return { runtime, calls };
}

test('retained preparation owns exact backup and sole signing attempt', async (): Promise<void> => {
  for (const mode of ['success', 'missing-ack', 'writer-failure', 'wrong-readback', 'cancel-sign'] satisfies readonly Parameters<typeof fixture>[0][]) {
    const { runtime, calls } = fixture(mode);
    await runtime.prepare({ recipient, amount: '0.0000000000000007', amountWei: 700n }, 'exit');
    const backup = runtime.operationBackup();
    assert.notEqual(backup, null);
    if (backup === null) throw new Error('TEST_BACKUP');
    if (mode !== 'missing-ack') {
      const exported = await backup.export(password);
      await backup.acknowledge({ ciphertext: exported.ciphertext, passphrase: password, userConfirmedIndependentBackup: true });
    }
    if (mode === 'success') await runtime.execute(); else await assert.rejects(runtime.execute());
    assert.equal(calls.filter(value => value === 'sign').length, mode === 'missing-ack' ? 0 : 1, mode);
    assert.equal(calls.filter(value => value === 'send').length, mode === 'success' ? 1 : 0, mode);
    if (mode === 'success') assert.ok(calls.indexOf('signed-write') < calls.indexOf('send'));
    assert.equal(runtime.state().status, 'unknown');
    await assert.rejects(runtime.execute(), /EXECUTION_BLOCKED/);
  }
});
