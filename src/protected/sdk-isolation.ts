import { OwnedResources } from './owned-resources.ts';
import type { OwnedResourceHandle } from './owned-resources.ts';

export interface OwnedSdkWorker {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void;
  removeEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void;
}
export interface IsolationReceipt {
  readonly outerWorkerTerminationRequested: true;
  readonly outerWorkerPhysicalTermination: 'UNVERIFIED' | 'OBSERVED';
  readonly descendantsPhysicalTermination: 'UNVERIFIED';
}

// Owns one SDK realm; no vendor patch, fallback, persistence or claim about physical descendant quiescence.
export class SdkIsolation {
  private readonly worker: OwnedSdkWorker;
  readonly resources: OwnedResources;
  readonly workerResource: OwnedResourceHandle;
  private active = false;
  private closed = false;
  private sequence = 0;
  private cancelPending: (() => void) | null = null;
  constructor(worker: OwnedSdkWorker, resources: OwnedResources = new OwnedResources()) {
    this.worker = worker;
    this.resources = resources;
    this.workerResource = resources.register('worker', (): void => { worker.terminate(); });
    const crash = (): void => { this.dispose(); };
    for (const type of ['error', 'messageerror'] as const) {
      worker.addEventListener(type, crash);
      resources.register('listener', (): void => { worker.removeEventListener(type, crash); });
    }
  }
  dispose(): IsolationReceipt {
    if (!this.closed) {
      this.closed = true;
      this.cancelPending?.();
      this.resources.dispose();
    }
    return Object.freeze({ outerWorkerTerminationRequested: true,
      outerWorkerPhysicalTermination: this.resources.snapshot().physicalWorkerTermination,
      descendantsPhysicalTermination: 'UNVERIFIED' });
  }
  async request(message: unknown, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
    if (this.closed || this.resources.snapshot().disposed || this.active || signal.aborted || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000)
      throw new Error('SDK_ISOLATION_UNAVAILABLE');
    this.active = true;
    const id = ++this.sequence;
    const pending = Promise.withResolvers<unknown>();
    let settled = false;
    const cancel = (): void => { pending.reject(new Error('SDK_ISOLATION_CANCELLED')); };
    const operation = this.resources.register('operation', cancel);
    const abort = (): void => { this.dispose(); };
    const receive = (event: MessageEvent<unknown>): void => {
      if (this.closed || this.resources.snapshot().disposed || settled || signal.aborted) return;
      const data = event.data;
      if (typeof data !== 'object' || data === null || Reflect.get(data, 'id') !== id) return;
      settled = true;
      if (Reflect.get(data, 'ok') !== true) {
        pending.reject(new Error('SDK_ISOLATION_FAILED'));
        this.dispose();
      } else pending.resolve(Reflect.get(data, 'result'));
    };
    this.cancelPending = cancel;
    this.worker.addEventListener('message', receive);
    const workerListener = this.resources.register('listener', (): void => { this.worker.removeEventListener('message', receive); });
    signal.addEventListener('abort', abort, { once: true });
    const abortListener = this.resources.register('listener', (): void => { signal.removeEventListener('abort', abort); });
    const timer = setTimeout(abort, timeoutMs);
    const deadline = this.resources.register('timer', (): void => { clearTimeout(timer); });
    try {
      try { this.worker.postMessage({ id, message }); }
      catch (error) { pending.reject(error); }
      return await pending.promise;
    } catch (error) { this.dispose(); throw error; }
    finally {
      settled = true;
      deadline.release();
      abortListener.release();
      workerListener.release();
      operation.release();
      this.cancelPending = null;
      this.active = false;
    }
  }
}
