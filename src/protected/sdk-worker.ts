import { createSdkRuntime } from './sdk-runtime.ts';

type MixFetchModule = typeof import('@nymproject/mix-fetch');
let sdkModule: MixFetchModule | null = null;
async function loadMixFetch(): Promise<MixFetchModule> {
  sdkModule ??= await import('@nymproject/mix-fetch');
  return sdkModule;
}

let busy = false;
const runtime = createSdkRuntime({
  setup: async (options): Promise<void> => {
    const sdk = await loadMixFetch();
    await sdk.setupMixTunnel({
      preferredGateway: options.preferredGateway, preferredIpr: options.preferredIpr,
      clientId: options.clientId, dohEndpoints: [...options.dohEndpoints], connectTimeoutMs: options.connectTimeoutMs,
      iprAttemptTimeoutMs: options.iprAttemptTimeoutMs, dnsTimeoutMs: options.dnsTimeoutMs, forceTls: options.forceTls,
      disableCoverTraffic: options.disableCoverTraffic, disablePoissonTraffic: options.disablePoissonTraffic,
      iprMaxAttempts: options.iprMaxAttempts, debug: options.debug, maxRedirects: options.maxRedirects,
    });
  },
  disconnect: async (): Promise<void> => {
    if (sdkModule !== null) await sdkModule.disconnectMixTunnel();
  },
  ready: async (): Promise<boolean> => sdkModule !== null && (await sdkModule.getTunnelState()).state === 'ready',
  send: async (url, init): Promise<Response> => {
    const sdk = await loadMixFetch();
    return await sdk.mixFetch(url, init);
  },
});

async function handle(event: MessageEvent<unknown>): Promise<void> {
  const data = event.data;
  if (typeof data !== 'object' || data === null || busy) return;
  const id: unknown = Reflect.get(data, 'id');
  const message: unknown = Reflect.get(data, 'message');
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return;
  busy = true;
  try {
    if (message === 'authenticate-local') {
      const sdk = await loadMixFetch();
      if ([sdk.disconnectMixTunnel, sdk.getTunnelState, sdk.mixFetch, sdk.setupMixTunnel].some((value) => typeof value !== 'function')) throw new Error('SDK_WORKER_IMPORT');
      postMessage({ id, ok: true, result: 'SDK_MODULE_AUTHENTICATED_NO_SETUP' });
    } else postMessage({ id, ok: true, result: await runtime.request(message) });
  } catch {
    try { await runtime.shutdown(); } catch { /* Outer owner still terminates the failed realm. */ }
    postMessage({ id, ok: false });
  }
  finally { busy = false; }
}
addEventListener('message', (event: MessageEvent<unknown>): void => { void handle(event).catch((): void => { close(); }); });
