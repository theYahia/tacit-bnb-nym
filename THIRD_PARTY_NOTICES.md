# Third-Party Notices & Provenance

**Tacit × Nym Private Payouts Prototype (`bnb-nym-demo`)**  
Copyright (c) 2026 Timur Mamatov

This repository combines original prototype code with the following third-party
open-source components. Because the built browser bundle includes GPL-3.0 proof
generation code (`snarkjs`), the combined work is distributed under **GPL-3.0-only**
(full verbatim text in `LICENSE` and `COPYING`).

| Component | Version / Revision | License | Attribution & Location |
|---|---|---|---|
| **@nymproject/mix-fetch** (`mix-tunnel` / `smolmix` WASM) | `3.1.2` | **Apache-2.0** | Copyright Nym Technologies SA (`package.json`, npm dependency). |
| **snarkjs** (`ffjavascript`, `wasmcurves`, `circom_runtime`, `circomlib`) | `0.7.6` | **GPL-3.0-only** | Copyright iden3 (`vendor/tacit/snarkjs-browser.js`, full text in `LICENSE`, `COPYING`, and `vendor/tacit/COPYING-GPL3-SNARKJS`). |
| **Tacit upstream Pay Pool dapp & EVM pool utilities** (`z0r0z/tacit` / `src-company/tacit`) | rev `a956fa4e` | **MIT** | Copyright (c) 2026 ross (`vendor/tacit/dapp/`, full text in `vendor/tacit/LICENSE-MIT-TACIT`). |
| **Tacit EVM Pay Pool Groth16 circuit artifacts** (`transact.wasm`, `transact_final.zkey`, `transact_vk.json`, `pool-build.json`) | pinned from `z0r0z/tacit` rev `a956fa4e` | **GPL-3.0** obligations apply | Included in `vendor/tacit/dapp/evm-pool/` and `vendor/tacit/pool-build.json`. Byte-for-byte identical to the finalized **Tacit EVM Pool public ceremony** (Sept 26–27, 2026: **176 contributions** from 120 keys, Hermez `pot16` Phase 1, Bitcoin block `#968,840` beacon, IPFS `bafybeia6c36bgww2svm6jfg6nl2pk337prc7t6gcfsvhuo5sufqjpi7z4a`, `28,558,285` bytes, SHA-256 `40758061a0786fb0bdc5e5dec4c354bbf85fc106f7412716e25e781af4e79c4b`). Independent full-transcript replay is documented upstream at `tacit.finance/ceremony/` and was not re-executed inside this repo's CI. |
| **@noble/*, @scure/*, poseidon-lite, solady** | bundled in `vendor/tacit/dapp/vendor/` | **MIT** | Respective upstream authors. |

## Honest Scope & Testnet Disclaimer
- This software is an experimental hackathon prototype provided "AS IS", without warranty of any kind. Do **not** deploy these prototype integrations to mainnet or use with real funds.
- `dist/` (default build) stays fail-closed for chain 97 unless explicitly configured and authorized; `dist-local/` is a loopback-only Anvil chain1337 build and must never be deployed publicly.
