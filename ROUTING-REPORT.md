# Nym Mixnet Routing Report — Tacit on BNB Smart Chain Testnet (Chain 97) & opBNB

This report documents live routing, 9-vector bypass prevention, OS-level airlock isolation, IP-separation, multi-RPC/opBNB probes, and 4-flow latency measurements for **Tacit × Nym** on BNB Smart Chain Testnet (`chainId: 97` / `0x61`) and opBNB Testnet (`chainId: 5611` / `0x15eb`), executed on **2026-12-28** using **`@nymproject/mix-fetch` v3.1.2** (`forceTls: true`, `disableCoverTraffic: false`, `disablePoissonTraffic: false`) inside Chromium `159.0.8154.112` on Linux.

All measurements were produced live against our deployed, **Sourcify Exact-Match verified** native `tBNB` and BEP-20 `tUSD` **`TacitEvmPool`** contracts on BSC Testnet with **zero mocked responses**, **zero direct RPC fallback**, and **zero clearnet leaks**. Every figure below is enforced in CI by [`npm run verify:reports`](./scripts/verify-report-consistency.ts) against [`reports/manifest.json`](./reports/manifest.json). Raw IP addresses, private keys, notes, and witnesses are never printed or committed.

### Verifiable Public Evidence Files (`reports/`)

- [`reports/manifest.json`](./reports/manifest.json) — Canonical manifest enforced by CI (`npm run verify:reports`)
- [`reports/live-preflight-2026-12-28.json`](./reports/live-preflight-2026-12-28.json) — Live Direct vs Nym preflight (`runId: 2026-12-28T09-22-59-894Z`, `gate: passed`, `echoIpsDiffer: true`)
- [`reports/live-bypass-2026-12-28.json`](./reports/live-bypass-2026-12-28.json) — 4-context, **9-vector** bypass prevention & pure HTTP CSP proof (`runId: 2026-12-28T09-23-34-367Z`, `gate: passed`, `3/3` echo diff, `0` direct responses, `0` fallback attempts)
- [`reports/os-egress-audit-2026-12-28.json`](./reports/os-egress-audit-2026-12-28.json) — Live **page + dedicated Web Worker CDP** (`auditedWorkerTargets: 1`, `workerNetworkEvents: 9`) + Node TCP socket egress audit on compressed `dist/` (`9/9` vectors + `5/5` red-team escapes blocked, `dnsPrefetchOff: true`, `0` direct RPC/echo/unknown HTTP requests, `0` Node external sockets, `status: PASS`)
- [`reports/airlock-egress-audit-2026-12-28.json`](./reports/airlock-egress-audit-2026-12-28.json) — **OS-Level & DNS-Sinkhole Airlock Proof** (`--host-resolver-rules=~NOTFOUND` + Linux `/proc/net/tcp` audit across 9 resolved RPC/Echo IPv4s): direct clearnet fails `4/4` on unguarded `/preflight.html`, while Nym succeeds inside the exact same airlocked browser (`osProcNetTcpBlockedMatches: 0`, `auditedWorkerTargets: 1`, `status: PASS`)
- [`reports/bsc97-4flow-benchmark-2026-12-28.json`](./reports/bsc97-4flow-benchmark-2026-12-28.json) — **88-execution** Direct vs Nym 4-flow latency benchmark (`80/80` warm PASS, `2.96×` Multicall3 speedup over Nym, live 2nd RPC `data-seed-prebsc-1-s1.bnbchain.org:8545` + `opBNB Testnet 0x15eb` probes, `3/3` echo diff, `0` direct leaks)
- [`reports/bsc97-live-e2e-2026-12-27.json`](./reports/bsc97-live-e2e-2026-12-27.json) — Full 5-tx native `tBNB` deploy + Deposit → Private Send → Public Exit broadcast 100% via Nym (`browserDirectRpcAttempts: 0`)
- [`reports/bsc97-bep20-relayer-e2e-2026-12-28.json`](./reports/bsc97-bep20-relayer-e2e-2026-12-28.json) — Full 7-tx BEP-20 `tUSD` deploy + Mint/Approve/Deposit → Private Send → **Gasless Relayer Exit** to a zero-tBNB recipient (`freshRecipientNativeTbnbWei: "0"`, `1 tUSD` ZK-bound relayer fee, `browserDirectRpcAttempts: 0`)
- [`reports/bsc97-agent-p2p-live-2026-12-28.json`](./reports/bsc97-agent-p2p-live-2026-12-28.json) — Live 2-tx **Anonymous Agent-to-Agent (`bp1 → bp1`) P2P `tUSD` Payment** broadcast 100% via Nym (`5 tUSD` Agent A → Agent B + `20 tUSD` private change, `statelessVerifyPaymentPassed: true`, `sellerViewKeyOpenPassed: true`, `auditedWorkerTargets: 1`, `browserDirectRpcAttempts: 0`)
- [`reports/agent-demo-2026-12-28.json`](./reports/agent-demo-2026-12-28.json) — Live Autonomous Shielded Payout Agent via Nym (`0` external Node sockets, `0` browser direct RPC, `auditedWorkerTargets: 1`, real Groth16 proof verified locally, `status: PASS`)

### Official Nym Track Requirement Matrix (`NYM-01` .. `NYM-07`)

| ID | Requirement | Weight | Status | Verifiable Evidence |
|---|---|---:|:---:|---|
| **NYM-01** | BNB Chain dApp working end-to-end on BNB Chain | 25% | **PASS** | **4 Sourcify Exact-Match verified contracts** on BSC Testnet 97 (`TransactVerifier`, native `tBNB` `TacitEvmPool`, `MockBep20` `tUSD`, BEP-20 `tUSD` `TacitEvmPool`); **14 real live Nym-broadcast txs** incl. gasless BEP-20 exit to a zero-tBNB address & live **Agent A→B anonymous P2P `tUSD` settlement** (`0x06bf…181e`); modern 3-mode `/` app (`Wallet` · `Agent P2P` · `Security Audit`) + 1-Click 60s Judge Audit + encrypted `bp1` wallet + local Nym JSON-RPC proxy (`cast` verified) + 9-tool MCP server + autonomous A2A agent + 14/14 Anvil gate. |
| **NYM-02** | Route application network traffic through real Nym mixnet | 30% | **PASS** | `@nymproject/mix-fetch` v3.1.2 (`forceTls: true`, cover traffic & Poisson timing ON); dual BSC97 RPC failover (`publicnode.com` + `data-seed-prebsc-1-s1.bnbchain.org:8545`) + `opBNB Testnet` (`0x15eb`) strictly via Nym; `0` direct RPC across all 14 live txs, 88 benchmark runs, CDP page+worker audit, and OS airlock proof. |
| **NYM-03** | Outbound-flow inventory & every clearnet exception explained | 30% / 25% | **PASS** | Section 1 below — complete flow inventory including `'self'`, `validator.nymtech.net`, encrypted `wss:` gateway carrier (with honest 3-layer boundary analysis), and labeled `/preflight.html` diagnostic baseline. |
| **NYM-04** | Same-service echo IP comparison with and without mixnet | 25% | **PASS** | Section 2 below — `3/3` differing pairs in both `live:bypass` and `bsc97:bench`, plus `echoIpsDiffer: true` in `live:preflight` (`api64.ipify.org`, raw IPs redacted). |
| **NYM-05** | Bypass detection / prevention negative control | 25% | **PASS** | Section 3 below — **9-vector non-writable JS guard** (`fetch`, `XHR`, `sendBeacon`, `EventSource`, topology/port-bound `WebSocket`, `RTCPeerConnection`, `WebTransport`, `Worker`/`SharedWorker`/`ServiceWorker` allowlist, `iframe` realm block), pure HTTP CSP without JS guard (`/bypass-control.html`), offline tunnel latch, page+worker CDP audit (`auditedWorkerTargets: 1`), and OS-level DNS-sinkhole + `/proc/net/tcp` airlock (`osProcNetTcpBlockedMatches: 0`). |
| **NYM-06** | Latency comparison across ≥3 real application flows | 25% | **PASS** | Section 4 below — **88 executions across 4 real BNB flows** (`POOL_HISTORY`, `POOL_RECOVERY_READ_ONLY`, `POOL_RECEIPT_CONFIRMATION`, `POOL_MULTICALL3_SNAPSHOT`; `80/80` warm PASS, alternating order, cold pair excluded, **`2.96×` Multicall3 speedup**) + interactive live browser probe on `/`. |
| **NYM-07** | Use of the BNB stack | 20% | **PASS** | Verified Solidity 0.8.36 (`via_ir`) + BN254 `ecPairing` precompile (`0x08`), **native `tBNB` + live BEP-20 `tUSD` + ZK-bound gasless relayer fee**, canonical **Multicall3 (`0xcA11…CA11`)** batching (`2.96×` Nym speedup), dual BSC97 RPC + **opBNB Testnet (`0x15eb`)** live read probe, Foundry unit/fuzz/BEP-20 suite, **4 Sourcify Exact Matches**, EIP-1193 provider (`viem`/`ethers`), local Nym JSON-RPC proxy (`cast` verified), and MCP agent server. |

---

## 1. Outbound-Flow Inventory & Explicit Clearnet Exceptions

> **Why Nym strictly upgrades Tacit's upstream network route:** Upstream Tacit Pay Pool (`tacit.finance/pay/eth/`) relies on 1-hop project-run HTTP forwarders and ephemeral Nostr relays (where Tacit's own `PRIVATE-ROUTE-NOSTR.md` notes that *"timing is the signal that remains"* and *no BNB Chain / opBNB deployment exists*). **Tacit × Nym** deploys the frozen `TacitEvmPool` contract natively to BSC Testnet (`0x61`) and opBNB (`0x15eb`) while replacing 1-hop forwarders with **decentralized 3-hop Nym Sphinx mixing (cover traffic + Poisson timing ON)** enforced by a 9-vector guard, strict HTTP CSP, Worker CDP, and OS airlock.

Every network flow initiated by the protected flagship application (`/`, `/bsc97.html`, `/protected.html`, `/bypass-control.html`) is audited below:

| Flow / Initiator | Destination | Route | Enforced Control | Boundary / Clearnet Exception |
|---|---|---|---|---|
| **BNB JSON-RPC reads** (`eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_call` / Multicall3 `aggregate3`, `eth_getLogs`, `eth_getBalance`, `eth_gasPrice`, `eth_getTransactionCount`, `eth_estimateGas`, `eth_getTransactionReceipt`, `eth_getTransactionByHash`) | `https://bsc-testnet-rpc.publicnode.com`, `https://data-seed-prebsc-1-s1.bnbchain.org:8545`, `https://opbnb-testnet-rpc.bnbchain.org` | **Nym Mixnet** | 9-vector JS `installDirectGuard()` + HTTP `Content-Security-Policy` + fail-closed `createProtectedTransport()` | Zero direct fallback; fails closed on tunnel loss or chain mismatch (`!= 0x61` / `!= 0x15eb`). |
| **BNB signed tx broadcast** (`eth_sendRawTransaction`) | BSC Testnet 97 RPCs above | **Nym Mixnet** | Same 9-vector guard + HTTP CSP; offline EIP-155 signing | Raw signed tx never touches clearnet (`browserDirectRpcAttempts: 0` across all **14 live BSC97 txs**). |
| **Same-service IP echo check** | `https://api64.ipify.org/?format=json&nonce=<uuid>` | **Nym Mixnet** | Same 9-vector guard + HTTP CSP | Raw observed IP is never rendered or stored in public reports; only boolean diff / SHA-256 prefix. |
| **Nym topology, key rotation & IPR discovery** | `https://validator.nymtech.net` | **Clearnet (Explicit Exception)** | Allowlisted in `connect-src` and `guard.ts`; `fetch` harvests verified gateway hostnames | Mandatory Nym SDK control plane to discover mixnet topology and exit IPRs; carries zero BNB RPC payloads or wallet identifiers. |
| **Nym encrypted mixnet entry carrier** | Topology-verified Nym entry gateway (`wss://…:9000` / `:9001`) | **Direct WSS (Explicit Exception)** | 3-layer defense: (1) HTTP CSP `connect-src` allows `wss:` for dynamic decentralized gateways; (2) non-writable JS `GuardedWebSocket` enforces topology-harvested hosts / Nym ports `9000`–`9001` / `*.nymtech.net` and blocks 20+ RPC/echo suffixes; (3) CDP page+worker & OS airlock verify `0` non-Nym sockets. | Encrypted Sphinx carrier to entry gateway; entry-node timing remains visible to local ISP. Because Nym's gateway set rotates dynamically, HTTP CSP cannot statically enumerate every gateway IP — hence the layered JS + Worker + OS airlock defense. |
| **Static application & ZK proving assets** (HTML/JS/CSS, `transact.wasm`, `transact_final.zkey`, `transact_vk.json`) | Application origin (`'self'`) | **Clearnet (Explicit Exception)** | `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'` | Initial app delivery cannot route through an unloaded tunnel. All Groth16 proving runs 100% client-side in an isolated Web Worker (`worker-src 'none'`, `connect-src 'self'`). |
| **Local SDK Web Worker bootstrap** | Authorized `blob:` (same-origin) | **Local browser memory** | `worker-src 'self' blob:` + JS `GuardedBlob`/`GuardedWorker` allowing ONLY `production-worker`, `sdk-worker`, and the exact >1 MB Nym `smolmix` WASM worker blob | Blocks arbitrary `blob:` worker escape probes (`DIRECT_TRANSPORT_BLOCKED`), `SharedWorker`, and `ServiceWorker`. |
| **Explicit diagnostic baseline** (`/preflight.html` only) | BSC97 RPC & `api64.ipify.org` | **Clearnet (Labeled Diagnostic Only)** | Separate non-wallet route (`/preflight.html`); never used as fallback for `/`, `/bsc97.html`, or `/protected.html` | Exists solely so judges can run side-by-side Direct vs Nym preflight diagnostics. |
| **Analytics, telemetry, third-party fonts, CDNs, DNS prefetch, wallet auto-RPC** | None | **Blocked / Absent** | `default-src 'none'`, `X-DNS-Prefetch-Control: off`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Permissions-Policy` | Zero third-party trackers, fonts, external assets, DNS prefetching, or `window.ethereum` leaks. |

### Enforced HTTP Security & CSP Headers

Served identically on `/`, `/index.html`, `/bsc97.html`, `/protected.html`, and `/bypass-control.html` (verified across `vite.config.ts`, `scripts/local-prod-serve.ts`, `vercel.json`, and `public/_headers`):

```http
Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://validator.nymtech.net wss:; worker-src 'self' blob:; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'none'
Cache-Control: no-store
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
X-DNS-Prefetch-Control: off
X-Frame-Options: DENY
Permissions-Policy: geolocation=(), microphone=(), camera=(), interest-cohort=()
```

Served on `/assets/production-worker-*.js` (Groth16 ZK prover worker):

```http
Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; base-uri 'none'; object-src 'none'
```

---

## 2. Same-Service Echo IP Comparison (Direct vs Nym Mixnet)

Tested against `https://api64.ipify.org/?format=json&nonce=<uuid>` (`cache: 'no-store'`, `redirect: 'error'`, `credentials: 'omit'`):

### A. Live Preflight Run (`2026-12-28T09-22-59-894Z`)
- Command: `npm run live:preflight -- --chain-id 97`
- Direct RPC (`eth_chainId` → `0x61`): `555.9 ms` · Mixnet RPC (`eth_chainId` → `0x61`, cold connect): `14,570.6 ms`
- Direct Echo: `1,099.4 ms` · Mixnet Echo: `8,332.5 ms`
- **`echoIpsDiffer`: `true`** · **`gate`: `passed`**

### B. 3-Pair Bypass Control Run (`2026-12-28T09-23-34-367Z`)
- Command: `npm run live:bypass -- --chain-id 97`
- **`pairs`: `3`** · **`differingPairs`: `3 / 3`** under strict HTTP `PROTECTED_CSP` (`0` direct responses)

### C. 3-Pair Benchmark Run (`2026-12-28T09:34:47Z`)
- Command: `npm run bsc97:bench -- --pairs 10 --out reports/bsc97-4flow-benchmark-2026-12-28.json`
- Tunnel cold connect time: **`21,497 ms`**

| Pair | Direct Echo Latency | Nym Mixnet Echo Latency | Observed IP Differs | Direct Echo Attempts under CSP |
|---:|---:|---:|:---:|---:|
| 1 (first request / IPR warmup) | `773.9 ms` | `5,897.1 ms` | **Yes** (`[redacted]`) | `0` |
| 2 (warm) | `217.0 ms` | `903.7 ms` | **Yes** (`[redacted]`) | `0` |
| 3 (warm) | `238.7 ms` | `774.6 ms` | **Yes** (`[redacted]`) | `0` |
| **Total** | — | — | **3 / 3 differing** | **0 leaks** |

*Honest note:* Differing exit IPs alone do not independently prove Nym node operator attribution; they corroborate mixnet routing together with the live SDK IPR handshake, page+worker CDP captures, and the OS-level DNS-sinkhole airlock below.

---

## 3. Bypass Prevention, Worker CDP Audit & OS-Level Airlock Proof

### A. 4-Context 9-Vector Bypass & Pure-CSP Negative Control (`runId: 2026-12-28T09-23-34-367Z`)

Executed via `npm run live:bypass -- --chain-id 97` (`gate: passed`, `httpPolicyMatched: true`, `productionPreviewHeader: true`, `mobileFits: true`):

| Browser Context | Protection Layer Tested | Direct Attempts to RPC/Echo | Direct Responses | CSP Violations Logged | Result |
|---|---|---:|---:|---:|---|
| **`baseline`** (`/preflight.html`) | Intentional direct diagnostic control | `4` | `4` (`4` HTTP 200) | `0` | Confirms target RPC (`0x61`) & echo are reachable directly. |
| **`guard`** (`/protected.html`) | **9-vector** non-writable JS guard (`fetch`, `XHR`, `sendBeacon`, `EventSource`, unlisted RPC `WebSocket`, `RTCPeerConnection`, `WebTransport`, unauthorized `blob:` `Worker`, `iframe`) + HTTP CSP | **`0`** | **`0`** | `0` | All 9 vectors rejected synchronously with `DIRECT_TRANSPORT_BLOCKED` before hitting the browser network stack. |
| **`csp-only`** (`/bypass-control.html`) | Pure HTTP `Content-Security-Policy` (**JS guard intentionally absent**) | `1` (blocked pre-response) | **`0`** | `rpcViolation: true`, `echoViolation: true` | Proves HTTP CSP alone blocks direct `fetch` and `XHR` to both destinations, while **Nym mixnet still succeeds (`chainId === 0x61` and `3/3` echo IPs)** under the exact same policy. |
| **`tunnel-failure`** (`/protected.html`, `offline: true`) | Fail-closed transport latch on tunnel loss | **`0`** | **`0`** | `0` | First call fails, transport latches permanently to `state: "failed"`, second call rejects immediately, **`noFallbackAttempts: true`**. |

### B. Live Page + Dedicated Web Worker CDP & Node Socket Audit (`reports/os-egress-audit-2026-12-28.json`)

Executed against compressed production `dist/` served with exact Vercel headers (`npm run audit:egress`):
- **Worker-level CDP auditing:** Attached `Target.setAutoAttach` directly to the Chromium page CDP session, auditing **`auditedWorkerTargets: 1`** (`workerNetworkEvents: 9`) so dedicated `@nymproject/mix-fetch` blob Web Worker traffic is inspected alongside page traffic.
- **Security headers & escapes:** `cspHeaderMatched: true`, `dnsPrefetchOff: true`, `9/9` UI vectors `BLOCKED`, `5/5` red-team escapes (`unlistedRpcWss`, `webTransport`, `sharedWorker`, `iframeEscape`, `arbitraryBlobWorker`) blocked.
- **Zero-leak counters:** `selfHttpRequests: 11`, `nymBootstrapRequests: 14`, `nymGatewayWssCount: 1`, **`directRpcHttpRequests: 0`**, **`directEchoHttpRequests: 0`**, **`unknownExternalOrigins: []`**, **`directRpcWebSockets: []`**, **`nodeExternalTcpSockets: 0`**, **`status: PASS`**.

### C. OS-Level & Network-Stack Airlock Proof (`reports/airlock-egress-audit-2026-12-28.json`)

Executed via `npm run audit:airlock` (`--mode sinkhole`, with optional `--mode container` kernel `iptables OUTPUT REJECT` runner in [`docker/airlock.Dockerfile`](./docker/airlock.Dockerfile)):
- **Isolation:** Launched Chromium with C++ `--host-resolver-rules` mapping all 4 external BNB/Echo hosts (`bsc-testnet-rpc.publicnode.com`, `data-seed-prebsc-1-s1.bnbchain.org`, `opbnb-testnet-rpc.bnbchain.org`, `api64.ipify.org`; **9 resolved IPv4s**) to `~NOTFOUND`, while continuously auditing Linux `/proc/net/tcp` remote sockets + page/worker CDP.
- **Negative control (unguarded `/preflight.html`):** Direct clearnet `fetch` to Primary BSC97 RPC, Alternate BSC97 RPC, opBNB Testnet RPC, and Echo **all failed (`4/4` blocked: `Failed to fetch`)**.
- **Positive control (flagship `/` inside the EXACT SAME airlocked browser):** Live BSC97 Multicall3 + Merkle scan succeeded (`0x61 (BSC97 · LIVE)`, `0x1f7fbac03728…956a6024`, `10,012 ms` scan / `34,353 ms` cold) and live Nym Echo succeeded (`6,718 ms`, `sha256: 0xafe59b3e18d7…`) because DNS resolution, TCP, and TLS executed remotely at the Nym Exit IPR!
- **OS socket proof:** **`osProcNetTcpBlockedMatches: 0`**, **`auditedWorkerTargets: 1`**, `directRpcHttpRequests: 0`, `directEchoHttpRequests: 0`, **`status: PASS`**.

---

## 4. Latency Benchmark Across 4 Real BNB Flows (88 Executions) + Multi-RPC & opBNB Probes

Measured live against our deployed BEP-20 `tUSD` **`TacitEvmPool`** (`0x4486e029c2c4be9eda8c83e423e35339ce731f84`, blocks `0x9015c03..0x9015c8c`, 3 real on-chain `Transact` events + gasless relayer exit `0x19487e9d…ec8b`) on `https://bsc-testnet-rpc.publicnode.com` (`2026-12-28T09:34:47Z`).

- **Protocol:** 1 cold pair (pair 0, excluded from warm stats) + **10 warm pairs** × **4 flows** × 2 routes = **88 total executions** (**`80/80` warm executions succeeded, `0` failures**).
- **Order balancing:** Odd pairs execute `direct → nym`; even pairs execute `nym → direct` with `250 ms` inter-pair pacing.
- **Statistical note:** For `n = 10` warm samples per flow/route, nearest-rank `p95` (`ceil(0.95 × 10) = 10th` order statistic) equals `max`. Both median and full `min–max` range are reported transparently below.
- **Direct leaks during Nym route:** `nymDirectRpcAttempts: 0`, `nymDirectEchoAttempts: 0`, `cspHeaderMatched: true`.

| Real BNB Application Flow | Underlying JSON-RPC Calls | Direct Median / p95=max (min–max) | Nym Mixnet Median / p95=max (min–max) | Median Overhead | Warm Success |
|---|---|---:|---:|---:|:---:|
| **`POOL_HISTORY`** (canonical log & Merkle head sync) | `eth_chainId` + `eth_getBlockByNumber` + `eth_call(head,'latest')` + `eth_getLogs` | **`829.6 ms`** / `947.6 ms` (`808.6–947.6 ms`) | **`5,869.3 ms`** / `9,285.0 ms` (`4,145.0–9,285.0 ms`) | `+5,039.7 ms` (`7.07×`) | `10/10` direct, `10/10` Nym |
| **`POOL_RECOVERY_READ_ONLY`** (encrypted wallet balance rescan) | `eth_chainId` + `eth_call(head,'latest')` + `eth_getLogs` | **`629.9 ms`** / `651.6 ms` (`607.3–651.6 ms`) | **`3,378.0 ms`** / `5,311.2 ms` (`2,755.4–5,311.2 ms`) | `+2,748.1 ms` (`5.36×`) | `10/10` direct, `10/10` Nym |
| **`POOL_RECEIPT_CONFIRMATION`** (canonical exit receipt & block verification) | `eth_getTransactionReceipt` + `eth_getTransactionByHash` + `eth_getBlockByNumber` | **`621.4 ms`** / `731.1 ms` (`596.0–731.1 ms`) | **`5,856.9 ms`** / `6,954.1 ms` (`4,363.4–6,954.1 ms`) | `+5,235.5 ms` (`9.43×`) | `10/10` direct, `10/10` Nym |
| **`POOL_MULTICALL3_SNAPSHOT`** (5 pool reads batched via canonical `0xcA11…CA11`) | **1× `eth_call(Multicall3.aggregate3)`** (`head`, `everKnownRoot`, `rootSize`, pool balance, exit balance) | **`210.8 ms`** / `230.4 ms` (`197.0–230.4 ms`) | **`1,985.4 ms`** / `2,936.7 ms` (`1,672.8–2,936.7 ms`) | `+1,774.6 ms` (`9.42×`) | `10/10` direct, `10/10` Nym |

**Key Engineering Takeaway — Multicall3 cuts Nym mixnet latency by `2.96×` (~66%):**
Because each sequential JSON-RPC round-trip pays 3-hop Sphinx mixing + Poisson delay (~1.5–2.0 s/call), batching 5 pool reads into a single canonical BSC **Multicall3 (`0xcA11bde05977b3631167028862bE2a173976CA11`)** `aggregate3` call drops warm Nym state sync from **`5,869.3 ms` → `1,985.4 ms`** (`-3,883.9 ms` saved per sync, **`2.96×` speedup**), with `100%` warm reliability (`40/40` Nym warm executions) and `0` clearnet leaks.

### Live Multi-RPC & Cross-Chain Probes (Executed Over the Exact Same Nym Tunnel)

| Network / Endpoint | Verified via Nym (`0` direct leaks) | Chain ID | Live Block Observed | Latency |
|---|---|---:|---:|---:|
| **Official 2nd BSC Testnet RPC** (`https://data-seed-prebsc-1-s1.bnbchain.org:8545`) | **PASS** (in-place `setRpcUrl` without WASM re-init) | `0x61` (`97`) | `0x901657a` (`151,086,458`) | `18,316.7 ms` |
| **opBNB Testnet RPC** (`https://opbnb-testnet-rpc.bnbchain.org`) | **PASS** (`createLiveNymTransport({ network: 'opbnb-testnet' })`) | `0x15eb` (`5611`) | `0xe3831b2` (`238,563,762`) | `11,157.7 ms` |

### Failure Modes & Operational Resilience Observed on Live Nym + BSC Testnet
1. **Pruned public BSC97 RPC history:** `publicnode.com` prunes `eth_getLogs` / `eth_getTransactionReceipt` older than ~24 hours (`error 4444`) and returns HTTP `403` for archive-block `eth_call`. Our client solves this cleanly via verified canonical checkpoints (`BSC97_POOL_CHECKPOINT` / `BSC97_BEP20_CHECKPOINT`) + Multicall3 `'latest'` snapshots + adaptive tail log scanning (`ProductionTacitCore.history()`), and treats upstream HTTP `403`/`429`/`5xx` as `RpcEndpointError` so endpoint failover never destroys a healthy Nym WASM tunnel.
2. **Nym hourly epoch rollover & per-call 30s timeouts:** During Nym mainnet epoch transitions, initial cold connects retry with exponential backoff (`setupMaxAttempts: 3`) strictly over Nym (`0` clearnet fallback). If a single live RPC call exceeds the 30s fail-closed budget, `createProtectedTransport()` permanently latches `state: "failed"` (`0` fallback packets — observed live during stress testing and verified deterministically in `live:bypass`).

---

## 5. Live BSC Testnet (Chain 97) End-to-End On-Chain Proofs (14 Nym-Broadcast Txs)

All **14 transactions** below across both native `tBNB` and BEP-20 `tUSD` pools (including live gasless relayer exit and live anonymous Agent-to-Agent P2P payment) were signed offline (EIP-155, chain 97) and **broadcast exclusively through the live Nym mixnet** inside CSP-protected Chromium contexts (**`browserDirectRpcAttempts: 0`**).

### A. Native `tBNB` Shielded Pool (`reports/bsc97-live-e2e-2026-12-27.json`, 5 txs, `0.00025394 tBNB` gas)

- **`TransactVerifier`** (Groth16 BN254, **Sourcify Exact Match `63939985`**): [`0x8961390716dcac383e7a2fe5fa7565bd5967effa`](https://testnet.bscscan.com/address/0x8961390716dcac383e7a2fe5fa7565bd5967effa#code) · [Sourcify](https://repo.sourcify.dev/97/0x8961390716DCaC383e7A2FE5FA7565bd5967efFa)
- **`TacitEvmPool` (Native `tBNB`)** (**Sourcify Exact Match `63939986`**): [`0x1ec65568986f5379a4e9f41696fda1849e4cbaf3`](https://testnet.bscscan.com/address/0x1ec65568986f5379a4e9f41696fda1849e4cbaf3#code) · [Sourcify](https://repo.sourcify.dev/97/0x1ec65568986F5379a4e9F41696fdA1849E4CBaF3)

| Step | Action | Block | Gas Used | BscScan Testnet Transaction |
|---|---|---:|---:|---|
| 1 | Deploy `TransactVerifier` | `150966497` | `645,550` | [`0xe7283a60…5e42`](https://testnet.bscscan.com/tx/0xe7283a60923e2ecafd28479b1f29843dfa0055cbd53de241b02385395b6e5e42) |
| 2 | Deploy `TacitEvmPool(verifier, address(0))` | `150966513` | `823,241` | [`0xddb2caf7…0f0b`](https://testnet.bscscan.com/tx/0xddb2caf78211a9d740e476040bd4151616f2ec0ca44fb1681b2b28678b3c0f0b) |
| 3 | Alice Deposit (`0.001 tBNB` → shielded note) | `150966722` | `327,399` | [`0x4d3e8c4e…460f`](https://testnet.bscscan.com/tx/0x4d3e8c4ec177baae42f805869021d42eb20b3f27bc04d8e939c99983964f460f) |
| 4 | Alice → Bob Private Payment (`0.0003 tBNB` + `0.0007 tBNB` change, `0` `msg.value`) | `150966757` | `352,432` | [`0x14858f98…21fe`](https://testnet.bscscan.com/tx/0x14858f98d008fefd29c0d2b29c7cf512bd3d60e86d91609b44fd14952e2721fe) |
| 5 | Bob Public Exit (`0.0003 tBNB` → fresh `0x1eb61ec0b51e87a880bc3b7ca162216bf17f9fd4`) | `150966811` | `358,075` | [`0x3fbaeb50…0139`](https://testnet.bscscan.com/tx/0x3fbaeb50b68fb1a5f661aadb3920b7da3fc5053dc7326b7af51ed1597c430139) |

### B. BEP-20 `tUSD` Shielded Pool + Gasless Relayer Exit (`reports/bsc97-bep20-relayer-e2e-2026-12-28.json`, 7 txs, `0.002523033 tBNB` gas)

Solves the **fresh-address gas paradox**: Bob exits shielded BEP-20 `tUSD` to a brand-new address holding **`0` tBNB**, paying a ZK-bound `1 tUSD` fee on-chain to the relayer so Bob never links a gas-funding wallet to his exit address!

- **`MockBep20 ("Tacit Shielded USD", "tUSD")`** (**Sourcify Exact Match `64023815`**): [`0xeac9e05551158646c820b7aacc46aceae2bc4fb0`](https://testnet.bscscan.com/address/0xeac9e05551158646c820b7aacc46aceae2bc4fb0#code) · [Sourcify](https://repo.sourcify.dev/97/0xeAC9E05551158646c820B7AAcc46acEae2bC4fb0)
- **`TacitEvmPool` (BEP-20 `tUSD`)** (**Sourcify Exact Match `64023824`**): [`0x4486e029c2c4be9eda8c83e423e35339ce731f84`](https://testnet.bscscan.com/address/0x4486e029c2c4be9eda8c83e423e35339ce731f84#code) · [Sourcify](https://repo.sourcify.dev/97/0x4486e029C2c4be9eda8C83e423e35339ce731F84)

| Step | Action | Block | Gas Used | BscScan Testnet Transaction |
|---|---|---:|---:|---|
| 6 | Deploy `MockBep20` (`Tacit Shielded USD`, `tUSD`) | `151084017` | `479,510` | [`0x8c511d52…c9b4`](https://testnet.bscscan.com/tx/0x8c511d5206d78b56c4126f8399e16a646885bb2614d5bc16b0f32b8fdfb2c9b4) |
| 7 | Deploy `TacitEvmPool(verifier, tUSD)` | `151084035` | `846,143` | [`0xe414811a…704e`](https://testnet.bscscan.com/tx/0xe414811a1794281134b70bb65c66d64d6adfd9da4ae5f23bb1759acd8766704e) |
| 8 | Mint `100 tUSD` to depositor | `151084040` | `68,164` | [`0xeec2b189…0f60`](https://testnet.bscscan.com/tx/0xeec2b189e848f371fb41a474ad5908093982c5b9b5e9280542b9e6c9ff500f60) |
| 9 | Approve `TacitEvmPool` for `100 tUSD` | `151084044` | `45,949` | [`0xd962944b…af9e`](https://testnet.bscscan.com/tx/0xd962944b54c211384ef75e59f826c5a248e36f692866b1734806b118e115af9e) |
| 10 | Alice Shielded Deposit (`100 tUSD`) | `151084088` | `366,631` | [`0xf2c071c2…efa5`](https://testnet.bscscan.com/tx/0xf2c071c20556b00837348cad2ea73f33222136cbcb4d22935e4d0d846b69efa5) |
| 11 | Alice → Bob Private Transfer (`30 tUSD` + `70 tUSD` change) | `151084125` | `352,297` | [`0x18b2eae6…a38f`](https://testnet.bscscan.com/tx/0x18b2eae67fea4d1cbaaafe82cd38deb89116bf21efe4a1fba9835dc570d0a38f) |
| 12 | **Bob Gasless Relayer Exit** (`29 tUSD` → fresh zero-tBNB `0xfff3…b43a` + `1 tUSD` ZK-bound fee → relayer `0x5471…7c17`) | `151084172` | `364,339` | [`0x19487e9d…ec8b`](https://testnet.bscscan.com/tx/0x19487e9da2d8394ea0990274d985be9e9389b521b7799ac130346f597482ec8b) |

Verified on-chain post-exit state: `freshRecipientNativeTbnbWei === "0"`, `freshRecipientTusdReceivedWei === "29000000000000000000"` (`29 tUSD`), `relayerFeeTusdWei === "1000000000000000000"` (`1 tUSD`), `poolResidualTusdWei === "70000000000000000000"` (`70 tUSD`), canonical root `0x0e504c92a8e22cb31dbd16cfd7d4007358ae5fb7fa8bbe0bcbe2d33bb63f052a`.

### C. Anonymous Agent-to-Agent (A2A) Private P2P `tUSD` Payment (`reports/bsc97-agent-p2p-live-2026-12-28.json`, 2 txs, `0.000701744 tBNB` gas, `auditedWorkerTargets: 1`)

Proves end-to-end on-chain autonomous agent commerce on BNB Chain without exposing any `0x` agent identity or leaking RPC metadata: Agent B issues a `tacit-pay/1` (`tacit://pay`) stealth invoice for `5 tUSD`, Agent A settles privately (`bp1 → bp1`, `extAmount = 0`, `20 tUSD` encrypted change) strictly via Nym, and Agent B cryptographically verifies the confirmed on-chain event via both stateless `verifyPayment()` and own-key `openNote()`.

| Step | Action | Block | Gas Used | BscScan Testnet Transaction |
|---|---|---:|---:|---|
| 13 | Agent A (Buyer) Shielded Treasury Deposit (`25 tUSD` → `bp1` note) | `151094111` | `349,483` | [`0xc02a9b89…ddc0`](https://testnet.bscscan.com/tx/0xc02a9b89d2dd84f58601724c7c8ac7dfca9b680d1c87c359acf31e97bf7cddc0) |
| 14 | **Agent A → Agent B Anonymous P2P Payment** (`5 tUSD` to Agent B `bp1` + `20 tUSD` change, `verifyPayment` verified) | `151094150` | `352,261` | [`0x06bf53f8…181e`](https://testnet.bscscan.com/tx/0x06bf53f88c62faa4ac69fddc94eb65fded74dbe4bca790e68d8a6e735114181e) |

Verified on-chain post-settlement state: `canonicalRoot = 0x304c3a7b7a1ecff8bdfd211e86ff29d9d47cf733760c18065ed22ce362bffa8c`, `leavesCount = 8`, `poolBalanceWei = 95000000000000000000` (`95 tUSD`), `statelessVerifyPaymentPassed = true`, `inCanonicalOnChainHistory = true`, `sellerViewKeyOpenPassed = true`, `browserDirectRpcAttempts = 0`, `auditedWorkerTargets = 1`.

---

## 6. Reproducing Every Check

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run contracts:test                                   # Foundry Solidity tests (native tBNB + BEP-20 + fuzz + Groth16)
npm run audit:sockets                                    # Node diagnostics_channel 0-socket leak check
npm run verify:reports                                   # CI validator checking manifest + docs + exact JSON numbers
npm test                                                 # 540+ unit/protocol/guard/SDK/Multicall3/MCP/UI tests
npm run build && npm run prod:serve -- --compress        # Local prod server with exact Vercel CSP + Brotli/gzip at /
npm run live:preflight -- --chain-id 97                  # Direct vs Nym preflight (read-only)
npm run live:bypass -- --chain-id 97                     # 4-context 9-vector guard + pure HTTP CSP + fail-closed + 3/3 echo
npm run audit:egress                                     # Live page+worker CDP + Node egress audit on compressed dist/
npm run audit:airlock                                    # OS-level DNS-sinkhole + /proc/net/tcp airlock proof
npm run bsc97:bench -- --pairs 10 --out reports/bsc97-4flow-benchmark-2026-12-28.json
npm run agent:p2p                                        # Live 2-agent anonymous P2P settlement via Nym + Groth16 + CDP worker audit
npm run agent:demo                                       # Autonomous shielded payout agent via Nym + local Groth16 proof
npm run proxy:nym                                        # Fail-closed local Nym JSON-RPC proxy (http://127.0.0.1:8545)
npm run agent:mcp                                        # Stdio MCP server for AI agents (9 BNB+Nym & Agent P2P tools)
npm run local:gate                                       # 14-step local Anvil E2E wallet gate
```

## 7. Honest Limitations

- **On-chain metadata:** Tacit breaks the direct deposit-to-exit link via Groth16 commitments/nullifiers and the BEP-20 gasless relayer removes fresh-address gas funding links, but public deposit/withdrawal amounts, block timestamps, and a small testnet anonymity set remain observable on-chain.
- **Transport boundaries:** Entry-gateway WSS connection timing, `validator.nymtech.net` topology fetches, and initial static asset downloads remain visible to the local network/ISP; Nym hides client IP and RPC destination correlation from BNB RPC providers and external services.
- **Ceremony provenance & testnet scope:** Bundles the exact finalized **Tacit EVM Pay Pool public ceremony** `transact_final.zkey` (`28,558,285` B, SHA-256 `40758061…79c4b`, 176 contributions, Bitcoin block `#968,840` beacon; see `THIRD_PARTY_NOTICES.md`), without re-executing full-transcript ceremony replay inside CI. **Unaudited BSC97 hackathon prototype — testnet only, never use with mainnet funds.**
