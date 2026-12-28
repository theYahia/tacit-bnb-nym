// Autonomous BNB Shielded Payout Agent (Nym Mixnet Only).
// Demonstrates the "Agents" pillar of the Nym track ("Network Privacy for
// Wallets, Apps and Agents"):
//   1. Monitors the Sourcify-verified BSC Testnet (chain 97) TacitEvmPool
//      strictly through the Nym mixnet (0 direct Node TCP sockets via
//      node:diagnostics_channel + 0 direct browser RPC attempts under CSP).
//   2. Verifies canonical Poseidon Merkle root & nullifiers via chunked scan.
//   3. Evaluates a declarative payout policy (caps, allowlisted pool/chain).
//   4. Generates + verifies a real Groth16 BN254 proof locally and encodes
//      TacitEvmPool.transact(...) calldata (dry-run by default; zero tBNB spent).
//
// Usage:
//   npm run agent:demo
//   node --experimental-strip-types scripts/tacit-payout-agent.ts --offline-selftest

import { createHash, randomBytes } from 'node:crypto';
import diagnosticsChannel from 'node:diagnostics_channel';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import { createServer } from 'vite';
import { curves, groth16 } from '../vendor/tacit/snarkjs-browser.js';
import { makeEvmPoolZk, poolAsset, extDataHash } from '../vendor/tacit/dapp/evm-pool-zk.js';
import type { PrivateZkOptions } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote } from '../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import { encodeProductionProof } from '../src/tacit/production-artifacts.ts';
import { ProductionTacitCore } from '../src/tacit/production-core.ts';
import { BSC97_POOL_CHECKPOINT } from '../src/bsc97/pool-checkpoint.ts';
import type { PrivatePayoutBuild } from '../src/tacit/private-payout.ts';
import { PAYOUT_TRANSACT_TOPIC, payoutCalldata } from '../src/protected/production-payout.ts';
import { PROTECTED_CSP } from '../src/protected/csp.ts';
import { OPBNB_TESTNET_RPCS, TESTNET_ECHO, TESTNET_RPCS } from '../src/protected/transport.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ZERO = '0x0000000000000000000000000000000000000000';
const SCALAR = 115792089237316195423570985008687907852837564279074904382605163141518161494337n;

export interface AgentPolicy {
  readonly chainId: bigint;
  readonly pool: string;
  readonly deployBlock: string;
  readonly headSelector: string;
  readonly payoutWei: bigint;
  readonly maxPayoutWei: bigint;
  readonly mode: string;
}

export interface AgentReport {
  readonly schema: 'tacit-nym-payout-agent/1';
  readonly completedAt: string;
  readonly mode: string;
  readonly chainId: 97;
  readonly pool: string;
  readonly route: 'nym-mixnet-only';
  readonly directNodeExternalSockets: number;
  readonly browserDirectRpcAttempts: number;
  readonly auditedWorkerTargets?: number;
  readonly poolState: {
    readonly leaves: number;
    readonly transactEvents: number;
    readonly nullifiers: number;
    readonly canonicalRoot: string;
    readonly scanMs: number;
  };
  readonly preparedAction: {
    readonly kind: 'shielded_deposit';
    readonly amountWei: string;
    readonly proveMs: number;
    readonly verifiedLocally: boolean;
    readonly proofSha256: string;
    readonly calldataBytes: number;
    readonly calldataSelector: string;
    readonly newMerkleRoot: string;
    readonly ephemeralRecipientPrefix: string;
  };
  readonly status: 'PASS' | 'LEAK_DETECTED';
}

export const DEFAULT_AGENT_POLICY: AgentPolicy = Object.freeze({
  chainId: 97n,
  pool: '0x1ec65568986f5379a4e9f41696fda1849e4cbaf3',
  deployBlock: '0x8ff90f1',
  headSelector: '0x8f7dcfa3',
  payoutWei: 1_000_000_000_000_000n, // 0.001 tBNB
  maxPayoutWei: 10_000_000_000_000_000n, // 0.01 tBNB hard policy ceiling
  mode: 'dry-run',
});

const zk = makeEvmPoolZk<PrivateZkOptions>({
  poseidon(values): bigint {
    switch (values.length) {
      case 2: return poseidon2(values);
      case 3: return poseidon3(values);
      case 4: return poseidon4(values);
      case 5: return poseidon5(values);
      case 7: return poseidon7(values);
      default: throw new Error('POSEIDON_ARITY');
    }
  },
});

function hexOf(buf: Uint8Array): string {
  return '0x' + Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

function ephemeralScalar(): bigint {
  for (;;) {
    let scalar = 0n;
    for (const byte of randomBytes(32)) scalar = scalar * 256n + BigInt(byte);
    if (scalar > 0n && scalar < SCALAR) return scalar;
  }
}

export function evaluatePayoutPolicy(policy: AgentPolicy): {
  readonly approved: true;
  readonly chainId: 97n;
  readonly pool: string;
  readonly payoutWei: bigint;
} {
  if (policy.chainId !== 97n) throw new Error('AGENT_POLICY_CHAIN_97_REQUIRED');
  if (!/^0x[0-9a-fA-F]{40}$/.test(policy.pool) || BigInt(policy.pool) === 0n) throw new Error('AGENT_POLICY_POOL_INVALID');
  if (typeof policy.payoutWei !== 'bigint' || policy.payoutWei <= 0n) throw new Error('AGENT_POLICY_AMOUNT_INVALID');
  if (policy.payoutWei > policy.maxPayoutWei) throw new Error('AGENT_POLICY_CAP_EXCEEDED');
  if (policy.mode !== 'dry-run') throw new Error('AGENT_POLICY_DRY_RUN_ONLY');
  return Object.freeze({ approved: true, chainId: 97n, pool: policy.pool.toLowerCase(), payoutWei: policy.payoutWei });
}

async function proveDepositLocal(
  leaves: readonly bigint[],
  approved: { readonly chainId: 97n; readonly pool: string; readonly payoutWei: bigint },
): Promise<{
  readonly proveMs: number;
  readonly verifiedLocally: true;
  readonly proofSha256: string;
  readonly calldataBytes: number;
  readonly calldataSelector: string;
  readonly newMerkleRoot: string;
  readonly ephemeralRecipientPrefix: string;
}> {
  const [wasmBuf, zkeyBuf, vkRaw] = await Promise.all([
    readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact.wasm')),
    readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact_final.zkey')),
    readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact_vk.json'), 'utf8'),
  ]);
  const wasm = new Uint8Array(wasmBuf.buffer, wasmBuf.byteOffset, wasmBuf.byteLength);
  const zkey = new Uint8Array(zkeyBuf.buffer, zkeyBuf.byteOffset, zkeyBuf.byteLength);
  const vk: unknown = JSON.parse(vkRaw);

  const seed = new Uint8Array(randomBytes(32));
  const recipientKeys = evmPoolKeys(zk, seed);
  seed.fill(0);

  const asset = poolAsset({ chainId: approved.chainId, pool: approved.pool, token: ZERO });
  const note = sealNote(zk, { to: recipientKeys, value: approved.payoutWei, asset, e: ephemeralScalar() });
  const extData = Object.freeze({
    recipient: ZERO,
    extAmount: approved.payoutWei,
    relayer: ZERO,
    fee: 0n,
    memo0: hexOf(note.memo),
    memo1: '0x',
  });
  const req = {
    asset,
    leaves: [...leaves],
    inputs: [null, null] as [null, null],
    outputs: [{ v: note.v, npk: note.npk, rho: note.rho }, null] as [{ v: bigint; npk: bigint; rho: bigint }, null],
    extAmount: approved.payoutWei,
    fee: 0n,
    extDataHash: extDataHash({ chainId: approved.chainId, pool: approved.pool, ...extData }),
  };
  const built = zk.buildWitness(req);
  const t0 = performance.now();
  const res = await groth16.fullProve(built.input, wasm, zkey, undefined, undefined, { singleThread: true });
  Reflect.set(globalThis, 'curve_bn128', await curves.getCurveFromName('bn128', { singleThread: true }));
  const ok = await groth16.verify(vk, res.publicSignals, res.proof);
  Reflect.set(globalThis, 'curve_bn128', null);
  if (!ok) throw new Error('AGENT_GROTH16_VERIFY_FAILED');
  const proof = { wire: encodeProductionProof(res.proof), publicSignals: Object.freeze([...res.publicSignals]) };
  const depositBuild: PrivatePayoutBuild = Object.freeze({
    request: Object.freeze(req),
    publicSignals: Object.freeze([...built.publicSignals]),
    quote: Object.freeze({ balanceWei: approved.payoutWei, feeWei: 0n, changeWei: 0n }),
    extData,
    verifyEffect: (): boolean => false,
  });
  const calldata = payoutCalldata(approved.pool, depositBuild, proof, approved.chainId);
  return {
    proveMs: Math.round(performance.now() - t0),
    verifiedLocally: true,
    proofSha256: createHash('sha256').update(proof.wire).digest('hex'),
    calldataBytes: (calldata.length - 2) / 2,
    calldataSelector: calldata.slice(0, 10),
    newMerkleRoot: '0x' + BigInt(res.publicSignals[2]).toString(16).padStart(64, '0'),
    ephemeralRecipientPrefix: recipientKeys.address.slice(0, 14) + '…',
  };
}

export async function runAgentCycle(input: {
  readonly rpc: (method: string, params: readonly unknown[]) => Promise<unknown>;
  readonly policy?: AgentPolicy;
  readonly directBrowserRpcAttempts?: number;
}): Promise<AgentReport> {
  const policy = input.policy ?? DEFAULT_AGENT_POLICY;
  const directBrowserRpcAttempts = input.directBrowserRpcAttempts ?? 0;
  const approved = evaluatePayoutPolicy(policy);
  const externalNodeSockets: { readonly host: string; readonly port: number | null }[] = [];
  const channel = diagnosticsChannel.channel('net.client.socket');
  const onSocket = (message: unknown): void => {
    const sock = typeof message === 'object' && message !== null ? Reflect.get(message, 'socket') : null;
    const host = typeof sock === 'object' && sock !== null
      ? String(Reflect.get(sock, '_host') ?? Reflect.get(sock, 'remoteAddress') ?? '')
      : '';
    const port = typeof sock === 'object' && sock !== null && typeof Reflect.get(sock, 'remotePort') === 'number'
      ? Number(Reflect.get(sock, 'remotePort'))
      : null;
    if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost' && host !== '') {
      externalNodeSockets.push({ host, port });
    }
  };
  channel.subscribe(onSocket);

  try {
    const t0 = performance.now();
    const chainId = String(await input.rpc('eth_chainId', []));
    if (chainId !== '0x61') throw new Error(`AGENT_WRONG_CHAIN:${chainId}`);
    const core = new ProductionTacitCore(() => { throw new Error('AGENT_USES_NODE_PROVER'); });
    const checkpoint = approved.pool === BSC97_POOL_CHECKPOINT.pool && policy.deployBlock === '0x8ff90f1'
      ? BSC97_POOL_CHECKPOINT
      : undefined;
    const history = await core.history(
      { pool: approved.pool, fromBlock: policy.deployBlock, headSelector: policy.headSelector, transactTopic: PAYOUT_TRANSACT_TOPIC },
      (method, params) => input.rpc(method, params),
      undefined,
      checkpoint ? { checkpoint } : undefined,
    );
    const scanMs = Math.round(performance.now() - t0);
    const proofReport = await proveDepositLocal(history.leaves, approved);

    return {
      schema: 'tacit-nym-payout-agent/1',
      completedAt: new Date().toISOString(),
      mode: policy.mode,
      chainId: 97,
      pool: approved.pool,
      route: 'nym-mixnet-only',
      directNodeExternalSockets: externalNodeSockets.length,
      browserDirectRpcAttempts: directBrowserRpcAttempts,
      poolState: {
        leaves: history.leaves.length,
        transactEvents: history.transacts.length,
        nullifiers: history.spent.size,
        canonicalRoot: '0x' + zk.tree(history.leaves).root.toString(16).padStart(64, '0'),
        scanMs,
      },
      preparedAction: {
        kind: 'shielded_deposit',
        amountWei: approved.payoutWei.toString(),
        ...proofReport,
      },
      status: externalNodeSockets.length === 0 && directBrowserRpcAttempts === 0 ? 'PASS' : 'LEAK_DETECTED',
    };
  } finally {
    channel.unsubscribe(onSocket);
  }
}

async function runCli(): Promise<void> {
  const offline = process.argv.includes('--offline-selftest');
  if (offline) {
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
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'PASS') process.exitCode = 1;
    return;
  }

  process.chdir(ROOT);
  const server = await createServer({ root: ROOT, configFile: resolve(ROOT, 'vite.config.ts'), server: { host: '127.0.0.1', port: 4179, strictPort: true, hmr: false } });
  let browser;
  let browserDirectRpcAttempts = 0;
  let auditedWorkerTargets = 0;
  const blockedOrigins = new Set([
    ...TESTNET_RPCS.map((u) => new URL(u).origin),
    ...OPBNB_TESTNET_RPCS.map((u) => new URL(u).origin),
    new URL(TESTNET_ECHO).origin,
  ]);
  const inspectUrl = (rawUrl: string): void => {
    try { if (blockedOrigins.has(new URL(rawUrl).origin)) browserDirectRpcAttempts++; } catch { /* ignore */ }
  };
  try {
    await server.listen();
    browser = await launchHeadlessBrowser();
    const context = await browser.newContext();
    context.on('request', (req) => inspectUrl(req.url()));
    const page = await context.newPage();
    page.setDefaultTimeout(180_000);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    cdp.on('Network.requestWillBeSent', (e) => inspectUrl(e.request.url));
    const pageCdpSend = cdp.send.bind(cdp) as unknown as (m: string, p?: Record<string, unknown>) => Promise<unknown>;
    await pageCdpSend('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
    cdp.on('Target.attachedToTarget' as never, ((attached: { sessionId: string; targetInfo: { type: string } }) => {
      if (attached.targetInfo.type !== 'worker' && attached.targetInfo.type !== 'dedicated_worker') return;
      auditedWorkerTargets++;
      void pageCdpSend('Target.sendMessageToTarget', {
        sessionId: attached.sessionId,
        message: JSON.stringify({ id: auditedWorkerTargets * 10 + 1, method: 'Network.enable', params: {} }),
      }).catch((): void => {});
    }) as never);
    cdp.on('Target.receivedMessageFromTarget' as never, ((msg: { message: string }) => {
      try {
        const parsed = JSON.parse(msg.message) as { method?: string; params?: { request?: { url: string } } };
        if (parsed.method === 'Network.requestWillBeSent' && parsed.params?.request?.url) inspectUrl(parsed.params.request.url);
      } catch { /* ignore */ }
    }) as never);
    const resp = await page.goto('http://127.0.0.1:4179/bypass-control.html', { waitUntil: 'load' });
    if ((await resp?.headerValue('content-security-policy')) !== PROTECTED_CSP) throw new Error('AGENT_CSP_MISMATCH');
    console.error('[agent] Connecting Nym mixnet tunnel under strict HTTP CSP...');
    await page.evaluate(`(async () => {
      const { createLiveNymTransport } = await import('/src/protected/nym-live.ts');
      const t = createLiveNymTransport({ connectTimeoutMs: 90000, iprAttemptTimeoutMs: 20000, iprMaxAttempts: 3 });
      await t.connect();
      globalThis.__agentNym = t;
    })()`);
    const report = await runAgentCycle({
      directBrowserRpcAttempts: 0,
      rpc: async (method, params) => {
        const res = await page.evaluate(async ({ method: m, params: p }) => {
          try {
            const transport = Reflect.get(globalThis, '__agentNym') as { rpc(m: string, p: readonly unknown[]): Promise<unknown> };
            return { ok: true as const, value: await transport.rpc(m, p) };
          } catch (err) {
            return { ok: false as const, message: err instanceof Error ? err.message : String(err) };
          }
        }, { method, params });
        if (!res.ok) throw new Error(`AGENT_NYM_RPC_${method}: ${res.message}`);
        return res.value;
      },
    });
    const finalReport: AgentReport = {
      ...report,
      browserDirectRpcAttempts,
      auditedWorkerTargets,
      status: report.directNodeExternalSockets === 0 && browserDirectRpcAttempts === 0 ? 'PASS' : 'LEAK_DETECTED',
    };
    await page.evaluate(async () => {
      const transport = Reflect.get(globalThis, '__agentNym') as { disconnect(): Promise<void> };
      await transport.disconnect();
    });
    console.log(JSON.stringify(finalReport, null, 2));
    if (finalReport.status !== 'PASS') process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch((): void => {});
    await server.close().catch((): void => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli();
}
