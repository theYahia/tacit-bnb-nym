import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import runtime from '../prover/pool.cjs';
import { CHAIN_ID, DENOMINATION, GAS_BUDGET, requireTestnet, reserveGas, requireFunding, validateReceipt, validateMinedReceipt, accountMinedReceipt, reconcileJournal } from '../src/bnb/safety.ts';
import { acquireRunLock } from './testnet-lock.mjs';
import { scanLogs } from '../src/bnb/logs.ts';
import { PROVER_ROOT, privateRun, savePrivate, verifyArtifacts } from './testnet-private.mjs';

const args = process.argv.slice(2);
if (args.length !== 3 || !['check', 'run'].includes(args[0]) || args[1] !== '--run') {
  throw new Error('Use: check|run --run run-UUID. No public send occurs in check. Run also requires a private faucet-attestation.json.');
}
const [mode, , runId] = args;
const directory = await privateRun(runId);
let releaseLock;
let browser;
let server;
let state;
let stage = 'private-preparation';
try {
  releaseLock = await acquireRunLock(directory);
  await verifyArtifacts(PROVER_ROOT);
  state = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'));
  const secrets = JSON.parse(await readFile(join(directory, 'secrets.json'), 'utf8'));
  assert.equal(state.runId, runId);
  assert.equal(state.chainId, CHAIN_ID);
  assert.equal(state.denominationWei, DENOMINATION.toString());
  assert.equal(state.maxAggregateGasWei, GAS_BUDGET.toString());
  const engine = runtime(PROVER_ROOT);
  const { web3, hex } = engine;
  for (const name of ['sender', 'recipient', 'otherRecipient']) {
    assert.equal(web3.eth.accounts.privateKeyToAccount(secrets.accounts[name].privateKey).address, state[name]);
  }
  server = await createServer({ server: { host: '127.0.0.1', port: 4174, strictPort: true, open: false } });
  await server.listen();
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(120000);
  await page.goto('http://127.0.0.1:4174/protected.html', { waitUntil: 'load' });
  async function rpc(method, params = []) {
    stage = method;
    const result = await page.evaluate(async ({ method, params }) => {
      const module = await import('/src/protected/transport.ts');
      try { return { ok: true, value: await module.rpc(method, params) }; }
      catch (error) { return { ok: false, name: error instanceof Error ? error.name : 'Unknown',
        message: error instanceof Error ? error.message : 'RPC failed', code: typeof error?.code === 'number' ? error.code : null }; }
    }, { method, params });
    if (!result.ok) { const error = new Error(result.message); error.name = result.name; error.code = result.code; throw error; }
    return result.value;
  }
  async function chain() { requireTestnet(await rpc('eth_chainId')); }
  await chain();
  const checkpoint = async () => await savePrivate(directory, 'state.json', state);
  await reconcileJournal(state, async (hash) => await rpc('eth_getTransactionReceipt', [hash]), checkpoint);
  const latestNonce = BigInt(await rpc('eth_getTransactionCount', [state.sender, 'latest']));
  const pendingNonce = BigInt(await rpc('eth_getTransactionCount', [state.sender, 'pending']));
  if (!state.transactions.some((tx) => !tx.receipt)) assert.equal(latestNonce, pendingNonce, 'Unknown pending nonce exists');
  const balance = BigInt(await rpc('eth_getBalance', [state.sender, 'latest']));
  const price = BigInt(await rpc('eth_gasPrice'));
  // These bounds reserve all five transactions before deployment, independent of optimistic estimates.
  const gasLimits = { verifier: 6_000_000n, hasher: 6_000_000n, pool: 12_000_000n, deposit: 6_000_000n, withdraw: 6_000_000n };
  const totalGas = Object.entries(gasLimits).filter(([name]) => !state.transactions.some((tx) => tx.name === name)).reduce((sum, [, gas]) => sum + gas, 0n);
  const priorSpent = BigInt(state.spentWei);
  const priorHeld = state.transactions.filter((tx) => !tx.receipt).reduce((sum, tx) => sum + BigInt(tx.reservationWei), 0n);
  const maximumFees = totalGas > 0n ? reserveGas(priorSpent, priorHeld, totalGas, price) : 0n;
  assert.ok(priorSpent + priorHeld + maximumFees <= GAS_BUDGET);
  const remainingValue = state.transactions.some((tx) => tx.name === 'deposit') ? 0n : DENOMINATION;
  const safety = { runId, chainId: CHAIN_ID, mode, sender: state.sender, recipient: state.recipient,
    senderBalanceWei: balance.toString(), fixedDenominationWei: DENOMINATION.toString(), gasPriceWei: price.toString(),
    conservativeFiveTxReservationWei: maximumFees.toString(), aggregateGasLimitWei: GAS_BUDGET.toString(),
    funded: balance >= remainingValue + priorHeld + maximumFees, route: 'browser protected Nym RPC only',
    noMainnet: true, noFaucetInteraction: true, noPurchases: true, noWallet: true };
  await savePrivate(directory, 'safety-check.json', safety);
  console.log(JSON.stringify(safety, null, 2));
  if (mode === 'check') {
    process.exitCode = safety.funded ? 0 : 2;
  } else {
    const attestation = JSON.parse(await readFile(join(directory, 'faucet-attestation.json'), 'utf8'));
    assert.deepEqual(attestation, { runId, chainId: 97, sender: state.sender, freeFaucetOnly: true, noPurchases: true });
    if (state.transactions.length === 0) requireFunding(balance, maximumFees);
    else assert.ok(safety.funded, 'Resume requires funding for outstanding reservations and remaining flow');
    const artifacts = await engine.artifacts();
    const contract = (abi, address) => new web3.eth.Contract(abi, address);
    let spent = BigInt(state.spentWei);
    let held = state.transactions.filter((tx) => !tx.receipt).reduce((sum, tx) => sum + BigInt(tx.reservationWei), 0n);
    assert.ok(spent + held <= GAS_BUDGET);
    const quantity = (value) => '0x' + BigInt(value).toString(16);
    async function receipt(hash) {
      for (let count = 0; count < 60; count++) {
        const result = await rpc('eth_getTransactionReceipt', [hash]);
        if (result !== null) return validateMinedReceipt(result, hash);
        await setTimeout(3000);
      }
      throw new Error(`Receipt pending for ${hash}; no rebroadcast allowed. Resume this run to reconcile.`);
    }
    async function send(name, transaction) {
      await chain();
      const existing = state.transactions.find((entry) => entry.name === name);
      if (existing) {
        assert.equal(existing.intent, JSON.stringify(transaction), 'Changed transaction intent during recovery');
        if (existing.receipt) return validateReceipt(existing.receipt, existing.hash);
        // A journaled signed transaction may already be accepted even when the send response was lost.
        const recovered = await receipt(existing.hash);
        return await settle(existing, recovered);
      }
      const currentPrice = BigInt(await rpc('eth_gasPrice'));
      assert.ok(currentPrice <= price, 'Gas price increased: rerun safety preparation before sending');
      const gas = gasLimits[name];
      const reservation = reserveGas(spent, held, gas, price);
      const remaining = Object.entries(gasLimits).filter(([step]) => !state.transactions.some((tx) => tx.name === step))
        .reduce((sum, [, limit]) => sum + limit * price, 0n);
      assert.ok(spent + held + remaining <= GAS_BUDGET, 'Full remaining flow exceeds gas budget');
      const requiredValue = state.transactions.some((tx) => tx.name === 'deposit') ? 0n : DENOMINATION;
      assert.ok(BigInt(await rpc('eth_getBalance', [state.sender, 'latest'])) >= held + remaining + requiredValue, 'Funding no longer covers complete flow');
      const nonce = await rpc('eth_getTransactionCount', [state.sender, 'pending']);
      assert.equal(nonce, await rpc('eth_getTransactionCount', [state.sender, 'latest']), 'Pending nonce blocks new transaction');
      const estimate = BigInt(await rpc('eth_estimateGas', [{ from: state.sender, ...transaction }]));
      assert.ok(estimate <= gas, 'Estimate exceeds conservative gas limit');
      const signed = await web3.eth.accounts.signTransaction({ ...transaction, nonce, chainId: 97,
        gas: quantity(gas), gasPrice: quantity(price), value: transaction.value ?? '0x0' }, secrets.accounts.sender.privateKey);
      assert.equal(web3.eth.accounts.recoverTransaction(signed.rawTransaction), state.sender);
      const hash = web3.utils.keccak256(signed.rawTransaction);
      const entry = { name, intent: JSON.stringify(transaction), nonce, hash, reservationWei: reservation.toString(), rawTransaction: signed.rawTransaction };
      state.transactions.push(entry);
      held += reservation;
      await checkpoint(); // Persist reservation and hash BEFORE the only permitted broadcast attempt.
      const returnedHash = await rpc('eth_sendRawTransaction', [signed.rawTransaction]);
      assert.equal(returnedHash, hash, 'RPC returned inconsistent transaction hash');
      return await settle(entry, await receipt(hash));
    }
    async function settle(entry, mined) {
      accountMinedReceipt(state, entry, mined);
      held -= BigInt(entry.reservationWei);
      spent = BigInt(state.spentWei);
      assert.ok(spent + held <= GAS_BUDGET);
      await checkpoint();
      return validateReceipt(mined, entry.hash);
    }
    async function deploy(name, abi, data, runtimeBytes, arguments_ = []) {
      const bytecode = contract(abi).deploy({ data, arguments: arguments_ }).encodeABI();
      const mined = await send(name, { data: bytecode });
      assert.match(mined.contractAddress, /^0x[0-9a-fA-F]{40}$/);
      assert.equal((await rpc('eth_getCode', [mined.contractAddress, 'latest'])).toLowerCase(), runtimeBytes.toLowerCase(), 'Runtime bytecode provenance mismatch');
      return contract(abi, mined.contractAddress);
    }
    const verifier = await deploy('verifier', artifacts.verifier.abi, artifacts.verifier.bytecode, artifacts.verifier.runtime);
    const hasher = await deploy('hasher', artifacts.hasher.abi, artifacts.hasher.bytecode, artifacts.hasher.runtime);
    const linked = artifacts.pool.bytecode.replace(/__Hasher_+/g, hasher.options.address.slice(2));
    assert.match(linked, /^0x[0-9a-f]+$/i);
    const poolRuntime = artifacts.pool.deployedBytecode.replace(/__Hasher_+/g, hasher.options.address.slice(2));
    const pool = await deploy('pool', artifacts.pool.abi, linked, poolRuntime, [verifier.options.address, DENOMINATION.toString(), 20, hex(0, 20)]);
    async function call(method, output, block = 'latest') {
      return web3.eth.abi.decodeParameter(output, await rpc('eth_call', [{ from: state.sender, to: pool.options.address, data: method.encodeABI() }, block]));
    }
    assert.equal(await call(pool.methods.denomination(), 'uint256'), DENOMINATION.toString());
    assert.equal(await call(pool.methods.levels(), 'uint32'), '20');
    assert.equal((await call(pool.methods.verifier(), 'address')).toLowerCase(), verifier.options.address.toLowerCase());
    assert.equal(BigInt(await call(pool.methods.operator(), 'address')), 0n);
    const { commitment, nullifierHash } = engine.commitment(secrets.note);
    const tree = engine.tree(commitment);
    if (!state.transactions.some((tx) => tx.name === 'deposit')) {
      assert.equal(await call(pool.methods.nextIndex(), 'uint32'), '0');
      assert.equal(BigInt(await rpc('eth_getBalance', [pool.options.address, 'latest'])), 0n);
      assert.equal(await call(pool.methods.commitments(commitment), 'bool'), false);
    }
    const deposit = await send('deposit', { to: pool.options.address, data: pool.methods.deposit(commitment).encodeABI(), value: quantity(DENOMINATION) });
    const event = deposit.logs.find((log) => log.address.toLowerCase() === pool.options.address.toLowerCase() &&
      log.topics[0] === web3.utils.sha3('Deposit(bytes32,uint32,uint256)'));
    assert.ok(event, 'Missing Deposit event');
    assert.equal(event.topics[1], commitment);
    const decoded = web3.eth.abi.decodeParameters(['uint32', 'uint256'], event.data);
    assert.equal(decoded[0], '0');
    const completedWithdrawal = state.transactions.find((tx) => tx.name === 'withdraw');
    assert.equal((await rpc('eth_getBlockByNumber', [deposit.blockNumber, false])).hash, deposit.blockHash, 'Deposit block was reorganized');
    const pinnedBlock = await rpc('eth_getBlockByNumber', [completedWithdrawal ? deposit.blockNumber : 'latest', false]);
    const depositBlock = pinnedBlock.number;
    const deployment = state.transactions.find((tx) => tx.name === 'pool').receipt;
    const leaves = await scanLogs(BigInt(deployment.blockNumber), BigInt(depositBlock), async (from, to) => {
      const logs = await rpc('eth_getLogs', [{ address: pool.options.address, fromBlock: quantity(from),
        toBlock: quantity(to), topics: [web3.utils.sha3('Deposit(bytes32,uint32,uint256)')] }]);
      assert.ok(Array.isArray(logs), 'Malformed deposit log response');
      return logs;
    });
    assert.equal(leaves.length, 1, 'Fresh pool requires exactly one complete scanned leaf');
    assert.equal(leaves[0].removed, false);
    assert.equal(leaves[0].blockHash, deposit.blockHash);
    assert.equal(leaves[0].transactionHash, deposit.transactionHash);
    assert.equal(leaves[0].topics[1], commitment);
    assert.equal(web3.eth.abi.decodeParameters(['uint32', 'uint256'], leaves[0].data)[0], '0');
    assert.equal(await call(pool.methods.nextIndex(), 'uint32', depositBlock), '1');
    assert.equal(await call(pool.methods.getLastRoot(), 'bytes32', depositBlock), tree.root);
    assert.equal(await call(pool.methods.isKnownRoot(tree.root), 'bool', depositBlock), true);
    assert.equal(await call(pool.methods.commitments(commitment), 'bool', depositBlock), true);
    assert.equal(await call(pool.methods.isSpent(nullifierHash), 'bool', depositBlock), false);
    assert.equal(BigInt(await rpc('eth_getBalance', [pool.options.address, depositBlock])), DENOMINATION);
    assert.equal((await rpc('eth_getCode', [pool.options.address, depositBlock])).toLowerCase(), poolRuntime.toLowerCase());
    assert.equal((await rpc('eth_getBlockByNumber', [depositBlock, false])).hash, pinnedBlock.hash, 'Pinned tree block changed during scan');
    const proof = state.proof ?? await engine.prove(secrets.note, tree, nullifierHash, state.recipient, directory);
    state.proof = proof;
    await checkpoint();
    const valid = await rpc('eth_call', [{ to: verifier.options.address, data: verifier.methods.verifyProof(proof.proof, proof.publicInputs).encodeABI() }, 'latest']);
    assert.equal(web3.eth.abi.decodeParameter('bool', valid), true);
    const withdraw = (recipient) => pool.methods.withdraw(proof.proof, tree.root, nullifierHash, recipient, hex(0, 20), '0', '0');
    async function requireRevert(method, reason) {
      await assert.rejects(rpc('eth_call', [{ from: state.sender, to: pool.options.address, data: method.encodeABI(), gas: quantity(gasLimits.withdraw) }, 'latest']),
        (error) => error.name === 'RpcCallError' && error.code !== null && error.message.includes(reason));
    }
    if (!completedWithdrawal) {
      await requireRevert(withdraw(state.otherRecipient), 'Invalid withdraw proof');
      assert.equal(await call(pool.methods.isSpent(nullifierHash), 'bool'), false);
      state.recipientBeforeWei ??= await rpc('eth_getBalance', [state.recipient, 'latest']);
      await checkpoint();
    }
    const withdrawal = await send('withdraw', { to: pool.options.address, data: withdraw(state.recipient).encodeABI() });
    const after = BigInt(await rpc('eth_getBalance', [state.recipient, withdrawal.blockNumber]));
    assert.equal(after - BigInt(state.recipientBeforeWei), DENOMINATION);
    assert.equal(await call(pool.methods.isSpent(nullifierHash), 'bool'), true);
    assert.equal(BigInt(await rpc('eth_getBalance', [pool.options.address, 'latest'])), 0n);
    const withdrawalEvent = withdrawal.logs.find((log) => log.address.toLowerCase() === pool.options.address.toLowerCase() &&
      log.topics[0] === web3.utils.sha3('Withdrawal(address,bytes32,address,uint256)'));
    assert.ok(withdrawalEvent, 'Missing Withdrawal event');
    const decodedWithdrawal = web3.eth.abi.decodeParameters(['address', 'bytes32', 'uint256'], withdrawalEvent.data);
    assert.equal(decodedWithdrawal[0].toLowerCase(), state.recipient.toLowerCase());
    assert.equal(decodedWithdrawal[1], nullifierHash);
    assert.equal(decodedWithdrawal[2], '0');
    assert.equal(BigInt(withdrawalEvent.topics[1]), 0n);
    assert.equal((await rpc('eth_getBlockByNumber', [withdrawal.blockNumber, false])).hash, withdrawal.blockHash, 'Withdrawal block was reorganized');
    await requireRevert(withdraw(state.recipient), 'The note has been already spent');
    const result = { runId, status: 'genuine-testnet-flow-verified', chainId: 97, denominationWei: DENOMINATION.toString(),
      gasExpenseWei: spent.toString(), verifier: verifier.options.address, hasher: hasher.options.address, pool: pool.options.address,
      depositTx: deposit.transactionHash, withdrawalTx: withdrawal.transactionHash,
      exactRecipientDelta: true, spentNullifier: true, treeOnchainChecks: true, completeSingleLeafScan: true,
      pinnedDepositBlockHash: pinnedBlock.hash, runtimeBytesMatch: true, operatorZero: true,
      changedRecipientReadOnlyRejected: true, replayReadOnlyRejected: true,
      broadcasts: 'offline-signed through real protected browser Nym RPC; no wallet or direct RPC' };
    await savePrivate(directory, 'result.json', result);
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  if (releaseLock) await savePrivate(directory, 'failure.json', { utc: new Date().toISOString(), message: error instanceof Error ? error.message : 'Harness failed',
    stage,
    recovery: 'Do not create a replacement run or rebroadcast. Resume same run to reconcile journaled hashes; missing receipt stays blocked.' });
  const reason = error instanceof Error && /budget|Aggregate gas/.test(error.message) ? 'gas-budget-exceeded' :
    error instanceof Error && /funding|Funding/.test(error.message) ? 'free-faucet-funding-required' : 'private-diagnostics-required';
  console.error(JSON.stringify({ runId, status: 'blocked', reason, transactionsJournaled: state?.transactions.length ?? 0,
    stage,
    recovery: 'Private failure and signed hash journal preserved; no automatic send retry' }));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (server) await server.close();
  if (releaseLock) await releaseLock();
}
