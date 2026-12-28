import { curves, groth16 } from '../../vendor/tacit/snarkjs-browser.js';
import wasmUrl from '../../vendor/tacit/dapp/evm-pool/transact.wasm?url';
import zkeyUrl from '../../vendor/tacit/dapp/evm-pool/transact_final.zkey?url';
import vkUrl from '../../vendor/tacit/dapp/evm-pool/transact_vk.json?url';
import { encodeProductionProof, loadProductionArtifact, loadProductionVerificationKey } from './production-artifacts.ts';

let phase: 'idle' | 'loading' | 'ready' | 'proving' | 'complete' | 'failed' = 'idle';
let wasm: Uint8Array<ArrayBuffer>;
let zkey: Uint8Array<ArrayBuffer>;
let vk: unknown;

async function handle(message: unknown): Promise<void> {
  try {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) throw new Error('WORKER_PROTOCOL');
    const type: unknown = Reflect.get(message, 'type');
    if (type === 'init' && phase === 'idle' && Object.keys(message).length === 1) {
      phase = 'loading';
      const totalArtifactBytes = 4_916_992 + 28_558_285;
      wasm = await loadProductionArtifact(wasmUrl, 'dapp/evm-pool/transact.wasm', location.origin, fetch, (loaded): void => {
        postMessage({ type: 'progress', stage: 'loading', loaded, total: totalArtifactBytes });
      });
      zkey = await loadProductionArtifact(zkeyUrl, 'dapp/evm-pool/transact_final.zkey', location.origin, fetch, (loaded): void => {
        postMessage({ type: 'progress', stage: 'loading', loaded: 4_916_992 + loaded, total: totalArtifactBytes });
      });
      vk = await loadProductionVerificationKey(vkUrl, location.origin);
      phase = 'ready';
      postMessage({ type: 'ready' });
    } else if (type === 'prove' && phase === 'ready' && Object.keys(message).sort().join(',') === 'input,type') {
      phase = 'proving';
      postMessage({ type: 'progress', stage: 'proving' });
      const result = await groth16.fullProve(Reflect.get(message, 'input'), wasm, zkey, undefined, undefined, { singleThread: true });
      // snarkjs verify has no singleThread option; seed its documented curve cache
      // with an explicit single-thread curve so worker-src 'none' remains enforced.
      Reflect.set(globalThis, 'curve_bn128', await curves.getCurveFromName('bn128', { singleThread: true }));
      postMessage({ type: 'progress', stage: 'proving' });
      if (!(await groth16.verify(vk, result.publicSignals, result.proof))) throw new Error('FRESH_VERIFY');
      Reflect.set(globalThis, 'curve_bn128', null);
      const wire = encodeProductionProof(result.proof);
      phase = 'complete';
      postMessage({ type: 'result', wire, publicSignals: result.publicSignals });
    } else throw new Error('WORKER_PROTOCOL');
  } catch {
    Reflect.set(globalThis, 'curve_bn128', null);
    phase = 'failed';
    postMessage({ type: 'failure' });
  }
}
globalThis.onmessage = (event: MessageEvent<unknown>): void => { void handle(event.data); };
