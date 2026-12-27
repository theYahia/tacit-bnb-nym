// OS/Node-level TCP socket egress audit using node:diagnostics_channel
// (`net.client.socket`). Proves programmatically that protected fail-closed
// transport and direct-guard checks open ZERO outbound TCP sockets to
// bsc-testnet-rpc.publicnode.com or api64.ipify.org.
//
// Usage: node --experimental-strip-types scripts/node-socket-audit.mjs

import assert from 'node:assert/strict';
import diagnosticsChannel from 'node:diagnostics_channel';
import { directAllowed } from '../src/protected/guard.ts';
import { createOwnedProtectedTransport, TESTNET_ECHO, TESTNET_RPC } from '../src/protected/transport.ts';

const observedSockets = [];
const channel = diagnosticsChannel.channel('net.client.socket');
const onSocket = (message) => {
  const sock = message?.socket;
  observedSockets.push({
    host: sock?._host ?? sock?.remoteAddress ?? 'unknown',
    port: sock?.remotePort ?? null,
  });
};
channel.subscribe(onSocket);

try {
  // 1. Direct guard refuses both BSC97 RPC and echo destinations synchronously.
  assert.equal(directAllowed(TESTNET_RPC, 'https://app.example'), false);
  assert.equal(directAllowed(`${TESTNET_ECHO}/?format=json`, 'https://app.example'), false);
  assert.equal(directAllowed('https://validator.nymtech.net/api/v1/nym-nodes', 'https://app.example'), true);
  assert.equal(directAllowed('/assets/transact.wasm', 'https://app.example'), true);

  // 2. Fail-closed owned transport refuses RPC and echo without opening any socket.
  const transport = createOwnedProtectedTransport(null, () => {
    throw new Error('WORKER_MUST_NOT_BE_CREATED');
  });
  await assert.rejects(transport.rpc('eth_chainId', []), /PROTECTED_LIVE_SCOPE_NOT_INSTALLED/);
  await assert.rejects(transport.echo(), /PROTECTED_SDK_CLOSED|Protected transport failed/);
  assert.equal(transport.state(), 'failed');

  const result = {
    schema: 'tacit-node-socket-audit/1',
    checkedAt: new Date().toISOString(),
    channel: 'net.client.socket',
    directGuardBlockedRpc: true,
    directGuardBlockedEcho: true,
    failClosedTransportLatched: true,
    outboundTcpSocketsOpened: observedSockets.length,
    observedSockets,
    status: observedSockets.length === 0 ? 'PASS' : 'FAIL',
  };
  console.log(JSON.stringify(result, null, 2));
  if (observedSockets.length !== 0) process.exitCode = 1;
} finally {
  channel.unsubscribe(onSocket);
}
