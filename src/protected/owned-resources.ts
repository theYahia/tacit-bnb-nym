export type OwnedResourceKind = 'operation' | 'timer' | 'listener' | 'worker' | 'blob' | 'port';
export interface OwnedResourceHandle {
  readonly id: number;
  release(): void;
  terminationRequested(): void;
  observePhysicalTermination(evidence: string): void;
}
export interface OwnedResourcesSnapshot {
  readonly active: Readonly<Record<OwnedResourceKind, number>>;
  readonly pendingOperations: number;
  readonly totalActive: number;
  readonly registeredWorkers: number;
  readonly terminationRequestedWorkers: number;
  readonly physicallyObservedWorkers: number;
  readonly physicalWorkerTermination: 'UNVERIFIED' | 'OBSERVED';
  readonly physicalEvidence: readonly string[];
  readonly cleanupFailures: number;
  readonly disposed: boolean;
}
interface Resource {
  readonly kind: OwnedResourceKind;
  readonly cleanup: () => void;
  active: boolean;
  requested: boolean;
  evidence: string | null;
}

// Accounts only for explicitly registered application resources, never hidden SDK/network work.
export class OwnedResources {
  private readonly entries = new Map<number, Resource>();
  private readonly observers = new Set<(snapshot: OwnedResourcesSnapshot) => void>();
  private sequence = 0;
  private failures = 0;
  private disposed = false;

  register(kind: OwnedResourceKind, cleanup: () => void): OwnedResourceHandle {
    const id = ++this.sequence;
    const resource: Resource = { kind, cleanup, active: true, requested: false, evidence: null };
    this.entries.set(id, resource);
    const release = (): void => {
      if (!resource.active) return;
      resource.active = false;
      if (kind === 'worker') resource.requested = true;
      try { cleanup(); } catch { this.failures++; }
      this.notify();
    };
    const handle: OwnedResourceHandle = Object.freeze({ id, release,
      terminationRequested: (): void => {
        if (kind !== 'worker') throw new Error('OWNED_RESOURCE_NOT_WORKER');
        resource.requested = true;
        this.notify();
      },
      observePhysicalTermination: (evidence: string): void => {
        if (kind !== 'worker' || !resource.requested || typeof evidence !== 'string' || evidence.trim().length === 0)
          throw new Error('OWNED_RESOURCE_PHYSICAL_EVIDENCE_REQUIRED');
        resource.evidence = evidence;
        this.notify();
      },
    });
    this.notify();
    if (this.disposed) release();
    return handle;
  }

  snapshot(): OwnedResourcesSnapshot {
    const active: Record<OwnedResourceKind, number> = { operation: 0, timer: 0, listener: 0, worker: 0, blob: 0, port: 0 };
    let registeredWorkers = 0;
    let terminationRequestedWorkers = 0;
    const physicalEvidence: string[] = [];
    for (const resource of this.entries.values()) {
      if (resource.active) active[resource.kind]++;
      if (resource.kind === 'worker') {
        registeredWorkers++;
        if (resource.requested) terminationRequestedWorkers++;
        if (resource.evidence !== null) physicalEvidence.push(resource.evidence);
      }
    }
    return Object.freeze({ active: Object.freeze(active), pendingOperations: active.operation,
      totalActive: Object.values(active).reduce((sum, count) => sum + count, 0), registeredWorkers,
      terminationRequestedWorkers, physicallyObservedWorkers: physicalEvidence.length,
      physicalWorkerTermination: registeredWorkers > 0 && physicalEvidence.length === registeredWorkers ? 'OBSERVED' : 'UNVERIFIED',
      physicalEvidence: Object.freeze(physicalEvidence), cleanupFailures: this.failures, disposed: this.disposed });
  }

  observe(listener: (snapshot: OwnedResourcesSnapshot) => void): () => void {
    if (this.disposed) { listener(this.snapshot()); return (): void => {}; }
    this.observers.add(listener);
    try { listener(this.snapshot()); } catch { this.observers.delete(listener); }
    return (): void => { this.observers.delete(listener); };
  }

  dispose(): OwnedResourcesSnapshot {
    if (!this.disposed) {
      this.disposed = true;
      for (const resource of this.entries.values()) {
        if (!resource.active) continue;
        resource.active = false;
        if (resource.kind === 'worker') resource.requested = true;
        try { resource.cleanup(); } catch { this.failures++; }
      }
      this.notify();
      this.observers.clear();
    }
    return this.snapshot();
  }

  private notify(): void {
    const snapshot = this.snapshot();
    for (const observer of this.observers) {
      try { observer(snapshot); } catch { this.observers.delete(observer); }
    }
  }
}
