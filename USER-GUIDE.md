# Tacit × Nym — User & Judge Guide

> **BNB Chain Privacy Hackathon — Nym Track (*Network Privacy for Wallets, Apps and Agents*)**
>
> **Tacit × Nym** routes **100% of BNB Smart Chain (chain 97) & opBNB (chain 5611) JSON-RPC reads and signed transaction broadcasts through the Nym mixnet** (`@nymproject/mix-fetch` v3.1.2, cover traffic + Poisson timing ON) under a **9-vector non-writable JS transport guard + strict HTTP Content-Security-Policy**, paired with **4 Sourcify Exact-Match verified Groth16 BN254 Poseidon contracts** (native `tBNB` + BEP-20 `tUSD` with gasless relayer exits).

---

## 1. Prerequisites

- **Node.js >= 22.18.0**
- **Foundry (`forge`, `anvil`, `cast`)** — for Solidity tests (`contracts/`), local Anvil sandbox, and Nym RPC proxy CLI verification
- **Chromium / Chrome / Edge** — for headless Playwright verification gates

```bash
npm ci --ignore-scripts --no-audit --no-fund
```

---

## 2. Running the Flagship Production Console (`dist/`)

Build the production bundle and serve it locally with the **exact HTTP `Content-Security-Policy`, security headers, worker CSP, MIME types, and Brotli/gzip compression** defined in `vercel.json` / `public/_headers`:

```bash
npm run build
npm run prod:serve -- --compress
```

Open **`http://127.0.0.1:4180/`** (or `/bsc97.html` — identical flagship dark-fintech app with **3 focused modes**: **`Wallet`** · **`Agent P2P`** · **`Security Audit`**) with **DevTools → Network** open:

1. **Mode 1 — `Wallet` (Effortless Shielded Wallet, 0 tBNB required to prove):**
   - Toggle between **`tBNB`** (`0x1ec65568…baf3`) and **`tUSD BEP-20`** (`0x4486e029…1f84`) in the slim privacy bar.
   - Open a local `bp1…` stealth wallet, copy your private address or generate a shareable `tacit://pay` invoice URI, export/restore an encrypted PBKDF2 + AES-GCM backup envelope, switch **`Deposit` / `Private Send` / `Gasless Exit`** (with automatic `tacit://pay` URI paste parsing), and click **`Generate Groth16 Proof`** (runs in isolated worker with 0 tBNB).
2. **Mode 2 — `Agent P2P` (Anonymous Agent-to-Agent Private Payments, 0 tBNB required):**
   - Click **`Run Full A2A Settlement`** (or step through `1. Issue Invoice` → `2. Pay Privately (Groth16)` → `3. Verify & Unlock`): Agent B issues a `0x`-free `tacit://pay` stealth invoice for `5 tUSD`, Agent A generates a real client-side Groth16 BN254 `bp1 → bp1` spend proof + `tacit-receipt/1` receipt, and Agent B verifies the receipt via both stateless `verifyPayment()` and view-key `openNote()` to flip its resource gate from `HTTP 402` → **`HTTP 200 · PAID · UNLOCKED`**!
3. **Mode 3 — `Security Audit` & Zero-tBNB 1-Click 60-Second Judge Audit:**
   - Click **`60s Judge Audit`** in the topbar at any time — switches cleanly to `Security Audit` and automatically runs all 5 live verification steps with **0 tBNB required**:
     1. Connects `@nymproject/mix-fetch` 3-hop mixnet (lazy loaded on demand).
     2. Executes a live **Multicall3 (`0xcA11…CA11`)** 5-in-1 pool snapshot + canonical Merkle verify against BSC Testnet (`0x61`).
     3. Runs the **9-Vector Bypass Guard** (`fetch`, `XHR`, `sendBeacon`, `EventSource`, topology-bound `WebSocket`, `RTCPeerConnection`, `WebTransport`, `Worker`/`SharedWorker`/`ServiceWorker`, `iframe`).
     4. Verifies live redacted **Nym Exit IP Echo** (`api64.ipify.org`, raw IP redacted to SHA-256 prefix).
     5. Enrolls an ephemeral `bp1` identity and generates + verifies a real **Groth16 BN254 ZK proof** in an isolated Web Worker (`worker-src 'none'`, `connect-src 'self'`).
   - Toggle between **`tBNB`** (`0x1ec65568…baf3`) and **`tUSD BEP-20`** (`0x4486e029…1f84`, live gasless relayer exit to `0 tBNB` address `0xfff3…b43a`) in the top privacy bar.
   - Click **`Run 1× Live`** under the **Benchmarks** tab to measure `POOL_HISTORY`, `POOL_RECOVERY_READ_ONLY`, `POOL_RECEIPT_CONFIRMATION`, and `POOL_MULTICALL3_SNAPSHOT` live in your browser.
   - Verify **DevTools → Network** and the live KPI strip show **`0` direct requests** to `publicnode.com`, `bnbchain.org`, or `api64.ipify.org`.
4. **Full Live BSC Testnet (97) Shielded Lifecycle (Optional, Disposable Testnet Key Only):**
   - Export your encrypted `bp1` identity envelope (PBKDF2 600k + AES-256-GCM) so shielded notes survive page reloads.
   - Run **Deposit** → **Rescan** → **Private Send (`bp1 → bp1` with change, `msg.value = 0`)** → **Gasless Exit (`bp1 → fresh 0x`)**.
   - Every transaction is signed offline (EIP-155, chain 97; key buffer zeroed with `.fill(0)`) and broadcast strictly via `eth_sendRawTransaction` through Nym.
5. **Independent Pure-HTTP CSP Negative Control (`/bypass-control.html`):**
   - Intentionally omits the JS guard (`fetch` stays writable). Trigger direct `fetch`/`XHR` to watch the browser reject both via `Content-Security-Policy` (`SecurityPolicyViolationEvent`, `0` HTTP responses), then run Nym `eth_chainId` under the exact same policy (`0x61`).
6. **Transport Preflight Baseline (`/preflight.html`):**
   - Explicit clearnet diagnostic baseline vs Nym mixnet preflight on chain 97.

---

## 3. Universal Nym RPC Proxy, AI Agent MCP Server & Payout Agent

### Universal Fail-Closed Local Nym JSON-RPC Proxy (`http://127.0.0.1:8545`)

Route **Foundry `cast`**, external wallets (MetaMask Custom RPC), `viem`, `ethers`, or any AI agent 100% through Nym mixnet:

```bash
# Terminal 1: Start fail-closed proxy for BSC Testnet 97 (or --network opbnb-testnet)
npm run proxy:nym

# Terminal 2: Query BSC Testnet through Nym & inspect zero-leak health telemetry
cast chain-id --rpc-url http://127.0.0.1:8545        # -> 97
cast block-number --rpc-url http://127.0.0.1:8545    # -> live BSC97 block
curl -s http://127.0.0.1:8545/health                 # -> auditedWorkerTargets: 1, directRpcLeaks: 0
```

### AI Agent MCP Server (Stdio JSON-RPC `2024-11-05`) & Autonomous 2-Agent P2P CLI

Exposes **9 fail-closed tools** (`nym_agent_create_identity`, `nym_agent_create_invoice`, `nym_agent_pay_private`, `nym_agent_verify_receipt`, `nym_bsc_evaluate_policy`, `nym_bsc_pool_checkpoint`, `nym_bsc_build_multicall3`, `nym_bsc_prove_shielded_action`, `nym_bsc_egress_boundaries`):

```bash
npm run agent:mcp   # stdio MCP server (9 tools for AI agents)
npm run agent:p2p   # live 2-Agent anonymous P2P settlement via Nym + Groth16 + CDP worker audit
npm run agent:demo  # autonomous shielded payout policy agent
```

### Reusable EIP-1193 Nym BNB Provider (`viem` / `ethers`)

```ts
import { createNymBnbProvider } from './src/sdk/nym-bnb-provider.ts';

const bsc = createNymBnbProvider({ network: 'bsc-testnet' });      // 0x61 + dual RPC failover via Nym
const opbnb = createNymBnbProvider({ network: 'opbnb-testnet' });  // 0x15eb via Nym
const chainId = await bsc.request({ method: 'eth_chainId' });
```

---

## 4. Local Anvil Wallet Sandbox (`chain1337`)

To test the complete Deposit → Private Send → Encrypted Envelope Restore → Note Consolidation → Full Exit lifecycle locally on Anvil with zero external traffic:

```bash
npm run build:local
npm run local:serve
# Open http://127.0.0.1:18547/protected.html

# Or run the automated 14-step browser E2E gate:
npm run local:gate
```

---

## 5. Automated Verification Commands

```bash
npm run typecheck                        # TypeScript strict check
npm run contracts:test                   # Foundry native tBNB + BEP-20 + fuzz + Verifier tests
npm run audit:sockets                    # Node diagnostics_channel 0-socket leak check
npm run verify:reports                   # Verify manifest + docs + exact JSON metrics
npm test                                 # 540+ unit, protocol, guard, SDK, Multicall3, MCP, UI tests
npm run live:preflight -- --chain-id 97  # Direct vs Nym preflight
npm run live:bypass -- --chain-id 97     # 4-context 9-vector bypass & pure HTTP CSP proof
npm run audit:egress                     # Live page+worker CDP + OS zero-leak egress audit
npm run audit:airlock                    # OS DNS-sinkhole + /proc/net/tcp airlock proof
npm run bsc97:bench -- --pairs 10 --out reports/bsc97-4flow-benchmark-2026-12-28.json
```

---

## 6. Security & Privacy Boundaries

- **Ceremony provenance & testnet scope:** Bundles the exact finalized **Tacit EVM Pay Pool public ceremony** `transact_final.zkey` (`28,558,285` B, SHA-256 `40758061…79c4b`, 176 contributions, Bitcoin block `#968,840` beacon; [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)). **Unaudited BSC97 hackathon prototype — never use with mainnet funds.**
- **Explicit clearnet exceptions:** Same-origin static assets (`'self'`), Nym topology bootstrap (`https://validator.nymtech.net`), and encrypted Nym entry gateway carrier (`wss:`).
- **On-chain boundaries:** Tacit breaks the direct deposit-to-exit link via Groth16 commitments/nullifiers and the BEP-20 gasless relayer removes fresh-address gas funding links, while public amounts, block timestamps, entry-gateway timing, and small testnet anonymity sets remain observable.
- **Legacy local-synthetic harness reference:** Retained in [`docs/LOCAL-SYNTHETIC-GUIDE.md`](./docs/LOCAL-SYNTHETIC-GUIDE.md).
