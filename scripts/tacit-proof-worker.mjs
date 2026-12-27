import { makeGroth16System } from './upstream/dapp/evm-pool-zk-prover.js';
import * as snarkjs from './snarkjs.js';
import { verifyArtifactBytes, verifyVerificationKey, TACIT_ARTIFACTS } from '../src/tacit/artifacts.ts';

let phase = 'idle';
let system;
async function load(path) {
  const pin = TACIT_ARTIFACTS.find((artifact) => artifact.path === path);
  if (!pin) throw new Error('ARTIFACT_PIN_REQUIRED');
  const response = await fetch('/upstream/' + path, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('ARTIFACT_HTTP');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (pin.bytes !== undefined && bytes.length !== pin.bytes) throw new Error('ARTIFACT_SIZE');
  await verifyArtifactBytes(bytes, pin.sha256);
  return bytes;
}
async function handle(message) {
  try {
    if (message?.type === 'init' && phase === 'idle') {
      phase = 'loading';
      const wasm = await load('dapp/evm-pool/transact.wasm');
      const zkey = await load('dapp/evm-pool/transact_final.zkey');
      const vk = JSON.parse(new TextDecoder().decode(await load('dapp/evm-pool/transact_vk.json')));
      const pinnedVkHash = '43d11e6e1607e1ea7f3980c9bca91beed95e2e80d173d0873189e99d402e5757';
      await verifyVerificationKey(vk, pinnedVkHash);
      system = makeGroth16System({ vk, wasm, zkey, snarkjs, singleThread: true, pinnedVkHash });
      phase = 'ready';
      postMessage({ type: 'ready' });
    } else if (message?.type === 'prove' && phase === 'ready') {
      phase = 'proving';
      const result = await system.prove(message.input, { onProgress: (stage) => postMessage({ type: 'progress', stage }) });
      phase = 'complete';
      postMessage({ type: 'result', wire: result.wire, publicSignals: result.publicSignals });
    } else throw new Error('WORKER_PROTOCOL');
  } catch {
    phase = 'failed';
    postMessage({ type: 'failure' });
  }
}
globalThis.onmessage = (event) => { void handle(event.data); };
