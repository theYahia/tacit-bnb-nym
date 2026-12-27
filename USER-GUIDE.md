# Private Payout Desk User Guide

## Current Status

Tacit aims to hide private payment details and deposit-to-exit links within the qualified protocol. Nym routes permitted application traffic without direct fallback. Public-chain and timing correlations remain possible.

This guide describes the **LOCAL_SYNTHETIC preview controls** (synthetic-only, no
chain, no real funds, no Nym). It does NOT describe the verified chain1337 local
lifecycle, which is a separate flow documented in `evidence/manual-runbook-2026-12-21.md`
(receipt `evidence/p1-local-ui-lifecycle-2026-12-22.json`, status `LOCAL_UI_VERIFIED`),
nor the historical BSC testnet-97 harness, which is superseded and NOT current
authorization (see the historical sections of `README.md`).

The synthetic controls install device-memory test identities and explicitly
synthetic proof, signing bytes and chain effects. They are not evidence of a real
chain transaction or physical durability. Current Tacit pool activity/anonymity is
NOT MEASURED.

This is a local, fail-closed preview of the existing Tacit EVM + Nym application.
It is NOT ready to transfer tBNB. No supported wallet connection, enrollment,
deposit, production signing or live send is enabled. Do not use real recovery
material in this preview. All instructions below distinguish working controls
from unavailable transaction functions. BSC Testnet chain ID 97 and its faucet
steps are historical context only, not current authorization to sign, fund,
deploy, publish or submit.

## Local Preview Prerequisites

Use Node.js >=22.18.0, existing installed dependencies and the coordinator-approved
current `dist`. A build or installation is a separate action. From this project root,
only after permission to start a local preview, run:

```powershell
npm.cmd exec vite preview -- --host 127.0.0.1 --port 4198 --strictPort
```

This is the local-synthetic preview only (no chain, no Nym, no real funds). The
separate chain1337 local lifecycle uses `npm.cmd run local:serve` and is documented
in `evidence/manual-runbook-2026-12-21.md`; its first screen is a single portfolio-first
wallet ("Local test mode · chain1337 · Nym disconnected" chip, large private balance,
identity card, deposit/send/withdraw actions) with rescan and reconcile collapsed behind
a "More tools" disclosure.

Wait for readiness before opening `http://127.0.0.1:4198/protected.html`. No preview
is promised to be running now. An occupied port means stop, not take over another
process. Do not substitute `file://`, the direct benchmark or a source dev server
for the built protected entry. Default/live execution remains uninstalled.

Use a separate test profile and only synthetic records. For recovery keep that same
profile and origin; changing ports or deleting browser storage is not recovery.
The preview process needs an explicit lifetime and owner. A session-scoped process
may disappear when its session ends; keeping it after Kilo closes needs separate
persistent-process permission. Neither a browser test nor this guide grants it.

## Open And Check

### Explicit Local Synthetic Mode

The default restrictions below remain applicable to live execution. Click
**Enroll local synthetic wallet** to opt into LOCAL_SYNTHETIC/1 in this same entry.
This installs device-memory test identities, genuine retained note crypto and
calldata with explicitly synthetic proof, signing bytes, chain effects and finality.
No real wallet, funds, RPC or Nym setup is used. The displayed fixture recipient
and amount can be reviewed, edited and prepared through the existing runtime.

Export and reopen the exact intent file before the signing attempt. Then use the
separate signed-stage export/file readback panel before sole send. Reconcile the
retained attempt, and explicitly release admission only after qualified synthetic
success. Pending, wrong event, reorg, cancellation and reload never permit resend.
Re-enroll after reload and import the exact signed record for reconciliation only.
The synthetic chain reconstructs deterministic effects from supplied records; this
is not evidence of an actual chain transaction or physical file durability.

**Prepare synthetic consolidation** supplies the selected four or six test notes. Each explicit next
step requires immutable manifest acknowledgement, exact operation intent/signed
file readbacks and exact sequence file readbacks. Reconcile, then explicitly release
the qualified step. Two completed/released steps allow full-exit preparation.
The separate PPD-CS/1 encrypted sequence restores bounded history/anchors without
changing PPD-UR/1. The newly bounded six-note scenario allows four consolidation
operations plus one full exit, at most five operations and 1000 MODEL total. This
is explicit synthetic scope, not expanded live signing permission. Current browser
verification of changed bytes must be reported separately; old final3 evidence
covered four notes, not the new six-note route or post-release recovery changes.

**Start synthetic owned resources** creates test outer/descendant workers, ports,
timers and blob URLs. **Stop owned activity** requests owned cleanup and reports
the registry. Actual worker target disappearance requires independent browser
observation; this does not certify hidden live SDK activity or physical timers.
Automatic browser tests are separate from human acceptance on a physical device.

Open the current coordinator-reported loopback URL ending in `/protected.html`.
An old URL does not establish that its process is still alive. The dark page
shows Wallet readiness, operation recovery, enrollment and exact-record backup.

Click **Check local proof-worker**. Expected: the actual local production worker
authenticates against retained artifacts and is closed; no payment proof is made.
Click **Check local SDK isolation**. Expected: SDK module import in an owned outer
worker, then termination. This does not set up Nym or verify physical descendant
cleanup. On failure do not infer readiness or enable a fallback.

Click **Check enrollment prerequisites**. Expected: enrollment blocked locally
before any wallet provider or key generation. There is currently NO Connect wallet
button and NO supported provider. Do not paste a private key or seed into the page
or chat. A generic extension may contact its own RPC directly and is not presumed
compatible with Nym-only application routing.

## Future Wallet Prerequisites (Unavailable)

Before a separately authorized transactional trial, an exact device-only wallet
and separate per-user gas signer must be qualified. Private wallet recovery material
and gas account recovery are different; neither is an application account or our DB.
Only faucet test assets may fund an approved gas account. No shared gas key exists.
Selecting BSC97, creating/importing recovery keys and funding are not available in
this preview. Do not change a hidden flag to enable them. Exact chain/pool/native
asset/deployed runtime/artifacts/origin and per-operation gas/value/count limits
must be immutable and accepted before signing.

## Review A Request

Click **New request**. Enter a Tacit `bp1` private recipient and a positive tBNB
decimal with at most 18 fractional digits. These are non-key request values but
their linkage is private; do not upload them to support. Click **Review local
request**. Expected: immutable request summary; fields clear. Format review does
not establish a valid curve point, ownership, balance, fee or change.

Click **Edit request** to create a fresh request. Changing any preparation,
recipient, amount, input, calldata or configuration invalidates backup acceptance.
Click **Check runtime prerequisites**. Without synthetic enrollment the expected result is Runtime blocked
before proof/RPC because no private wallet or qualified history is installed.
An unknown balance is not zero. **Cancel local work** discards uncommitted local
review; it cannot retract a signature or in-flight send.

## Exact Operation Backup

**Export encrypted operation** stays disabled until a retained immutable
preparation supplies a PPD-UR/1 record. Explicit synthetic enrollment installs the
test adapter that can supply this preparation; default/live execution does not.
The preview does not make a record from untrusted form fields. Enter an operation
backup passphrase of at least 12 characters, then export the encrypted file.
Only temporary synthetic files may use your local OS temp scratch directory
(`<TEMP>/kilo`). Keep an independent test copy and the
passphrase separately. Real recovery storage remains a separately accepted design;
do not put real material in this project, OneDrive, the test scratch or support chat.
Keys, notes, witness and raw signed bytes are not record fields.

Download-click does NOT prove durability. Reopen the saved file using **Reopen
your saved encrypted file**, re-enter its passphrase, assert that this exact record
and an independent backup are saved, then click **Verify exact saved record**.
Expected: exact authenticated readback and fingerprint match; password/file fields
clear. A checkbox alone is not accepted. The independent backup remains your
assertion, not a tested flush or lifetime guarantee. Wrong/stale/corrupt file means
no acknowledgement and no signing.

Intent acknowledgement precedes signing; exact inspected hash/attempt must be
encrypted, saved and acknowledged before sole send. The synthetic adapter installs
this interactive writer, but no production signing or Nym send is enabled.
A crash between signature and hash backup leaves unknown and forbids another
signature. Do not resend on a timeout.

## Exact Synthetic Payment Steps

1. Click **Enroll local synthetic wallet**, select **Canonical success**, and use
   the displayed synthetic recipient/amount. Initial sign/send/release counts are 0/0/0.
2. Click **Review local request**, then **Check runtime prerequisites**. Inspect the
   immutable recipient, amount, fee and change. No sign/send has occurred.
3. Enter a test passphrase of at least 12 characters, **Export encrypted operation**,
   save it and an independent test copy. Reopen the exact file, enter the passphrase
   again, check the independent-backup assertion, then **Verify exact saved record**.
4. Click **Confirm reviewed payout** once. Sign count becomes 1; send remains 0.
5. In **Signed-stage readback before send**, **Export encrypted signed stage**,
   save the new file and independent copy, **Reopen signed-stage file**, enter its
   passphrase and confirmation, then **Verify signed-stage readback**.
6. Successful signed-stage readback resumes the already waiting sole send. There is
   no separate Send button: this readback is not a passive action. Send becomes 1.
7. Click **Reconcile only, never resend**. Only after **Canonical receipt confirmed**
   click **Release after qualified success**. Expected counts: 1/1/1.
8. Only then use **Prepare a new separate payment** or **Prepare full exit** and
   repeat the complete record workflow for the new immutable operation.

Export clears its passphrase; readback clears passphrase/file/confirmation. Re-enter
them for each phase. A wrong or substituted file must not permit sign/send.

## Live Payment, Receive And Change (Unavailable)

Retained code prepares encrypted recipient payment and sender change, with exact
nullifiers and conservation. There are no working deposit/receive transaction
buttons in this preview. A recipient needs separate private wallet recovery
material and complete qualified canonical history to decrypt their balance. A
receipt alone is not proof of private payment. No success is shown without
transaction-specific canonical effect validation. Pending, replaced, reverted,
reorg or disagreeing RPC observations remain non-success/unknown, never zero.

## Reload And Reconcile

Reload loses memory. In **Recover an operation**, paste only test encrypted
PPD-UR/1 text and its passphrase, then click **Unlock for reconciliation only**.
Quarantine begins before decrypt; the fields clear even on failure. Expected:
**Outcome unknown**, new operation disabled. Intent-only material has no known
transaction hash and cannot sign/send. Signed material retains the exact hash.

After reload, explicitly re-enroll the synthetic adapter before importing a test
signed record. Synthetic reconciliation uses record-derived model effects and never
signs or sends again. For default/live mode, **Reconcile only, never resend** is
refused before RPC because qualified deployment/history and live permission are
absent. This is not a zero balance or proof that the transaction was never sent.
Corrupt/missing material, cancellation and late results do not clear uncertainty.
After losing all operation material it may be impossible to prove whether a
signature/send occurred. Lost wallet recovery keys cannot be reconstructed.

## Synthetic Consolidation And Full Exit

The sequential controller can combine two largest owned notes into a single
self-payment, reducing more than two notes step by step. It requires a separate
exact record/approval, gas/count/value bounds and confirmed reconciled effects
before each next step. The actual entry exposes **Prepare synthetic consolidation**,
not live consolidation. Do not manually repeat unknown steps. Every step adds gas
and public timing/commitment/nullifier correlations. Max-two-notes is NOT accepted
as a silent launch restriction.

1. Enroll synthetic mode. Select **Consolidation fixture notes**: four for the baseline
   or six for the separately bounded route, then **Prepare synthetic consolidation**.
2. Save **Export encrypted sequence**, then **Prepare next consolidation step**.
3. Whenever exact sequence backup is requested, export the current new sequence,
   reopen that exact file and use **Verify sequence file / restore**. Repeat for
   every phase, even when the request remains visible between consecutive records.
4. Inspect the displayed manifest and **Acknowledge immutable step intent**.
5. Follow the operation-phase status in **Signed-stage readback before send**.
   This same panel handles consolidation intent BEFORE signing, then the signed
   record BEFORE sending. Despite its signed-stage button labels, use the current
   requested record, not a previously saved intent or signed file.
6. **Reconcile consolidation only**, then **Release qualified sequence step**;
   complete all newly requested sequence readbacks before another step.
7. Four notes require two completed/released steps; six require four. Save the final
   sequence, **Prepare full exit**, review public recipient/full amount and zero
   private change, then complete the ordinary payment backup/sign/readback/reconcile/release cycle.

Unknown/reorg/wrong event blocks next step and release. To restore a sequence after
reload, re-enroll, do not prepare a new consolidation, reopen the retained PPD-CS/1
file and **Verify sequence file / restore**, then **Reconcile consolidation only**.
If a post-release sequence acknowledgement was lost but the preceding exact file
and terminal admission evidence survive, reconciliation may restore that release
without another signature, send or release. This is bounded synthetic recovery;
missing files/evidence remain fail-closed, not a reason to clear markers or repeat.

The navigation **Exit** alone only reviews a request; without the synthetic adapter
its runtime check is blocked. A qualified full exit must prove the entire
wallet input balance, not merely zero output commitments. Consolidation may be
required first. Public funding, deposits, exits and gas remain visible on chain.

## Safe Operation Boundaries

For **Pending / unknown**, **Reorg / noncanonical** or **Wrong transaction event**,
retain records and reconcile only. For **Lost send response**, synthetic reconciliation
may confirm success without another send. A corrupt/missing file or cancelled readback
does not clear uncertainty. No Connect wallet, deposit, funding or receive transaction
control is available; do not fund this preview.

**Stop owned activity** requests owned page cleanup; it does not stop the preview
server or retract signing/send. Close test tabs and stop your own foreground preview
with Ctrl+C. If forced cleanup is authorized, target only the actual owned launcher
PID/tree, never historical PIDs or all Node/Edge processes. A registry-empty display
is not independent proof of physical live SDK descendants, ports, timers or callbacks.

The coordinator's browser harness requires a fresh unique `evidence/<name>` output,
an exact current candidate supplied by the coordinator and an already ready owned
preview at port4198. It reserves at most25sign/25send/5000 MODEL for18scenarios,
including the original16, six-note exit and post-release ACK recovery. Whole-pass
owner caps are64sign/64send/12800 MODEL; retries and other workers consume that same
allowance, not a new allowance per run. The harness closes its browser/test scratch,
not the coordinator-owned preview. Human device/UX acceptance remains distinct.

The coordinator can inspect the reservation without a browser, preview or file
output using `node --experimental-strip-types scripts/tacit-interactive-browser.mjs --budget`.

Use one active signing device; local same-realm exclusion is not cross-device
exclusivity or unconditional exactly-once signing/delivery. Do not operate disputed
inputs from another tab/device. Browser storage deletion and empty receipts do
not establish that nothing was sent. Never use fee bump/replacement/resend as an
automatic recovery action.

**Run protected read** currently refuses before Nym setup/RPC. Even read-only live
network needs exact separate permission. The linked direct benchmark is a different
diagnostic entry, never a fallback or authorized action in this task.

Our intended static service has no user DB/session/account. Browser memory,
user-chosen encrypted files, public chain and third-party metadata/logs are different.
Nym does not erase funding/deposit/exit/gas/time correlations or a small anonymity
set. Compromised hosting/frontend, extensions and OS are explicit trust boundaries.
No full anonymity, absolute safety, third-party zero logs or lost-key recovery claim
is made. This guide is not authorization to activate live signing.
