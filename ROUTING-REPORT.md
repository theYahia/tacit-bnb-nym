# Nym Mixnet Routing Report — Tacit on BNB Smart Chain Testnet (Chain 97)

This report documents live routing, bypass prevention, IP-separation, and 3-flow latency measurements for **Tacit × Nym** on BNB Smart Chain Testnet (`chainId: 97` / `0x61`), executed on **2026-12-27** using **`@nymproject/mix-fetch` v3.1.2** (`forceTls: true`, `disableCoverTraffic: false`, `disablePoissonTraffic: false`) inside Chromium `159.0.8154.112` on Linux.

All measurements were produced directly against our live deployed, Sourcify-verified **`TacitEvmPool`** on BSC Testnet (`0x1ec65568986f5379a4e9f41696fda1849e4cbaf3`) with **zero mocked responses** and **zero direct RPC fallback**. Raw IP addresses, private keys, notes, and witnesses are never printed or committed.

### Verifiable Public Evidence Files (`reports/`)

Every metric below is backed by a redacted, commit-tracked JSON artifact in [`reports/`](./reports/):

- [`reports/live-preflight-2026-12-27.json`](./reports/live-preflight-2026-12-27.json) — Live Direct vs Nym preflight (`gate: passed`, `echoIpsDiffer: true`)
- [`reports/live-bypass-2026-12-27.json`](./reports/live-bypass-2026-12-27.json) — 4-context bypass prevention & HTTP CSP proof (`gate: passed`, `3/3` echo diff, `0` direct responses, `0` fallback attempts)
- [`reports/bsc97-live-e2e-2026-12-27.json`](./reports/bsc97-live-e2e-2026-12-27.json) — Full 5-tx BSC97 deploy + Deposit → Private Send → Public Exit broadcast 100% via Nym (`browserDirectRpcAttempts: 0`)
- [`reports/bsc97-3flow-benchmark-2026-12-27.json`](./reports/bsc97-3flow-benchmark-2026-12-27.json) — 66-execution Direct vs Nym 3-flow latency benchmark (`60/60` warm PASS, `0` direct leaks)
- [`reports/os-egress-audit-2026-12-27.json`](./reports/os-egress-audit-2026-12-27.json) — Live CDP + Node TCP socket egress audit on compressed `dist/` (`6/6` bypass vectors blocked, `1` Nym WSS gateway, `0` direct RPC/echo/unknown HTTP requests, `0` Node external sockets, `status: PASS`)
- [`reports/agent-demo-2026-12-27.json`](./reports/agent-demo-2026-12-27.json) — Live Autonomous Shielded Payout Agent run via Nym (`0` external Node sockets, `0` browser direct RPC, real Groth16 proof verified locally, `status: PASS`)

### Official Nym Track Requirement Matrix (`NYM-01` .. `NYM-07`)

| ID | Requirement | Weight | Status | Verifiable Evidence |
|---|---|---:|:---:|---|
| **NYM-01** | BNB Chain dApp working end-to-end on BNB Chain | 25% | **PASS** | Live Sourcify-verified `TransactVerifier` + `TacitEvmPool` on BSC Testnet (chain 97); 5 real txs (`deposit`, `privatePayment`, `publicWithdraw`); interactive `/bsc97.html` shielded wallet (Deposit/Send/Exit + encrypted `bp1` envelope) + EIP-1193 provider + autonomous payout agent + 14/14 local Anvil gate. |
| **NYM-02** | Route application network traffic through real Nym mixnet | 30% | **PASS** | `@nymproject/mix-fetch` v3.1.2 (`forceTls: true`, cover traffic & Poisson timing ON); dual BSC97 RPC failover strictly via Nym (`publicnode.com` / `bnbchain.org`); 0 direct RPC across all 5 live BSC97 txs, 66 benchmark runs, and live CDP egress audit. |
| **NYM-03** | Outbound-flow inventory & every clearnet exception explained | 30% / 25% | **PASS** | Section 1 below (static origin, `validator.nymtech.net`, encrypted `wss:` gateway, labeled `/` diagnostic baseline; 0 telemetry/fonts/MetaMask RPC leaks; WebRTC STUN/TURN blocked). |
| **NYM-04** | Same-service echo IP comparison with and without mixnet | 25% | **PASS** | Section 2 below — `3/3` differing pairs in both `live:bypass` and `bsc97:bench` (`api64.ipify.org`, raw IPs redacted). |
| **NYM-05** | Bypass detection / prevention negative control | 25% | **PASS** | Section 3 below — **6-vector non-writable JS guard** (`fetch`, `XHR`, `sendBeacon`, `EventSource`, `WebSocket→RPC`, `RTCPeerConnection`), pure HTTP CSP without JS guard (`/bypass-control.html`), offline tunnel latch (`0` fallback attempts), Node `net.client.socket` audit (`npm run audit:sockets`), and live CDP egress audit (`npm run audit:egress`). |
| **NYM-06** | Latency comparison across ≥3 real application flows | 25% | **PASS** | Section 4 below — 66 executions across `POOL_HISTORY`, `POOL_RECOVERY_READ_ONLY`, `POOL_RECEIPT_CONFIRMATION` (`60/60` warm PASS, alternating order, cold pair excluded) + interactive 1× live browser probe on `/bsc97.html`. |
| **NYM-07** | Use of the BNB stack | 20% | **PASS** | Verified Solidity 0.8.36 contracts + Foundry unit/fuzz/BEP-20/BN254 test suite (`contracts/test/TacitEvmPool.t.sol`), Sourcify match (`63939985` / `63939986`), dual BSC97 JSON-RPC (`0x61`), EIP-155 signing, EIP-1193 Nym provider (`viem`/`ethers`), adaptive chunked `eth_getLogs`, client-side Groth16 BN254 prover. |

---

## 1. Outbound-Flow Inventory & Explicit Clearnet Exceptions

Every network flow initiated by the protected client (`/bsc97.html`, `/protected.html`, `/bypass-control.html`) is audited below:

| Flow / Initiator | Destination | Route | Enforced Control | Boundary / Clearnet Exception |
|---|---|---|---|---|
| **BNB JSON-RPC reads** (`eth_chainId`, `eth_getBlockByNumber`, `eth_call`, `eth_getLogs`, `eth_getBalance`, `eth_gasPrice`, `eth_getTransactionCount`, `eth_estimateGas`, `eth_getTransactionReceipt`, `eth_getTransactionByHash`) | `https://bsc-testnet-rpc.publicnode.com` | **Nym Mixnet** | JS `installDirectGuard()` + HTTP `Content-Security-Policy` + fail-closed `createProtectedTransport()` | Zero direct fallback; fails closed permanently on tunnel error or chain mismatch (`!= 0x61`). |
| **BNB signed tx broadcast** (`eth_sendRawTransaction`) | `https://bsc-testnet-rpc.publicnode.com` | **Nym Mixnet** | Same JS guard + HTTP CSP; offline EIP-155 signing | Raw signed tx never sent over clearnet (`browserDirectRpcAttempts: 0` across all 5 live BSC97 txs). |
| **Same-service IP echo check** | `https://api64.ipify.org/?format=json&nonce=<uuid>` | **Nym Mixnet** | Same JS guard + HTTP CSP | Raw observed IP is never rendered or stored in public reports; only boolean diff / SHA-256 prefix. |
| **Nym topology, key rotation & IPR discovery** | `https://validator.nymtech.net` | **Clearnet (Explicit Exception)** | Allowlisted in `connect-src` and `guard.ts` | Mandatory Nym SDK control plane to discover mixnet topology and exit IPRs; carries no BNB RPC payload. |
| **Nym encrypted mixnet entry carrier** | Topology-selected Nym gateway (`wss://…:9001/`) | **Direct WSS (Explicit Exception)** | `connect-src` permits `wss:` | Encrypted Sphinx packet carrier to the entry gateway; entry-node connection timing remains observable by local ISP. |
| **Static application & ZK proving assets** (HTML/JS/CSS, `transact.wasm`, `transact_final.zkey`, `transact_vk.json`) | Application origin (`'self'`) | **Clearnet (Explicit Exception)** | `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'` | Initial app delivery cannot route through an unloaded tunnel. All ZK proving runs 100% client-side in an isolated Web Worker (`worker-src 'none'`, `connect-src 'self'`). |
| **Local SDK Web Worker bootstrap** | `blob:` (same-origin) | **Local browser memory** | `worker-src 'self' blob:` | Required by `@nymproject/mix-fetch` WASM worker spawn; never fetches third-party scripts. |
| **Explicit diagnostic baseline** (`/` Transport Lab only) | `bsc-testnet-rpc.publicnode.com` / `bsc-testnet-dataseed.bnbchain.org` & `api64.ipify.org` | **Clearnet (Labeled Diagnostic Only)** | Separate page (`/`); never used as fallback for `/bsc97.html` or `/protected.html` | Exists solely to let judges compare Direct vs Nym side-by-side. |
| **Analytics, telemetry, third-party fonts, CDNs, wallet auto-RPC** | None | **Blocked / Absent** | `default-src 'none'; img-src 'self' data:; frame-ancestors 'none'` | Zero third-party trackers, fonts, or external asset loads. |

### Enforced HTTP Content-Security-Policy Headers

Served on `/bsc97.html`, `/protected.html`, and `/bypass-control.html` (configured in `vite.config.ts`, `vercel.json`, and `public/_headers`):

```http
Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://validator.nymtech.net wss:; worker-src 'self' blob:; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'none'
Cache-Control: no-store
Referrer-Policy: no-referrer
```

Served on `/assets/production-worker-*.js` (Groth16 ZK prover worker):

```http
Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; base-uri 'none'; object-src 'none'
```

---

## 2. Same-Service Echo IP Comparison (Direct vs Nym Mixnet)

Tested against `https://api64.ipify.org/?format=json&nonce=<uuid>` (`cache: 'no-store'`, `redirect: 'error'`, `credentials: 'omit'`):

### A. Live Preflight Run (`2026-12-27T18-19-46-146Z`)
- Command: `npm run live:preflight -- --chain-id 97`
- Direct RPC (`eth_chainId` → `0x61`): `2,416.0 ms` · Mixnet RPC (`eth_chainId` → `0x61`): `5,525.1 ms`
- Direct Echo: `1,003.4 ms` · Mixnet Echo: `5,584.1 ms`
- **`echoIpsDiffer`: `true`** · **`gate`: `passed`**

### B. 3-Pair Bypass Control Run (`2026-12-27T18-25-15-938Z`)
- Command: `npm run live:bypass -- --chain-id 97`
- **`pairs`: `3`** · **`differingPairs`: `3 / 3`** under strict HTTP `PROTECTED_CSP` (`0` direct responses)

### C. 3-Pair Benchmark Run (`2026-12-27T18:34:50Z`)
- Command: `npm run bsc97:bench -- --pairs 10`
- Tunnel cold connect time: **`14,739 ms`**

| Pair | Direct Echo Latency | Nym Mixnet Echo Latency | Observed IP Differs | Direct Echo Attempts under CSP |
|---:|---:|---:|:---:|---:|
| 1 (first request / IPR warmup) | `875.2 ms` | `13,198.4 ms` | **Yes** (`[redacted]`) | `0` |
| 2 (warm) | `227.2 ms` | `604.0 ms` | **Yes** (`[redacted]`) | `0` |
| 3 (warm) | `240.4 ms` | `536.3 ms` | **Yes** (`[redacted]`) | `0` |
| **Total** | — | — | **3 / 3 differing** | **0 leaks** |

*Honest note:* Differing exit IPs alone do not independently prove Nym node operator attribution; they corroborate mixnet routing together with the live SDK IPR handshake logs and the browser-enforced zero-direct-response CSP/CDP capture below.

---

## 3. Bypass Detection & Prevention Proof

Executed via `npm run live:bypass -- --chain-id 97` (`runId: 2026-12-27T18-25-15-938Z`, `gate: passed`, `httpPolicyMatched: true`, `productionPreviewHeader: true`, `mobileFits: true`), using Playwright network + CDP `Network.loadingFailed` instrumentation across four isolated browser contexts:

| Browser Context | Protection Layer Tested | Direct Attempts to RPC/Echo | Direct Responses | CSP Violations Logged | Result |
|---|---|---:|---:|---:|---|
| **`baseline`** (`/`) | Intentional direct diagnostic control | `4` | `4` (`4` HTTP 200) | `0` | Confirms target RPC (`0x61`) & echo are reachable directly. |
| **`guard`** (`/protected.html`) | JS `fetch` + `XMLHttpRequest` non-writable guard (`src/protected/guard.ts`) + HTTP CSP | **`0`** | **`0`** | `0` | Both `fetch(TESTNET_RPC)` and `XHR(TESTNET_ECHO)` rejected synchronously with `DIRECT_TRANSPORT_BLOCKED` before hitting the network stack. |
| **`csp-only`** (`/bypass-control.html`) | Pure HTTP `Content-Security-Policy` (**JS guard intentionally absent**) | `1` (blocked pre-response) | **`0`** | `rpcViolation: true`, `echoViolation: true` | Proves HTTP CSP alone blocks direct `fetch` and `XHR` to both destinations, while **Nym mixnet still succeeds (`chainId === 0x61` and `3/3` echo IPs)** under the exact same policy. |
| **`tunnel-failure`** (`/protected.html`, `offline: true`) | Fail-closed transport latch on tunnel loss | **`0`** | **`0`** | `0` | First call fails, transport latches permanently to `state: "failed"`, second call rejects immediately, **`noFallbackAttempts: true`**. |

---

## 4. Latency Benchmark Across 3 Real BNB Application Flows (66 Executions)

Measured live against our deployed **`TacitEvmPool`** (`0x1ec65568986f5379a4e9f41696fda1849e4cbaf3`, blocks `0x8ff90f1..0x8ff921b`, 3 real on-chain `Transact` events) on `https://bsc-testnet-rpc.publicnode.com` (`2026-12-27T18:34:50Z`).

- **Protocol:** 1 cold pair (pair 0, excluded from warm stats) + **10 warm pairs** × 3 flows × 2 routes = **66 total executions** (`60/60` warm executions succeeded, **`0` failures**).
- **Order balancing:** Odd pairs execute `direct → nym`; even pairs execute `nym → direct` to remove temporal drift bias.
- **Direct leaks during Nym route:** `nymDirectRpcAttempts: 0`, `nymDirectEchoAttempts: 0`, `cspHeaderMatched: true`.

| Real BNB Application Flow | Underlying JSON-RPC Calls | Direct Median / p95 (min–max) | Nym Mixnet Median / p95 (min–max) | Median Overhead | Warm Success |
|---|---|---:|---:|---:|:---:|
| **`POOL_HISTORY`** (canonical log & Merkle head sync) | `eth_chainId` + `eth_getBlockByNumber` + `eth_call(head)` + `eth_getLogs` | **`1,123.3 ms`** / `2,550.0 ms` (`924.3–2,550.0 ms`) | **`2,757.5 ms`** / `3,455.5 ms` (`1,921.5–3,455.5 ms`) | `+1,634.2 ms` (`2.45×`) | `10/10` direct, `10/10` Nym |
| **`POOL_RECOVERY_READ_ONLY`** (encrypted wallet balance rescan) | `eth_chainId` + `eth_call(head)` + `eth_getLogs` | **`1,048.5 ms`** / `2,161.4 ms` (`708.7–2,161.4 ms`) | **`2,272.1 ms`** / `2,484.3 ms` (`1,864.1–2,484.3 ms`) | `+1,223.6 ms` (`2.17×`) | `10/10` direct, `10/10` Nym |
| **`POOL_RECEIPT_CONFIRMATION`** (canonical exit receipt & block verification) | `eth_getTransactionReceipt` + `eth_getTransactionByHash` + `eth_getBlockByNumber` | **`911.5 ms`** / `1,530.8 ms` (`726.2–1,530.8 ms`) | **`2,489.7 ms`** / `3,424.2 ms` (`1,919.0–3,424.2 ms`) | `+1,578.2 ms` (`2.73×`) | `10/10` direct, `10/10` Nym |

**Takeaway:** Warm Nym mixnet routing adds **~1.2–1.6 seconds** of median overhead per multi-call BNB workflow (2.2–2.7× clearnet), with `100%` warm reliability (`30/30` Nym warm flows succeeded) and `0` clearnet RPC leaks.

---

## 5. Live BSC Testnet (Chain 97) End-to-End On-Chain Proof

All 5 transactions below were signed offline (EIP-155, chain 97) and **broadcast exclusively through the live Nym mixnet** inside a CSP-protected Chromium context (`browserDirectRpcAttempts: 0`, total gas spent `0.00025394 tBNB`):

- **`TransactVerifier`** (Groth16 BN254, **Sourcify Verified** `matchId: 63939985`): [`0x8961390716dcac383e7a2fe5fa7565bd5967effa`](https://testnet.bscscan.com/address/0x8961390716dcac383e7a2fe5fa7565bd5967effa#code) · [Sourcify](https://repo.sourcify.dev/97/0x8961390716DCaC383e7A2FE5FA7565bd5967efFa)
- **`TacitEvmPool`** (Native tBNB Shielded Pool, **Sourcify Verified** `matchId: 63939986`): [`0x1ec65568986f5379a4e9f41696fda1849e4cbaf3`](https://testnet.bscscan.com/address/0x1ec65568986f5379a4e9f41696fda1849e4cbaf3#code) · [Sourcify](https://repo.sourcify.dev/97/0x1ec65568986F5379a4e9F41696fdA1849E4CBaF3)

| Step | Action | Block | Gas Used | BscScan Testnet Transaction |
|---|---|---:|---:|---|
| 1 | Deploy `TransactVerifier` | `150966497` | `645,550` | [`0xe7283a60…5e42`](https://testnet.bscscan.com/tx/0xe7283a60923e2ecafd28479b1f29843dfa0055cbd53de241b02385395b6e5e42) |
| 2 | Deploy `TacitEvmPool(verifier, address(0))` | `150966513` | `823,241` | [`0xddb2caf7…0f0b`](https://testnet.bscscan.com/tx/0xddb2caf78211a9d740e476040bd4151616f2ec0ca44fb1681b2b28678b3c0f0b) |
| 3 | Alice Deposit (`0.001 tBNB` → shielded note) | `150966722` | `327,399` | [`0x4d3e8c4e…460f`](https://testnet.bscscan.com/tx/0x4d3e8c4ec177baae42f805869021d42eb20b3f27bc04d8e939c99983964f460f) |
| 4 | Alice → Bob Private Payment (`0.0003 tBNB` + `0.0007 tBNB` change, `0` `msg.value`) | `150966757` | `352,432` | [`0x14858f98…21fe`](https://testnet.bscscan.com/tx/0x14858f98d008fefd29c0d2b29c7cf512bd3d60e86d91609b44fd14952e2721fe) |
| 5 | Bob Public Exit (`0.0003 tBNB` → fresh `0x1eb61ec0b51e87a880bc3b7ca162216bf17f9fd4`) | `150966811` | `358,075` | [`0x3fbaeb50…0139`](https://testnet.bscscan.com/tx/0x3fbaeb50b68fb1a5f661aadb3920b7da3fc5053dc7326b7af51ed1597c430139) |

Verified post-exit recipient balance: `300000000000000 wei` (`0.0003 tBNB`) exact match; canonical Merkle root & nullifier state verified via `ProductionTacitCore.history()` and `verifyPublicExitHistory()`.

---

## 6. Reproducing Every Check

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run contracts:test                      # Foundry Solidity tests (native tBNB + BEP-20 + fuzz + Groth16 Verifier)
npm test                                    # 530+ unit/protocol/guard/SDK/agent/UI/prod-serve tests
npm run build && npm run prod:serve -- --compress  # Local production server with exact HTTP CSP & Brotli/gzip
npm run live:preflight -- --chain-id 97     # Direct vs Nym preflight (read-only)
npm run live:bypass -- --chain-id 97        # 4-context JS guard + pure HTTP CSP + offline fail-closed + 3/3 echo
npm run audit:sockets                       # Node diagnostics_channel 0-socket leak check
npm run audit:egress                        # Live CDP + Node egress audit on compressed dist/ (6/6 bypass + live Nym)
npm run bsc97:bench -- --pairs 10           # 66-execution 3-flow Direct vs Nym benchmark
npm run agent:demo                          # Autonomous shielded payout agent via Nym + local Groth16 proof
npm run local:gate                          # 14-step local Anvil E2E wallet gate
```

## 7. Honest Limitations

- **On-chain metadata:** Tacit breaks the direct deposit-to-exit link via Groth16 commitments/nullifiers, but public deposit/withdrawal amounts, block timestamps, and a small testnet anonymity set remain observable on-chain.
- **Transport boundaries:** Entry-gateway WSS connection timing and initial static asset downloads remain visible to the local network/ISP; Nym hides client IP and RPC destination correlation from the BSC RPC provider and echo service.
- **Testnet prototype:** Uses an upstream demo `transact_final.zkey` without an independently audited ceremony (`THIRD_PARTY_NOTICES.md`). **Testnet only — never use with mainnet funds.**
