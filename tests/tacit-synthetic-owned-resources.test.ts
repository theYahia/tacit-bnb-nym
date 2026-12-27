import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyntheticOwnedResources } from '../src/protected/synthetic-owned-resources.ts';

test('synthetic resource fixture component registers acknowledged descendant and fences late messages (mock Worker, not browser)', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  let worker: FixtureWorker | undefined;
  let stops = 0;
  class FixtureWorker extends EventTarget {
    constructor(_url: string) { super(); worker = this; }
    terminate(): void { stops++; }
    postMessage(_message: unknown, _ports: readonly Transferable[]): void {
      this.dispatchEvent(new MessageEvent('message', { data: { synthetic: true, kind: 'ready' } }));
      this.dispatchEvent(new MessageEvent('message', { data: { synthetic: true, kind: 'outer' } }));
    }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: FixtureWorker });
  try {
    const fixture = await createSyntheticOwnedResources();
    const active = fixture.snapshot();
    assert.equal(active.synthetic, true); assert.equal(active.outerHeartbeats, 1);
    assert.equal(active.resources.registeredWorkers, 2); assert.equal(active.resources.active.worker, 2);
    assert.equal(active.resources.active.blob, 2); assert.equal(active.resources.active.port, 2);
    assert.equal(active.resources.active.timer, 3); assert.equal(active.resources.active.listener, 6);
    assert.equal(active.resources.pendingOperations, 0);
    assert.equal(fixture.targetUrls.length, 2); assert.equal(fixture.workerResources.length, 2);
    assert.ok(fixture.targetUrls.every((url) => url.startsWith('blob:')));
    const stopped = fixture.dispose();
    assert.equal(stopped.resources.totalActive, 0);
    assert.equal(stopped.resources.terminationRequestedWorkers, 2);
    assert.equal(stopped.resources.physicalWorkerTermination, 'UNVERIFIED');
    worker?.dispatchEvent(new MessageEvent('message', { data: { synthetic: true, kind: 'outer' } }));
    assert.deepEqual(fixture.snapshot(), stopped);
    fixture.dispose(); assert.equal(stops, 1);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Worker', original);
    else Reflect.deleteProperty(globalThis, 'Worker');
  }
});

test('synthetic fixture refuses crashed worker during startup and closes resource lifetime (mock Worker)', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker'); let stops = 0;
  class CrashedWorker extends EventTarget {
    terminate(): void { stops++; }
    postMessage(): void { this.dispatchEvent(new Event('error')); }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: CrashedWorker });
  try {
    await assert.rejects(createSyntheticOwnedResources(), /SYNTHETIC_WORKER_FAILED/);
    assert.equal(stops, 1);
  } finally {
    if (original) Object.defineProperty(globalThis, 'Worker', original);
    else Reflect.deleteProperty(globalThis, 'Worker');
  }
});
