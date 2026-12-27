# Third-Party Notices & Provenance

This repository combines original prototype code with the following third-party
open-source components. Because the built browser bundle includes GPL-3.0 proof
generation code (`snarkjs`), the combined work is distributed under **GPL-3.0-only**
(see `LICENSE` and `COPYING`).

| Component | Version / Revision | License | Attribution & Location |
|---|---|---|---|
| **@nymproject/mix-fetch** (`mix-tunnel` / `smolmix` WASM) | `3.1.2` | **Apache-2.0** | Copyright Nym Technologies SA (`package.json`, npm dependency). |
| **snarkjs** (`ffjavascript`, `wasmcurves`, `circom_runtime`, `circomlib`) | `0.7.6` | **GPL-3.0-only** | Copyright iden3 (`vendor/tacit/snarkjs-browser.js`, full text in `COPYING` and `vendor/tacit/COPYING-GPL3-SNARKJS`). |
| **Tacit upstream dapp & EVM pool utilities** (`z0r0z/tacit`) | rev `a956fa4e` | **MIT** | Copyright (c) 2026 ross (`vendor/tacit/dapp/`, full text in `vendor/tacit/LICENSE-MIT-TACIT`). |
| **Tornado-derived transact circuit artifacts** (`transact.wasm`, `transact_final.zkey`, `transact_vk.json`, `pool-build.json`) | pinned from `z0r0z/tacit` rev `a956fa4e` | **GPL-3.0** obligations apply | Included in `vendor/tacit/dapp/evm-pool/` and `vendor/tacit/pool-build.json`. **Demo-only / untrusted-setup disclaimer:** powers-of-tau ceremony provenance is not independently attested here; testnet/local prototype use only. |
| **@noble/*, @scure/*, poseidon-lite, solady** | bundled in `vendor/tacit/dapp/vendor/` | **MIT** | Respective upstream authors. |

## Honest Scope Notice
- Do **not** deploy these circuit artifacts or prototype contracts to mainnet or use with real funds.
- `dist/` (default build) stays fail-closed for chain 97 unless explicitly configured and authorized; `dist-local/` is a loopback-only Anvil chain1337 build and must never be deployed publicly.
