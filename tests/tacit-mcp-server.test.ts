import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleMcpRequest, MCP_TOOLS } from '../scripts/tacit-mcp-server.ts';
import { validateProxyPayload } from '../scripts/nym-rpc-proxy.ts';

test('MCP server handles initialize, tools/list, policy evaluation, Multicall3 encoding, and egress boundaries', async () => {
  const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.ok(init && typeof init.result === 'object' && init.result !== null);
  assert.equal((init.result as { protocolVersion: string }).protocolVersion, '2024-11-05');

  const list = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(((list?.result as { tools: unknown[] }).tools).length, MCP_TOOLS.length);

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
