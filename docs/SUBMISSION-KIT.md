# HackQuest Submission Kit — Tacit × Nym (Nym Track)

> **Event:** BNB Chain Privacy Hackathon (HackQuest, Dec 15, 2026 – Jan 15, 2027)  
> **Track:** Nym — *Network Privacy for Wallets, Apps and Agents* ($10,000)  
> **Judging Weights:** Network-Flow Coverage **30%** · Routing Report **25%** · End-to-End BNB Functionality **25%** · Use of BNB Stack **20%**

---

## 1. Mandatory 4 Links Checklist

- [x] **Codebase URL:** `https://github.com/theYahia/tacit-bnb-nym`
- [ ] **Live App Website URL:** *(Deploy `dist/` to Vercel using committed `vercel.json` when ready; locally verified via `npm run prod:serve -- --compress`)*
- [ ] **Video Pitch URL (2:30–3:00):** *(Record using shot-by-shot script below)*
- [ ] **X (Twitter) Introduction Post URL:** *(Publish thread below once Live URL + Video clip are ready)*

---

## 2. Demo Video Pitch Script (2:45 — High-Signal, Live DevTools Proof)

**Setup before recording:**
- Terminal ready with `npm run prod:serve -- --compress` running (or live Vercel URL once deployed).
- Chrome clean profile at `1440×900` with **DevTools → Network** docked on the right (filter: All, Preserve log ON).
- Second terminal tab ready for `npm run agent:demo` and `npm run contracts:test`.

| Time | Visual on Screen | Spoken Script (Concise & Direct) |
|---|---|---|
| **0:00–0:20** | Split title / `/bsc97.html` hero + Live Route Diagram | "Zero-knowledge privacy pools break on-chain links—but your browser still leaks your IP address, timing, and deposit-to-withdraw correlation straight to the BNB RPC provider. **Tacit × Nym** solves both layers: a Sourcify-verified Groth16 Poseidon shielded pool on BSC Testnet, routed 100% through the Nym mixnet with fail-closed zero-leak guarantees." |
| **0:20–1:05** | `/bsc97.html` + **Chrome DevTools → Network** open side-by-side. Click **Connect Nym & Scan Live Pool**. | "Watch Chrome DevTools live as we connect `@nymproject/mix-fetch` with cover traffic and Poisson timing enabled. The client scans our verified `TacitEvmPool` on BSC Testnet chain 97 using adaptive chunked `eth_getLogs` and verifies the Poseidon Merkle root locally. Look at the Network panel and the live `PerformanceObserver` auditor: **zero direct requests** to `publicnode.com` or `bnbchain.org`—only same-origin static files, Nym topology bootstrap, and encrypted Sphinx `wss:` gateway frames." |
| **1:05–1:40** | Click **Run 6-Vector Bypass Test**, then open `/bypass-control.html` and click **Attempt Direct fetch**. | "We enforce defense-in-depth across two independent layers. First, a non-writable 6-vector JS guard blocks `fetch`, `XHR`, `sendBeacon`, `EventSource`, RPC `WebSocket`, and `RTCPeerConnection` WebRTC IP leaks before a single packet leaves. Second, even on `/bypass-control.html` where the JS guard is intentionally omitted, strict HTTP `Content-Security-Policy` blocks clearnet RPC at the browser network stack while Nym mixnet still verifies chain `0x61`." |
| **1:40–2:10** | Show Echo diff + 66-run 3-flow benchmark table + BscScan Testnet 5-tx table. | "Our routing report documents 3-of-3 differing exit IPs on `api64.ipify.org` and a 66-execution alternating benchmark across three real BNB flows—Pool History, Recovery Rescan, and Receipt Confirmation—achieving 60-of-60 warm passes at only 1.2 to 1.6 seconds of median mixnet overhead and zero clearnet leaks. All five live BSC Testnet transactions—deploy, deposit, private transfer with change, and unlinkable exit—were signed offline and broadcast exclusively through Nym." |
| **2:10–2:35** | Click **Open Wallet → Export Encrypted Envelope → Prove** (show progress bar & `VERIFIED`), then quick cut to terminal running `npm run agent:demo` + `forge test`. | "Everything works end-to-end across all three pillars of the Nym track: a full shielded wallet with encrypted `bp1` backup envelopes and browser Groth16 proving, a drop-in EIP-1193 Nym BNB Provider for `viem` and `ethers`, and an autonomous shielded payout agent verified for zero external Node TCP sockets—backed by Foundry native tBNB + BEP-20 tests and 530+ automated checks." |
| **2:35–2:45** | Show GitHub repo + BscScan/Sourcify links + Honest Scope banner. | "Full-stack network and on-chain privacy for BNB Chain—reproducible in one command, audited end-to-end. Check the repo, routing report, and live demo linked below." |

---

## 3. X (Twitter) Launch Thread Draft

**Tweet 1 (Hook + 45s Demo Clip):**
> Even a ZK privacy pool leaks your IP & timing straight to the RPC provider unless network traffic travels through a mixnet.
>
> Introducing **Tacit × Nym** for the @BNBCHAIN Privacy Hackathon (@nymproject Track):
> - 100% BSC Testnet (97) RPC & tx broadcasts via `@nymproject/mix-fetch` (cover + Poisson ON)
> - 6-vector JS guard (blocks fetch, XHR, sendBeacon, SSE, RPC-WS & WebRTC!) + strict HTTP CSP
> - Sourcify-verified Groth16 BN254 Poseidon shielded pool (tBNB + BEP-20)
> - Drop-in EIP-1193 Nym Provider + Autonomous Shielded Payout Agent
>
> Repo & Routing Report: https://github.com/theYahia/tacit-bnb-nym
> Live Demo: [INSERT VERCEL URL]
>
> Built for @HackQuest_ #BNBChain #Nym #ZKPrivacy

**Tweet 2 (Hard Evidence & Benchmarks):**
> Proof, not claims:
> - **0 direct RPC / echo leaks** across 5 live BSC97 txs (`deploy` → `deposit` → `privateSend` → `publicExit`), 66 alternating benchmark runs, and live CDP + Node socket egress audits
> - **3/3 differing exit IPs** on `api64.ipify.org`
> - **60/60 warm passes** across 3 real BNB flows (`+1.2–1.6s` median mixnet overhead)
> - Verified contracts on Sourcify (`#63939985` / `#63939986`) & Foundry fuzz suite
>
> Full redacted JSON receipts in `reports/` & `ROUTING-REPORT.md`.

**Tweet 3 (For BNB Builders & Agents):**
> Want fail-closed Nym routing in your own BNB wallet, dApp, or AI agent?
>
> Drop in our EIP-1193 `createNymBnbProvider()` (dual BSC97 RPC failover strictly via Nym, `viem`/`ethers` compatible) or run our headless shielded payout agent (`npm run agent:demo`).
>
> Honest testnet prototype — never use demo zkey with mainnet funds.

---

## 4. HackQuest Form Copy (Mapped 1:1 to Judging Criteria)

- **Project Name:** Tacit × Nym — Fail-Closed Mixnet Privacy for BNB Chain Shielded Payouts
- **Tagline:** Full-stack privacy for BNB Chain wallets, apps & agents: 100% Nym mixnet RPC/broadcast routing (6-vector guard + HTTP CSP, 0 leaks) + verified Groth16 BN254 shielded pool.
- **Track:** Nym — Network Privacy for Wallets, Apps and Agents
- **Rubric Self-Map for Judges:**
  1. **Network-Flow Coverage (30%):** 100% of BSC97 JSON-RPC reads & `eth_sendRawTransaction` broadcasts route through `@nymproject/mix-fetch` v3.1.2 (cover + Poisson ON). Non-writable 6-vector JS guard blocks `fetch`, `XHR`, `sendBeacon`, `EventSource`, RPC `WebSocket`, and `RTCPeerConnection`. Strict HTTP CSP (`connect-src 'self' https://validator.nymtech.net wss:`) blocks clearnet even without JS guard. Every clearnet exception (`'self'`, `validator.nymtech.net`, encrypted `wss:` gateway) is inventoried in `ROUTING-REPORT.md` Section 1. MetaMask/extension RPC leaks excluded by design.
  2. **Routing Report (25%):** `ROUTING-REPORT.md` + redacted JSON receipts in `reports/` cover 3/3 echo IP separation (`api64.ipify.org`), 4-context bypass proof (`live:bypass`), live CDP + Node socket egress audit (`audit:egress`, `audit:sockets`), and 66-execution alternating Direct vs Nym benchmark across 3 real flows (`POOL_HISTORY`, `POOL_RECOVERY_READ_ONLY`, `POOL_RECEIPT_CONFIRMATION`: 60/60 warm PASS, `+1.2–1.6s` median overhead, `0` leaks).
  3. **End-to-End Functionality on BNB Chain (25%):** 5 real BSC Testnet 97 txs broadcast 100% via Nym (`browserDirectRpcAttempts: 0`): deploy `TransactVerifier` & `TacitEvmPool`, Alice deposit (`0.001 tBNB`), Alice→Bob private send (`0.0003 tBNB` + `0.0007` change), Bob public exit (`0.0003 tBNB` to fresh `0x1eb6…9fd4`). Live interactive `/bsc97.html` shielded wallet + encrypted `bp1` envelope + browser Groth16 worker + autonomous payout agent (`npm run agent:demo`) + 14-step local Anvil E2E gate.
  4. **Use of the BNB Stack (20%):** Solidity `0.8.36` (`via_ir`) using BN254 `ecPairing` precompile (`0x08`), Sourcify exact-match verification (`63939985`/`63939986`), Foundry unit/fuzz/BEP-20/Groth16 test suite (`contracts/test/TacitEvmPool.t.sol`), dual BSC97 RPC failover (`publicnode.com` + `bnbchain.org`) strictly over Nym, offline EIP-155 signing, adaptive chunked `eth_getLogs`, and drop-in EIP-1193 `createNymBnbProvider()` for `viem`/`ethers`.
