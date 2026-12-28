import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BSC97_BEP20_CHECKPOINT } from '../src/bsc97/bep20-checkpoint.ts';
import { handleMcpRequest, MCP_TOOLS } from '../scripts/tacit-mcp-server.ts';
import { validateProxyPayload } from '../scripts/nym-rpc-proxy.ts';

test('MCP server exposes 9 tools and handles policy, Multicall3, egress, and anonymous Agent P2P flow end-to-end', async () => {
  const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.ok(init && typeof init.result === 'object' && init.result !== null);
  assert.equal((init.result as { protocolVersion: string }).protocolVersion, '2024-11-05');

  const list = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(((list?.result as { tools: unknown[] }).tools).length, 9);
  assert.equal(MCP_TOOLS.length, 9);

  // Policy pass
  const polOk = await handleMcpRequest({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'nym_bsc_evaluate_policy', arguments: { payoutWei: '1000000000000000' } },
  });
  const polOkText = ((polOk?.result as { content: { text: string }[] }).content[0]).text;
  assert.equal(JSON.parse(polOkText).approved, true);

  // Policy cap exceeded returns structured MCP tool error
  const polDeny = await handleMcpRequest({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'nym_bsc_evaluate_policy', arguments: { payoutWei: '99999999999999999999' } },
  });
  assert.equal((polDeny?.result as { isError: boolean }).isError, true);

  // Multicall3 payload builder
  const mc = await handleMcpRequest({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'nym_bsc_build_multicall3', arguments: {} },
  });
  const mcData = JSON.parse(((mc?.result as { content: { text: string }[] }).content[0]).text) as { callCount: number; singleRoundTripCalldata: string };
  assert.equal(mcData.callCount, 5);
  assert.ok(mcData.singleRoundTripCalldata.startsWith('0x82ad56cb'));

  // Egress boundaries include 9 vectors + opBNB
  const eg = await handleMcpRequest({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'nym_bsc_egress_boundaries', arguments: {} },
  });
  const egData = JSON.parse(((eg?.result as { content: { text: string }[] }).content[0]).text) as { guardVectors: string[]; supportedNetworks: Record<string, unknown> };
  assert.equal(egData.guardVectors.length, 9);
  assert.ok('opbnb-testnet' in egData.supportedNetworks);

  // Agent P2P: create stealth identity -> create invoice -> private Groth16 pay -> stateless verify receipt!
  const idResp = await handleMcpRequest({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'nym_agent_create_identity', arguments: { backupPassphrase: 'agent-secret-passphrase' } },
  });
  const idData = JSON.parse(((idResp?.result as { content: { text: string }[] }).content[0]).text) as { address: string; encryptedEnvelope: string; publicEvmAddressExposed: boolean };
  assert.match(idData.address, /^bp1[023456789acdefghjklmnpqrstuvwxyz]{100,220}$/);
  assert.equal(idData.publicEvmAddressExposed, false);
  assert.ok(idData.encryptedEnvelope.includes('"kdf":"pbkdf2"'));

  const invResp = await handleMcpRequest({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'nym_agent_create_invoice', arguments: { assetSymbol: 'tUSD', amount: '5', memo: 'mcp-tool-call', to: idData.address } },
  });
  const invData = JSON.parse(((invResp?.result as { content: { text: string }[] }).content[0]).text) as { uri: string; invoice: { to: string; amountWei: string } };
  assert.ok(invData.uri.startsWith('tacit://pay?'));
  assert.equal(invData.invoice.to, idData.address);
  assert.equal(invData.invoice.amountWei, '5000000000000000000');

  const payResp = await handleMcpRequest({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'nym_agent_pay_private', arguments: { assetSymbol: 'tUSD', amount: '5', memo: 'mcp-tool-call' } },
  });
  const payData = JSON.parse(((payResp?.result as { content: { text: string }[] }).content[0]).text) as {
    summary: { status: string; directNodeExternalSockets: number; settlement: { groth16VerifiedLocally: boolean } };
    receipt: Record<string, unknown>;
  };
  assert.equal(payData.summary.status, 'PASS');
  assert.equal(payData.summary.directNodeExternalSockets, 0);
  assert.equal(payData.summary.settlement.groth16VerifiedLocally, true);

  const verResp = await handleMcpRequest({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'nym_agent_verify_receipt', arguments: { receipt: payData.receipt } },
  });
  const verData = JSON.parse(((verResp?.result as { content: { text: string }[] }).content[0]).text) as { valid: boolean; unlocked: boolean; verifiedAmountWei: string; onChainConfirmed: boolean };
  assert.equal(verData.valid, true);
  assert.equal(verData.unlocked, true);
  assert.equal(verData.verifiedAmountWei, '5000000000000000000');
  assert.equal(verData.onChainConfirmed, false);

  // Red-team edge cases: non-object request, unsupported asset, short passphrase, array receipt, BEP-20 Multicall3 root
  const nullResp = await handleMcpRequest(null);
  assert.equal((nullResp?.error as { code: number }).code, -32600);

  const badAsset = await handleMcpRequest({
    jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'nym_agent_create_invoice', arguments: { assetSymbol: 'ETH', amount: '5' } },
  });
  assert.equal((badAsset?.result as { isError: boolean }).isError, true);

  const missingAmount = await handleMcpRequest({
    jsonrpc: '2.0', id: 12, method: 'tools/call',
    params: { name: 'nym_agent_create_invoice', arguments: { assetSymbol: 'tUSD' } },
  });
  assert.equal((missingAmount?.result as { isError: boolean }).isError, true);

  const shortPass = await handleMcpRequest({
    jsonrpc: '2.0', id: 13, method: 'tools/call',
    params: { name: 'nym_agent_create_identity', arguments: { backupPassphrase: '123' } },
  });
  assert.equal((shortPass?.result as { isError: boolean }).isError, true);

  const arrayReceipt = await handleMcpRequest({
    jsonrpc: '2.0', id: 14, method: 'tools/call',
    params: { name: 'nym_agent_verify_receipt', arguments: { receipt: [] } },
  });
  assert.equal((arrayReceipt?.result as { isError: boolean }).isError, true);

  const mcBep20 = await handleMcpRequest({
    jsonrpc: '2.0', id: 15, method: 'tools/call',
    params: {
      name: 'nym_bsc_build_multicall3',
      arguments: {
        pool: BSC97_BEP20_CHECKPOINT.pool,
        tokenAddress: BSC97_BEP20_CHECKPOINT.bep20Contract,
      },
    },
  });
  const mcBep20Data = JSON.parse(((mcBep20?.result as { content: { text: string }[] }).content[0]).text) as { checkpointRoot: string; singleRoundTripCalldata: string };
  assert.equal(mcBep20Data.checkpointRoot, BSC97_BEP20_CHECKPOINT.root);
  assert.ok(mcBep20Data.singleRoundTripCalldata.includes(BSC97_BEP20_CHECKPOINT.root.slice(2)));
});

test('Nym RPC proxy payload validator handles single and batch JSON-RPC requests safely', () => {
  assert.equal(validateProxyPayload({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }).ok, true);
  const batch = validateProxyPayload([
    { jsonrpc: '2.0', id: 1, method: 'eth_chainId' },
    { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber' },
  ]);
  assert.equal(batch.ok, true);
  if (batch.ok) { assert.equal(batch.batch, true); assert.equal(batch.items.length, 2); }
  assert.equal(validateProxyPayload([]).ok, false);
  assert.equal(validateProxyPayload({ id: 1 }).ok, false);
});
