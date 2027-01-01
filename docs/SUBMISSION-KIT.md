# HackQuest Submission Kit — Tacit × Nym (Nym Track)

> **Event:** BNB Chain Privacy Hackathon (HackQuest, Dec 15, 2026 – Jan 15, 2027)  
> **Track:** Nym — *Network Privacy for Wallets, Apps and Agents* ($10,000)  
> **Judging Weights:** Network-Flow Coverage **30%** · Routing Report **25%** · End-to-End BNB Functionality **25%** · Use of BNB Stack **20%**

---

## 1. Mandatory 4 Links Checklist

- [x] **Codebase URL:** `https://github.com/theYahia/tacit-bnb-nym` (`GPL-3.0-only`, `PUBLIC`)
- [x] **Live App Website URL:** `https://tacit-bnb-nym.vercel.app` *(Vercel live deploy verified `2027-01-01` via `curl -sI` — Brotli `br`, exact HTTP CSP, worker CSP, `28,558,285 B` `.zkey` `immutable` — and live Playwright page+worker CDP audit: `5/5` Judge Audit, `9/9` vectors, `/bypass-control.html` PASS, `0` leaks)*
- [x] **Video Pitch URL (EN HD MP4, Release `v1.0.0`):** `https://github.com/theYahia/tacit-bnb-nym/releases/download/v1.0.0/tacit-nym-pitch-en.mp4` *(also upload this exact MP4 as Unlisted YouTube / Loom if HackQuest requires a streaming embed URL)*
- [ ] **X (Twitter) Introduction Post URL:** *(Publish thread below with `tacit-nym-pitch-en.mp4` attached, then paste tweet URL into HackQuest)*

---

## 2. Demo Video Pitch Script (2:45 — Live DevTools + OS Airlock + Gasless Exit Proof)

**Setup before recording:**
- Live Vercel URL open in clean Chrome profile at `1440×900` with **DevTools → Network** docked on the right (All, Preserve log ON).
- Terminal split ready with `npm run proxy:nym` + `cast block-number --rpc-url http://127.0.0.1:8545`, `npm run audit:airlock`, and `npm run agent:demo`.

| Time | Visual on Screen | Spoken Script (Concise & Direct) |
|---|---|---|
| **0:00–0:20** | Clean dark-fintech `/` Wallet + DevTools Network open | "Zero-knowledge privacy pools break on-chain links—but your browser still leaks IP and timing to RPCs (even upstream Tacit Pay Pool relies on 1-hop forwarders/Nostr and isn't on BNB Chain), fresh exit addresses leak when funded with gas, and AI agents paying on-chain expose their entire vendor graph. **Tacit × Nym** brings Tacit's frozen, 176-contribution ceremony Pay Pool natively to BNB Chain (`BSC97` + `opBNB`) with 100% Nym 3-hop cover+Poisson mixing, BEP-20 gasless exits, and anonymous Agent-to-Agent P2P payments." |
| **0:20–0:55** | Switch to **`Agent P2P`** tab on `/` and click **`Run Full A2A Settlement`** (0 tBNB!). Show `HTTP 402` → real Groth16 BN254 `bp1 → bp1` proof → `tacit-receipt/1` → **`HTTP 200 · PAID (5.00 tUSD) · UNLOCKED`**, plus live BSC97 on-chain tx `0x06bf…181e`. | "First, watch autonomous Agent-to-Agent private P2P commerce. Agent B has no public `0x` wallet—only a `bp1` stealth address—and issues a `tacit://pay` invoice for 5 `tUSD`. Agent A enforces its policy cap, seals a 65-byte encrypted note, generates a real client-side Groth16 BN254 proof with encrypted change, and hands Agent B a stateless `verifyPayment` receipt. Agent B unlocks the API without ever learning who paid. And we already executed this live on BSC Testnet strictly through Nym—tx `0x06bf…181e`, zero direct RPC leaks." |
| **0:55–1:40** | Click **`60s Judge Audit`** in the header (switches smoothly to `Security Audit`, DevTools Network open). Watch all 5 steps pass: Nym 3-hop → Multicall3 → 9-Vec Guard → Nym Echo → Groth16 Proof. | "Now click **`60s Judge Audit`** with zero testnet funds. Watch Chrome DevTools live as `@nymproject/mix-fetch` connects with cover traffic and Poisson timing enabled, batches 5 pool reads into one canonical BNB **Multicall3** call—cutting Nym latency by **2.96×**—verifies all **9 transport & realm-escape guards** including WebTransport, Workers, and iframes, checks a redacted Nym exit IP, and verifies a Groth16 proof. DevTools shows **zero direct requests** to `publicnode.com`, `bnbchain.org`, or `ipify`." |
| **1:40–2:10** | Quick jump to `/bypass-control.html` (pure HTTP CSP blocks clearnet while Nym succeeds), then terminal showing `reports/airlock-egress-audit-2026-12-28.json` (`osProcNetTcpBlockedMatches: 0`) and BscScan gasless exit tx `0x1948…ec8b` (`29 tUSD` to `0 tBNB` address). | "We prove zero leaks at three independent layers: a 9-vector JS guard, pure HTTP CSP without JS guard on `/bypass-control.html`, and an **OS-level DNS-sinkhole + `/proc/net/tcp` airlock** where direct clearnet fails 4-of-4 while Nym succeeds inside the same browser with dedicated Web Worker CDP auditing. On-chain, **4 Sourcify Exact-Match contracts** and **14 live BSC97 txs** cover native `tBNB`, BEP-20 `tUSD`, gasless exits to zero-tBNB addresses, and live Agent P2P settlement—plus 88 benchmark runs (`80/80` warm PASS) and live opBNB Testnet (`0x15eb`)." |
| **2:10–2:35** | Terminal showing `npm run proxy:nym` + `cast block-number --rpc-url http://127.0.0.1:8545`, `npm run agent:mcp` (9 tools), and `npm run agent:p2p`. | "For developers and AI agents, we ship a 5-line Agent Pay SDK, a drop-in EIP-1193 Nym BNB Provider, a fail-closed local Nym JSON-RPC proxy working live with Foundry `cast` and MetaMask, and a **9-tool MCP server** so Claude, Codex, or any LLM agent can invoice, pay privately, and verify receipts anonymously." |
| **2:35–2:45** | Show GitHub repo + CI badge + Honest Scope banner. | "Full-stack network and on-chain privacy for BNB Chain wallets, apps, and agents—reproducible end-to-end and CI-verified. Check the live app, routing report, and repo linked below." |

---

## 3. X (Twitter) Launch Thread Draft

**Tweet 1 (Hook + 45s Demo Clip):**
> Even a ZK privacy pool leaks your IP & timing straight to the RPC provider unless traffic travels through a mixnet—and fresh exit addresses leak you the moment you fund them with gas.
>
> Introducing **Tacit × Nym** for the @BNBCHAIN Privacy Hackathon (@nymproject Track): bringing @tacitfi's frozen EVM Pay Pool (176-contrib Groth16 ceremony) to BNB Chain and upgrading 1-hop forwarders/Nostr to full 3-hop mixnet privacy:
> - 100% BSC Testnet (97) & opBNB (5611) RPC/txs via `@nymproject/mix-fetch` (cover + Poisson ON)
> - 9-vector JS guard + strict HTTP CSP + Worker CDP + OS DNS-sinkhole airlock (`0` leaks)
> - 4× Sourcify Exact-Match contracts: native `tBNB` + BEP-20 `tUSD` + live **gasless relayer exit to `0 tBNB`** + live **Anonymous Agent-to-Agent P2P payment (`bp1 → bp1`, `verifyPayment`)**
> - Canonical **Multicall3** batching cuts Nym mixnet latency by **`2.96×`**!
> - Modern 3-mode Wallet / Agent P2P / 60s Judge Audit + Local Nym Proxy (`cast`/MetaMask) + 9-Tool AI Agent MCP Server
>
> Repo & Routing Report: https://github.com/theYahia/tacit-bnb-nym
> Live Demo: https://tacit-bnb-nym.vercel.app
>
> Built for @HackQuest_ #BNBChain #Nym #ZKPrivacy

**Tweet 2 (Hard Evidence & Benchmarks):**
> Proof, not claims (every metric CI-verified via `npm run verify:reports`):
> - **0 direct RPC / echo / OS TCP leaks** across **14 live BSC97 txs** (incl. live gasless exit + live Agent A→B P2P `0x06bf…181e`), **88 alternating benchmark runs (`80/80` warm PASS)**, page+worker CDP (`auditedWorkerTargets: 1`), and OS airlock (`osProcNetTcpBlockedMatches: 0`)
> - **3/3 differing exit IPs** on `api64.ipify.org`
> - **`2.96×` Nym speedup** via canonical BNB Multicall3 (`5,869 ms → 1,985 ms`)
> - Live 2nd BSC97 RPC (`bnbchain.org`) + **opBNB Testnet (`0x15eb`)** verified over the same Nym tunnel
> - 4× Sourcify Exact Matches (`#63939985`, `#63939986`, `#64023815`, `#64023824`)

**Tweet 3 (For BNB Wallets, dApps & AI Agents):**
> Want fail-closed Nym privacy in your own BNB wallet, CLI, or AI agent?
> - Drop-in EIP-1193 `createNymBnbProvider()` (`viem` / `ethers`, BSC97 + opBNB)
> - `npm run proxy:nym` → `cast block-number --rpc-url http://127.0.0.1:8545` (works with any EVM tool!)
> - `npm run agent:mcp` → **9 stdio MCP privacy & A2A P2P payment tools** for AI agents + `npm run agent:p2p` (stateless `verifyPayment` receipts, `0x`-free!)
>
> Honest BSC97 testnet prototype (exact 176-contrib Tacit Pay Pool ceremony zkey) — unaudited hackathon build, never use with mainnet funds.

---

## 4. HackQuest Form Copy (Mapped 1:1 to Judging Criteria)

- **Project Name:** Tacit × Nym — Full-Stack Network & ZK Privacy for BNB Chain Wallets, Apps & Agents
- **Tagline:** Brings Tacit's frozen EVM Pay Pool (176-contrib ceremony) to BSC & opBNB, upgrading 1-hop forwarders to 100% Nym 3-hop mixnet (9-vector guard + HTTP CSP + OS airlock, 0 leaks) + 4× Sourcify contracts (`tBNB` + gasless `tUSD`) + Multicall3 (`2.96×` faster) + Nym Proxy & 9-Tool MCP Agent Server.
- **Track:** Nym — Network Privacy for Wallets, Apps and Agents
- **Rubric Self-Map for Judges:**
  1. **Network-Flow Coverage (30%):** 100% of BSC97 (`0x61`) & opBNB (`0x15eb`) JSON-RPC reads and `eth_sendRawTransaction` broadcasts route through `@nymproject/mix-fetch` v3.1.2 (cover + Poisson ON). Non-writable **9-vector JS guard** locks `fetch`, `XHR`, `sendBeacon`, `EventSource`, topology/port-bound `WebSocket`, `RTCPeerConnection`, `WebTransport`, `Worker`/`SharedWorker`/`ServiceWorker`, and `iframe` creation/realms. Strict HTTP CSP + `X-DNS-Prefetch-Control: off` block clearnet even without JS guard (`/bypass-control.html`). Dedicated Web Worker CDP (`auditedWorkerTargets: 1`) + OS DNS-sinkhole/`/proc/net/tcp` airlock (`osProcNetTcpBlockedMatches: 0`) confirm zero leaks.
  2. **Routing Report (25%):** CI-checked [`ROUTING-REPORT.md`](../ROUTING-REPORT.md) + [`reports/manifest.json`](../reports/manifest.json) verify `3/3` echo IP separation, 4-context 9-vector bypass proof (`live:bypass`), page+worker CDP & Node socket audit (`audit:egress`), OS airlock proof (`audit:airlock`), and an **88-execution alternating 4-flow benchmark** (`80/80` warm PASS, `2.96×` Multicall3 speedup, live 2nd BSC97 RPC + opBNB `0x15eb`, honest failure-mode analysis, `0` leaks).
  3. **End-to-End Functionality on BNB Chain (25%):** **14 live BSC Testnet 97 txs** broadcast 100% via Nym (`browserDirectRpcAttempts: 0`) across native `tBNB` (5 txs), BEP-20 `tUSD` + **gasless relayer exit** delivering `29 tUSD` to a fresh `0 tBNB` recipient (7 txs), and live **Anonymous Agent-to-Agent (`bp1 → bp1`) P2P `tUSD` payment** (`0x06bf…181e`, `verifyPayment` + `openNote` verified, `auditedWorkerTargets: 1`, 2 txs). Modern 3-mode `/` app (`Wallet` · `Agent P2P` · `Security Audit`) features an interactive in-browser 2-Agent P2P playground, **1-Click 60s Judge Audit** (0 tBNB), universal `proxy:nym` (`cast` verified), 9-tool `agent:mcp` server, `agent:p2p`, and 14-step local Anvil gate.
  4. **Use of the BNB Stack (20%):** Solidity `0.8.36` (`via_ir`) + BN254 `ecPairing` precompile (`0x08`), **4× Sourcify Exact-Match verification** (`#63939985`, `#63939986`, `#64023815`, `#64023824`), live native `tBNB` + BEP-20 `tUSD` + ZK-bound gasless relayer, canonical **Multicall3 (`0xcA11…CA11`)** batching (`2.96×` Nym speedup), dual BSC97 RPC failover (`publicnode.com` + `data-seed-prebsc-1-s1.bnbchain.org:8545`) + **opBNB Testnet (`0x15eb`)**, Foundry unit/fuzz/BEP-20/Groth16 suite, offline EIP-155 signing, EIP-1193 provider (`viem`/`ethers`), and `cast`-verified Nym JSON-RPC proxy.
