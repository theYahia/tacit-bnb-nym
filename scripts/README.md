# Scripts Inventory (`scripts/`)

## Primary Verification & Operations Scripts (Judge-Facing)

| Script | npm Command | Purpose |
|---|---|---|
| `local-prod-serve.ts` | `npm run prod:serve -- --compress` | Local production server for `dist/` with exact Vercel/Netlify HTTP CSP, worker CSP, MIME headers, and Brotli/gzip emulation. |
| `live-preflight.ts` | `npm run live:preflight -- --chain-id 97` | Live read-only Direct vs Nym preflight on BSC Testnet (chain 97) + redacted echo diff. |
| `live-bypass.ts` | `npm run live:bypass -- --chain-id 97` | 4-context browser bypass proof: baseline, JS guard, pure HTTP CSP (guard absent), and offline fail-closed latch + 3/3 echo IP comparison. |
| `os-egress-audit.ts` | `npm run audit:egress` | Live CDP + Node TCP socket zero-leak audit on compressed `dist/` (`/bsc97.html`): verifies 6/6 bypass vectors blocked + live Nym scan/echo with `0` direct RPC/echo/unknown origins. |
| `node-socket-audit.mjs` | `npm run audit:sockets` | Fast Node `node:diagnostics_channel` (`net.client.socket`) check confirming `0` outbound TCP sockets from fail-closed guards/transports. |
| `bsc97-3flow-benchmark.mjs` | `npm run bsc97:bench -- --pairs 10` | 66-execution alternating Direct vs Nym benchmark across `POOL_HISTORY`, `POOL_RECOVERY_READ_ONLY`, and `POOL_RECEIPT_CONFIRMATION`. |
| `bsc97-tacit-deploy.mjs` | `npm run bsc97:init` / `bsc97:run` | End-to-end BSC Testnet 97 deployment + Deposit → Private Send → Public Exit broadcast 100% through Nym mixnet. |
| `tacit-payout-agent.ts` | `npm run agent:demo` | Autonomous shielded payout agent: scans live BSC97 pool via Nym, enforces policy caps, builds + verifies real Groth16 proof locally, audits `0` direct sockets. |
| `tacit-local-launcher.mjs` | `npm run local:serve` | Self-contained loopback Anvil (`chain1337`) + `dist-local/` server for interactive wallet testing. |
| `tacit-local-ui-gate.mjs` | `npm run local:gate` | Automated 14-step local Anvil browser E2E wallet lifecycle gate. |
| `playwright-chrome.ts` | *(shared helper)* | Sandbox-safe Chromium launcher setting a writable `CHROME_CONFIG_HOME`. |

## Internal Build, Provenance & Regression Helpers

- `tacit-consumed-graph.ts`, `tacit-identity-inputs.ts`, `tacit-release-identity.ts`: Vite build plugins computing exact deterministic release identity digests.
- `tacit-compile-pool.mjs`, `tacit-compile-verifier.mjs`, `tacit-verify.ts`, `tacit-provenance*.mjs`, `tacit-g1-qualification*.mjs`, `tacit-interactive-browser.mjs`, `tacit-local.mjs`: historical provenance verification, circuit pin checks, and local-synthetic regression harnesses exercised by `npm test`.
