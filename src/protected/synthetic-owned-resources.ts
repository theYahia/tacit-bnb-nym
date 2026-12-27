import { OwnedResources } from './owned-resources.ts';
import type { OwnedResourceHandle, OwnedResourcesSnapshot } from './owned-resources.ts';

export interface SyntheticResourceSnapshot {
  readonly synthetic: true;
  readonly outerHeartbeats: number;
  readonly descendantHeartbeats: number;
  readonly mainTicks: number;
  readonly resources: OwnedResourcesSnapshot;
}
export interface SyntheticOwnedResources {
  readonly resources: OwnedResources;
  readonly targetUrls: readonly string[];
  readonly workerResources: readonly OwnedResourceHandle[];
  snapshot(): SyntheticResourceSnapshot;
  dispose(): SyntheticResourceSnapshot;
}

// Dedicated resource fixture only. This worker never imports or sets up the Nym SDK.
export async function createSyntheticOwnedResources(): Promise<SyntheticOwnedResources> {
  const resources = new OwnedResources();
  const descendantUrl = URL.createObjectURL(new Blob([
    "addEventListener('message',event=>{const port=event.ports[0];if(!port)return;port.start();setInterval(()=>port.postMessage({synthetic:true,kind:'descendant'}),25);postMessage({synthetic:true,kind:'ready'});},{once:true});",
  ], { type: 'text/javascript' }));
  resources.register('blob', (): void => { URL.revokeObjectURL(descendantUrl); });
  const outerUrl = URL.createObjectURL(new Blob([
    "addEventListener('message',event=>{const child=new Worker(event.data.url);child.addEventListener('message',message=>{if(message.data.kind==='ready')postMessage({synthetic:true,kind:'ready'});});child.addEventListener('error',()=>postMessage({synthetic:true,kind:'error'}));child.postMessage({},event.ports);setInterval(()=>postMessage({synthetic:true,kind:'outer'}),25);},{once:true});",
  ], { type: 'text/javascript' }));
  resources.register('blob', (): void => { URL.revokeObjectURL(outerUrl); });
  let worker: Worker;
  try { worker = new Worker(outerUrl); }
  catch (error: unknown) { resources.dispose(); throw error; }
  const outer = resources.register('worker', (): void => { worker.terminate(); });
  const workers: OwnedResourceHandle[] = [outer];
  const channel = new MessageChannel();
  resources.register('port', (): void => { channel.port1.close(); });
  // The transferred endpoint belongs to the descendant realm; termination requests its cleanup.
  resources.register('port', (): void => { channel.port2.close(); });
  let outerHeartbeats = 0;
  let descendantHeartbeats = 0;
  let mainTicks = 0;
  let active = true;
  const ready = Promise.withResolvers<void>();
  const operation = resources.register('operation', (): void => { ready.reject(new Error('SYNTHETIC_RESOURCES_CANCELLED')); });
  const receive = (event: MessageEvent<unknown>): void => {
    if (!active || resources.snapshot().disposed || typeof event.data !== 'object' || event.data === null || Reflect.get(event.data, 'synthetic') !== true) return;
    const kind: unknown = Reflect.get(event.data, 'kind');
    if (kind === 'outer') outerHeartbeats++;
    if (kind === 'error') ready.reject(new Error('SYNTHETIC_DESCENDANT_FAILED'));
    if (kind === 'ready' && workers.length === 1) {
      // Creation is acknowledged by the actual descendant, not inferred from a requested launch.
      workers.push(resources.register('worker', outer.release));
      // These fixture-owned realm resources are logically released by termination, not physically certified here.
      for (const kind of ['timer', 'timer', 'listener', 'listener'] as const)
        resources.register(kind, outer.release);
      ready.resolve();
    }
  };
  const receivePort = (event: MessageEvent<unknown>): void => {
    if (active && !resources.snapshot().disposed && typeof event.data === 'object' && event.data !== null &&
      Reflect.get(event.data, 'synthetic') === true && Reflect.get(event.data, 'kind') === 'descendant') descendantHeartbeats++;
  };
  const crash = (): void => { ready.reject(new Error('SYNTHETIC_WORKER_FAILED')); active = false; resources.dispose(); };
  worker.addEventListener('message', receive);
  resources.register('listener', (): void => { worker.removeEventListener('message', receive); });
  for (const type of ['error', 'messageerror'] as const) {
    worker.addEventListener(type, crash);
    resources.register('listener', (): void => { worker.removeEventListener(type, crash); });
  }
  channel.port1.addEventListener('message', receivePort);
  resources.register('listener', (): void => { channel.port1.removeEventListener('message', receivePort); });
  channel.port1.start();
  const ticker = setInterval((): void => { if (active && !resources.snapshot().disposed) mainTicks++; }, 25);
  resources.register('timer', (): void => { clearInterval(ticker); });
  const timer = setTimeout((): void => { ready.reject(new Error('SYNTHETIC_RESOURCE_DEADLINE')); }, 5000);
  const deadline = resources.register('timer', (): void => { clearTimeout(timer); });
  try {
    worker.postMessage({ synthetic: true, url: descendantUrl }, [channel.port2]);
    await ready.promise;
  } catch (error: unknown) { active = false; resources.dispose(); throw error; }
  finally { deadline.release(); operation.release(); }
  const snapshot = (): SyntheticResourceSnapshot => Object.freeze({ synthetic: true, outerHeartbeats,
    descendantHeartbeats, mainTicks, resources: resources.snapshot() });
  return Object.freeze({ resources, targetUrls: Object.freeze([outerUrl, descendantUrl]), workerResources: Object.freeze(workers), snapshot,
    dispose: (): SyntheticResourceSnapshot => { active = false; resources.dispose(); return snapshot(); } });
}
