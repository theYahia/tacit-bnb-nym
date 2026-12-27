import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { accountMinedReceipt, reconcileJournal, DENOMINATION } from '../src/bnb/safety.ts';
import type { JournalState } from '../src/bnb/safety.ts';

const hash = '0x' + 'a'.repeat(64);
function mined(status: string): Record<string, unknown> {
  return { transactionHash: hash, blockHash: '0x' + 'b'.repeat(64), status, blockNumber: '0x1',
    gasUsed: '0x10', effectiveGasPrice: '0x20', logs: [] };
}

test('mined crash recovery releases paid reservation before minimal remaining funding', async () => {
  const state: JournalState = { spentWei: '0', transactions: [{ hash, reservationWei: '1000' }] };
  let saves = 0;
  await reconcileJournal(state, async () => mined('0x1'), async () => { saves++; });
  assert.equal(state.spentWei, '512');
  assert.equal(state.transactions.filter((tx) => !tx.receipt).length, 0);
  const minimallyFundedBalance = DENOMINATION + 100n;
  const remainingHeld = state.transactions.filter((tx) => !tx.receipt).reduce((sum, tx) => sum + BigInt(tx.reservationWei), 0n);
  assert.ok(minimallyFundedBalance >= DENOMINATION + 100n + remainingHeld);
  assert.ok(minimallyFundedBalance < DENOMINATION + 100n + 1000n);
  accountMinedReceipt(state, state.transactions[0], mined('0x1'));
  assert.equal(state.spentWei, '512');
  assert.equal(saves, 1);
});

test('reconcile all hashes persists reverted fees even when another receipt is pending', async () => {
  const otherHash = '0x' + 'c'.repeat(64);
  const state: JournalState = { spentWei: '10', transactions: [
    { hash: otherHash, reservationWei: '1000' }, { hash, reservationWei: '1000' },
  ] };
  const reads: string[] = [];
  let savedSpent = '';
  await assert.rejects(reconcileJournal(state, async (id) => {
    reads.push(id); return id === hash ? mined('0x0') : null;
  }, async () => { savedSpent = state.spentWei; }), /pending/);
  assert.deepEqual(reads, [otherHash, hash]);
  assert.equal(savedSpent, '522');
  assert.equal(state.transactions[1].receipt?.status, '0x0');
  const reverted: JournalState = { spentWei: '0', transactions: [{ hash, reservationWei: '1000' }] };
  await assert.rejects(reconcileJournal(reverted, async () => mined('0x0'), async () => {}), /reverted/);
  assert.equal(reverted.spentWei, '512');
  await assert.rejects(reconcileJournal(reverted, async () => { throw new Error('must not re-read or broadcast'); }, async () => {}), /reverted/);
  assert.equal(reverted.spentWei, '512');
});

test('lock acquisition and explicit recovery never steal live, foreign or unknown owners', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
    import { tmpdir, hostname } from 'node:os';
    import { join } from 'node:path';
    import { spawnSync } from 'node:child_process';
    import { acquireRunLock, recoverRunLock, requireDeadLocalOwner } from './scripts/testnet-lock.mjs';
    const directory = await mkdtemp(join(tmpdir(), 'pool-lock-'));
    try {
      const release = await acquireRunLock(directory);
      await assert.rejects(acquireRunLock(directory), { code: 'EEXIST' });
      await assert.rejects(recoverRunLock(directory), /active/);
      await release();
      const owner = { schema:1,host:hostname(),pid:process.pid,token:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' };
      assert.throws(() => requireDeadLocalOwner({ ...owner, host:'foreign-host' }), /Unknown/);
      assert.throws(() => requireDeadLocalOwner(owner, () => { throw Object.assign(new Error(), {code:'EPERM'}); }), /unknown/);
      await writeFile(join(directory,'execution.lock'), JSON.stringify(owner));
      await recoverRunLock(directory, () => { throw Object.assign(new Error(), {code:'ESRCH'}); });
      const next = await acquireRunLock(directory); await next();
      const child = spawnSync(process.execPath, ['--input-type=module','-e',
        "import { acquireRunLock } from './scripts/testnet-lock.mjs'; await acquireRunLock(process.argv[1]); process.exit(0);", directory], { encoding:'utf8' });
      assert.equal(child.status, 0, child.stderr);
      await assert.rejects(acquireRunLock(directory), {code:'EEXIST'});
      await recoverRunLock(directory);
      const afterCrash = await acquireRunLock(directory); await afterCrash();
      await writeFile(join(directory,'execution.lock'), '');
      await assert.rejects(recoverRunLock(directory));
      assert.equal(await readFile(join(directory,'execution.lock'),'utf8'), '');
    } finally { await rm(directory, { recursive:true,force:true }); }
  `], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
});
