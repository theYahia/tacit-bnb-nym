# Tacit × Nym — Full-Stack Privacy for BNB Chain Wallets, Apps & Agents

[![CI](https://github.com/theYahia/tacit-bnb-nym/actions/workflows/ci.yml/badge.svg)](https://github.com/theYahia/tacit-bnb-nym/actions/workflows/ci.yml)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](./LICENSE)
[![Contracts: Sourcify Verified](https://img.shields.io/badge/BSC%20Testnet%2097-Sourcify%20Verified-brightgreen)](https://repo.sourcify.dev/97/0x1ec65568986F5379a4e9F41696fdA1849E4CBaF3)
[![Nym Mixnet](https://img.shields.io/badge/Nym%20Mixnet-%40nymproject%2Fmix--fetch%203.1.2-c9ef65)](./ROUTING-REPORT.md)

> **BNB Chain Privacy Hackathon — Nym Track (*Network Privacy for Wallets, Apps and Agents*)**
>
> **Why this matters:** Even a zero-knowledge privacy pool leaks your IP address, timing, and deposit↔withdraw correlation straight to the RPC provider unless network traffic travels through a mixnet. **Tacit × Nym** solves **both layers of the privacy stack**:
> 1. **Network-Layer Privacy (Nym Mixnet):** Routes **100% of BNB Smart Chain (chain 97) JSON-RPC reads and signed transaction broadcasts through `@nymproject/mix-fetch` v3.1.2** (cover traffic + Poisson timing ON) under a **non-writable 6-vector JS transport guard + strict HTTP Content-Security-Policy**.
> 2. **On-Chain Privacy (Groth16 BN254 Poseidon Pool):** Live, Sourcify-verified `TacitEvmPool` + `TransactVerifier` on BSC Testnet supporting shielded deposits, private transfers with encrypted change, and unlinkable public exits for both **native tBNB** and **BEP-20** assets.

- **Full Nym Routing Report (`NYM-01`..`NYM-07` + 66-run benchmark + egress audits):** [`ROUTING-REPORT.md`](./ROUTING-REPORT.md)
- **User & Judge Quick-Run Guide:** [`USER-GUIDE.md`](./USER-GUIDE.md)
- **Auditable Redacted Live JSON Receipts:** [`reports/`](./reports/)
- **Verified Solidity Contracts & Foundry Tests:** [`contracts/`](./contracts/) (`TacitEvmPool.sol`, `TransactVerifier.sol`, `MockBep20.sol`, `TacitEvmPool.t.sol`)
- **Third-Party Licenses & Demo Ceremony Notice:** [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)

---

## Coverage Across All Three Nym Track Pillars (*Wallets, Apps & Agents*)

| Pillar | Deliverable in This Repo | Privacy Guarantees |
|---|---|---|
| **Wallet** | **Live BSC97 Shielded Wallet** (`/bsc97.html`) + **Local Anvil Sandbox** (`/protected.html`) | Device-memory `bp1…` identity, PBKDF2 (600k) + AES-256-GCM encrypted backup envelope, live Nym shielded balance scan, Deposit / Private Send / Public Exit, offline EIP-155 signing (key buffer zeroed immediately), `0` MetaMask/extension RPC leaks. |
| **App + SDK** | **Zero-Friction Live Telemetry Console** (`/bsc97.html`) + **EIP-1193 Nym BNB Provider** (`src/sdk/nym-bnb-provider.ts`) | Drop-in `viem` / `ethers` EIP-1193 provider with dual BSC97 RPC failover strictly through Nym, adaptive chunked `eth_getLogs`, live packet topology diagram, live `PerformanceObserver` + Nym RPC telemetry stream, live 1× 3-flow browser probe, and pure HTTP CSP control (`/bypass-control.html`). |
| **Autonomous Agent** | **Shielded Payout Agent** (`scripts/tacit-payout-agent.ts`, `npm run agent:demo`) | Headless agent that monitors `TacitEvmPool` via Nym mixnet under strict HTTP CSP, enforces declarative payout policy caps, verifies canonical Merkle root & nullifiers, generates + verifies real Groth16 BN254 proofs locally, and audits `0` external Node TCP sockets via `node:diagnostics_channel`. |

---

## Defense-in-Depth Network Privacy (Zero Direct RPC Leaks)

1. **6-Vector Non-Writable JS Guard (`src/protected/guard.ts`):** Permanently locks **all 6 browser egress APIs** before app code runs — any clearnet attempt throws `DIRECT_TRANSPORT_BLOCKED` (`0` network packets):
   - `globalThis.fetch`
   - `XMLHttpRequest.prototype.open`
   - `navigator.sendBeacon`
   - `globalThis.EventSource` (SSE)
   - `globalThis.WebSocket` (blocks insecure `ws:` and any `wss:` to BNB RPC / Echo hosts; audits Nym gateway `wss:` connections)
   - `globalThis.RTCPeerConnection` / `webkitRTCPeerConnection` (eliminates WebRTC STUN/TURN real-IP leaks!)
2. **Enforced HTTP CSP (`src/protected/csp.ts`, `vercel.json`, `public/_headers`):** `connect-src 'self' https://validator.nymtech.net wss:` blocks direct RPC/echo at the browser network stack **even when the JS guard is absent** (proven live on `/bypass-control.html`).
3. **Fail-Closed Transport Latch (`src/protected/transport.ts`, `src/protected/nym-live.ts`):** Tunnel errors or wrong chain (`!= 0x61`) latch permanently to `failed` with **0 clearnet fallback attempts** (`reports/live-bypass-2026-12-27.json`).
4. **No Browser-Extension RPC Leaks:** `window.ethereum` / MetaMask is intentionally excluded because extension wallets bypass mixnet routing and call their own clearnet RPCs.
5. **Real-Time Browser, CDP & Node Auditing:** `/bsc97.html` embeds a live `PerformanceObserver('resource')` + WebSocket gateway auditor + RPC telemetry table; `npm run audit:sockets` verifies `0` Node TCP sockets via `node:diagnostics_channel`; `npm run audit:egress` verifies `0` direct HTTP/WS/TCP leaks on a live Nym session via CDP.
6. **CDN-Safe Lazy Loading:** `@nymproject/mix-fetch` (~18 MB WASM) loads lazily on demand, keeping initial page load lightweight (`bsc97.js` ~9.3 kB gzip). Pinned circuit artifacts (`transact.wasm`, `transact_final.zkey`, `transact_vk.json`) verify decoded byte length + SHA-256 safely under Brotli/gzip CDN compression.

---

## Live Proof on BSC Testnet (Chain 97) — Broadcast 100% via Nym Mixnet

All 5 transactions below were signed offline (EIP-155, chain 97) and broadcast **exclusively through the Nym mixnet** inside a CSP-protected Chromium context (**`browserDirectRpcAttempts: 0`**, total gas `0.00025394 tBNB`):

| Artifact / Step | Details | Block | BscScan Testnet / Sourcify |
|---|---|---:|---|
| **`TransactVerifier`** | Groth16 BN254 Solidity verifier (**Sourcify Match `63939985`**) | `150966497` | [`0x89613907…effa`](https://testnet.bscscan.com/address/0x8961390716dcac383e7a2fe5fa7565bd5967effa#code) · [Sourcify](https://repo.sourcify.dev/97/0x8961390716DCaC383e7A2FE5FA7565bd5967efFa) · [tx](https://testnet.bscscan.com/tx/0xe7283a60923e2ecafd28479b1f29843dfa0055cbd53de241b02385395b6e5e42) |
| **`TacitEvmPool`** | Native tBNB shielded pool (**Sourcify Match `63939986`**) | `150966513` | [`0x1ec65568…baf3`](https://testnet.bscscan.com/address/0x1ec65568986f5379a4e9f41696fda1849e4cbaf3#code) · [Sourcify](https://repo.sourcify.dev/97/0x1ec65568986F5379a4e9F41696fdA1849E4CBaF3) · [tx](https://testnet.bscscan.com/tx/0xddb2caf78211a9d740e476040bd4151616f2ec0ca44fb1681b2b28678b3c0f0b) |
| **1. Alice Deposit** | `0.001 tBNB` → shielded note commitment | `150966722` | [`0x4d3e8c4e…460f`](https://testnet.bscscan.com/tx/0x4d3e8c4ec177baae42f805869021d42eb20b3f27bc04d8e939c99983964f460f) |
| **2. Alice → Bob Private Send** | `0.0003 tBNB` to Bob + `0.0007 tBNB` private change (`msg.value = 0`) | `150966757` | [`0x14858f98…21fe`](https://testnet.bscscan.com/tx/0x14858f98d008fefd29c0d2b29c7cf512bd3d60e86d91609b44fd14952e2721fe) |
| **3. Bob Public Exit** | `0.0003 tBNB` → fresh unlinkable `0x1eb6…9fd4` | `150966811` | [`0x3fbaeb50…0139`](https://testnet.bscscan.com/tx/0x3fbaeb50b68fb1a5f661aadb3920b7da3fc5053dc7326b7af51ed1597c430139) |

---

## Live 3-Flow Latency & Bypass Summary ([`ROUTING-REPORT.md`](./ROUTING-REPORT.md))

- **Echo IP separation:** `3/3` differing pairs (`api64.ipify.org`, raw IPs redacted) in both `live:bypass` and `bsc97:bench`.
- **66-execution Direct vs Nym benchmark** on our live BSC97 pool (`60/60` warm PASS, `0` direct RPC/echo leaks):

| BNB Application Flow | Direct Median / p95 | Nym Mixnet Median / p95 | Warm Overhead |
|---|---:|---:|---:|
| **`POOL_HISTORY`** (`chainId` + `block` + `head()` + `getLogs`) | `1,123 ms` / `2,550 ms` | **`2,758 ms` / `3,456 ms`** | `+1,634 ms` (`2.45×`) |
| **`POOL_RECOVERY_READ_ONLY`** (`chainId` + `head()` + `getLogs`) | `1,049 ms` / `2,161 ms` | **`2,272 ms` / `2,484 ms`** | `+1,224 ms` (`2.17×`) |
| **`POOL_RECEIPT_CONFIRMATION`** (`receipt` + `txByHash` + `block`) | `912 ms` / `1,531 ms` | **`2,490 ms` / `3,424 ms`** | `+1,578 ms` (`2.73×`) |

---

## Use of the BNB Stack

| BNB Chain Layer | How Tacit × Nym Uses It |
|---|---|
| **Solidity 0.8.36 (`via_ir`) + BN254 Precompile (`0x08`)** | Immutable, admin-free `TacitEvmPool` + `TransactVerifier` verifying Groth16 proofs on-chain via BSC EVM `ecPairing`. |
| **Native tBNB + BEP-20 Support** | Single-relation shielded pool supporting both native `tBNB` (`address(0)`) and standard BEP-20 tokens with `FeeOnTransferAsset` protection (verified in Foundry `TacitEvmPool.t.sol`). |
| **Foundry (`forge` + `anvil`)** | Unit, fuzz (128 runs), double-spend, `extDataHash` tampering, BEP-20, and real Groth16 verifier tests (`contracts/test/TacitEvmPool.t.sol`) + local Anvil `chain1337` E2E gate. |
| **Sourcify & BscScan Testnet Verification** | Full exact-match Sourcify verification (`63939985` / `63939986`) and public BscScan Testnet contract/tx proof. |
| **Dual BSC97 JSON-RPC + EIP-155 + EIP-1193** | Offline EIP-155 chain 97 (`0x61`) signing, adaptive chunked `eth_getLogs` (`scanLogsChunked`), and reusable EIP-1193 `createNymBnbProvider()` with dual BSC RPC failover (`publicnode.com` + `bnbchain.org`) strictly through Nym. |

### Drop-in EIP-1193 Provider (5 Lines for Any BNB dApp, Wallet, or Agent)

```ts
import { createNymBnbProvider } from './src/sdk/nym-bnb-provider.ts';

const provider = createNymBnbProvider(); // Fail-closed chain 0x61 + dual BSC97 RPC via Nym
const blockNumber = await provider.request({ method: 'eth_blockNumber' });
// Compatible with viem `custom(provider)` and ethers `new BrowserProvider(provider)`
```

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (Strict HTTP CSP + 6-Vector JS Guard + PerformanceObserver)"]
    UI["/bsc97.html Shielded Wallet & Telemetry\nEphemeral bp1 + Encrypted Envelope + Offline EIP-155"]
    PW["Isolated Proof Worker\n(snarkjs Groth16 WASM, connect-src 'self', worker-src 'none')"]
    SDK["EIP-1193 Nym Provider + Lazy @nymproject/mix-fetch v3.1.2\n(Cover Traffic + Poisson Timing ON)"]
    UI --> PW
    UI --> SDK
  end
  SDK -- "Encrypted Sphinx Packets (wss: gateway)" --> MIX["Nym 3-Hop Mixnet + Exit IPR"]
  MIX -- "JSON-RPC (0 direct browser requests)" --> RPC["BSC Testnet 97 RPC\nPublicNode / BNB Dataseed"]
  RPC --> POOL["Verified TacitEvmPool + TransactVerifier\n(0x1ec65568…baf3)"]
```

---

## Quick Start & Local Production Hosting

Requires **Node.js >= 22.18.0** and **Foundry (`forge`, `anvil`)**.

```bash
# 1. Install cleanly (no dependency lifecycle scripts)
npm ci --ignore-scripts --no-audit --no-fund

# 2. Static checks, Foundry Solidity tests, socket audit & full test suite
npm run typecheck
npm run contracts:test
npm run audit:sockets
npm test

# 3. Build production (dist/) and serve locally with exact Vercel CSP + Brotli/gzip headers
npm run build
npm run prod:serve -- --compress
# Open http://127.0.0.1:4180/bsc97.html (with DevTools -> Network open)

# 4. Run autonomous shielded payout agent (live BSC97 scan via Nym + local Groth16 proof)
npm run agent:demo

# 5. Run live Nym routing, bypass, CDP egress audit, and 66-run 3-flow benchmarks
npm run live:preflight -- --chain-id 97
npm run live:bypass -- --chain-id 97
npm run audit:egress
npm run bsc97:bench -- --pairs 10

# 6. Build & run 14-step local Anvil chain1337 E2E wallet gate
npm run build:local
npm run local:gate
```

See [`scripts/README.md`](./scripts/README.md) for the complete script inventory and [`docs/SUBMISSION-KIT.md`](./docs/SUBMISSION-KIT.md) for the demo video script, X launch thread, and HackQuest rubric map.

---

## Hosting & Honest Boundaries

- **Static hosting ready:** Exact HTTP CSP, worker CSP, binary MIME, and immutable `.zkey`/`.wasm` cache headers configured in [`vercel.json`](./vercel.json) (Vercel) and [`public/_headers`](./public/_headers) (Netlify), verified locally under Brotli/gzip via `npm run prod:serve -- --compress`.
- **Honest privacy limits:** Nym hides browser IP and RPC metadata from the RPC provider, and Tacit breaks the direct on-chain link between deposit and exit, while on-chain amounts, block timestamps, a small testnet anonymity set, `validator.nymtech.net` bootstrap traffic, and encrypted `wss:` entry-gateway timing remain observable.
- **Testnet prototype only:** Uses an upstream demo `transact_final.zkey` without an independently audited trusted-setup ceremony (`THIRD_PARTY_NOTICES.md`). **Never use with mainnet funds.**
- **License:** `GPL-3.0-only` (`LICENSE`, `COPYING`) — see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
