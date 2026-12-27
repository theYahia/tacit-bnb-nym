import test from 'node:test';
import assert from 'node:assert/strict';
import { OwnedResources } from '../src/protected/owned-resources.ts';

test('owned actual resource kinds clean once and termination requests do not establish physical completion', () => {
  const resources = new OwnedResources();
  let cleanups = 0;
  const worker = resources.register('worker', (): void => { cleanups++; });
  for (const kind of ['operation', 'timer', 'listener', 'blob', 'port'] as const)
    resources.register(kind, (): void => { cleanups++; });
  assert.equal(resources.snapshot().totalActive, 6);
  assert.equal(resources.snapshot().pendingOperations, 1);
  assert.throws(() => worker.observePhysicalTermination('target missing'), /EVIDENCE_REQUIRED/);
  const stopped = resources.dispose();
  assert.equal(stopped.totalActive, 0); assert.equal(stopped.terminationRequestedWorkers, 1);
  assert.equal(stopped.physicalWorkerTermination, 'UNVERIFIED');
  resources.dispose(); worker.release(); assert.equal(cleanups, 6);
  worker.observePhysicalTermination('Independent harness target listing: owned target absent after observed creation');
  assert.equal(resources.snapshot().physicalWorkerTermination, 'OBSERVED');
  assert.equal(resources.snapshot().physicallyObservedWorkers, 1);
});

test('late registration after disposal is cleaned immediately, observers are fenced and failures retained', () => {
  const resources = new OwnedResources(); let observed = 0; let cleanup = 0;
  resources.observe((): void => { observed++; });
  resources.register('timer', (): never => { throw new Error('CLEANUP_FAILED'); });
  resources.dispose(); const atDispose = observed;
  resources.register('port', (): void => { cleanup++; });
  assert.equal(cleanup, 1); assert.equal(observed, atDispose);
  assert.equal(resources.snapshot().totalActive, 0); assert.equal(resources.snapshot().cleanupFailures, 1);
});

test('snapshots are immutable and observers can unsubscribe without claiming network coverage', () => {
  const resources = new OwnedResources(); let calls = 0;
  const unsubscribe = resources.observe((): void => { calls++; });
  const timer = resources.register('timer', (): void => {});
  assert.equal(calls, 2); unsubscribe(); timer.release(); assert.equal(calls, 2);
  assert.ok(Object.isFrozen(resources.snapshot())); assert.ok(Object.isFrozen(resources.snapshot().active));
  assert.equal(resources.snapshot().physicalWorkerTermination, 'UNVERIFIED');
  assert.equal('networkCoverage' in resources.snapshot(), false);
});

test('one observed worker never certifies unobserved descendants', () => {
  const resources = new OwnedResources(); const a = resources.register('worker', (): void => {});
  resources.register('worker', (): void => {}); resources.dispose();
  a.observePhysicalTermination('independent outer target absent');
  assert.equal(resources.snapshot().registeredWorkers, 2);
  assert.equal(resources.snapshot().physicallyObservedWorkers, 1);
  assert.equal(resources.snapshot().physicalWorkerTermination, 'UNVERIFIED');
});
