# Scripts Inventory (`scripts/`)

## Primary Verification & Operations Scripts (Judge-Facing)

| Script | npm Command | Purpose |
|---|---|---|
| `local-prod-serve.ts` | `npm run prod:serve -- --compress` | Local production server for `dist/` with exact Vercel/Netlify HTTP CSP, security headers (`X-DNS-Prefetch-Control: off`, `Permissions-Policy`), worker CSP, MIME headers, and Brotli/gzip emulation. |
| `live-preflight.ts` | `npm run live:preflight -- --chain-id 97` | Live read-only Direct vs Nym preflight on BSC Testnet (chain 97) via `/preflight.html` + redacted echo diff. |
| `live-bypass.ts` | `npm run live:bypass -- --chain-id 97` | 4-context browser bypass proof: baseline, 9-vector JS guard (incl. unlisted WSS, WebTransport, iframe, blob Worker), pure HTTP CSP (guard absent), and offline fail-closed latch + 3/3 echo IP comparison. |
| `os-egress-audit.ts` | `npm run audit:egress` | Live page+worker CDP + Node TCP socket zero-leak audit on compressed `dist/` (`/`): verifies 9/9 bypass vectors + red-team escapes blocked, `auditedWorkerTargets >= 1`, and live Nym Multicall3 scan/echo with `0` direct leaks. |
| `airlock-egress-audit.ts` | `npm run audit:airlock` | OS-level DNS-sinkhole (`--host-resolver-rules=~NOTFOUND`) + Linux `/proc/net/tcp` (or `--mode container` kernel `iptables`) airlock proof: proves clearnet RPC/Echo fail at OS layer while live Nym succeeds with `0` blocked OS sockets. |
| `node-socket-audit.mjs` | `npm run audit:sockets` | Fast Node `node:diagnostics_channel` (`net.client.socket`) check confirming `0` outbound TCP sockets from fail-closed guards/transports. |
| `bsc97-3flow-benchmark.mjs` | `npm run bsc97:bench -- --pairs 10` | 88-execution alternating Direct vs Nym 4-flow benchmark (`POOL_HISTORY`, `POOL_RECOVERY_READ_ONLY`, `POOL_RECEIPT_CONFIRMATION`, `POOL_MULTICALL3_SNAPSHOT`) + 2nd BSC97 RPC (`bnbchain.org`) + opBNB Testnet (`0x15eb`) probes. |
| `bsc97-tacit-deploy.mjs` | `npm run bsc97:init` / `bsc97:run` | End-to-end BSC Testnet 97 native tBNB deployment + Deposit → Private Send → Public Exit broadcast 100% through Nym mixnet. |
| `bsc97-bep20-relayer-deploy.mjs` | `npm run bsc97:bep20` | End-to-end BSC Testnet 97 BEP-20 (`tUSD`) deployment + Deposit → Private Send → **Gasless Relayer Exit** (to a fresh `0 tBNB` recipient) broadcast 100% through Nym mixnet + Sourcify verification. |
| `nym-rpc-proxy.ts` | `npm run proxy:nym` | Fail-closed local JSON-RPC 2.0 HTTP proxy (`http://127.0.0.1:8545`) routing MetaMask / `viem` / `ethers` / `cast` / AI agents strictly through Nym mixnet for BSC97 or opBNB Testnet. |
| `tacit-mcp-server.ts` | `npm run agent:mcp` | Zero-dependency stdio Model Context Protocol (MCP) server exposing 5 Nym + BNB shielded pool tools for AI agents. |
| `tacit-payout-agent.ts` | `npm run agent:demo` | Autonomous shielded payout agent: scans live BSC97 pool via Nym with page+worker CDP auditing, enforces policy caps, builds + verifies real Groth16 proof locally. |
| `verify-report-consistency.ts` | `npm run verify:reports` | CI consistency gate ensuring every `runId`, latency median, worker audit count, contract address, and RPC hostname in `ROUTING-REPORT.md` & `README.md` matches `reports/*.json` 1:1. |
| `tacit-local-launcher.mjs` | `npm run local:serve` | Self-contained loopback Anvil (`chain1337`) + `dist-local/` server for interactive wallet testing. |
| `tacit-local-ui-gate.mjs` | `npm run local:gate` | Automated 14-step local Anvil browser E2E wallet lifecycle gate. |
| `playwright-chrome.ts` | *(shared helper)* | Sandbox-safe Chromium launcher setting a writable `CHROME_CONFIG_HOME`. |

## Internal Build, Provenance & Regression Helpers

- `tacit-consumed-graph.ts`, `tacit-identity-inputs.ts`, `tacit-release-identity.ts`: Vite build plugins computing exact deterministic release identity digests.
- `tacit-compile-pool.mjs`, `tacit-compile-verifier.mjs`, `tacit-verify.ts`, `tacit-provenance*.mjs`, `tacit-g1-qualification*.mjs`, `tacit-interactive-browser.mjs`, `tacit-local.mjs`: historical provenance verification, circuit pin checks, and local-synthetic regression harnesses exercised by `npm test`.
