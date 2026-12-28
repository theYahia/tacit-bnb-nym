# HackQuest Submission Kit — Tacit × Nym (Nym Track)

> **Event:** BNB Chain Privacy Hackathon (HackQuest, Dec 15, 2026 – Jan 15, 2027)  
> **Track:** Nym — *Network Privacy for Wallets, Apps and Agents* ($10,000)  
> **Judging Weights:** Network-Flow Coverage **30%** · Routing Report **25%** · End-to-End BNB Functionality **25%** · Use of BNB Stack **20%**

---

## 1. Mandatory 4 Links Checklist

- [x] **Codebase URL:** `https://github.com/theYahia/tacit-bnb-nym` (`GPL-3.0-only`)
- [ ] **Live App Website URL:** *(Deploy to Vercel from `theYahia/tacit-bnb-nym` — `vercel.json` is auto-detected with exact HTTP CSP & 100 MB asset support; verified locally via `npm run prod:serve -- --compress`)*
- [ ] **Video Pitch URL (2:45):** *(Record using shot-by-shot script below)*
- [ ] **X (Twitter) Introduction Post URL:** *(Publish thread below once Live URL + Video clip are ready)*

---

## 2. Demo Video Pitch Script (2:45 — Live DevTools + OS Airlock + Gasless Exit Proof)

**Setup before recording:**
- Live Vercel URL open in clean Chrome profile at `1440×900` with **DevTools → Network** docked on the right (All, Preserve log ON).
- Terminal split ready with `npm run proxy:nym` + `cast block-number --rpc-url http://127.0.0.1:8545`, `npm run audit:airlock`, and `npm run agent:demo`.

| Time | Visual on Screen | Spoken Script (Concise & Direct) |
|---|---|---|
| **0:00–0:20** | Flagship `/` Console + live ASCII Mixnet topology + DevTools Network open | "Zero-knowledge privacy pools break on-chain links—but your browser still leaks your IP and timing straight to the BNB RPC provider, and fresh exit addresses leak you the moment you fund them with gas. **Tacit × Nym** solves all three layers on BNB Chain: 100% Nym 3-hop mixnet routing, Sourcify-verified Groth16 pools for native `tBNB` and BEP-20 `tUSD`, and gasless relayer exits." |
| **0:20–1:05** | Click **`▶ Run 60s Judge Audit`** on `/` (zero tBNB!) with DevTools Network visible. Watch all 5 steps tick green: Nym 3-hop → Multicall3 Pool → 9-Vec Guard → Nym Echo → Groth16 Proof. | "Any judge can verify the entire stack in one click with zero testnet funds. Watch Chrome DevTools live as `▶ Run 60s Judge Audit` connects `@nymproject/mix-fetch` with cover traffic and Poisson timing enabled, batches 5 pool reads into a single canonical BNB **Multicall3** call—cutting Nym mixnet latency by **2.96×**—verifies all **9 transport & realm-escape guards** including WebTransport, Workers, and iframes, checks a redacted Nym exit IP, and generates a real client-side Groth16 BN254 proof. Look at DevTools: **zero direct requests** to `publicnode.com`, `bnbchain.org`, or `ipify`." |
| **1:05–1:40** | Quick switch to `/bypass-control.html` (click Direct fetch → CSP blocks while Nym succeeds), then terminal showing `reports/airlock-egress-audit-2026-12-28.json` (`osProcNetTcpBlockedMatches: 0`). | "We prove zero leaks at three independent layers: a non-writable 9-vector JS guard, pure HTTP `Content-Security-Policy` on `/bypass-control.html` without any JS guard, and an **OS-level DNS-sinkhole + `/proc/net/tcp` airlock** where direct clearnet RPC fails 4-of-4 while Nym succeeds inside the exact same airlocked browser because DNS, TCP, and TLS execute at the remote Nym Exit IPR—with dedicated Web Worker CDP auditing confirmed." |
| **1:40–2:10** | Toggle **`tUSD BEP-20`** pool on `/` + show BscScan gasless exit tx `0x1948…ec8b` (`0 tBNB` recipient receives `29 tUSD`, `1 tUSD` ZK-bound fee to relayer) + 88-run 4-flow benchmark table (`80/80` warm PASS, `2.96×` Multicall3 speedup, live 2nd RPC + opBNB `0x15eb`). | "On-chain, we deployed and Sourcify Exact-Match verified **4 contracts** and broadcast **12 live BSC Testnet transactions** 100% through Nym—including a live BEP-20 `tUSD` **gasless relayer exit** delivering 29 `tUSD` to a brand-new address holding **zero tBNB**. Our CI-checked Routing Report covers 88 alternating benchmark runs across 4 real BNB flows (`80/80` warm passes), 3-of-3 echo IP diffs, plus live multi-RPC failover and **opBNB Testnet (`0x15eb`)** over the same Nym tunnel." |
| **2:10–2:35** | Terminal showing `npm run proxy:nym` + `cast block-number --rpc-url http://127.0.0.1:8545` + `/health` (`directRpcLeaks: 0`), `npm run agent:mcp`, and `npm run agent:demo`. | "Beyond our shielded wallet and app, we built universal infrastructure for the entire BNB ecosystem: a drop-in EIP-1193 Nym Provider for `viem` and `ethers`, a fail-closed local Nym JSON-RPC proxy working live with Foundry `cast` and MetaMask Custom RPC, an MCP server exposing 5 privacy tools to AI agents, and an autonomous shielded payout agent." |
| **2:35–2:45** | Show GitHub repo + CI badge + Honest Scope banner. | "Full-stack network and on-chain privacy for BNB Chain wallets, apps, and agents—reproducible end-to-end and CI-verified. Check the live app, routing report, and repo linked below." |

---

## 3. X (Twitter) Launch Thread Draft

**Tweet 1 (Hook + 45s Demo Clip):**
> Even a ZK privacy pool leaks your IP & timing straight to the RPC provider unless traffic travels through a mixnet—and fresh exit addresses leak you the moment you fund them with gas.
>
> Introducing **Tacit × Nym** for the @BNBCHAIN Privacy Hackathon (@nymproject Track):
> - 100% BSC Testnet (97) & opBNB (5611) RPC/txs via `@nymproject/mix-fetch` (cover + Poisson ON)
> - 9-vector JS guard + strict HTTP CSP + Worker CDP + OS DNS-sinkhole airlock (`0` leaks)
> - 4× Sourcify Exact-Match contracts: native `tBNB` + BEP-20 `tUSD` + live **gasless relayer exit to a `0 tBNB` address**
> - Canonical **Multicall3** batching cuts Nym mixnet latency by **`2.96×`**!
> - 1-Click 60s Judge Audit + Local Nym JSON-RPC Proxy (`cast`/MetaMask) + AI Agent MCP Server
>
> Repo & Routing Report: https://github.com/theYahia/tacit-bnb-nym
> Live Demo: [INSERT VERCEL URL]
>
> Built for @HackQuest_ #BNBChain #Nym #ZKPrivacy

**Tweet 2 (Hard Evidence & Benchmarks):**
> Proof, not claims (every metric CI-verified via `npm run verify:reports`):
> - **0 direct RPC / echo / OS TCP leaks** across **12 live BSC97 txs**, **88 alternating benchmark runs (`80/80` warm PASS)**, page+worker CDP (`auditedWorkerTargets: 1`), and OS airlock (`osProcNetTcpBlockedMatches: 0`)
> - **3/3 differing exit IPs** on `api64.ipify.org`
> - **`2.96×` Nym speedup** via canonical BNB Multicall3 (`5,869 ms → 1,985 ms`)
> - Live 2nd BSC97 RPC (`bnbchain.org`) + **opBNB Testnet (`0x15eb`)** verified over the same Nym tunnel
> - 4× Sourcify Exact Matches (`#63939985`, `#63939986`, `#64023815`, `#64023824`)

**Tweet 3 (For BNB Wallets, dApps & AI Agents):**
> Want fail-closed Nym privacy in your own BNB wallet, CLI, or AI agent?
> - Drop-in EIP-1193 `createNymBnbProvider()` (`viem` / `ethers`, BSC97 + opBNB)
> - `npm run proxy:nym` → `cast block-number --rpc-url http://127.0.0.1:8545` (works with any EVM tool!)
> - `npm run agent:mcp` → 5 stdio MCP privacy tools for AI agents + autonomous payout agent (`npm run agent:demo`)
>
> Honest testnet prototype — never use demo zkey with mainnet funds.

---

## 4. HackQuest Form Copy (Mapped 1:1 to Judging Criteria)

- **Project Name:** Tacit × Nym — Full-Stack Network & ZK Privacy for BNB Chain Wallets, Apps & Agents
- **Tagline:** 100% Nym mixnet routing for BSC & opBNB (9-vector guard + HTTP CSP + OS airlock, 0 leaks) + 4× Sourcify-verified Groth16 pools (`tBNB` + gasless BEP-20 `tUSD`) + Multicall3 (`2.96×` faster) + Nym RPC Proxy & MCP Agent Server.
- **Track:** Nym — Network Privacy for Wallets, Apps and Agents
- **Rubric Self-Map for Judges:**
  1. **Network-Flow Coverage (30%):** 100% of BSC97 (`0x61`) & opBNB (`0x15eb`) JSON-RPC reads and `eth_sendRawTransaction` broadcasts route through `@nymproject/mix-fetch` v3.1.2 (cover + Poisson ON). Non-writable **9-vector JS guard** locks `fetch`, `XHR`, `sendBeacon`, `EventSource`, topology/port-bound `WebSocket`, `RTCPeerConnection`, `WebTransport`, `Worker`/`SharedWorker`/`ServiceWorker`, and `iframe` creation/realms. Strict HTTP CSP + `X-DNS-Prefetch-Control: off` block clearnet even without JS guard (`/bypass-control.html`). Dedicated Web Worker CDP (`auditedWorkerTargets: 1`) + OS DNS-sinkhole/`/proc/net/tcp` airlock (`osProcNetTcpBlockedMatches: 0`) confirm zero leaks.
  2. **Routing Report (25%):** CI-checked [`ROUTING-REPORT.md`](../ROUTING-REPORT.md) + [`reports/manifest.json`](../reports/manifest.json) verify `3/3` echo IP separation, 4-context 9-vector bypass proof (`live:bypass`), page+worker CDP & Node socket audit (`audit:egress`), OS airlock proof (`audit:airlock`), and an **88-execution alternating 4-flow benchmark** (`80/80` warm PASS, `2.96×` Multicall3 speedup, live 2nd BSC97 RPC + opBNB `0x15eb`, honest failure-mode analysis, `0` leaks).
  3. **End-to-End Functionality on BNB Chain (25%):** **12 live BSC Testnet 97 txs** broadcast 100% via Nym (`browserDirectRpcAttempts: 0`) across both native `tBNB` (5 txs) and BEP-20 `tUSD` (7 txs) including a live **gasless relayer exit** delivering `29 tUSD` to a fresh `0 tBNB` recipient (`0xfff3…b43a`) with a `1 tUSD` ZK-bound fee. Flagship `/` console features a **1-Click 60s Judge Audit** (0 tBNB required), asset switcher, encrypted `bp1` wallet, universal `proxy:nym` (`cast` verified), `agent:mcp` server, `agent:demo`, and 14-step local Anvil gate.
  4. **Use of the BNB Stack (20%):** Solidity `0.8.36` (`via_ir`) + BN254 `ecPairing` precompile (`0x08`), **4× Sourcify Exact-Match verification** (`#63939985`, `#63939986`, `#64023815`, `#64023824`), live native `tBNB` + BEP-20 `tUSD` + ZK-bound gasless relayer, canonical **Multicall3 (`0xcA11…CA11`)** batching (`2.96×` Nym speedup), dual BSC97 RPC failover (`publicnode.com` + `data-seed-prebsc-1-s1.bnbchain.org:8545`) + **opBNB Testnet (`0x15eb`)**, Foundry unit/fuzz/BEP-20/Groth16 suite, offline EIP-155 signing, EIP-1193 provider (`viem`/`ethers`), and `cast`-verified Nym JSON-RPC proxy.
