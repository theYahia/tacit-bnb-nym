import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionStorageAuthority } from '../src/tacit/journal.ts';
import { PublicReleaseLedger } from '../src/tacit/release-ledger.ts';
import type { ReleaseCaps } from '../src/tacit/release-ledger.ts';
import { ControlledSigner } from '../src/tacit/signer.ts';
import type { SignableTransaction } from '../src/tacit/signer.ts';

const sender = `0x${'a'.repeat(40)}`;
const pool = `0x${'b'.repeat(40)}`;
const hash = `0x${'c'.repeat(64)}`;
const priorHash = `0x${'d'.repeat(64)}`;
const blockHash = `0x${'e'.repeat(64)}`;
const scope = { chainId: '1337', pool, release: 'boundary-test' };
const caps: ReleaseCaps = { maxGas: 100n, maxGasPrice: 10n, maxValue: 100n, maxFee: 1000n,
  totalFee: 10000n, totalValue: 1000n, maxTransactions: 10 };
const transaction: SignableTransaction = { chainId: '1337', sender, to: pool, nonce: '1', value: '0',
  gasLimit: '10', pricing: { type: 'legacy', gasPrice: '2' }, data: '0x' };

function setup(): { readonly authority: SessionStorageAuthority; readonly ledger: PublicReleaseLedger;
  readonly records: Map<string, string>; readonly release: () => void } {
  const authority = new SessionStorageAuthority();
  const lease = authority.acquire();
  const records = new Map<string, string>();
  const storage = { getItem: (key: string): string | null => records.get(key) ?? null,
    setItem: (key: string, value: string): void => { records.set(key, value); } };
  return { authority, ledger: new PublicReleaseLedger(storage, scope, caps, lease.guard), records, release: lease.release };
}

test('operation occupied during balance await is rejected before signing', async () => {
  const { authority, ledger } = setup();
  let signs = 0;
  const signer = new ControlledSigner({
    readBalance: async (): Promise<bigint> => {
      const { data: _data, ...publicTransaction } = transaction;
      ledger.reserve('payment', 'positive', { ...publicTransaction, nonce: '0' }, priorHash);
      await ledger.persist('payment', { status: 'confirmed', hash: priorHash, reservationWei: '20',
        blockHash, blockNumber: '0x1', feeWei: '6' });
      return 1000n;
    },
    sign: async (): Promise<string> => { signs++; return '0x1234'; },
    inspectSigned: async () => ({ transaction, hash }),
  }, { ...caps, chainId: '1337', sender, allowedRecipients: [pool], allowDeployment: false }, ledger);
  try {
    await assert.rejects(signer.prepare('payment', 'positive', transaction), /INVALID_RELEASE_OPERATION/);
    assert.equal(signs, 0, 'duplicate operation must not produce signed bytes');
    assert.equal(ledger.snapshot().length, 1);
  } finally { authority.close(); }
});

test('lease lost during balance await blocks signing and all later preparation', async () => {
  const { authority, ledger, release } = setup();
  let signs = 0;
  const signer = new ControlledSigner({
    readBalance: async (): Promise<bigint> => { release(); return 1000n; },
    sign: async (): Promise<string> => { signs++; return '0x1234'; },
    inspectSigned: async () => ({ transaction, hash }),
  }, { ...caps, chainId: '1337', sender, allowedRecipients: [pool], allowDeployment: false }, ledger);
  try {
    await assert.rejects(signer.prepare('payment', 'positive', transaction), /SESSION_OWNERSHIP_LOST/);
    await assert.rejects(signer.prepare('next', 'positive', transaction), /SESSION_OWNERSHIP_LOST/);
    assert.equal(signs, 0);
  } finally { authority.close(); }
});

test('new process session cannot authenticate retained release records for signing', () => {
  const { authority, ledger, records } = setup();
  const { data: _data, ...publicTransaction } = transaction;
  ledger.reserve('payment', 'positive', publicTransaction, hash);
  authority.close();
  const nextAuthority = new SessionStorageAuthority();
  const lease = nextAuthority.acquire();
  try {
    assert.throws(() => new PublicReleaseLedger({
      getItem: (key: string): string | null => records.get(key) ?? null,
      setItem: (key: string, value: string): void => { records.set(key, value); },
    }, scope, caps, lease.guard), /STORAGE_ROLLBACK_OR_EVICTION/);
    assert.equal(records.size, 1);
  } finally { nextAuthority.close(); }
});
