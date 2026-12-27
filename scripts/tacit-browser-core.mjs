import { makeEvmPoolZk, poolAsset, extDataHash } from './upstream/dapp/evm-pool-zk.js';
import { evmPoolKeys, sealNote, openNote, recipientOf } from './upstream/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from './upstream/dapp/vendor/tacit-poseidon.min.js';
import { decodeProof } from './upstream/dapp/evm-pool-zk-prover.js';
import { ProductionTacitCore } from '../src/tacit/production-core.ts';
import { keccak_256, secp } from './upstream/dapp/vendor/tacit-deps.min.js';
import { encryptIdentityEnvelope, decryptIdentityEnvelope } from '../src/tacit/identity-envelope.ts';
import { ControlledSigner } from '../src/tacit/signer.ts';
import { PublicReleaseLedger } from '../src/tacit/release-ledger.ts';
import { SessionStorageAuthority } from '../src/tacit/journal.ts';

const P = { 2: poseidon2, 3: poseidon3, 4: poseidon4, 5: poseidon5, 7: poseidon7 };
const zk = makeEvmPoolZk({ poseidon: (xs) => P[xs.length](xs) });
const ZERO = '0x0000000000000000000000000000000000000000';
let identity = crypto.getRandomValues(new Uint8Array(32));
let keys = evmPoolKeys(zk, identity);
let config;
const prover = new ProductionTacitCore(() => new Worker('/proof-worker.mjs', { type: 'module' }));
let proofStage = 'idle';
let id = 0;
let gasAddress;
let ledger;
let recoveryOnly = false;
let signs = 0;
const authority = new SessionStorageAuthority();
const lease = authority.acquire();
const caps = Object.freeze({ maxGas: 10000000n, maxGasPrice: 100000000000n, maxValue: 1100n,
  maxFee: 1000000000000000000n, totalFee: 4000000000000000000n, totalValue: 1100n, maxTransactions: 4 });
let operation = 'default';
let sendAttempts = 0;
let dropNextResponse = false;
const hex = (bytes) => '0x' + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const TRANSACT_TOPIC = hex(keccak_256(new TextEncoder().encode('Transact(bytes32,bytes32,bytes32,bytes32,uint256,bytes32,address,int256,address,uint256,bytes,bytes)')));
async function rpc(method, params = []) {
  const requestId = ++id;
  const response = await fetch('/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }), redirect: 'error', signal: AbortSignal.timeout(30000) });
  const value = await response.json();
  if (!response.ok || value.id !== requestId || value.jsonrpc !== '2.0') throw new Error('LOCAL_RPC_INVALID');
  if (value.error) throw new Error('LOCAL_RPC_REVERT');
  return value.result;
}
async function init(value) {
  config = value;
  if (await rpc('eth_chainId') !== '0x539') throw new Error('LOCAL_CHAIN_REQUIRED');
  const scope = { chainId: '1337', pool: config.pool.toLowerCase(), release: 'local-private-controlled' };
  const storageKey = `tacit-release-v1:${scope.chainId}:${scope.pool}:${scope.release}`;
  const retained = localStorage.getItem(storageKey);
  // A new process may inspect a public journal, but cannot turn it into a fresh signing authority.
  recoveryOnly = retained !== null;
  if (retained !== null) lease.guard.writeAnchor(storageKey, retained);
  ledger = new PublicReleaseLedger(localStorage, scope, caps, lease.guard);
  return { address: keys.address, local: true, authenticated: true };
}
async function history() {
  const state = await prover.history({ ...config, transactTopic: TRANSACT_TOPIC }, rpc);
  const notes = [];
  for (const output of state.outputs) {
    const opened = openNote(zk, keys, { memo: output.memo, leaf: output.leaf, asset: config.asset });
    if (opened) notes.push({ ...opened, index: output.index, leaf: output.leaf });
  }
  return { leaves: state.leaves, tipHash: state.tipHash, notes: notes.filter((note) => !state.spent.has(zk.nullifier(note.nk, note.leaf, note.index).toString())) };
}
async function balance() {
  const state = await history();
  return { balance: state.notes.reduce((sum, note) => sum + note.v, 0n).toString(), notes: state.notes.length, leaves: state.leaves.length };
}
async function prove({ kind, amount, to = null, recipient = ZERO }) {
  if (!config) throw new Error('ARTIFACTS_REQUIRED');
  const state = await history();
  const value = BigInt(amount);
  let inputs = [null, null];
  let outputs = [null, null];
  let extAmount = kind === 'deposit' ? value : kind === 'withdraw' ? -value : 0n;
  if (kind !== 'deposit') {
    const note = state.notes.find((note) => note.v >= value);
    if (!note) throw new Error('INSUFFICIENT_PRIVATE_BALANCE');
    inputs = [note, null];
    if (note.v > value) outputs[1] = sealNote(zk, { to: keys, value: note.v - value, asset: config.asset });
  }
  if (kind !== 'withdraw') outputs[0] = sealNote(zk, { to: to ? recipientOf(keys, to) : keys, value, asset: config.asset });
  const memo0 = outputs[0]?.memo ?? new Uint8Array();
  const memo1 = outputs[1]?.memo ?? new Uint8Array();
  const asset = poolAsset({ chainId: 1337n, pool: config.pool, token: ZERO });
  if (asset.toString() !== config.asset) throw new Error('ASSET_MISMATCH');
  const witness = zk.buildWitness({ asset, leaves: state.leaves, inputs, outputs, extAmount, fee: 0n,
    extDataHash: extDataHash({ chainId: 1337n, pool: config.pool, recipient, extAmount, relayer: ZERO, fee: 0n, memo0, memo1 }) });
  const start = performance.now();
  proofStage = 'authenticating';
  let result;
  try {
    result = await prover.prove({ asset, leaves: state.leaves, inputs, outputs, extAmount, fee: 0n,
      extDataHash: extDataHash({ chainId: 1337n, pool: config.pool, recipient, extAmount, relayer: ZERO, fee: 0n, memo0, memo1 }) }, async () => {
      const current = await history();
      return current.tipHash === state.tipHash;
    }, (stage) => { proofStage = stage; });
    proofStage = 'complete';
  } catch (error) { proofStage = 'failed'; throw error; }
  if (JSON.stringify(result.publicSignals) !== JSON.stringify(witness.publicSignals)) throw new Error('SIGNALS_MISMATCH');
  const proof = decodeProof(result.wire);
  return { pA: proof.pi_a.slice(0, 2), pB: proof.pi_b.slice(0, 2).map((pair) => [pair[1], pair[0]]), pC: proof.pi_c.slice(0, 2),
    publicInputs: result.publicSignals, recipient, extAmount: extAmount.toString(), relayer: ZERO, fee: '0', memo0: hex(memo0), memo1: hex(memo1),
    durationMs: performance.now() - start, browserLocal: true, workerLocal: true, freshVerified: true };
}
async function encryptBackup(passphrase) {
  return await encryptIdentityEnvelope(identity, passphrase);
}
async function restore(envelope, passphrase) {
  const restored = await decryptIdentityEnvelope(envelope, passphrase);
  identity.fill(0); identity = restored; keys = evmPoolKeys(zk, identity);
  return { address: keys.address };
}
function bytes(value) {
  const raw = value.slice(2);
  return Uint8Array.from(raw.match(/.{2}/g) ?? [], (pair) => parseInt(pair, 16));
}
function integer(value) {
  if (BigInt(value) === 0n) return new Uint8Array();
  const raw = BigInt(value).toString(16);
  return bytes('0x' + (raw.length % 2 ? '0' : '') + raw);
}
function concat(parts) {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}
function rlp(value) {
  const list = Array.isArray(value);
  const content = list ? concat(value.map(rlp)) : value;
  if (!list && content.length === 1 && content[0] < 128) return content;
  const base = list ? 192 : 128;
  return content.length <= 55 ? concat([Uint8Array.of(base + content.length), content]) :
    concat([Uint8Array.of(base + 55 + integer(content.length).length), integer(content.length), content]);
}
function broadcastDependencies() {
  return { hashSigned: (raw) => hex(keccak_256(bytes(raw))),
    sendRaw: async (raw) => {
      sendAttempts++;
      const response = await fetch('/relay/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw }), signal: AbortSignal.timeout(30000) });
      const value = await response.json();
      if (!response.ok || typeof value.hash !== 'string') throw new Error('LOCAL_BROADCAST_FAILED');
      if (dropNextResponse) { dropNextResponse = false; throw new Error('LOCAL_RESPONSE_LOST'); }
      return value.hash;
    },
    readReceipt: async (hash) => await rpc('eth_getTransactionReceipt', [hash]),
    readBlockHash: async (number) => (await rpc('eth_getBlockByNumber', [number, false]))?.hash };
}
function selectOperation(value) {
  operation = value;
  return journalSnapshot();
}
async function gasPublic() {
  if (!gasAddress) {
    const response = await fetch('/relay/address', { signal: AbortSignal.timeout(30000) });
    const value = await response.json();
    if (!response.ok || typeof value.address !== 'string') throw new Error('LOCAL_RELAY_UNAVAILABLE');
    gasAddress = value.address;
  }
  return gasAddress;
}
async function sign(transaction) {
  if (recoveryOnly) throw new Error('LOCAL_RECOVERY_RECONCILE_ONLY');
  signs++;
  const response = await fetch('/relay/sign', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chainId: transaction.chainId, to: transaction.to, nonce: transaction.nonce, value: transaction.value,
      gasLimit: transaction.gasLimit, gasPrice: transaction.pricing.gasPrice, data: transaction.data }), signal: AbortSignal.timeout(30000) });
  const value = await response.json();
  if (!response.ok || typeof value.raw !== 'string') throw new Error('LOCAL_RELAY_SIGN');
  return value.raw;
}
async function inspectSigned(raw) {
  const input = bytes(raw);
  function item(offset) {
    const prefix = input[offset];
    if (prefix === undefined) throw new Error('LOCAL_RLP_INVALID');
    if (prefix < 128) return [input.slice(offset, offset + 1), offset + 1];
    const list = prefix >= 192;
    let length = prefix - (list ? 192 : 128);
    let start = offset + 1;
    if (length > 55) {
      const count = length - 55;
      length = Number(BigInt(hex(input.slice(start, start + count)))); start += count;
    }
    const end = start + length;
    if (!Number.isSafeInteger(end) || end > input.length) throw new Error('LOCAL_RLP_INVALID');
    if (!list) return [input.slice(start, end), end];
    const values = [];
    while (start < end) { const [value, next] = item(start); values.push(value); start = next; }
    if (start !== end) throw new Error('LOCAL_RLP_INVALID');
    return [values, end];
  }
  const [fields, end] = item(0);
  if (end !== input.length || !Array.isArray(fields) || fields.length !== 9 || fields.some((field) => !(field instanceof Uint8Array)) || hex(rlp(fields)) !== raw) throw new Error('LOCAL_RLP_INVALID');
  const num = (field) => field.length ? BigInt(hex(field)) : 0n;
  const v = num(fields[6]);
  if (v < 35n) throw new Error('LOCAL_RLP_CHAIN');
  const chain = (v - 35n) / 2n;
  const digest = keccak_256(rlp([...fields.slice(0, 6), integer(chain), new Uint8Array(), new Uint8Array()]));
  const publicKey = new secp.Signature(num(fields[7]), num(fields[8]), Number((v - 35n) % 2n)).recoverPublicKey(digest).toRawBytes(false);
  return { hash: hex(keccak_256(input)), transaction: { chainId: chain.toString(), sender: hex(keccak_256(publicKey.slice(1)).slice(12)),
    to: fields[3].length ? hex(fields[3]) : null, nonce: num(fields[0]).toString(), value: num(fields[4]).toString(),
    gasLimit: num(fields[2]).toString(), pricing: { type: 'legacy', gasPrice: num(fields[1]).toString() }, data: hex(fields[5]) } };
}
function controlledSigner() {
  return new ControlledSigner({ readBalance: async (sender) => BigInt(await rpc('eth_getBalance', [sender, 'latest'])), sign, inspectSigned },
    { ...caps, chainId: '1337', sender: gasAddress ?? ZERO, allowedRecipients: [config.pool.toLowerCase()], allowDeployment: false }, ledger);
}
async function signedSend({ to, data, value = '0x0', ...changes }) {
  if (journalSnapshot().status !== 'idle') throw new Error('BROADCAST_BLOCKED');
  if (recoveryOnly) throw new Error('LOCAL_RECOVERY_RECONCILE_ONLY');
  if (!gasAddress || !config || await rpc('eth_chainId') !== '0x539') throw new Error('SIGNER_SCOPE');
  const transaction = { chainId: '1337', sender: gasAddress, to: to.toLowerCase(), data,
    nonce: BigInt(await rpc('eth_getTransactionCount', [gasAddress, 'pending'])).toString(), value: BigInt(value).toString(),
    gasLimit: '10000000', pricing: { type: 'legacy', gasPrice: BigInt(await rpc('eth_gasPrice')).toString() }, ...changes };
  return await controlledSigner().send(operation, 'positive', transaction, broadcastDependencies());
}
async function reconcileSend() {
  return await controlledSigner().reconcile(operation, broadcastDependencies());
}
function restartJournal() { return journalSnapshot(); }
function journalSnapshot() { return ledger.snapshot().find((entry) => entry.operation === operation)?.state ?? { status: 'idle' }; }
function ledgerSnapshot() { return { entries: ledger.snapshot(), totals: Object.fromEntries(Object.entries(ledger.totals()).map(([key, value]) => [key, value.toString()])),
  signs, sends: sendAttempts, recoveryOnly, authority: 'trusted-single-session-only; retained-journal-reconciliation-only' }; }
Object.defineProperty(globalThis, 'tacitLocal', { value: { init, balance, prove, encryptBackup, restore,
  gasPublic, signedSend, reconcileSend, restartJournal, journalSnapshot, ledgerSnapshot, selectOperation,
  sendAttempts: () => sendAttempts, dropNextResponse: () => { dropNextResponse = true; },
  cancelProof: () => prover.cancel(), proofStatus: () => proofStage }, writable: false });
document.body.textContent = 'Tacit synthetic local-EVM test only. No BSC97 or Nym claim.';
