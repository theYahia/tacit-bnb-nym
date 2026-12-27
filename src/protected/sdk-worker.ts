import { disconnectMixTunnel, getTunnelState, mixFetch, setupMixTunnel } from '@nymproject/mix-fetch';
import { createSdkRuntime } from './sdk-runtime.ts';

let busy = false;
const runtime = createSdkRuntime({ setup: async (options): Promise<void> => {
  await setupMixTunnel({ preferredGateway: options.preferredGateway, preferredIpr: options.preferredIpr,
    clientId: options.clientId, dohEndpoints: [...options.dohEndpoints], connectTimeoutMs: options.connectTimeoutMs,
    iprAttemptTimeoutMs: options.iprAttemptTimeoutMs, dnsTimeoutMs: options.dnsTimeoutMs, forceTls: options.forceTls,
    disableCoverTraffic: options.disableCoverTraffic, disablePoissonTraffic: options.disablePoissonTraffic,
    iprMaxAttempts: options.iprMaxAttempts, debug: options.debug, maxRedirects: options.maxRedirects });
}, disconnect: disconnectMixTunnel,
  ready: async (): Promise<boolean> => (await getTunnelState()).state === 'ready', send: mixFetch });
async function handle(event: MessageEvent<unknown>): Promise<void> {
  const data = event.data;
  if (typeof data !== 'object' || data === null || busy) return;
  const id: unknown = Reflect.get(data, 'id');
  const message: unknown = Reflect.get(data, 'message');
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return;
  busy = true;
  try {
    if (message === 'authenticate-local') {
      if ([disconnectMixTunnel, getTunnelState, mixFetch, setupMixTunnel].some((value) => typeof value !== 'function')) throw new Error('SDK_WORKER_IMPORT');
      postMessage({ id, ok: true, result: 'SDK_MODULE_AUTHENTICATED_NO_SETUP' });
    } else postMessage({ id, ok: true, result: await runtime.request(message) });
  } catch {
    try { await runtime.shutdown(); } catch { /* Outer owner still terminates the failed realm. */ }
    postMessage({ id, ok: false });
  }
  finally { busy = false; }
}
addEventListener('message', (event: MessageEvent<unknown>): void => { void handle(event).catch((): void => { close(); }); });
