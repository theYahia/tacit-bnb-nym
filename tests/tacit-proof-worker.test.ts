import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserProofWorker } from '../src/tacit/proof-worker.ts';
import type { ProofWorkerPort } from '../src/tacit/proof-worker.ts';

const signals = Array.from({ length: 11 }, () => '0');
class FakeWorker implements ProofWorkerPort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: unknown[] = [];
  terminated = false;
  postMessage(message: unknown): void { this.sent.push(message); }
  terminate(): void { this.terminated = true; }
  emit(message: unknown): void { this.onmessage?.(new MessageEvent('message', { data: message })); }
}
test('worker authenticates before witness and verifies state before returning public output', async () => {
  const worker = new FakeWorker();
  const client = new BrowserProofWorker(() => worker);
  let checked = false;
  const result = client.prove({ synthetic: true }, signals, async () => { checked = true; return true; });
  assert.deepEqual(worker.sent, [{ type: 'init' }]);
  worker.emit({ type: 'ready' });
  assert.deepEqual(worker.sent[1], { type: 'prove', input: { synthetic: true } });
  worker.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: signals });
  assert.equal((await result).wire.length, 256);
  assert.equal(checked, true);
  assert.equal(worker.terminated, true);
});
test('worker rejects stale results without returning a proof', async () => {
  const worker = new FakeWorker();
  const result = new BrowserProofWorker(() => worker).prove({}, signals, async () => false);
  worker.emit({ type: 'ready' });
  worker.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: signals });
  await assert.rejects(result, /PROOF_STALE/);
  assert.equal(worker.terminated, true);
});
test('cancellation terminates worker, ignores late result and permits a fresh worker', async () => {
  const workers: FakeWorker[] = [];
  const client = new BrowserProofWorker(() => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const result = client.prove({}, signals, async () => true);
  await assert.rejects(client.prove({}, signals, async () => true), /PROOF_BUSY/);
  const first = workers[0];
  assert.ok(first);
  first.emit({ type: 'ready' });
  client.cancel();
  first.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: signals });
  await assert.rejects(result, /PROOF_CANCELLED/);
  assert.equal(first.terminated, true);
  const next = client.prove({}, signals, async () => true);
  client.cancel();
  await assert.rejects(next, /PROOF_CANCELLED/);
  assert.equal(workers.length, 2);
});
for (const failure of ['error', 'messageerror', 'failure', 'premature-result', 'wrong-signals', 'extra-field']) {
  test(`worker fails closed on ${failure}`, async () => {
    const worker = new FakeWorker();
    const result = new BrowserProofWorker(() => worker).prove({}, signals, async () => true);
    if (failure === 'error') worker.onerror?.(new Event('error'));
    else if (failure === 'messageerror') worker.onmessageerror?.(new MessageEvent('messageerror'));
    else if (failure === 'failure') worker.emit({ type: 'failure' });
    else {
      if (failure !== 'premature-result') worker.emit({ type: 'ready' });
      worker.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: failure === 'wrong-signals' ? [...signals.slice(0, 10), '1'] : signals,
        ...(failure === 'extra-field' ? { witness: {} } : {}) });
    }
    await assert.rejects(result, /PROOF_/);
    assert.equal(worker.terminated, true);
    if (['error', 'messageerror', 'failure', 'premature-result'].includes(failure)) assert.equal(worker.sent.length, 1);
  });
}
test('worker deadline terminates a silent worker', async () => {
  const worker = new FakeWorker();
  await assert.rejects(new BrowserProofWorker(() => worker, 10).prove({}, signals, async () => true), /PROOF_TIMEOUT/);
  assert.equal(worker.terminated, true);
});
test('cancellation while checking current state still refuses completed proof', async () => {
  const worker = new FakeWorker();
  const current = Promise.withResolvers<boolean>();
  const client = new BrowserProofWorker(() => worker);
  const result = client.prove({}, signals, async () => await current.promise);
  worker.emit({ type: 'ready' });
  worker.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: signals });
  await Promise.resolve();
  client.cancel();
  current.resolve(true);
  await assert.rejects(result, /PROOF_CANCELLED/);
});
test('deadline while checking current state refuses completed proof', async () => {
  const worker = new FakeWorker();
  const client = new BrowserProofWorker(() => worker, 10);
  const result = client.prove({}, signals, async () => {
    await delay(30);
    return true;
  });
  worker.emit({ type: 'ready' });
  worker.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: signals });
  await assert.rejects(result, /PROOF_TIMEOUT/);
});

test('authenticated progress cancellation never posts witness', async () => {
  const worker = new FakeWorker();
  const client = new BrowserProofWorker(() => worker);
  const result = client.prove({ synthetic: true }, signals, async () => true, () => client.cancel());
  worker.emit({ type: 'ready' });
  await assert.rejects(result, /PROOF_CANCELLED/);
  assert.deepEqual(worker.sent, [{ type: 'init' }]);
});

test('expected signal binding cannot be mutated while proving', async () => {
  const worker = new FakeWorker();
  const expected = [...signals];
  const result = new BrowserProofWorker(() => worker).prove({}, expected, async () => true);
  expected[0] = '1';
  worker.emit({ type: 'ready' });
  worker.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: expected });
  await assert.rejects(result, /PROOF_RESULT_INVALID/);
});

test('authentication has no witness and always terminates worker', async () => {
  const worker = new FakeWorker();
  const client = new BrowserProofWorker(() => worker);
  const pending = client.authenticate();
  await assert.rejects(client.authenticate(), /PROOF_BUSY/);
  worker.emit({ type: 'ready' });
  await pending;
  assert.deepEqual(worker.sent, [{ type: 'init' }]);
  assert.equal(worker.terminated, true);
});

test('authentication refuses failure, timeout and cancellation without witness', async () => {
  for (const mode of ['failure', 'timeout', 'cancel']) {
    const worker = new FakeWorker();
    const client = new BrowserProofWorker(() => worker, 10);
    const pending = client.authenticate();
    if (mode === 'failure') worker.emit({ type: 'failure' });
    if (mode === 'cancel') client.cancel();
    await assert.rejects(pending, /PROOF_/);
    assert.equal(worker.terminated, true);
    assert.deepEqual(worker.sent, [{ type: 'init' }]);
  }
});
