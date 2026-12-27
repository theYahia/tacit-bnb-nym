# Tacit × Nym — Private Payouts on BNB Smart Chain over Nym Mixnet

> **BNB Privacy Hackathon (Nym Mixnet Track)** — A Tornado/Tacit-derived **Groth16 BN254 Poseidon shielded privacy pool** live on **BNB Smart Chain Testnet (chain 97)**, where **all browser-to-RPC traffic is routed exclusively through Nym mixnet (`@nymproject/mix-fetch` v3.1.2)** under non-bypassable HTTP CSP + JS direct-transport guards with **zero clearnet fallback**.

- **Full Nym Routing Report (all 4 rubric sections + 66-execution benchmark):** [`ROUTING-REPORT.md`](./ROUTING-REPORT.md)
- **Third-Party Licenses & Demo Ceremony Notice:** [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)
- **Local Synthetic & Security Guide:** [`USER-GUIDE.md`](./USER-GUIDE.md)

---

## Live Proof on BSC Testnet (Chain 97) — Broadcast 100% via Nym Mixnet

All 5 transactions below were signed offline (EIP-155, chain 97) and broadcast exclusively through the Nym mixnet inside a CSP-protected Chromium context (**`browserDirectRpcAttempts: 0`**):

| Artifact / Step | Details | Block | BscScan Testnet |
|---|---|---:|---|
| **`TransactVerifier`** | Groth16 BN254 Solidity verifier | `150966497` | [`0x89613907…effa`](https://testnet.bscscan.com/address/0x8961390716dcac383e7a2fe5fa7565bd5967effa) · [tx](https://testnet.bscscan.com/tx/0xe7283a60923e2ecafd28479b1f29843dfa0055cbd53de241b02385395b6e5e42) |
| **`TacitEvmPool`** | Native tBNB Poseidon Merkle shielded pool | `150966513` | [`0x1ec65568…baf3`](https://testnet.bscscan.com/address/0x1ec65568986f5379a4e9f41696fda1849e4cbaf3) · [tx](https://testnet.bscscan.com/tx/0xddb2caf78211a9d740e476040bd4151616f2ec0ca44fb1681b2b28678b3c0f0b) |
| **1. Alice Deposit** | `0.001 tBNB` → shielded note commitment | `150966722` | [`0x4d3e8c4e…460f`](https://testnet.bscscan.com/tx/0x4d3e8c4ec177baae42f805869021d42eb20b3f27bc04d8e939c99983964f460f) |
| **2. Alice → Bob Private Send** | `0.0003 tBNB` to Bob + `0.0007 tBNB` private change (`msg.value = 0`) | `150966757` | [`0x14858f98…21fe`](https://testnet.bscscan.com/tx/0x14858f98d008fefd29c0d2b29c7cf512bd3d60e86d91609b44fd14952e2721fe) |
| **3. Bob Public Exit** | `0.0003 tBNB` → fresh unlinkable `0x1eb6…9fd4` | `150966811` | [`0x3fbaeb50…0139`](https://testnet.bscscan.com/tx/0x3fbaeb50b68fb1a5f661aadb3920b7da3fc5053dc7326b7af51ed1597c430139) |

---

## Nym Routing Highlights (`ROUTING-REPORT.md`)

- **Bypass prevention (`npm run live:bypass -- --chain-id 97`):**
  - JS `fetch` / `XMLHttpRequest` guard (`src/protected/guard.ts`): **`0` direct attempts** (`DIRECT_TRANSPORT_BLOCKED`).
  - Pure HTTP `Content-Security-Policy` without JS guard (`/bypass-control.html`): **`0` direct responses**, DOM `connect-src` violations logged, while **Nym mixnet succeeds (`0x61` + `3/3` differing echo IPs)** under the exact same policy.
  - Offline tunnel failure: latches permanently to `failed`, **`0` direct fallback attempts**.
- **66-execution Direct vs Nym benchmark on live BSC97 pool (`60/60` warm PASS, `0` direct RPC/echo leaks, `3/3` echo IP diff):**

| BNB Application Flow | Direct Median / p95 | Nym Mixnet Median / p95 | Overhead |
|---|---:|---:|---:|
| **`POOL_HISTORY`** (`chainId` + `block` + `head()` + `getLogs`) | `1,123 ms` / `2,550 ms` | **`2,758 ms` / `3,456 ms`** | `+1,634 ms` |
| **`POOL_RECOVERY_READ_ONLY`** (`chainId` + `head()` + `getLogs`) | `1,049 ms` / `2,161 ms` | **`2,272 ms` / `2,484 ms`** | `+1,224 ms` |
| **`POOL_RECEIPT_CONFIRMATION`** (`receipt` + `txByHash` + `block`) | `912 ms` / `1,531 ms` | **`2,490 ms` / `3,424 ms`** | `+1,578 ms` |

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (Strict HTTP CSP + Non-Writable fetch/XHR Guard)"]
    UI["/bsc97.html & /protected.html\nEphemeral bp1 Wallet (Device Memory)"]
    PW["Isolated Proof Worker\n(snarkjs Groth16 WASM, connect-src 'self')"]
    NYM["@nymproject/mix-fetch v3.1.2\n(Cover Traffic + Poisson Timing)"]
    UI --> PW
    UI --> NYM
  end
  NYM -- "Encrypted Sphinx Packets (wss: gateway)" --> MIX["Nym Mixnet + Exit IPR"]
  MIX -- "JSON-RPC (0 direct browser requests)" --> RPC["BSC Testnet RPC\nbsc-testnet-rpc.publicnode.com (chain 97)"]
  RPC --> POOL["TacitEvmPool + TransactVerifier\n(0x1ec65568…baf3)"]
```

### Four Purpose-Built Web Entrypoints

| Route | Purpose | Direct RPC Policy |
|---|---|---|
| **`/`** (`index.html`) | **Transport Lab** — explicit Direct vs Nym preflight comparison (`eth_chainId` + redacted echo IP). | Intentional labeled diagnostic baseline only. |
| **`/bsc97.html`** | **Live BSC97 + Nym Pool Client** — scan live deployed `TacitEvmPool` over Nym, test JS/CSP bypass guard live, and generate a real client-side Groth16 proof against the live BSC97 Merkle root. | **Blocked** (JS guard + HTTP `PROTECTED_CSP`). |
| **`/protected.html`** | **Protected Wallet Desk** — full interactive local chain1337 lifecycle (Deposit → Send privately with change → Encrypted envelope backup/restore → Pairwise note consolidation → Full exit) + strict fail-closed default mode. | **Blocked** (JS guard + HTTP `PROTECTED_CSP`). |
| **`/bypass-control.html`** | **CSP-Only Control** — intentionally omits JS guard to prove HTTP `Content-Security-Policy` alone blocks clearnet RPC/echo while Nym succeeds. | **Blocked** (HTTP `PROTECTED_CSP`). |

---

## Quick Start & Verification

Requires **Node.js >= 22.18.0** (Foundry `anvil` + Chromium/Edge optional for browser E2E gates).

```bash
# 1. Install cleanly (no dependency lifecycle scripts)
npm ci --ignore-scripts --no-audit --no-fund

# 2. Static checks & full protocol/unit/UI test suite (515+ tests)
npm run typecheck
npm test

# 3. Build production (dist/) and local chain1337 integration (dist-local/)
npm run build
npm run build:local

# 4. Run 14-step local Anvil E2E browser gate (self-starting & self-cleaning)
npm run local:gate

# 5. Or launch interactive local wallet preview at http://127.0.0.1:18547/protected.html
npm run local:serve

# 6. Reproduce live Nym routing & 66-execution BSC97 benchmarks
npm run live:preflight -- --chain-id 97
npm run live:bypass -- --chain-id 97
npm run bsc97:bench -- --pairs 10
```

---

## Hosting Requirements

Static hosting **must** serve the per-path HTTP `Content-Security-Policy` headers (document + workers) and binary MIME types (`.wasm`, `.zkey`). Ready-to-deploy configs are included for:
- **Vercel:** [`vercel.json`](./vercel.json)
- **Netlify:** [`public/_headers`](./public/_headers)

*(GitHub Pages cannot set custom HTTP CSP headers; Cloudflare Pages has a 25 MiB per-file limit while `transact_final.zkey` is 28.56 MB.)*

---

## Honest Security & Privacy Boundaries

- **What Tacit + Nym hides:** Groth16 commitments/nullifiers break the direct on-chain link between deposit and public exit; Nym mixnet with cover traffic & Poisson timing hides client IP and RPC correlation from the BSC RPC provider.
- **What remains observable:** On-chain deposit/withdrawal amounts, block timestamps, a small testnet anonymity set, initial static asset delivery from the app origin, `validator.nymtech.net` topology fetches, and encrypted `wss:` entry-gateway timing.
- **Testnet prototype only:** Uses an upstream demo `transact_final.zkey` without an independently audited trusted-setup ceremony (see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)). **Never use with mainnet funds.**

## License

Licensed under **`GPL-3.0-only`** (`LICENSE`, `COPYING`) due to bundled `snarkjs` / `circomlib` proving components. See [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) for upstream Apache-2.0 (`@nymproject/mix-fetch`) and MIT (`z0r0z/tacit`, `@noble/*`, `solady`) attributions.
