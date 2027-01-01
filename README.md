# Tacit × Nym — Full-Stack Privacy for BNB Chain Wallets, Apps & Agents

[![CI](https://github.com/theYahia/tacit-bnb-nym/actions/workflows/ci.yml/badge.svg)](https://github.com/theYahia/tacit-bnb-nym/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-tacit--bnb--nym.vercel.app-10b981)](https://tacit-bnb-nym.vercel.app)
[![Demo Video](https://img.shields.io/badge/Pitch%20Video-HD%20MP4%20(v1.0.0)-f0b90b)](https://github.com/theYahia/tacit-bnb-nym/releases/download/v1.0.0/tacit-nym-pitch-en.mp4)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](./LICENSE)
[![Contracts: 4× Sourcify Exact Match](https://img.shields.io/badge/BSC%20Testnet%2097-4%C3%97%20Sourcify%20Exact%20Match-brightgreen)](https://repo.sourcify.dev/97/0x4486e029C2c4be9eda8C83e423e35339ce731F84)
[![Nym Mixnet](https://img.shields.io/badge/Nym%20Mixnet-%40nymproject%2Fmix--fetch%203.1.2-c9ef65)](./ROUTING-REPORT.md)

> **BNB Chain Privacy Hackathon — Nym Track (*Network Privacy for Wallets, Apps and Agents*)**
>
> **Why this matters:** Even a zero-knowledge privacy pool leaks your IP address, timing, and deposit↔withdraw correlation straight to the RPC provider unless network traffic travels through a mixnet—and fresh exit addresses still leak your identity when you fund them with gas. **Tacit × Nym** solves **all three layers**:
> 1. **Network-Layer Privacy (Nym 3-Hop Mixnet):** Routes **100% of BNB Smart Chain (chain 97) & opBNB (chain 5611) JSON-RPC reads and signed tx broadcasts through `@nymproject/mix-fetch` v3.1.2** (cover traffic + Poisson timing ON) under a **non-writable 9-vector JS guard + strict HTTP CSP + page/worker CDP + OS-level airlock proof**.
> 2. **On-Chain Privacy (Groth16 BN254 Poseidon Pools):** **4 Sourcify Exact-Match verified contracts** on BSC Testnet supporting shielded deposits, private transfers with encrypted change, and unlinkable exits for both **native `tBNB`** and **BEP-20 `tUSD`**—including a **live gasless relayer exit delivering `29 tUSD` to a fresh `0 tBNB` address** (`1 tUSD` ZK-bound relayer fee).
> 3. **Universal Wallet, App & Anonymous Agent P2P Payments:** Modern 3-mode dark-fintech app at `/` (**`Wallet`** · **`Agent P2P`** · **`Security Audit`**) with **1-Click 60-Second Judge Audit** (0 tBNB), interactive **Anonymous Agent-to-Agent (`bp1 → bp1`) P2P Settlement + stateless `verifyPayment` receipts** (live on-chain tx [`0x06bf…181e`](https://testnet.bscscan.com/tx/0x06bf53f88c62faa4ac69fddc94eb65fded74dbe4bca790e68d8a6e735114181e)), **Multicall3 batching (`2.96×` faster over Nym)**, drop-in **EIP-1193 Nym BNB Provider**, fail-closed **Local Nym JSON-RPC Proxy** (`cast` verified), and a **9-tool MCP Server** for AI agents.

- **Live Production App (Vercel · Strict HTTP CSP + 0 Direct Leaks):** **https://tacit-bnb-nym.vercel.app** ([CSP Lab](https://tacit-bnb-nym.vercel.app/bypass-control.html) · [Direct vs Nym Preflight](https://tacit-bnb-nym.vercel.app/preflight.html))
- **Live Pitch Video (HD 1440×900 MP4):** **[Watch / Download `tacit-nym-pitch-en.mp4` (`v1.0.0`)](https://github.com/theYahia/tacit-bnb-nym/releases/download/v1.0.0/tacit-nym-pitch-en.mp4)**
- **Full Nym Routing Report (`NYM-01`..`NYM-07` + 88-run 4-flow benchmark + OS airlock + 14 live txs):** [`ROUTING-REPORT.md`](./ROUTING-REPORT.md)
- **User & Judge Quick-Run Guide:** [`USER-GUIDE.md`](./USER-GUIDE.md)
- **CI-Verified Redacted Live JSON Receipts:** [`reports/manifest.json`](./reports/manifest.json) · [`reports/`](./reports/)
- **Verified Solidity Contracts & Foundry Tests:** [`contracts/`](./contracts/) (`TacitEvmPool.sol`, `TransactVerifier.sol`, `MockBep20.sol`, `TacitEvmPool.t.sol`)
- **Third-Party Licenses & Ceremony Provenance:** [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)

---

## 60-Second Judge Verification Path (0 tBNB · Zero-Install Report Check)

| Step | Time | Action | What It Proves |
|---|---:|---|---|
| **1. Zero-Install Evidence Check** | `5 s` | `node --experimental-strip-types scripts/verify-report-consistency.ts` *(Node >= 22, zero `npm install`)* | Cross-checks [`reports/manifest.json`](./reports/manifest.json) against `ROUTING-REPORT.md` & `README.md`: `3/3` echo IP diff, `auditedWorkerTargets >= 1`, `osProcNetTcpBlockedMatches === 0`, `88` benchmark runs, `0` direct RPC/Echo/socket leaks across all **14 live BSC97 txs**. |
| **2. Live Browser `60s Audit`** | `45 s` | Open **https://tacit-bnb-nym.vercel.app** → click **`60s Audit`** *(with DevTools → Network open)* | Live `@nymproject/mix-fetch` 3-hop handshake → canonical **Multicall3** (`0x61 · BSC97 LIVE`) → **9/9 clearnet & realm-escape vectors `BLOCKED`** → redacted Nym Echo → local **Groth16 BN254 proof** (`0` direct requests). |
| **3. Anonymous Agent P2P + Pure HTTP CSP** | `15 s` | Click **`Agent P2P` → `Run Demo`** (and open [`/bypass-control.html`](https://tacit-bnb-nym.vercel.app/bypass-control.html)) | Real client-side `bp1 → bp1` Groth16 transfer + `verifyPayment()` unlock (`HTTP 402 → 200`), plus independent pure-HTTP CSP negative control (JS guard omitted: clearnet blocked `2/2`, Nym returns `0x61`). |
| **4. 4× Sourcify Exact Match & 14 Live Txs** | `10 s` | Inspect [Sourcify `#64023824`](https://repo.sourcify.dev/97/0x4486e029C2c4be9eda8C83e423e35339ce731F84), gasless exit [`0x1948…ec8b`](https://testnet.bscscan.com/tx/0x19487e9da2d8394ea0990274d985be9e9389b521b7799ac130346f597482ec8b), and A2A tx [`0x06bf…181e`](https://testnet.bscscan.com/tx/0x06bf53f88c62faa4ac69fddc94eb65fded74dbe4bca790e68d8a6e735114181e) | Unlike RPC-only proxies that leave `0x → 0x` amounts & graphs completely public on BscScan, **Tacit × Nym** hides **both network metadata (Nym 3-hop) AND on-chain flows (Groth16 pools + gasless BEP-20 exit to `0 tBNB` + `0x`-free A2A P2P)**. |

---

## Why Nym for Tacit on BNB Chain (Upstream Delta)

Built on **Tacit's frozen, client-proved EVM Pay Pool** (`TacitEvmPool.sol` + 176-contribution Groth16 ceremony — complementary to Tacit's Ethereum V2 *Starfish* rollup), **Tacit × Nym** brings private payments to BNB Chain and closes the exact network-layer metadata gap documented in upstream Tacit:

| Layer | Upstream Tacit Pay Pool (`tacit.finance/pay`) | **Tacit × Nym (`bnb-nym-demo`)** |
|---|---|---|
| **Chains** | Ethereum, Base, Robinhood Chain, MegaETH, Fraxtal (*no BNB Chain / opBNB*) | **BSC Testnet (`0x61`)** (4× Sourcify Exact Match, 14 live txs) + **opBNB Testnet (`0x15eb`)** |
| **Network Privacy** | 1-hop project-run HTTP forwarders + Nostr relays (*"timing is the signal that remains"*) | **Decentralized Nym 3-hop Sphinx mixnet** (`@nymproject/mix-fetch` v3.1.2, cover + Poisson ON) + **9-vector JS guard + HTTP CSP + Worker CDP + OS airlock (`0` leaks)** |
| **State Sync Performance** | Sequential JSON-RPC / keeper reads | **Canonical BNB Multicall3 (`0xcA11…CA11`)** batching cuts Nym latency by **`2.96×`** (`5,869 ms → 1,985 ms`) |
| **AI Agents & Tooling** | Manual web wallet + human task bounties | **Anonymous A2A (`bp1 → bp1`) SDK + `verifyPayment` receipts + 9-tool MCP Server + `proxy:nym` (`cast`/MetaMask)** |

---

## Coverage Across All Three Nym Track Pillars (*Wallets, Apps & Agents*)

| Pillar | Deliverable in This Repo | Privacy Guarantees |
|---|---|---|
| **Wallet** | **Flagship Shielded Console** (`/` & `/bsc97.html`) + **Local Anvil Sandbox** (`/protected.html`) + **Local Nym RPC Proxy** (`npm run proxy:nym`) | Toggle live **tBNB** and **BEP-20 `tUSD`** pools, device-memory `bp1…` identity, PBKDF2 (600k) + AES-256-GCM encrypted backup envelope, Multicall3 live scan, Deposit / Private Send / Public & Gasless Exit, offline EIP-155 signing (key buffer zeroed), `0` MetaMask RPC leaks—OR point any external wallet/CLI (`cast`, Foundry, MetaMask Custom RPC) to `http://127.0.0.1:8545`! |
| **App + SDK** | **1-Click 60s Judge Audit** (`/`) + **EIP-1193 Nym BNB Provider** (`src/sdk/nym-bnb-provider.ts`) + **Multicall3 Encoder** (`src/bnb/multicall3.ts`) | Drop-in `viem` / `ethers` EIP-1193 provider with **BSC Testnet (`0x61`) dual-RPC failover + opBNB Testnet (`0x15eb`)** strictly through Nym (never double-initializes WASM singleton), live Canvas2D ASCII mixnet topology, live `PerformanceObserver` + WSS gateway + RPC telemetry, pure HTTP CSP control (`/bypass-control.html`), and `/preflight.html` clearnet baseline. |
| **Autonomous Agents (A2A Private P2P)** | **Anonymous Agent P2P SDK** (`src/sdk/tacit-agent-pay.ts`) + **Browser A2A Playground** (`/`) + **9-Tool MCP Server** (`npm run agent:mcp`) + **CLI 2-Agent Runner** (`npm run agent:p2p`) + **Payout Agent** (`npm run agent:demo`) | Autonomous AI agents issue `0x`-free `tacit://pay` stealth invoices, pay each other privately (`bp1 → bp1`) over Nym mixnet with real Groth16 BN254 proofs, and verify stateless cryptographic `tacit-receipt/1` (`verifyPayment`) proofs to unlock paid tools (`HTTP 402 → HTTP 200`) with `auditedWorkerTargets: 1` and `0` direct RPC/Node sockets. Live BSC97 on-chain proof: [`0x06bf…181e`](https://testnet.bscscan.com/tx/0x06bf53f88c62faa4ac69fddc94eb65fded74dbe4bca790e68d8a6e735114181e). |

---

## Defense-in-Depth Network Privacy (Zero Direct RPC Leaks)

1. **9-Vector Non-Writable JS Guard (`src/protected/guard.ts`):** Permanently locks **all 9 browser egress & realm-escape APIs** before app code runs — any clearnet attempt throws `DIRECT_TRANSPORT_BLOCKED` (`0` network packets):
   - `globalThis.fetch` (also harvests Nym gateway hostnames from `validator.nymtech.net`)
   - `XMLHttpRequest.prototype.open`
   - `navigator.sendBeacon`
   - `globalThis.EventSource` (SSE)
   - `globalThis.WebSocket` (topology-verified hosts / Nym ports `9000`–`9001` / `*.nymtech.net` ONLY; blocks 20+ RPC/echo suffixes & arbitrary `wss:`)
   - `globalThis.RTCPeerConnection` / `webkitRTCPeerConnection` (eliminates WebRTC STUN/TURN real-IP leaks)
   - `globalThis.WebTransport` (blocks HTTP/3 QUIC bypass)
   - `Worker` / `SharedWorker` / `ServiceWorker` (strict allowlist for `production-worker`, `sdk-worker`, and verified Nym `smolmix` blob; blocks arbitrary `blob:` worker escapes!)
   - `Document.prototype.createElement('iframe')` / `createElementNS` / `HTMLIFrameElement.prototype.contentWindow` (blocks `about:blank` fresh-realm escape!)
2. **Enforced HTTP CSP & Security Headers (`src/protected/csp.ts`, `vercel.json`, `public/_headers`):** `connect-src 'self' https://validator.nymtech.net wss:`, `X-DNS-Prefetch-Control: off`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Permissions-Policy`. Blocks direct RPC/echo at the browser network stack **even when the JS guard is omitted** (`/bypass-control.html`).
3. **Fail-Closed Transport Latch (`src/protected/transport.ts`, `src/protected/nym-live.ts`):** Tunnel loss or wrong chain latches permanently to `failed` with **0 clearnet fallback attempts** (`reports/live-bypass-2026-12-28.json`), while upstream HTTP `403`/`429`/`5xx` triggers clean in-place Nym RPC failover (`RpcEndpointError`) without breaking the WASM tunnel.
4. **Page + Dedicated Worker CDP & OS-Level Airlock Proof (`npm run audit:egress`, `npm run audit:airlock`):** Audits dedicated Nym blob Web Workers (`auditedWorkerTargets: 1`), verifies `0` external Node TCP sockets, and proves live Nym BSC97 scan + Echo succeed inside a **DNS-sinkholed Chromium (`--host-resolver-rules=~NOTFOUND`) + Linux `/proc/net/tcp` airlock (`osProcNetTcpBlockedMatches: 0`)** where direct clearnet fails `4/4`!
5. **Lightweight Lazy Bundle (`dist/assets/` = 51 MB, `app.js` ~22 kB gzip):** Both the UI and `sdk-worker` (`8.86 kB`) lazily import `@nymproject/mix-fetch` (~18.4 MB WASM) on demand, eliminating 18.5 MB of duplicate build artifacts. Circuit binaries verify decoded byte length + SHA-256 cleanly under Brotli/gzip CDN compression.

---

## Live Proof on BSC Testnet (Chain 97) — 14 Txs Broadcast 100% via Nym Mixnet (`0` Direct Leaks)

### 4 Sourcify Exact-Match Verified Contracts

| Contract | Role | Sourcify Exact Match | BscScan Testnet / Sourcify |
|---|---|---:|---|
| **`TransactVerifier`** | Groth16 BN254 Solidity verifier (`ecPairing` `0x08`) | **`#63939985`** | [`0x89613907…effa`](https://testnet.bscscan.com/address/0x8961390716dcac383e7a2fe5fa7565bd5967effa#code) · [Sourcify](https://repo.sourcify.dev/97/0x8961390716DCaC383e7A2FE5FA7565bd5967efFa) |
| **`TacitEvmPool` (tBNB)** | Native `tBNB` shielded pool | **`#63939986`** | [`0x1ec65568…baf3`](https://testnet.bscscan.com/address/0x1ec65568986f5379a4e9f41696fda1849e4cbaf3#code) · [Sourcify](https://repo.sourcify.dev/97/0x1ec65568986F5379a4e9F41696fdA1849E4CBaF3) |
| **`MockBep20` (`tUSD`)** | `Tacit Shielded USD` BEP-20 token | **`#64023815`** | [`0xeac9e055…4fb0`](https://testnet.bscscan.com/address/0xeac9e05551158646c820b7aacc46aceae2bc4fb0#code) · [Sourcify](https://repo.sourcify.dev/97/0xeAC9E05551158646c820B7AAcc46acEae2bC4fb0) |
| **`TacitEvmPool` (`tUSD`)** | BEP-20 `tUSD` shielded pool (live gasless relayer exit!) | **`#64023824`** | [`0x4486e029…1f84`](https://testnet.bscscan.com/address/0x4486e029c2c4be9eda8c83e423e35339ce731f84#code) · [Sourcify](https://repo.sourcify.dev/97/0x4486e029C2c4be9eda8C83e423e35339ce731F84) |

### Highlighted Live Shielded Flows (All `browserDirectRpcAttempts: 0`)

- **Native `tBNB` (`reports/bsc97-live-e2e-2026-12-27.json`, 5 txs):**
  Deposit `0.001 tBNB` ([`0x4d3e…460f`](https://testnet.bscscan.com/tx/0x4d3e8c4ec177baae42f805869021d42eb20b3f27bc04d8e939c99983964f460f)) → Private Send `0.0003 tBNB` + `0.0007` change ([`0x1485…21fe`](https://testnet.bscscan.com/tx/0x14858f98d008fefd29c0d2b29c7cf512bd3d60e86d91609b44fd14952e2721fe)) → Public Exit `0.0003 tBNB` to fresh `0x1eb6…9fd4` ([`0x3fba…0139`](https://testnet.bscscan.com/tx/0x3fbaeb50b68fb1a5f661aadb3920b7da3fc5053dc7326b7af51ed1597c430139)).
- **BEP-20 `tUSD` + Gasless Relayer Exit (`reports/bsc97-bep20-relayer-e2e-2026-12-28.json`, 7 txs):**
  Deposit `100 tUSD` ([`0xf2c0…efa5`](https://testnet.bscscan.com/tx/0xf2c071c20556b00837348cad2ea73f33222136cbcb4d22935e4d0d846b69efa5)) → Private Send `30 tUSD` + `70` change ([`0x18b2…a38f`](https://testnet.bscscan.com/tx/0x18b2eae67fea4d1cbaaafe82cd38deb89116bf21efe4a1fba9835dc570d0a38f)) → **Gasless Relayer Exit** ([`0x1948…ec8b`](https://testnet.bscscan.com/tx/0x19487e9da2d8394ea0990274d985be9e9389b521b7799ac130346f597482ec8b)): delivers **`29 tUSD` to fresh `0 tBNB` recipient `0xfff3…b43a`** + **`1 tUSD` ZK-bound fee** to relayer `0x5471…7c17`!
- **Anonymous Agent-to-Agent (A2A) Private P2P Payment (`reports/bsc97-agent-p2p-live-2026-12-28.json`, 2 txs, `auditedWorkerTargets: 1`):**
  Agent A Buyer Deposit `25 tUSD` ([`0xc02a…ddc0`](https://testnet.bscscan.com/tx/0xc02a9b89d2dd84f58601724c7c8ac7dfca9b680d1c87c359acf31e97bf7cddc0)) → **Agent A → Agent B Anonymous `bp1 → bp1` P2P Payment** ([`0x06bf…181e`](https://testnet.bscscan.com/tx/0x06bf53f88c62faa4ac69fddc94eb65fded74dbe4bca790e68d8a6e735114181e)): settles **`5 tUSD` to Agent B's `bp1…` stealth ID** (`20 tUSD` private change back to Agent A, zero `0x` agent wallet exposed), cryptographically verified on the confirmed on-chain event via both stateless `verifyPayment()` and Agent B's view-key `openNote()`!

---

## Live 4-Flow Latency & Multicall3 Speedup ([`ROUTING-REPORT.md`](./ROUTING-REPORT.md))

- **Echo IP separation:** `3/3` differing pairs (`api64.ipify.org`, raw IPs redacted) in both `live:bypass` and `bsc97:bench`.
- **88-execution Direct vs Nym benchmark** (`80/80` warm PASS, `0` direct RPC/echo leaks) + live 2nd BSC97 RPC (`data-seed-prebsc-1-s1.bnbchain.org:8545`, `0x61`) & **opBNB Testnet (`0x15eb`)** verified over the same Nym tunnel:

| BNB Application Flow | Direct Median / p95=max | Nym Mixnet Median / p95=max | Key Insight |
|---|---:|---:|---|
| **`POOL_HISTORY`** (4 sequential RPCs) | `829.6 ms` / `947.6 ms` | **`5,869.3 ms`** / `9,285.0 ms` | Baseline multi-RPC sync (`10/10` warm PASS) |
| **`POOL_RECOVERY_READ_ONLY`** (3 sequential RPCs) | `629.9 ms` / `651.6 ms` | **`3,378.0 ms`** / `5,311.2 ms` | Encrypted wallet rescan (`10/10` warm PASS) |
| **`POOL_RECEIPT_CONFIRMATION`** (3 sequential RPCs) | `621.4 ms` / `731.1 ms` | **`5,856.9 ms`** / `6,954.1 ms` | Exit receipt + block check (`10/10` warm PASS) |
| **`POOL_MULTICALL3_SNAPSHOT`** (**1× `aggregate3`**) | `210.8 ms` / `230.4 ms` | **`1,985.4 ms`** / `2,936.7 ms` | **`2.96×` faster over Nym (`-3.88s` saved/sync!)** |

---

## Use of the BNB Stack

| BNB Chain Layer | How Tacit × Nym Uses It |
|---|---|
| **Solidity 0.8.36 (`via_ir`) + BN254 Precompile (`0x08`)** | Immutable, admin-free `TacitEvmPool` + `TransactVerifier` verifying Groth16 proofs on-chain via BSC EVM `ecPairing`. |
| **Native `tBNB` + Live BEP-20 `tUSD` + Gasless Relayer** | Both pools deployed & Sourcify Exact-Match verified on BSC97; ZK-bound `relayer` + `fee` enables exiting BEP-20 tokens to a brand-new `0 tBNB` address. |
| **Canonical BNB Multicall3 (`0xcA11…CA11`)** | `src/bnb/multicall3.ts` batches 5 pool reads into 1 `aggregate3` RPC, cutting Nym mixnet state sync latency by **`2.96×`** (`5.87s → 1.99s`). |
| **Multi-RPC BSC97 + opBNB Testnet (`0x15eb`)** | Reusable EIP-1193 `createNymBnbProvider()` supports dual BSC97 RPC failover (`publicnode.com` + `data-seed-prebsc-1-s1.bnbchain.org:8545`) AND `opbnb-testnet` (`0x15eb`) strictly over Nym. |
| **Foundry (`forge`, `anvil`, `cast`) + Local Proxy + MCP** | Unit, fuzz (128 runs), BEP-20 & Groth16 tests (`contracts/test/TacitEvmPool.t.sol`), 14-step Anvil gate, fail-closed `http://127.0.0.1:8545` Nym proxy verified live with `cast`, and stdio MCP server for AI agents. |

### Drop-in EIP-1193 Provider & Universal Nym Proxy

```ts
import { createNymBnbProvider } from './src/sdk/nym-bnb-provider.ts';

const bsc = createNymBnbProvider({ network: 'bsc-testnet' });   // Chain 0x61 + dual RPC failover via Nym
const opbnb = createNymBnbProvider({ network: 'opbnb-testnet' }); // Chain 0x15eb via Nym
// Compatible with viem `custom(bsc)` and ethers `new BrowserProvider(bsc)`
```

```bash
# Route ANY wallet, Foundry cast, or AI agent through Nym mixnet (0 direct RPC):
npm run proxy:nym
cast block-number --rpc-url http://127.0.0.1:8545
```

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Flagship Browser App (Strict HTTP CSP + 9-Vector JS Guard + PerformanceObserver)"]
    UI["/ Flagship Shielded Console (tBNB + BEP-20 tUSD)\n1-Click 60s Judge Audit + Encrypted bp1 + Offline EIP-155"]
    PW["Isolated Proof Worker\n(snarkjs Groth16 WASM, connect-src 'self', worker-src 'none')"]
    SDK["EIP-1193 Nym Provider + Multicall3 + Lazy @nymproject/mix-fetch v3.1.2\n(Cover Traffic + Poisson Timing ON)"]
    UI --> PW
    UI --> SDK
  end
  CLI["Foundry cast / External Wallets / AI Agents\n(proxy:nym + agent:mcp + agent:demo)"] --> SDK
  SDK -- "Encrypted Sphinx Packets (wss: gateway)" --> MIX["Nym 3-Hop Mixnet + Exit IPR"]
  MIX -- "JSON-RPC (0 direct browser/OS leaks)" --> RPC["BSC Testnet 97 (PublicNode / BNBChain)\n+ opBNB Testnet (0x15eb)"]
  RPC --> POOL["4× Sourcify Verified Contracts\nTacitEvmPool (tBNB & tUSD) + TransactVerifier + Multicall3"]
```

---

## Quick Start & Local Production Hosting

Requires **Node.js >= 22.18.0** and **Foundry (`forge`, `anvil`, `cast`)**.

```bash
# 1. Install cleanly (no dependency lifecycle scripts)
npm ci --ignore-scripts --no-audit --no-fund

# 2. Static checks, Foundry Solidity tests, socket audit, report consistency & full test suite
npm run typecheck
npm run contracts:test
npm run audit:sockets
npm run verify:reports
npm test

# 3. Build production (dist/) and serve locally with exact Vercel CSP + Brotli/gzip headers
npm run build
npm run prod:serve -- --compress
# Open http://127.0.0.1:4180/ (click "60s Judge Audit" with DevTools -> Network open!)

# 4. Run autonomous 2-agent P2P settlement, 9-tool MCP server, or universal Nym JSON-RPC proxy
npm run agent:p2p
npm run agent:mcp
npm run agent:demo
npm run proxy:nym

# 5. Reproduce live Nym routing, 9-vector bypass, page+worker CDP, OS airlock & 88-run benchmark
npm run live:preflight -- --chain-id 97
npm run live:bypass -- --chain-id 97
npm run audit:egress
npm run audit:airlock
npm run bsc97:bench -- --pairs 10 --out reports/bsc97-4flow-benchmark-2026-12-28.json

# 6. Build & run 14-step local Anvil chain1337 E2E wallet gate
npm run build:local
npm run local:gate
```

See [`scripts/README.md`](./scripts/README.md) for the complete script inventory and [`docs/SUBMISSION-KIT.md`](./docs/SUBMISSION-KIT.md) for the demo video script, X launch thread, and HackQuest rubric map.

---

## Hosting & Honest Boundaries

- **Static hosting live on Vercel:** Deployed at **https://tacit-bnb-nym.vercel.app** with exact HTTP CSP, security headers (`X-DNS-Prefetch-Control: off`, `X-Frame-Options: DENY`), worker CSP, binary MIME, and immutable `.zkey` (`28,558,285` B) / `.wasm` cache headers configured in [`vercel.json`](./vercel.json) (and [`public/_headers`](./public/_headers) for Netlify), verified live via `curl -sI` + Playwright page/worker CDP audit (`0` leaks).
- **Honest privacy limits:** Nym hides browser IP and RPC metadata from RPC providers and Tacit + gasless relayers break on-chain links, while public amounts, block timestamps, a small testnet anonymity set, `validator.nymtech.net` bootstrap traffic, and encrypted `wss:` entry-gateway timing remain observable.
- **Ceremony provenance & testnet scope:** Bundles the exact finalized **Tacit EVM Pay Pool public Groth16 ceremony** `transact_final.zkey` (`28,558,285` bytes, SHA-256 `40758061…79c4b` — 176 contributions from 120 keys, Bitcoin block `#968,840` beacon, IPFS CID `bafybeia6c3…pi7z4a`; see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)). **Our BSC Testnet 97 deployment is an experimental, unaudited hackathon prototype — never use with mainnet funds.**
- **License:** `GPL-3.0-only` ([`LICENSE`](./LICENSE), [`COPYING`](./COPYING)) — see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
