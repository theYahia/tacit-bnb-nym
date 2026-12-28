import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { curves, groth16 } from '../vendor/tacit/snarkjs-browser.js';
import { makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
import {
  applySettledPaymentToHistory,
  createAgentWallet,
  createDemoAgentPoolState,
  encodeTacitPayUri,
  formatTokenAmount,
  parseTacitPayUri,
  verifyPrivateReceipt,
} from '../src/sdk/tacit-agent-pay.ts';

const ROOT = resolve(import.meta.dirname, '..');
const zk = makeEvmPoolZk({
  poseidon(values): bigint {
    switch (values.length) {
      case 2: return poseidon2(values);
      case 3: return poseidon3(values);
      case 4: return poseidon4(values);
      case 5: return poseidon5(values);
      case 7: return poseidon7(values);
      default: throw new Error('POSEIDON_ARITY');
    }
  },
});

test('tacit://pay URI round-trip validates bp1 stealth address, asset, and positive amount', () => {
  const seller = createAgentWallet();
  const { invoice, uri } = seller.createInvoice({ assetSymbol: 'tUSD', amount: '5.25', memo: 'llm-inference-42' });
  assert.ok(uri.startsWith('tacit://pay?'));
  const parsed = parseTacitPayUri(uri);
  assert.equal(parsed.to, seller.address);
  assert.equal(parsed.assetSymbol, 'tUSD');
  assert.equal(parsed.amountWei, '5250000000000000000');
  assert.equal(parsed.memo, 'llm-inference-42');
  assert.equal(parsed.invoiceId, invoice.invoiceId);
  assert.equal(encodeTacitPayUri(parsed), uri);

  assert.throws(() => parseTacitPayUri('https://example.com'), /AGENT_PAY_INVALID_URI/);
  assert.throws(() => parseTacitPayUri(`tacit://pay?chain=1&asset=tusd&to=${seller.address}&amount=5`), /AGENT_PAY_UNSUPPORTED_CHAIN/);
  assert.throws(() => parseTacitPayUri(`tacit://pay?chain=97&asset=tusd&to=0x1234&amount=5`), /AGENT_PAY_INVALID_RECIPIENT/);
  assert.throws(() => parseTacitPayUri(`tacit://pay?chain=97&asset=tusd&to=${seller.address}&amount=0`), /AGENT_PAY_ZERO_AMOUNT/);
});

test('full 2-agent anonymous P2P transfer (bp1 -> bp1) with real Groth16 BN254 proof, verifyPayment receipt, and tamper rejection', async () => {
  const buyer = createAgentWallet();
  const seller = createAgentWallet();
  const thirdParty = createAgentWallet();

  // Buyer starts with 25 tUSD shielded note in pool
  const { history } = createDemoAgentPoolState(buyer, 25n * 10n ** 18n, 'tUSD');
  assert.equal(buyer.scanInbox(history, 'tUSD').balanceWei, 25n * 10n ** 18n);
  assert.equal(seller.scanInbox(history, 'tUSD').balanceWei, 0n);

  // Seller issues stealth invoice for 5 tUSD (no 0x address)
  const { invoice } = seller.createInvoice({ assetSymbol: 'tUSD', amount: '5', memo: 'agent-compute-job-97' });

  // Buyer builds bp1 -> bp1 witness + receipt (5 tUSD to Seller + 20 tUSD private change to Buyer)
  const { build, receipt } = buyer.preparePrivatePayment({ history, invoice });
  assert.equal(build.quote.changeWei, 20n * 10n ** 18n);
  assert.equal(receipt.to, seller.address);
  assert.equal(receipt.amountWei, (5n * 10n ** 18n).toString());

  // Compute and verify real Groth16 BN254 proof locally
  const [wasmBuf, zkeyBuf, vkRaw] = await Promise.all([
    readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact.wasm')),
    readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact_final.zkey')),
    readFile(resolve(ROOT, 'vendor/tacit/dapp/evm-pool/transact_vk.json'), 'utf8'),
  ]);
  const wasm = new Uint8Array(wasmBuf.buffer, wasmBuf.byteOffset, wasmBuf.byteLength);
  const zkey = new Uint8Array(zkeyBuf.buffer, zkeyBuf.byteOffset, zkeyBuf.byteLength);
  const vk: unknown = JSON.parse(vkRaw);

  const witness = zk.buildWitness(build.request);
  const proved = await groth16.fullProve(witness.input, wasm, zkey, undefined, undefined, { singleThread: true });
  Reflect.set(globalThis, 'curve_bn128', await curves.getCurveFromName('bn128', { singleThread: true }));
  const zkValid = await groth16.verify(vk, proved.publicSignals, proved.proof);
  Reflect.set(globalThis, 'curve_bn128', null);
  assert.equal(zkValid, true, 'Groth16 BN254 proof for bp1 -> bp1 agent transfer must verify');

  // Settle into canonical history
  const updated = applySettledPaymentToHistory(history, build, proved.publicSignals);
  assert.equal(build.verifyEffect(updated), true);

  // Stateless cryptographic receipt check (no private keys needed!)
  const verified = verifyPrivateReceipt(receipt, updated);
  assert.equal(verified.valid, true);
  assert.equal(verified.unlocked, true);
  assert.equal(verified.inCanonicalHistory, true);
  assert.equal(verified.verifiedAmountWei, (5n * 10n ** 18n).toString());

  // Seller decrypts incoming note with its own view key & sees exact 5 tUSD balance; Buyer retains 20 tUSD change
  const sellerOpen = seller.openIncomingReceipt(receipt);
  assert.equal(sellerOpen.owned, true);
  assert.equal(sellerOpen.valueWei, 5n * 10n ** 18n);
  assert.equal(formatTokenAmount(seller.scanInbox(updated, 'tUSD').balanceWei, 'tUSD'), '5.000000 tUSD');
  assert.equal(formatTokenAmount(buyer.scanInbox(updated, 'tUSD').balanceWei, 'tUSD'), '20.000000 tUSD');
  assert.equal(thirdParty.openIncomingReceipt(receipt).owned, false);

  // Tamper tests: modified amount, wrong recipient, or missing from history MUST fail closed
  const tamperedAmount = verifyPrivateReceipt({ ...receipt, amountWei: (6n * 10n ** 18n).toString() }, updated);
  assert.equal(tamperedAmount.valid, false);
  const tamperedRecipient = verifyPrivateReceipt({ ...receipt, to: thirdParty.address }, updated);
  assert.equal(tamperedRecipient.valid, false);
  const preSettlementCheck = verifyPrivateReceipt(receipt, history);
  assert.equal(preSettlementCheck.valid, false);
  assert.equal(preSettlementCheck.reason, 'LEAF_NOT_FOUND_IN_CANONICAL_HISTORY');
});
