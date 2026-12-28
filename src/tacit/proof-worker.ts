export interface ProofWorkerPort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onerror: { handle(event: Event): void }['handle'] | null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

export interface WorkerProof {
  readonly wire: Uint8Array;
  readonly publicSignals: readonly string[];
}

interface ActiveProof {
  readonly worker: ProofWorkerPort;
  readonly reject: (reason: Error) => void;
  cancelled: boolean;
}

export interface ProofProgressDetail {
  readonly loaded?: number;
  readonly total?: number;
}

export class BrowserProofWorker {
  private active: ActiveProof | null = null;
  private readonly createWorker: () => ProofWorkerPort;
  private readonly timeoutMs: number;

  constructor(createWorker: () => ProofWorkerPort, timeoutMs: number = 120000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('PROOF_TIMEOUT_INVALID');
    this.createWorker = createWorker;
    this.timeoutMs = timeoutMs;
  }

  cancel(): void {
    if (this.active) this.active.cancelled = true;
    this.active?.reject(new Error('PROOF_CANCELLED'));
    this.active?.worker.terminate();
  }

  async authenticate(): Promise<void> {
    if (this.active) throw new Error('PROOF_BUSY');
    const worker = this.createWorker();
    const pending = Promise.withResolvers<void>();
    this.active = { worker, reject: pending.reject, cancelled: false };
    const timer = setTimeout(() => pending.reject(new Error('PROOF_TIMEOUT')), this.timeoutMs);
    worker.onerror = () => pending.reject(new Error('PROOF_WORKER_ERROR'));
    worker.onmessageerror = () => pending.reject(new Error('PROOF_MESSAGE_ERROR'));
    worker.onmessage = (event): void => {
      const message = event.data;
      if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
        const type = Reflect.get(message, 'type');
        if (type === 'progress' && Reflect.get(message, 'stage') === 'loading') return;
        if (type === 'ready' && Object.keys(message).length === 1) { pending.resolve(); return; }
      }
      pending.reject(new Error('PROOF_FAILED'));
    };
    try {
      worker.postMessage({ type: 'init' }); await pending.promise;
      if (this.active?.cancelled) throw new Error('PROOF_CANCELLED');
    }
    finally {
      clearTimeout(timer);
      worker.onmessage = null; worker.onerror = null; worker.onmessageerror = null;
      worker.terminate(); this.active = null;
    }
  }

  async prove(input: unknown, expectedSignals: readonly string[], isCurrent: () => Promise<boolean>,
    onProgress: (stage: string, detail?: ProofProgressDetail) => void = () => {}): Promise<WorkerProof> {
    if (this.active) throw new Error('PROOF_BUSY');
    if (expectedSignals.length !== 11 || !Array.from(expectedSignals).every((signal) => typeof signal === 'string' && /^(0|[1-9][0-9]*)$/.test(signal))) throw new Error('PROOF_SIGNALS_INVALID');
    const signals = [...expectedSignals];
    const worker = this.createWorker();
    const pending = Promise.withResolvers<WorkerProof>();
    const interrupted = Promise.withResolvers<never>();
    const active: ActiveProof = { worker, reject: (error) => { pending.reject(error); interrupted.reject(error); }, cancelled: false };
    this.active = active;
    let ready = false;
    let settled = false;
    const fail = (code: string): void => { settled = true; active.reject(new Error(code)); };
    const timer = setTimeout(() => fail('PROOF_TIMEOUT'), this.timeoutMs);
    worker.onerror = () => fail('PROOF_WORKER_ERROR');
    worker.onmessageerror = () => fail('PROOF_MESSAGE_ERROR');
    worker.onmessage = (event): void => {
      if (settled) return;
      const message = event.data;
      if (typeof message !== 'object' || message === null || Array.isArray(message)) { fail('PROOF_MESSAGE_INVALID'); return; }
      const type: unknown = Reflect.get(message, 'type');
      try {
        if (type === 'ready' && !ready && Object.keys(message).length === 1) {
          ready = true;
          onProgress('authenticated');
          if (active.cancelled || settled) return;
          worker.postMessage({ type: 'prove', input });
        } else if (type === 'progress' && ((ready && ['loading', 'proving'].includes(String(Reflect.get(message, 'stage')))) || (!ready && Reflect.get(message, 'stage') === 'loading'))) {
          const loaded = Reflect.get(message, 'loaded');
          const total = Reflect.get(message, 'total');
          const detail = typeof loaded === 'number' && typeof total === 'number' ? { loaded, total } : undefined;
          onProgress(String(Reflect.get(message, 'stage')), detail);
        } else if (type === 'result' && ready && Object.keys(message).sort().join(',') === 'publicSignals,type,wire') {
          const wire: unknown = Reflect.get(message, 'wire');
          const publicSignals: unknown = Reflect.get(message, 'publicSignals');
          if (!(wire instanceof Uint8Array) || wire.length !== 256 || !Array.isArray(publicSignals) ||
            publicSignals.length !== 11 || !Array.from(publicSignals).every((signal, index) => typeof signal === 'string' && signal === signals[index])) {
            fail('PROOF_RESULT_INVALID'); return;
          }
          settled = true;
          pending.resolve({ wire: wire.slice(), publicSignals: [...publicSignals] });
        } else if (type === 'failure') { fail('PROOF_FAILED'); }
        else { fail('PROOF_MESSAGE_INVALID'); }
      } catch { fail('PROOF_WORKER_ERROR'); }
    };
    try {
      worker.postMessage({ type: 'init' });
      const result = await Promise.race([pending.promise, interrupted.promise]);
      if (!(await Promise.race([isCurrent(), interrupted.promise]))) throw new Error('PROOF_STALE');
      if (active.cancelled) throw new Error('PROOF_CANCELLED');
      return result;
    } finally {
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      this.active = null;
    }
  }
}
