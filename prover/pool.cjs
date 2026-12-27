const assert = require('node:assert/strict');
const { readFile, writeFile } = require('node:fs/promises');
const { randomBytes } = require('node:crypto');
const { createRequire } = require('node:module');
const { join } = require('node:path');

module.exports = function runtime(directory) {
  const load = createRequire(join(directory, 'package.json'));
  const Web3 = load('web3');
  const web3 = new Web3(); // No provider: encoding and signing are strictly offline.
  const snarkjs = load('snarkjs');
  const circomlib = load('circomlib');
  const Tree = load('fixed-merkle-tree');
  const hex = (value, width = 32) => '0x' + snarkjs.bigInt(value).toString(16).padStart(width * 2, '0');
  const pedersen = (bytes) => circomlib.babyJub.unpackPoint(circomlib.pedersenHash.hash(bytes))[0];
  return {
    web3, hex,
    accounts: () => Object.fromEntries(['sender', 'recipient', 'otherRecipient'].map((name) => {
      const account = web3.eth.accounts.create(randomBytes(32));
      return [name, { address: account.address, privateKey: account.privateKey }];
    })),
    note: () => ({ nullifier: randomBytes(31).toString('hex'), secret: randomBytes(31).toString('hex') }),
    async artifacts() {
      const solc = load('solc');
      assert.equal(solc.version(), '0.7.6+commit.7338295f.Emscripten.clang');
      const source = await readFile(join(directory, 'Verifier.sol'), 'utf8');
      const compiled = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { 'Verifier.sol': { content: source } },
        settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } } } })));
      assert.deepEqual((compiled.errors || []).filter((error) => error.severity === 'error'), []);
      const verifier = compiled.contracts['Verifier.sol'].Verifier;
      const hasher = load('circomlib/src/mimcsponge_gencontract');
      const hasherBytecode = hasher.createCode('mimcsponge', 220);
      const bytes = Buffer.from(hasherBytecode.slice(2), 'hex');
      let offset = 0;
      // The pinned assembler uses a straight-line code-copy loader ending at its first RETURN.
      while (offset < 100 && bytes[offset] !== 0xf3) {
        const opcode = bytes[offset++];
        if (opcode >= 0x60 && opcode <= 0x7f) offset += opcode - 0x5f;
      }
      assert.equal(bytes[offset], 0xf3);
      const hasherRuntime = '0x' + bytes.subarray(offset + 1).toString('hex');
      const pool = JSON.parse(await readFile(join(directory, 'ETHTornado.json'), 'utf8'));
      return { verifier: { abi: verifier.abi, bytecode: '0x' + verifier.evm.bytecode.object, runtime: '0x' + verifier.evm.deployedBytecode.object },
        hasher: { abi: hasher.abi, bytecode: hasherBytecode, runtime: hasherRuntime }, pool };
    },
    commitment(note) {
      const nullifier = snarkjs.bigInt.leBuff2int(Buffer.from(note.nullifier, 'hex'));
      const secret = snarkjs.bigInt.leBuff2int(Buffer.from(note.secret, 'hex'));
      return { commitment: hex(pedersen(Buffer.concat([nullifier.leInt2Buff(31), secret.leInt2Buff(31)]))),
        nullifierHash: hex(pedersen(nullifier.leInt2Buff(31))) };
    },
    tree(commitment) {
      const tree = new Tree(20, [BigInt(commitment).toString()], {
        hashFunction: (left, right) => circomlib.mimcsponge.multiHash([snarkjs.bigInt(left), snarkjs.bigInt(right)]).toString(),
      });
      return { root: hex(tree.root()), path: tree.path(0) };
    },
    async prove(note, tree, nullifierHash, recipient, runDirectory) {
      const input = { root: snarkjs.bigInt(tree.root), nullifierHash: snarkjs.bigInt(nullifierHash),
        recipient: snarkjs.bigInt(recipient), relayer: snarkjs.bigInt(0), fee: snarkjs.bigInt(0), refund: snarkjs.bigInt(0),
        nullifier: snarkjs.bigInt.leBuff2int(Buffer.from(note.nullifier, 'hex')),
        secret: snarkjs.bigInt.leBuff2int(Buffer.from(note.secret, 'hex')), ...tree.path };
      await writeFile(join(runDirectory, 'witness-input.json'), JSON.stringify(input, (_, value) => typeof value === 'bigint' ? value.toString() : value), { mode: 0o600 });
      Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: 2 }, configurable: true });
      const groth16 = await load('websnark/src/groth16')({ wasmInitialMemory: 1000 });
      try {
        const circuit = JSON.parse(await readFile(join(directory, 'tornado.json'), 'utf8'));
        const key = await readFile(join(directory, 'tornadoProvingKey.bin'));
        const utils = load('websnark/src/utils');
        const data = await utils.genWitnessAndProve(groth16, input, circuit, key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength));
        const expected = [BigInt(tree.root).toString(), BigInt(nullifierHash).toString(), BigInt(recipient).toString(), '0', '0', '0'];
        assert.deepEqual(data.publicSignals, expected);
        const result = { proof: utils.toSolidityInput(data).proof, publicInputs: expected };
        await writeFile(join(runDirectory, 'proof.json'), JSON.stringify(result), { mode: 0o600 });
        return result;
      } finally {
        for (const worker of groth16.workers) await worker.terminate();
      }
    },
  };
};
