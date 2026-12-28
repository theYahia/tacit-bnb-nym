// Dynamically load @nymproject/mix-fetch only when runPreflight() executes so
// initial page load stays fast (<15 KB) instead of eagerly fetching the ~18 MB SDK.
export const RPC = 'https://bsc-testnet-rpc.publicnode.com';
export const ECHO = 'https://api64.ipify.org';
export type Transport = (url: string, init: RequestInit) => Promise<Response>;
export type Probe = {
  readonly route: 'direct' | 'mixnet';
  readonly target: 'rpc' | 'echo';
  readonly utc: string;
  readonly elapsedMs: number;
} & ({ readonly status: 'passed'; readonly value: string } | { readonly status: 'failed'; readonly error: string });
export interface Preflight {
  readonly schema: 1;
  readonly evidence: 'live-browser';
  readonly startedUtc: string;
  readonly sdk: '3.1.2';
  readonly coverTraffic: true;
  readonly poissonTraffic: true;
  readonly probes: readonly Probe[];
  readonly tunnel: unknown;
  readonly gate: 'passed' | 'blocked';
  readonly limitation: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateChain(value: unknown): string {
  if (!record(value) || value.jsonrpc !== '2.0' || value.id !== 1 || 'error' in value || value.result !== '0x61') {
    throw new Error('Invalid RPC response or wrong chain: expected BSC testnet 0x61');
  }
  return value.result;
}

export function validateEcho(value: unknown): string {
  if (!record(value) || typeof value.ip !== 'string' || !/^[0-9a-fA-F:.]+$/.test(value.ip) || value.ip.length > 45) {
    throw new Error('Invalid echo IP response');
  }
  return value.ip;
}

export async function probe(route: Probe['route'], target: Probe['target'], transport: Transport): Promise<Probe> {
  const utc = new Date().toISOString();
  const start = performance.now();
  try {
    const url = target === 'rpc' ? RPC : `${ECHO}/?format=json&nonce=${crypto.randomUUID()}`;
    const init: RequestInit = {
      method: target === 'rpc' ? 'POST' : 'GET',
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.timeout(30000),
    };
    if (target === 'rpc') {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
    }
    const response = await transport(url, init);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json: unknown = await response.json();
    const value = target === 'rpc' ? validateChain(json) : validateEcho(json);
    return { route, target, utc, elapsedMs: performance.now() - start, status: 'passed', value };
  } catch (error: unknown) {
    return { route, target, utc, elapsedMs: performance.now() - start, status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

export async function runPreflight(onStatus: (status: string) => void = () => {}): Promise<Preflight> {
  const startedUtc = new Date().toISOString();
  const probes: Probe[] = [];
  onStatus('Checking explicit clearnet baselines');
  for (const target of ['rpc', 'echo'] as const) probes.push(await probe('direct', target, fetch));
  let tunnel: unknown;
  try {
    onStatus('Loading @nymproject/mix-fetch SDK and connecting real Nym tunnel (cover traffic ON)');
    const { getTunnelState, mixFetch, setupMixTunnel } = await import('@nymproject/mix-fetch');
    await setupMixTunnel({ forceTls: true, disableCoverTraffic: false, disablePoissonTraffic: false, connectTimeoutMs: 60000, iprAttemptTimeoutMs: 15000, iprMaxAttempts: 2, debug: false });
    tunnel = await getTunnelState();
    onStatus('Checking BSC and echo through Nym. No fallback.');
    for (const target of ['rpc', 'echo'] as const) probes.push(await probe('mixnet', target, mixFetch));
  } catch (error: unknown) {
    tunnel = { state: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
  const gate = probes.length === 4 && probes.every((entry) => entry.status === 'passed') ? 'passed' : 'blocked';
  return { schema: 1, evidence: 'live-browser', startedUtc, sdk: '3.1.2', coverTraffic: true, poissonTraffic: true, probes, tunnel, gate,
    limitation: 'Read-only transport preflight on the diagnostic landing page. Protected pool, bypass controls, and 3-flow benchmarks run on /bsc97.html and /bypass-control.html.' };
}

export function publicReport(result: Preflight): unknown {
  const direct = result.probes.find((p) => p.route === 'direct' && p.target === 'echo');
  const mixnet = result.probes.find((p) => p.route === 'mixnet' && p.target === 'echo');
  return {
    ...result,
    tunnel: { details: 'Private SDK log; tunnel readiness is not independent routing proof' },
    probes: result.probes.map((p) => ({ route: p.route, target: p.target, utc: p.utc, elapsedMs: p.elapsedMs, status: p.status,
      ...(p.status === 'passed' ? { value: p.target === 'echo' ? '[redacted]' : p.value } : { error: 'Probe failed; private diagnostics retained locally outside repository' }) })),
    echoIpsDiffer: direct?.status === 'passed' && mixnet?.status === 'passed' ? direct.value !== mixnet.value : null,
  };
}
