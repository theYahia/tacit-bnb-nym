# Tacit × Nym — User & Judge Guide

> **BNB Chain Privacy Hackathon — Nym Track (*Network Privacy for Wallets, Apps and Agents*)**
>
> **Tacit × Nym** routes **100% of BNB Smart Chain (chain 97) JSON-RPC reads and signed transaction broadcasts through the Nym mixnet** (`@nymproject/mix-fetch` v3.1.2, cover traffic + Poisson timing ON) under a **6-vector JS transport guard + strict HTTP Content-Security-Policy**, paired with a live Sourcify-verified **Groth16 BN254 Poseidon shielded pool** (`TacitEvmPool`).

---

## 1. Prerequisites

- **Node.js >= 22.18.0**
- **Foundry (`forge`, `anvil`)** — for Solidity tests (`contracts/`) and local chain1337 E2E sandbox
- **Chromium / Chrome / Edge** — for headless Playwright verification gates

```bash
npm ci --ignore-scripts --no-audit --no-fund
```

---

## 2. Running the Local Production Hosting Server (`dist/`)

Build the production bundle and serve it locally with the **exact HTTP `Content-Security-Policy`, worker CSP, MIME types, and optional Brotli/gzip compression** defined in `vercel.json` / `public/_headers`:

```bash
npm run build
npm run prod:serve -- --compress
```

Open **`http://127.0.0.1:4180/bsc97.html`** (with **DevTools → Network** open):

1. **Zero-tBNB 60-Second Verification:**
   - Click **Connect Nym & Scan Live Pool** — lazily loads `@nymproject/mix-fetch`, connects to the Nym mixnet, scans the live Sourcify-verified `TacitEvmPool` (`0x1ec65568…baf3`) using chunked `eth_getLogs`, verifies the canonical Poseidon Merkle root, and streams every RPC call in the Live Nym Telemetry log. Confirm `0` direct requests to `bsc-testnet-rpc.publicnode.com` in DevTools.
   - Click **Run 6-Vector Bypass Test** — verifies non-writable JS blocking on `fetch`, `XMLHttpRequest`, `navigator.sendBeacon`, `EventSource`, `WebSocket → RPC`, and `RTCPeerConnection` (`0` network packets).
   - Click **Check Nym Echo (Redacted)** — verifies exit IP routing through Nym without exposing raw IP addresses.
   - Click **Run Live 1× 3-Flow Probe via Nym** — executes real `POOL_HISTORY`, `POOL_RECOVERY_READ_ONLY`, and `POOL_RECEIPT_CONFIRMATION` calls over Nym directly in your browser.
   - Click **Open ephemeral `bp1` wallet** → **Prove against live BSC97 root** — downloads pinned `transact.wasm` + `transact_final.zkey` (28.56 MB, verified via SHA-256 even under Brotli/gzip CDN compression) and verifies a real browser Groth16 BN254 proof inside an isolated Web Worker (`worker-src 'none'`, `connect-src 'self'`).
2. **Full Live BSC Testnet (97) Shielded Lifecycle (Optional, Disposable Testnet Key Only):**
   - Export your encrypted `bp1` identity envelope (PBKDF2 600k + AES-256-GCM) so your shielded notes survive page reloads.
   - Run **Deposit (`0.001 tBNB`)** → **Rescan Balance via Nym** → **Private Send (`bp1 → bp1` with change, `msg.value = 0`)** → **Public Exit (`bp1 → fresh 0x`)**.
   - Every transaction is signed offline (EIP-155, chain 97) in device memory (key buffer immediately zeroed with `.fill(0)`) and broadcast strictly via `eth_sendRawTransaction` through Nym.
3. **Independent Pure-HTTP CSP Negative Control (`/bypass-control.html`):**
   - Intentionally omits the JS guard (`fetch` stays writable). Trigger direct `fetch`/`XHR` to watch the browser reject both via `Content-Security-Policy` (`SecurityPolicyViolationEvent`, `0` HTTP responses), then run Nym `eth_chainId` under the exact same policy (`0x61`).
4. **Transport Preflight Lab (`/`):**
   - Explicit clearnet diagnostic baseline vs Nym mixnet preflight on chain 97.

---

## 3. Running the Local Anvil Wallet Sandbox (`chain1337`)

To test the complete Deposit → Private Send → Encrypted Envelope Restore → Pairwise Note Consolidation → Full Exit flow locally on Anvil with zero external traffic:

```bash
npm run build:local
npm run local:serve
# Open http://127.0.0.1:18547/protected.html

# Or run the automated 14-step browser E2E gate:
npm run local:gate
```

---

## 4. Autonomous Shielded Payout Agent & EIP-1193 Provider

### Autonomous Payout Agent (CLI)

Monitors the live BSC97 `TacitEvmPool` via Nym mixnet, verifies the canonical Merkle root, builds a real Groth16 proof locally, and audits `0` direct Node TCP sockets (`node:diagnostics_channel`):

```bash
npm run agent:demo
```

### Reusable EIP-1193 Nym BNB Provider (for `viem` / `ethers` / Wallets / Agents)

```ts
import { createNymBnbProvider } from './src/sdk/nym-bnb-provider.ts';

const provider = createNymBnbProvider({
  rpcEndpoints: [
    'https://bsc-testnet-rpc.publicnode.com',
    'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  ],
});
const chainId = await provider.request({ method: 'eth_chainId' }); // '0x61' via Nym
```

---

## 5. Automated Verification Commands

```bash
npm run typecheck                        # TypeScript strict check
npm test                                 # 530+ unit, protocol, guard, SDK, UI tests
cd contracts && forge test -vvv && cd .. # Foundry native tBNB + BEP-20 + fuzz + Verifier tests
npm run audit:sockets                    # Node diagnostics_channel 0-socket leak check
npm run audit:egress                     # Live browser CDP + OS zero-leak egress audit
npm run live:preflight -- --chain-id 97  # Direct vs Nym preflight
npm run live:bypass -- --chain-id 97     # 4-context bypass & pure HTTP CSP proof
npm run bsc97:bench -- --pairs 10        # 66-execution Direct vs Nym 3-flow benchmark
```

---

## 6. Security & Privacy Boundaries

- **Testnet prototype only:** Uses an upstream demo `transact_final.zkey` without an independently audited powers-of-tau ceremony (`THIRD_PARTY_NOTICES.md`). **Never use with mainnet funds.**
- **Explicit clearnet exceptions:** Same-origin static assets (`'self'`), Nym topology bootstrap (`https://validator.nymtech.net`), and encrypted Nym entry gateway carrier (`wss:`).
- **On-chain boundaries:** Tacit breaks the direct deposit-to-exit link via Groth16 commitments/nullifiers and Nym hides client IP and RPC metadata from the RPC provider, but public amounts, block timestamps, entry-gateway timing, and small testnet anonymity sets remain observable.
- **Legacy local-synthetic harness reference:** Retained in [`docs/LOCAL-SYNTHETIC-GUIDE.md`](./docs/LOCAL-SYNTHETIC-GUIDE.md).
