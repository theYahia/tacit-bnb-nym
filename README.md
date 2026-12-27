# Tacit × Nym — Fail-Closed Nym Mixnet Network Privacy for BNB Chain Shielded Payouts

> **BNB Privacy Hackathon — Nym Track (*Network Privacy for Wallets, Apps and Agents*)**
>
> **Why this matters:** Even a zero-knowledge privacy pool leaks your IP address, timing, and deposit↔withdraw correlation straight to the RPC provider unless network traffic is protected by a mixnet. **Tacit × Nym** routes **100% of BNB Smart Chain (chain 97) RPC reads and signed transaction broadcasts through the Nym mixnet (`@nymproject/mix-fetch` v3.1.2, cover traffic + Poisson timing ON)** under non-bypassable **HTTP Content-Security-Policy + JS `fetch`/`XHR` guards** — paired with a real, Sourcify-verified **Groth16 BN254 Poseidon shielded payout pool** live on BSC Testnet.

- **Full Nym Routing Report (`NYM-01`..`NYM-07` + 66-run benchmark):** [`ROUTING-REPORT.md`](./ROUTING-REPORT.md)
- **Auditable Redacted Live JSON Receipts:** [`reports/`](./reports/)
- **Verified Solidity Contracts:** [`contracts/`](./contracts/) (`TacitEvmPool.sol`, `TransactVerifier.sol`, `SafeTransferLib.sol`)
- **Third-Party Licenses & Demo Ceremony Notice:** [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)

---

## Defense-in-Depth Network Privacy (Zero Direct RPC Leaks)

1. **Non-writable JS Guard (`src/protected/guard.ts`):** Locks `globalThis.fetch` and `XMLHttpRequest.prototype.open` before app code runs — any clearnet attempt to BSC RPC or echo throws `DIRECT_TRANSPORT_BLOCKED` (`0` network packets).
2. **Enforced HTTP CSP (`src/protected/csp.ts`, `vercel.json`, `public/_headers`):** `connect-src 'self' https://validator.nymtech.net wss:` blocks direct RPC/echo at the browser network stack **even when the JS guard is absent** (proven live on `/bypass-control.html`).
3. **Fail-Closed Transport Latch (`src/protected/transport.ts`):** On tunnel failure or offline state, transport permanently latches to `failed` with **0 clearnet fallback attempts** (proven live in `reports/live-bypass-2026-12-27.json`).
4. **No Browser-Extension RPC Leaks:** MetaMask / `window.ethereum` is intentionally excluded because extension wallets bypass mixnet routing and query their own clearnet RPCs. All signing runs offline (EIP-155) in device memory and broadcasts via `eth_sendRawTransaction` through Nym.
5. **Real-Time Browser & Node Auditing:** `/bsc97.html` embeds a live `PerformanceObserver('resource')` outbound traffic auditor, and `npm run audit:sockets` verifies `0` outbound TCP sockets via `node:diagnostics_channel`.
6. **Lazy SDK Loading:** `@nymproject/mix-fetch` (~18 MB WASM bundle) loads dynamically only when the user initiates a Nym tunnel, keeping initial page paint lightweight and fast.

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

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (Strict HTTP CSP + Non-Writable fetch/XHR Guard + PerformanceObserver)"]
    UI["/bsc97.html & /protected.html\nEphemeral bp1 Wallet + Offline EIP-155 Signer"]
    PW["Isolated Proof Worker\n(snarkjs Groth16 WASM, connect-src 'self')"]
    NYM["Lazy @nymproject/mix-fetch v3.1.2\n(Cover Traffic + Poisson Timing)"]
    UI --> PW
    UI --> NYM
  end
  NYM -- "Encrypted Sphinx Packets (wss: gateway)" --> MIX["Nym Mixnet + Exit IPR"]
  MIX -- "JSON-RPC (0 direct browser requests)" --> RPC["BSC Testnet RPC\nbsc-testnet-rpc.publicnode.com (chain 97)"]
  RPC --> POOL["Verified TacitEvmPool + TransactVerifier\n(0x1ec65568…baf3)"]
```

### Four Purpose-Built Web Entrypoints

| Route | Purpose | Direct RPC Policy |
|---|---|---|
| **`/`** (`index.html`) | **Landing & Transport Lab** — flagship CTA to `/bsc97.html` + explicit Direct vs Nym preflight diagnostic. | Intentional labeled diagnostic baseline only. |
| **`/bsc97.html`** | **Live BSC97 + Nym Pool Client** — scan live verified `TacitEvmPool` over Nym, inspect live `PerformanceObserver` traffic auditor, test bypass guard, generate a browser Groth16 proof, and optionally broadcast a real BSC97 deposit via Nym. | **Blocked** (JS guard + HTTP `PROTECTED_CSP`). |
| **`/protected.html`** | **Protected Wallet Desk** — full local Anvil chain1337 lifecycle (Deposit → Send privately with change → Encrypted envelope backup/restore → Pairwise note consolidation → Full exit) + strict fail-closed default mode. | **Blocked** (JS guard + HTTP `PROTECTED_CSP`). |
| **`/bypass-control.html`** | **CSP-Only Control** — intentionally omits JS guard to prove HTTP `Content-Security-Policy` alone blocks clearnet RPC/echo while Nym succeeds. | **Blocked** (HTTP `PROTECTED_CSP`). |

---

## Quick Start & Verification

Requires **Node.js >= 22.18.0** (Foundry `anvil` + Chromium/Edge optional for browser E2E gates).

```bash
# 1. Install cleanly (no dependency lifecycle scripts)
npm ci --ignore-scripts --no-audit --no-fund

# 2. Static checks, socket leak audit & full test suite (518+ tests)
npm run typecheck
npm run audit:sockets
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

## Hosting & Honest Boundaries

- **Static hosting:** Ready-to-deploy configs with exact HTTP CSP & binary MIME headers in [`vercel.json`](./vercel.json) (Vercel) and [`public/_headers`](./public/_headers) (Netlify). *(GitHub Pages cannot emit custom HTTP CSP headers; Cloudflare Pages enforces a 25 MiB per-file limit while `transact_final.zkey` is 28.56 MB.)*
- **Honest privacy limits:** Nym hides browser IP and RPC metadata from the RPC provider, and Tacit breaks the direct on-chain link between deposit and exit, but on-chain amounts, block timestamps, a small testnet anonymity set, `validator.nymtech.net` bootstrap traffic, and encrypted `wss:` entry-gateway timing remain observable.
- **Testnet prototype only:** Uses an upstream demo `transact_final.zkey` without an independently audited trusted-setup ceremony (`THIRD_PARTY_NOTICES.md`). **Never use with mainnet funds.**
- **License:** `GPL-3.0-only` (`LICENSE`, `COPYING`) — see [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
