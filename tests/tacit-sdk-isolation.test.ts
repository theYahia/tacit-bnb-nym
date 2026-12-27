import test from 'node:test';
import assert from 'node:assert/strict';
import { SdkIsolation } from '../src/protected/sdk-isolation.ts';
import type { OwnedSdkWorker } from '../src/protected/sdk-isolation.ts';

function fixture(mode: 'success' | 'failure' | 'hang' | 'throw'): { readonly worker: OwnedSdkWorker; readonly stops: () => number; readonly listeners: () => number; readonly emit: (type: string, data?: unknown) => void; readonly late: () => void } {
  const messages = new Set<(event: MessageEvent<unknown>) => void>();
  const events = new Map<string, Set<(event: MessageEvent<unknown>) => void>>();
  let previous: ((event: MessageEvent<unknown>) => void) | undefined;
  let stops = 0;
  const emit = (type: string, data?: unknown): void => {
    if (type === 'message') for (const listener of messages) listener(new MessageEvent<unknown>(type, { data }));
    else for (const listener of events.get(type) ?? []) listener(new MessageEvent<unknown>(type));
  };
  return { stops: (): number => stops, listeners: (): number => messages.size + [...events.values()].reduce((sum, values) => sum + values.size, 0),
    emit, late: (): void => { previous?.(new MessageEvent('message', { data: { id: 1, ok: true, result: 'late' } })); },
    worker: { terminate(): void { stops++; },
      addEventListener(type: string, listener: ((event: MessageEvent<unknown>) => void) | ((event: Event) => void)): void {
        if (type === 'message') { messages.add(listener); previous = listener; }
        else { const set = events.get(type) ?? new Set<(event: MessageEvent<unknown>) => void>(); set.add(listener); events.set(type, set); }
      },
      removeEventListener(type: string, listener: ((event: MessageEvent<unknown>) => void) | ((event: Event) => void)): void {
        if (type === 'message') messages.delete(listener); else events.get(type)?.delete(listener);
      },
      postMessage(data): void {
        if (mode === 'throw') throw new Error('POST_FAILED');
        if (mode === 'hang') return;
        const id: unknown = Reflect.get(Object(data), 'id');
        emit('message', { id, ok: mode === 'success', result: 'local' });
      } } };
}

test('owned SDK realm removes listeners and terminates idempotently after local success', async () => {
  const f = fixture('success'); const isolation = new SdkIsolation(f.worker);
  assert.equal(await isolation.request('authenticate-local', new AbortController().signal, 1000), 'local');
  assert.equal(f.listeners(), 2);
  assert.equal(isolation.resources.snapshot().pendingOperations, 0);
  assert.equal(isolation.resources.snapshot().active.timer, 0);
  assert.deepEqual(isolation.dispose(), { outerWorkerTerminationRequested: true, outerWorkerPhysicalTermination: 'UNVERIFIED', descendantsPhysicalTermination: 'UNVERIFIED' });
  assert.equal(f.listeners(), 0);
  isolation.dispose(); assert.equal(f.stops(), 1);
  await assert.rejects(isolation.request('other', new AbortController().signal, 1000), /UNAVAILABLE/);
});
test('worker error and messageerror immediately cancel, clean up and fence late callbacks', async () => {
  for (const type of ['error', 'messageerror']) {
    const f = fixture('hang'); const isolation = new SdkIsolation(f.worker);
    const pending = isolation.request('authenticate-local', new AbortController().signal, 30000);
    assert.equal(isolation.resources.snapshot().pendingOperations, 1);
    assert.equal(isolation.resources.snapshot().active.timer, 1);
    f.emit(type);
    await assert.rejects(pending, /CANCELLED/);
    f.late(); f.emit('message', { id: 1, ok: true, result: 'late' });
    assert.equal(f.stops(), 1); assert.equal(f.listeners(), 0);
    assert.equal(isolation.resources.snapshot().totalActive, 0);
    assert.equal(isolation.dispose().outerWorkerPhysicalTermination, 'UNVERIFIED');
  }
});
test('worker crash between requests closes realm without a pending request', async () => {
  const f = fixture('success'); const isolation = new SdkIsolation(f.worker);
  await isolation.request('authenticate-local', new AbortController().signal, 1000);
  f.emit('error');
  await assert.rejects(isolation.request('authenticate-local', new AbortController().signal, 1000), /UNAVAILABLE/);
  assert.equal(f.stops(), 1); assert.equal(isolation.resources.snapshot().totalActive, 0);
});
test('external owned-resource disposal cancels pending request and prevents future entry', async () => {
  const f = fixture('hang'); const isolation = new SdkIsolation(f.worker);
  const pending = isolation.request('authenticate-local', new AbortController().signal, 30000);
  isolation.resources.dispose();
  await assert.rejects(pending, /CANCELLED/);
  await assert.rejects(isolation.request('authenticate-local', new AbortController().signal, 1000), /UNAVAILABLE/);
  f.late(); assert.equal(isolation.resources.snapshot().totalActive, 0); assert.equal(f.stops(), 1);
});
test('failure, synchronous throw, hung deadline and cancellation close owned realm without retry', async () => {
  for (const mode of ['failure', 'throw', 'hang'] as const) {
    const f = fixture(mode); const isolation = new SdkIsolation(f.worker);
    await assert.rejects(isolation.request('local', new AbortController().signal, 10));
    assert.equal(f.stops(), 1); assert.equal(f.listeners(), 0);
  }
  const f = fixture('hang'); const isolation = new SdkIsolation(f.worker); const controller = new AbortController();
  const pending = isolation.request('local', controller.signal, 1000); controller.abort();
  await assert.rejects(pending, /CANCELLED/); assert.equal(f.stops(), 1); assert.equal(f.listeners(), 0);
});
