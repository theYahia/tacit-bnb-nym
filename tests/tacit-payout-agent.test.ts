import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_AGENT_POLICY, evaluatePayoutPolicy, runAgentCycle } from '../scripts/tacit-payout-agent.ts';
import { makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

const zk = makeEvmPoolZk({ poseidon: poseidon2 });

test('payout agent policy enforces chain 97, nonzero pool, dry-run cap, and rejects over-cap payouts', () => {
  const ok = evaluatePayoutPolicy(DEFAULT_AGENT_POLICY);
  assert.equal(ok.approved, true);
  assert.equal(ok.chainId, 97n);
  assert.throws(() => evaluatePayoutPolicy({ ...DEFAULT_AGENT_POLICY, chainId: 56n }), /CHAIN_97/);
  assert.throws(() => evaluatePayoutPolicy({ ...DEFAULT_AGENT_POLICY, payoutWei: DEFAULT_AGENT_POLICY.maxPayoutWei + 1n }), /CAP_EXCEEDED/);
  assert.throws(() => evaluatePayoutPolicy({ ...DEFAULT_AGENT_POLICY, mode: 'execute' }), /DRY_RUN_ONLY/);
});

test('autonomous shielded payout agent verifies canonical root, builds real Groth16 proof, and opens 0 external TCP sockets', async () => {
  const blockHash = '0x' + 'aa'.repeat(32);
  const emptyRoot = zk.tree([]).root.toString(16).padStart(64, '0');
  const zeroIndex = '0'.repeat(64);
  const report = await runAgentCycle({
    policy: { ...DEFAULT_AGENT_POLICY, deployBlock: '0x1' },
    rpc: async (method) => {
      if (method === 'eth_chainId') return '0x61';
      if (method === 'eth_getBlockByNumber') return { hash: blockHash, number: '0x1' };
      if (method === 'eth_getLogs') return [];
      if (method === 'eth_call') return '0x' + emptyRoot + zeroIndex;
      throw new Error('UNEXPECTED_' + method);
    },
  });
  assert.equal(report.status, 'PASS');
  assert.equal(report.directNodeExternalSockets, 0);
  assert.equal(report.browserDirectRpcAttempts, 0);
  assert.equal(report.preparedAction.verifiedLocally, true);
  assert.equal(report.preparedAction.calldataSelector.length, 10);
  assert.ok(report.preparedAction.calldataBytes > 600);
  assert.match(report.preparedAction.proofSha256, /^[0-9a-f]{64}$/);
});
