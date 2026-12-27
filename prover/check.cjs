const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const { homedir } = require('node:os');
const { mkdir } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const runtime = require('./pool.cjs');

async function check() {
  const root = join(homedir(), '.local', 'share', 'kilo', 'bnb-nym-private');
  const directory = join(root, 'prover-20261218');
  const load = createRequire(join(directory, 'package.json'));
  const ganache = load('ganache');
  const engine = runtime(directory);
  const accounts = engine.accounts();
  const signed = await engine.web3.eth.accounts.signTransaction({ chainId: 97, nonce: '0x0', gas: '0x5208',
    gasPrice: '0x1', to: accounts.recipient.address, value: '0x0' }, accounts.sender.privateKey);
  assert.equal(engine.web3.eth.accounts.recoverTransaction(signed.rawTransaction), accounts.sender.address);
  assert.equal(engine.web3.currentProvider, null);
  const note = engine.note();
  assert.notDeepEqual(note, engine.note());
  assert.equal(new Set(Object.values(accounts).map((account) => account.address)).size, 3);
  const provider = ganache.provider({ chain: { chainId: 1337, hardfork: 'istanbul' },
    wallet: { accounts: [{ secretKey: accounts.sender.privateKey, balance: '0x3635c9adc5dea00000' }] }, logging: { quiet: true } });
  const web3 = engine.web3;
  web3.setProvider(provider); // Local-only regression check; production runtime has no provider.
  const privateDirectory = join(root, `local-check-${randomUUID()}`);
  await mkdir(privateDirectory, { mode: 0o700 });
  try {
    const artifacts = await engine.artifacts();
    const deploy = async (artifact, arguments_ = []) => await new web3.eth.Contract(artifact.abi).deploy({ data: artifact.bytecode,
      arguments: arguments_ }).send({ from: accounts.sender.address, gas: 12000000 });
    const verifier = await deploy(artifacts.verifier);
    const hasher = await deploy(artifacts.hasher);
    assert.equal((await web3.eth.getCode(verifier.options.address)).toLowerCase(), artifacts.verifier.runtime.toLowerCase());
    assert.equal((await web3.eth.getCode(hasher.options.address)).toLowerCase(), artifacts.hasher.runtime.toLowerCase());
    const pool = await deploy({ abi: artifacts.pool.abi, bytecode: artifacts.pool.bytecode.replace(/__Hasher_+/g, hasher.options.address.slice(2)) },
      [verifier.options.address, '10000000000000000', 20, engine.hex(0, 20)]);
    assert.equal((await web3.eth.getCode(pool.options.address)).toLowerCase(), artifacts.pool.deployedBytecode.replace(/__Hasher_+/g, hasher.options.address.slice(2)).toLowerCase());
    const { commitment, nullifierHash } = engine.commitment(note);
    const tree = engine.tree(commitment);
    const deposit = await pool.methods.deposit(commitment).send({ from: accounts.sender.address, value: '10000000000000000', gas: 6000000 });
    assert.equal(deposit.events.Deposit.returnValues.commitment, commitment);
    assert.equal(await pool.methods.getLastRoot().call(), tree.root);
    assert.equal(await pool.methods.nextIndex().call(), '1');
    const logs = await web3.eth.getPastLogs({ address: pool.options.address, fromBlock: 0, toBlock: deposit.blockNumber,
      topics: [web3.utils.sha3('Deposit(bytes32,uint32,uint256)')] });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].removed, false);
    assert.equal(logs[0].blockHash, (await web3.eth.getBlock(deposit.blockNumber)).hash);
    assert.equal(web3.eth.abi.decodeParameters(['uint32', 'uint256'], logs[0].data)[0], '0');
    const proof = await engine.prove(note, tree, nullifierHash, accounts.recipient.address, privateDirectory);
    assert.equal(await verifier.methods.verifyProof(proof.proof, proof.publicInputs).call(), true);
    const withdraw = (recipient) => pool.methods.withdraw(proof.proof, tree.root, nullifierHash, recipient, engine.hex(0, 20), '0', '0');
    await assert.rejects(withdraw(accounts.otherRecipient.address).call({ from: accounts.sender.address }), /Invalid withdraw proof/);
    const before = BigInt(await web3.eth.getBalance(accounts.recipient.address));
    const receipt = await withdraw(accounts.recipient.address).send({ from: accounts.sender.address, gas: 6000000 });
    assert.equal(BigInt(await web3.eth.getBalance(accounts.recipient.address)) - before, 10000000000000000n);
    assert.equal(await pool.methods.isSpent(nullifierHash).call(), true);
    assert.equal(await web3.eth.getBalance(pool.options.address), '0');
    assert.equal(receipt.events.Withdrawal.returnValues.to.toLowerCase(), accounts.recipient.address.toLowerCase());
    assert.equal(receipt.events.Withdrawal.returnValues.nullifierHash, nullifierHash);
    const rawWithdrawal = receipt.events.Withdrawal.raw;
    const decodedWithdrawal = web3.eth.abi.decodeParameters(['address', 'bytes32', 'uint256'], rawWithdrawal.data);
    assert.equal(decodedWithdrawal[0].toLowerCase(), accounts.recipient.address.toLowerCase());
    assert.equal(decodedWithdrawal[1], nullifierHash);
    assert.equal(decodedWithdrawal[2], '0');
    assert.equal(BigInt(rawWithdrawal.topics[1]), 0n);
    await assert.rejects(withdraw(accounts.recipient.address).call({ from: accounts.sender.address }), /The note has been already spent/);
    console.log('fresh-note-runtime: verifier/hasher/pool/deposit/local-proof/withdraw/recipient/replay passed; LOCAL chain1337 only');
  } finally { await provider.disconnect(); }
}

void check().catch(() => { console.error('fresh-note-runtime check failed; no testnet transaction performed'); process.exitCode = 1; });
