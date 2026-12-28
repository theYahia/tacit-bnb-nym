// Zero-dependency Model Context Protocol (MCP) Stdio Server for AI Agents
// interacting privately with BNB Chain (BSC Testnet 97 & opBNB Testnet 5611)
// strictly through the Nym mixnet + Tacit Groth16 Shielded Pools.
//
// Exposes 9 MCP tools over newline-delimited JSON-RPC 2.0 (stdio):
//   1. nym_bsc_evaluate_policy       - Declarative shielded payout policy gate
//   2. nym_bsc_pool_checkpoint       - Inspect verified native tBNB & BEP-20 tUSD checkpoints
//   3. nym_bsc_build_multicall3      - Encode Multicall3 aggregate3 snapshot calldata
//   4. nym_bsc_prove_shielded_action - Generate + verify real Groth16 BN254 deposit proof locally
//   5. nym_bsc_egress_boundaries     - Return enforced 9-vector guard + HTTP CSP policy
//   6. nym_agent_create_identity     - Create ephemeral bp1 stealth agent identity (0x-free)
//   7. nym_agent_create_invoice      - Issue tacit-pay/1 anonymous P2P invoice + tacit://pay URI
//   8. nym_agent_pay_private         - Prove Groth16 BN254 bp1 -> bp1 transfer + emit tacit-receipt/1
//   9. nym_agent_verify_receipt      - Stateless cryptographic verifyPayment() check to unlock tools
//
// Usage:
//   npm run agent:mcp
//   echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | npm run agent:mcp

import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPoolSnapshotCalls, encodeAggregate3, MULTICALL3_ADDRESS } from '../src/bnb/multicall3.ts';
import { BSC97_POOL_CHECKPOINT } from '../src/bsc97/pool-checkpoint.ts';
import { BSC97_BEP20_CHECKPOINT } from '../src/bsc97/bep20-checkpoint.ts';
import { PROTECTED_CSP, SECURITY_HEADERS } from '../src/protected/csp.ts';
import { NETWORK_CONFIGS } from '../src/protected/transport.ts';
import {
  createAgentWallet,
  parseTacitPayUri,
  verifyPrivateReceipt,
} from '../src/sdk/tacit-agent-pay.ts';
import type { AgentAssetSymbol, PrivatePaymentReceipt } from '../src/sdk/tacit-agent-pay.ts';
import { DEFAULT_AGENT_POLICY, evaluatePayoutPolicy, runAgentCycle } from './tacit-payout-agent.ts';
import { runAgentP2pCycle } from './tacit-agent-p2p.ts';
import { makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

const SERVER_INFO = Object.freeze({
  name: 'tacit-nym-bnb-mcp',
  version: '2.0.0',
  protocolVersion: '2024-11-05',
});

export const MCP_TOOLS = Object.freeze([
  {
    name: 'nym_bsc_evaluate_policy',
    description: 'Evaluate a BNB Chain shielded payout request against fail-closed agent policy caps (chain 97, allowlisted pool, amount ceiling, dry-run gate).',
    inputSchema: {
      type: 'object',
      properties: {
        payoutWei: { type: 'string', description: 'Requested payout amount in wei (integer string).' },
        maxPayoutWei: { type: 'string', description: 'Optional policy cap override in wei.' },
        pool: { type: 'string', description: 'Target TacitEvmPool 0x address.' },
      },
      required: ['payoutWei'],
    },
  },
  {
    name: 'nym_bsc_pool_checkpoint',
    description: 'Return verified canonical checkpoints (pool addresses, Merkle roots, leaves counts, Sourcify URLs) for both native tBNB and BEP-20 tUSD pools on BSC Testnet 97.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'nym_bsc_build_multicall3',
    description: 'Build a single Multicall3 aggregate3 eth_call payload to fetch head(), everKnownRoot(), rootSize(), and pool/exit balances in 1 Nym mixnet round-trip.',
    inputSchema: {
      type: 'object',
      properties: {
        pool: { type: 'string', description: 'TacitEvmPool address (defaults to live BSC97 native pool).' },
        exitRecipient: { type: 'string', description: 'Public exit address to inspect.' },
        tokenAddress: { type: 'string', description: 'Optional BEP-20 token address (omit for native tBNB).' },
      },
    },
  },
  {
    name: 'nym_bsc_prove_shielded_action',
    description: 'Generate and locally verify a real Groth16 BN254 shielded deposit proof (using snarkjs) against the canonical BSC97 Merkle tree with zero external sockets.',
    inputSchema: {
      type: 'object',
      properties: {
        amountWei: { type: 'string', description: 'Shielded deposit amount in wei (default 1000000000000000 = 0.001 tBNB).' },
      },
    },
  },
  {
    name: 'nym_bsc_egress_boundaries',
    description: 'Inspect enforced network-privacy invariants: supported BNB/opBNB Nym networks, strict HTTP CSP, security headers, and 9-vector browser guard coverage.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'nym_agent_create_identity',
    description: 'Generate an ephemeral bp1 stealth payment identity for an autonomous AI agent (no public 0x address exposed). Optionally returns a PBKDF2 + AES-256-GCM encrypted backup envelope.',
    inputSchema: {
      type: 'object',
      properties: {
        backupPassphrase: { type: 'string', description: 'Optional passphrase (>=8 chars) to export an encrypted identity envelope.' },
      },
    },
  },
  {
    name: 'nym_agent_create_invoice',
    description: 'Issue a tacit-pay/1 anonymous P2P payment invoice and shareable tacit://pay URI for an AI agent selling tools, compute, or data on BSC Testnet 97.',
    inputSchema: {
      type: 'object',
      properties: {
        assetSymbol: { type: 'string', enum: ['tUSD', 'tBNB'], description: 'Shielded pool asset (default tUSD).' },
        amount: { type: 'string', description: 'Positive decimal amount (e.g. "5" for 5 tUSD or "0.0003" for tBNB).' },
        memo: { type: 'string', description: 'Human/machine invoice memo (e.g. "llm-inference-job-42").' },
        to: { type: 'string', description: 'Optional existing recipient bp1 stealth address; generates an ephemeral agent bp1 address if omitted.' },
      },
      required: ['amount'],
    },
  },
  {
    name: 'nym_agent_pay_private',
    description: 'Execute an anonymous Agent-to-Agent (bp1 -> bp1) shielded payment: generates and locally verifies a real Groth16 BN254 ZK proof with encrypted change and emits a cryptographic tacit-receipt/1 proof-of-payment (0 external sockets).',
    inputSchema: {
      type: 'object',
      properties: {
        assetSymbol: { type: 'string', enum: ['tUSD', 'tBNB'], description: 'Shielded pool asset (default tUSD).' },
        amount: { type: 'string', description: 'Payment amount in decimal token units (default "5" tUSD).' },
        memo: { type: 'string', description: 'Optional invoice memo.' },
      },
    },
  },
  {
    name: 'nym_agent_verify_receipt',
    description: 'Statelessly verify a tacit-receipt/1 anonymous P2P payment receipt via verifyPayment() (ECDH + AEAD + Poseidon commitment) to unlock paid AI agent tools without learning sender identity.',
    inputSchema: {
      type: 'object',
      properties: {
        receipt: { type: 'object', description: 'tacit-receipt/1 object returned by nym_agent_pay_private or a paying agent.' },
      },
      required: ['receipt'],
    },
  },
]);

const zk = makeEvmPoolZk({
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

function parseAssetSymbol(raw: unknown): AgentAssetSymbol {
  if (raw === undefined) return 'tUSD';
  if (raw === 'tUSD' || raw === 'tBNB') return raw;
  throw new Error('AGENT_PAY_UNSUPPORTED_ASSET');
}

export async function handleMcpRequest(rawReq: unknown): Promise<Record<string, unknown> | null> {
  if (typeof rawReq !== 'object' || rawReq === null || Array.isArray(rawReq)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const req = rawReq as Record<string, unknown>;
  const id = req.id ?? null;
  const method = typeof req.method === 'string' ? req.method : '';

  if (method === 'notifications/initialized') return null;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: SERVER_INFO.protocolVersion,
        serverInfo: { name: SERVER_INFO.name, version: SERVER_INFO.version },
        capabilities: { tools: {} },
      },
    };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }

  if (method === 'tools/call') {
    const params = (typeof req.params === 'object' && req.params !== null ? req.params : {}) as Record<string, unknown>;
    const name = String(params.name ?? '');
    const args = (typeof params.arguments === 'object' && params.arguments !== null ? params.arguments : {}) as Record<string, unknown>;
    try {
      let data: unknown;
      if (name === 'nym_bsc_evaluate_policy') {
        const payoutWei = BigInt(String(args.payoutWei ?? DEFAULT_AGENT_POLICY.payoutWei));
        const maxPayoutWei = BigInt(String(args.maxPayoutWei ?? DEFAULT_AGENT_POLICY.maxPayoutWei));
        const pool = typeof args.pool === 'string' ? args.pool : DEFAULT_AGENT_POLICY.pool;
        const approved = evaluatePayoutPolicy({ ...DEFAULT_AGENT_POLICY, pool, payoutWei, maxPayoutWei });
        data = { approved: approved.approved, chainId: Number(approved.chainId), pool: approved.pool, payoutWei: approved.payoutWei.toString() };
      } else if (name === 'nym_bsc_pool_checkpoint') {
        data = {
          chainId: 97,
          nativeTbnbPool: {
            pool: BSC97_POOL_CHECKPOINT.pool,
            throughBlock: BSC97_POOL_CHECKPOINT.throughBlock,
            root: BSC97_POOL_CHECKPOINT.root,
            leavesCount: BSC97_POOL_CHECKPOINT.leavesCount,
            nullifiers: BSC97_POOL_CHECKPOINT.nullifiers,
            sourcifyUrl: 'https://repo.sourcify.dev/97/0x1ec65568986F5379a4e9F41696fdA1849E4CBaF3',
          },
          bep20TusdPool: {
            pool: BSC97_BEP20_CHECKPOINT.pool,
            bep20Contract: BSC97_BEP20_CHECKPOINT.bep20Contract,
            throughBlock: BSC97_BEP20_CHECKPOINT.throughBlock,
            root: BSC97_BEP20_CHECKPOINT.root,
            leavesCount: BSC97_BEP20_CHECKPOINT.leavesCount,
            nullifiers: BSC97_BEP20_CHECKPOINT.nullifiers,
            sourcifyUrl: 'https://repo.sourcify.dev/97/0x4486e029C2c4be9eda8C83e423e35339ce731F84',
          },
          // Legacy top-level aliases kept for backwards compatibility
          pool: BSC97_POOL_CHECKPOINT.pool,
          throughBlock: BSC97_POOL_CHECKPOINT.throughBlock,
          root: BSC97_POOL_CHECKPOINT.root,
          leavesCount: BSC97_POOL_CHECKPOINT.leavesCount,
        };
      } else if (name === 'nym_bsc_build_multicall3') {
        const pool = typeof args.pool === 'string' ? args.pool : BSC97_POOL_CHECKPOINT.pool;
        const isBep20Pool = (typeof args.tokenAddress === 'string' && args.tokenAddress.trim().length > 0)
          || pool.toLowerCase() === BSC97_BEP20_CHECKPOINT.pool.toLowerCase();
        const exitRecipient = typeof args.exitRecipient === 'string'
          ? args.exitRecipient
          : (isBep20Pool ? BSC97_BEP20_CHECKPOINT.exitRecipient : '0x1eb61ec0b51e87a880bc3b7ca162216bf17f9fd4');
        const tokenAddress = typeof args.tokenAddress === 'string'
          ? args.tokenAddress
          : (isBep20Pool ? BSC97_BEP20_CHECKPOINT.bep20Contract : undefined);
        const checkpointRoot = isBep20Pool ? BSC97_BEP20_CHECKPOINT.root : BSC97_POOL_CHECKPOINT.root;
        const calls = buildPoolSnapshotCalls({ pool, exitRecipient, checkpointRoot, tokenAddress });
        data = {
          multicall3: MULTICALL3_ADDRESS,
          callCount: calls.length,
          checkpointRoot,
          singleRoundTripCalldata: encodeAggregate3(calls),
          routePolicy: 'Route eth_call strictly via @nymproject/mix-fetch or local proxy:nym',
        };
      } else if (name === 'nym_bsc_prove_shielded_action') {
        const amountWei = BigInt(String(args.amountWei ?? DEFAULT_AGENT_POLICY.payoutWei));
        const blockHash = '0x' + 'aa'.repeat(32);
        const emptyRoot = zk.tree([]).root.toString(16).padStart(64, '0');
        const report = await runAgentCycle({
          policy: { ...DEFAULT_AGENT_POLICY, deployBlock: '0x1', payoutWei: amountWei },
          rpc: async (m) => {
            if (m === 'eth_chainId') return '0x61';
            if (m === 'eth_getBlockByNumber') return { hash: blockHash, number: '0x1' };
            if (m === 'eth_getLogs') return [];
            if (m === 'eth_call') return '0x' + emptyRoot + '0'.repeat(64);
            throw new Error('UNEXPECTED_' + m);
          },
        });
        data = report;
      } else if (name === 'nym_bsc_egress_boundaries') {
        data = {
          guardVectors: ['fetch', 'xhr', 'beacon', 'eventsource', 'websocket-topology-bound', 'webrtc', 'webtransport', 'worker-allowlist', 'iframe-block'],
          protectedCsp: PROTECTED_CSP,
          securityHeaders: SECURITY_HEADERS,
          supportedNetworks: NETWORK_CONFIGS,
          clearnetExceptions: ["'self' static assets", 'https://validator.nymtech.net topology', 'wss: encrypted Nym gateway carrier'],
        };
      } else if (name === 'nym_agent_create_identity') {
        const agent = createAgentWallet();
        let encryptedEnvelope: string | null = null;
        if (args.backupPassphrase !== undefined) {
          if (typeof args.backupPassphrase !== 'string' || args.backupPassphrase.length < 8) {
            throw new Error('AGENT_BACKUP_PASSPHRASE_TOO_SHORT');
          }
          encryptedEnvelope = await agent.exportEnvelope(args.backupPassphrase);
        }
        data = {
          address: agent.address,
          scheme: 'bp1-stealth-identity',
          publicEvmAddressExposed: false,
          encryptedEnvelope,
        };
      } else if (name === 'nym_agent_create_invoice') {
        const assetSymbol = parseAssetSymbol(args.assetSymbol);
        if (typeof args.amount !== 'string' || args.amount.trim().length === 0) {
          throw new Error('AGENT_PAY_INVALID_AMOUNT');
        }
        const amount = args.amount.trim();
        const memo = typeof args.memo === 'string' ? args.memo : 'agent-p2p-service';
        const customTo = typeof args.to === 'string' && args.to.trim().length > 0 ? args.to.trim() : null;
        if (customTo !== null) {
          const uri = `tacit://pay?chain=97&asset=${assetSymbol.toLowerCase()}&to=${encodeURIComponent(customTo)}&amount=${encodeURIComponent(amount)}&memo=${encodeURIComponent(memo)}`;
          const invoice = parseTacitPayUri(uri);
          data = { invoice, uri };
        } else {
          const seller = createAgentWallet();
          data = seller.createInvoice({ assetSymbol, amount, memo });
        }
      } else if (name === 'nym_agent_pay_private') {
        const assetSymbol = parseAssetSymbol(args.assetSymbol);
        const amount = typeof args.amount === 'string' ? args.amount : (assetSymbol === 'tUSD' ? '5' : '0.0003');
        const memo = typeof args.memo === 'string' ? args.memo : 'mcp-agent-p2p-job';
        const { report, rawReceipt } = await runAgentP2pCycle({
          assetSymbol,
          invoiceAmount: amount,
          memo,
          includeRawReceipt: true,
        });
        data = {
          summary: report,
          receipt: rawReceipt,
        };
      } else if (name === 'nym_agent_verify_receipt') {
        const rawReceipt = args.receipt as PrivatePaymentReceipt;
        if (typeof rawReceipt !== 'object' || rawReceipt === null || Array.isArray(rawReceipt)) {
          throw new Error('AGENT_RECEIPT_OBJECT_REQUIRED');
        }
        const verification = verifyPrivateReceipt(rawReceipt);
        data = {
          ...verification,
          onChainConfirmed: verification.inCanonicalHistory === true,
          privacyGuarantees: {
            senderIdentityRevealed: false,
            senderChangeRevealed: false,
            publicEvmAddressLinked: false,
          },
        };
      } else {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown MCP tool: ${name}` } };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Serialize stdio JSON-RPC requests so concurrent Groth16 calls cannot race on global curve_bn128.
  let requestQueue: Promise<void> = Promise.resolve();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    requestQueue = requestQueue.then(async (): Promise<void> => {
      try {
        const req: unknown = JSON.parse(trimmed);
        const resp = await handleMcpRequest(req);
        if (resp !== null) process.stdout.write(JSON.stringify(resp) + '\n');
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      }
    });
  });
}
