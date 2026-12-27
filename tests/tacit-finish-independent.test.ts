import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserProofWorker } from '../src/tacit/proof-worker.ts';
import type { ProofWorkerPort } from '../src/tacit/proof-worker.ts';
import { ControlledSigner } from '../src/tacit/signer.ts';
import type { SignableTransaction, SignerCaps } from '../src/tacit/signer.ts';
import { PublicReleaseLedger } from '../src/tacit/release-ledger.ts';
import type { PublicJournalStorage, PublicStorageGuard } from '../src/tacit/journal.ts';

const sender = `0x${'a'.repeat(40)}`;
const recipient = `0x${'b'.repeat(40)}`;
const hash = `0x${'c'.repeat(64)}`;
const blockHash = `0x${'d'.repeat(64)}`;
const caps: SignerCaps = { chainId: '1337', sender, allowedRecipients: [recipient], allowDeployment: false,
  maxGas: 100n, maxGasPrice: 10n, maxValue: 1000n, maxFee: 1000n, totalFee: 1000n, totalValue: 1000n, maxTransactions: 4 };
const transaction: SignableTransaction = { chainId: '1337', sender, to: recipient, nonce: '0', value: '100', gasLimit: '10',
  pricing: { type: 'eip1559', maxFeePerGas: '3', maxPriorityFeePerGas: '1' }, data: '0x' };

function fixture(): { readonly ledger: PublicReleaseLedger; readonly records: Map<string, string>;
  readonly anchors: Map<string, string>; readonly storage: PublicJournalStorage; readonly guard: PublicStorageGuard;
  readonly loseOwnership: () => void } {
  const records = new Map<string, string>();
  const anchors = new Map<string, string>();
  let exclusive = true;
  const storage: PublicJournalStorage = { getItem: (key) => records.get(key) ?? null, setItem: (key, value) => { records.set(key, value); } };
  const guard: PublicStorageGuard = { assertExclusive: () => { if (!exclusive) throw new Error('OWNERSHIP_LOST'); },
    readAnchor: (key) => anchors.get(key) ?? null, writeAnchor: (key, value) => { anchors.set(key, value); } };
  return { ledger: new PublicReleaseLedger(storage, { chainId: '1337', pool: recipient, release: 'independent-e' }, caps, guard),
    records, anchors, storage, guard, loseOwnership: () => { exclusive = false; } };
}

class Port implements ProofWorkerPort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly posts: unknown[] = [];
  terminated = false;
  postMessage(message: unknown): void { this.posts.push(message); }
  terminate(): void { this.terminated = true; }
  emit(message: unknown): void { this.onmessage?.(new MessageEvent('message', { data: structuredClone(message) })); }
}

test('finish E: lease lost during balance RPC refuses before sign', async () => {
  const f = fixture();
  let signs = 0;
  const signer = new ControlledSigner({ readBalance: async () => { f.loseOwnership(); return 1000n; },
    sign: async () => { signs++; return '0x12'; }, inspectSigned: async () => ({ transaction, hash }) }, caps, f.ledger);
  await assert.rejects(signer.prepare('send', 'positive', transaction), /OWNERSHIP_LOST/);
  assert.equal(signs, 0);
  assert.equal(f.records.size, 0);
});

test('finish E: EIP1559 balance uses max fee not priority fee', async () => {
  const f = fixture();
  let signs = 0;
  const signer = new ControlledSigner({ readBalance: async () => 129n,
    sign: async () => { signs++; return '0x12'; }, inspectSigned: async () => ({ transaction, hash }) }, caps, f.ledger);
  await assert.rejects(signer.prepare('send', 'positive', transaction), /INSUFFICIENT_BALANCE/);
  assert.equal(signs, 0);
});

test('finish E: failed sign quarantines retry even without a ledger entry', async () => {
  const f = fixture();
  let signs = 0;
  const signer = new ControlledSigner({ readBalance: async () => 1000n,
    sign: async () => { if (++signs === 1) throw new Error('SYNTHETIC_SIGN_REJECTION'); return '0x12'; },
    inspectSigned: async () => ({ transaction, hash }) }, caps, f.ledger);
  await assert.rejects(signer.prepare('send', 'positive', transaction), /SIGN_REJECTION/);
  assert.equal(f.ledger.snapshot().length, 0);
  await assert.rejects(signer.prepare('send', 'positive', transaction), /USER_OPERATION_UNRESOLVED/);
  assert.equal(signs, 1);
});

test('finish E: record/anchor crash gap quarantines same-instance and reconstructed ledger', () => {
  const f = fixture();
  const broken = new PublicReleaseLedger(f.storage, { chainId: '1337', pool: recipient, release: 'independent-e' }, caps,
    { ...f.guard, writeAnchor: () => { throw new Error('SYNTHETIC_ANCHOR_FAILURE'); } });
  const { data: _data, ...publicTransaction } = transaction;
  assert.throws(() => broken.reserve('send', 'positive', publicTransaction, hash), /ANCHOR_FAILURE/);
  assert.throws(() => broken.snapshot(), /ROLLBACK_OR_EVICTION/);
  assert.throws(() => new PublicReleaseLedger(f.storage, { chainId: '1337', pool: recipient, release: 'independent-e' }, caps, f.guard), /ROLLBACK_OR_EVICTION/);
});

test('finish E: successful negative followed by reorg restores full value and fee budget', async () => {
  const f = fixture();
  const { data: _data, ...publicTransaction } = transaction;
  f.ledger.reserve('negative', 'negative', publicTransaction, hash);
  await f.ledger.persist('negative', { status: 'confirmed', hash, reservationWei: '30', blockHash, blockNumber: '0x1', feeWei: '6' });
  assert.throws(() => f.ledger.assertCanPrepare({ ...publicTransaction, nonce: '1' }), /UNRECONCILED_OR_FAILED/);
  await f.ledger.persist('negative', { status: 'unknown', hash, reservationWei: '30' });
  assert.deepEqual(f.ledger.totals(), { spentFeeWei: 0n, reservedFeeWei: 30n, sentValueWei: 0n, reservedValueWei: 100n });
  assert.throws(() => f.ledger.assertConservation([]), /BALANCE_UNKNOWN/);
});

test('finish E: authentication cancelled after ready cannot report success', async () => {
  const port = new Port();
  const worker = new BrowserProofWorker(() => port);
  const result = worker.authenticate();
  port.emit({ type: 'ready' });
  worker.cancel();
  await assert.rejects(result, /PROOF_CANCELLED/);
  assert.equal(port.terminated, true);
});

test('finish E: sparse expected public signals refuse before worker creation', async () => {
  let creations = 0;
  const worker = new BrowserProofWorker(() => { creations++; return new Port(); }, 50);
  await assert.rejects(worker.prove(new Array<string>(11), new Array<string>(11), async () => true), /PROOF_SIGNALS_INVALID/);
  assert.equal(creations, 0);
});

test('finish E: sparse worker public signals cannot bypass exact binding', async () => {
  const port = new Port();
  const worker = new BrowserProofWorker(() => port);
  const result = worker.prove({}, Array<string>(11).fill('0'), async () => true);
  port.emit({ type: 'ready' });
  port.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: new Array<string>(11) });
  await assert.rejects(result, /PROOF_RESULT_INVALID/);
  assert.equal(port.terminated, true);
});

test('finish E: cancellation while final state check waits cannot release completed proof', async () => {
  const port = new Port();
  const worker = new BrowserProofWorker(() => port);
  const checking = Promise.withResolvers<void>();
  const current = Promise.withResolvers<boolean>();
  const result = worker.prove({}, Array<string>(11).fill('0'), async () => { checking.resolve(); return await current.promise; });
  port.emit({ type: 'ready' });
  port.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: Array<string>(11).fill('0') });
  await checking.promise;
  worker.cancel();
  await assert.rejects(result, /PROOF_CANCELLED/);
  current.resolve(true);
  assert.equal(port.terminated, true);
});
