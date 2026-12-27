import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserProofWorker } from '../src/tacit/proof-worker.ts';
import type { ProofWorkerPort } from '../src/tacit/proof-worker.ts';

class AdversarialPort implements ProofWorkerPort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly posts: { readonly message: unknown; readonly afterTermination: boolean }[] = [];
  terminated = false;
  postMessage(message: unknown): void { this.posts.push({ message, afterTermination: this.terminated }); }
  terminate(): void { this.terminated = true; }
  emit(message: unknown): void { this.onmessage?.(new MessageEvent('message', { data: message })); }
}

test('independent: progress cancellation must not post witness after termination', async () => {
  const port = new AdversarialPort();
  const client = new BrowserProofWorker(() => port);
  const result = client.prove({ synthetic: true }, Array(11).fill('0'), async () => true,
    (stage) => { if (stage === 'authenticated') client.cancel(); });
  port.emit({ type: 'ready' });
  await assert.rejects(result, /PROOF_CANCELLED/);
  assert.equal(port.posts.length, 1, 'only init may be posted after callback cancellation');
  assert.equal(port.posts.some((post) => post.afterTermination), false);
});

test('independent: caller mutation cannot replace expected public-signal binding', async () => {
  const port = new AdversarialPort();
  const expected = Array(11).fill('0');
  const result = new BrowserProofWorker(() => port).prove({}, expected, async () => true);
  expected[0] = '1';
  port.emit({ type: 'ready' });
  port.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: expected });
  await assert.rejects(result, /PROOF_RESULT_INVALID/);
  assert.equal(port.terminated, true);
});

test('independent: duplicate authentication must fail without a second witness post', async () => {
  const port = new AdversarialPort();
  const result = new BrowserProofWorker(() => port).prove({}, Array(11).fill('0'), async () => true);
  port.emit({ type: 'ready' });
  port.emit({ type: 'ready' });
  await assert.rejects(result, /PROOF_MESSAGE_INVALID/);
  assert.equal(port.posts.length, 2);
  assert.equal(port.terminated, true);
});

test('independent: state-check rejection terminates completed worker without output', async () => {
  const port = new AdversarialPort();
  const signals = Array(11).fill('0');
  const result = new BrowserProofWorker(() => port).prove({}, signals, async () => { throw new Error('SYNTHETIC_STATE_FAILURE'); });
  port.emit({ type: 'ready' });
  port.emit({ type: 'result', wire: new Uint8Array(256), publicSignals: signals });
  await assert.rejects(result, /SYNTHETIC_STATE_FAILURE/);
  assert.equal(port.terminated, true);
});
