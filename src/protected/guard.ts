export type GuardVector =
  | 'fetch'
  | 'xhr'
  | 'beacon'
  | 'eventsource'
  | 'websocket'
  | 'webrtc'
  | 'webtransport'
  | 'worker'
  | 'iframe';

export interface WebSocketAuditEvent {
  readonly origin: string;
  readonly topologyVerified: boolean;
}

export interface DirectGuardOptions {
  readonly onBlocked?: (vector: GuardVector, target: string) => void;
  readonly onWebSocket?: (gatewayOrigin: string, info?: WebSocketAuditEvent) => void;
}

const BLOCKED_WS_HOST_SUFFIXES: readonly string[] = Object.freeze([
  'publicnode.com',
  'bnbchain.org',
  'binance.org',
  'ipify.org',
  'ankr.com',
  'nodereal.io',
  'defibit.io',
  'ninicoin.io',
  'chainstack.com',
  'infura.io',
  'alchemy.com',
  'quicknode.pro',
  'drpc.org',
  'blockpi.network',
  '1rpc.io',
  'meowrpc.com',
  'llamanodes.com',
  'blastapi.io',
  'quiknode.pro',
  'getblock.io',
]);

const ALLOWED_WORKER_PATHS: readonly RegExp[] = Object.freeze([
  /^\/assets\/production-worker-[a-zA-Z0-9_-]+\.js$/,
  /^\/src\/tacit\/production-worker\.ts$/,
  /^\/assets\/sdk-worker-[a-zA-Z0-9_-]+\.js$/,
  /^\/src\/protected\/sdk-worker\.ts$/,
]);

const learnedNymGatewayHosts = new Set<string>();

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

export function harvestNymTopologyText(bodyText: string): number {
  let added = 0;
  for (const m of bodyText.matchAll(/"(?:host|hostname|mix_host)"\s*:\s*"([a-zA-Z0-9.-]{3,253})"/g)) {
    const h = m[1].toLowerCase();
    if (!learnedNymGatewayHosts.has(h)) { learnedNymGatewayHosts.add(h); added++; }
  }
  for (const m of bodyText.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
    const ip = m[0];
    if (!learnedNymGatewayHosts.has(ip)) { learnedNymGatewayHosts.add(ip); added++; }
  }
  return added;
}

export function directAllowed(input: string | URL | Request, origin: string): boolean {
  try {
    const url = new URL(input instanceof Request ? input.url : String(input), origin);
    return !url.username && !url.password && (url.origin === origin || url.origin === 'https://validator.nymtech.net');
  } catch {
    return false;
  }
}

export function wsAllowed(
  input: string | URL,
  origin: string,
  knownGateways: ReadonlySet<string> = learnedNymGatewayHosts,
): boolean {
  try {
    const url = new URL(String(input), origin);
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    if (BLOCKED_WS_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix))) return false;
    if (url.protocol === 'ws:') {
      const originUrl = new URL(origin);
      return isLoopbackHost(host) && isLoopbackHost(originUrl.hostname.toLowerCase()) && url.host === originUrl.host;
    }
    if (url.protocol !== 'wss:') return false;
    // Allow only Nym-topology-verified hosts, explicit Nym gateway ports (9000/9001), or *.nymtech.net.
    return knownGateways.has(host) || url.port === '9000' || url.port === '9001' || host.endsWith('.nymtech.net');
  } catch {
    return false;
  }
}

export function workerScriptAllowed(
  input: string | URL,
  origin: string,
  authorizedBlobUrls: ReadonlySet<string>,
): boolean {
  try {
    const raw = String(input);
    if (raw.startsWith('blob:')) return authorizedBlobUrls.has(raw);
    const url = new URL(raw, origin);
    if (url.origin !== origin || url.username || url.password) return false;
    return ALLOWED_WORKER_PATHS.some((pattern) => pattern.test(url.pathname));
  } catch {
    return false;
  }
}

function isNymWorkerBlobParts(parts: readonly BlobPart[] | undefined, options?: BlobPropertyBag): boolean {
  if (!Array.isArray(parts) || parts.length === 0) return false;
  const mime = (options?.type ?? '').toLowerCase();
  if (mime !== '' && !mime.includes('javascript')) return false;
  let totalLen = 0;
  let hasLoaderHeader = false;
  let hasSmolmixMarker = false;
  for (const part of parts) {
    if (typeof part === 'string') {
      totalLen += part.length;
      if (!hasLoaderHeader && part.slice(0, 256).includes('_loadWasmModule')) hasLoaderHeader = true;
      if (!hasSmolmixMarker && part.includes('smolmix')) hasSmolmixMarker = true;
    } else if (part instanceof ArrayBuffer) {
      totalLen += part.byteLength;
    } else if (ArrayBuffer.isView(part)) {
      totalLen += part.byteLength;
    } else if (part instanceof Blob) {
      totalLen += part.size;
    }
  }
  return hasLoaderHeader && hasSmolmixMarker && totalLen > 1_000_000;
}

function safeTargetLabel(input: unknown): string {
  if (input instanceof Request) return input.url;
  return String(input).slice(0, 200);
}

export function installDirectGuard(options: DirectGuardOptions = {}): void {
  const notifyBlocked = (vector: GuardVector, input: unknown): never => {
    options.onBlocked?.(vector, safeTargetLabel(input));
    throw new Error('DIRECT_TRANSPORT_BLOCKED');
  };

  // 1. Lock globalThis.fetch + harvest Nym gateway hosts from validator.nymtech.net responses
  const originalFetch = globalThis.fetch.bind(globalThis);
  Object.defineProperty(globalThis, 'fetch', {
    configurable: false,
    writable: false,
    value: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (!directAllowed(input, location.origin)) notifyBlocked('fetch', input);
      const response = await originalFetch(input, init);
      try {
        const reqUrl = new URL(input instanceof Request ? input.url : String(input), location.origin);
        if (reqUrl.origin === 'https://validator.nymtech.net' && response.ok) {
          void response.clone().text().then(harvestNymTopologyText).catch((): void => {});
        }
      } catch { /* ignore harvest errors */ }
      return response;
    },
  });

  // 2. Lock XMLHttpRequest.prototype.open
  if (typeof XMLHttpRequest !== 'undefined') {
    const originalOpen = XMLHttpRequest.prototype.open;
    Object.defineProperty(XMLHttpRequest.prototype, 'open', {
      configurable: false,
      writable: false,
      value: function (
        this: XMLHttpRequest,
        method: string,
        url: string | URL,
        async = true,
        username?: string | null,
        password?: string | null,
      ): void {
        if (!directAllowed(url, location.origin)) notifyBlocked('xhr', url);
        originalOpen.call(this, method, url, async, username, password);
      },
    });
  }

  // 3. Lock navigator.sendBeacon
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    const originalBeacon = navigator.sendBeacon.bind(navigator);
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: false,
      writable: false,
      value: (url: string | URL, data?: BodyInit | null): boolean => {
        if (!directAllowed(url, location.origin)) notifyBlocked('beacon', url);
        return originalBeacon(url, data);
      },
    });
  }

  // 4. Lock EventSource (SSE)
  if (typeof EventSource !== 'undefined') {
    const OriginalEventSource = EventSource;
    const GuardedEventSource = function (this: unknown, url: string | URL, init?: EventSourceInit): EventSource {
      if (!directAllowed(url, location.origin)) notifyBlocked('eventsource', url);
      return new OriginalEventSource(url, init);
    } as unknown as typeof EventSource;
    Object.defineProperty(globalThis, 'EventSource', {
      configurable: false,
      writable: false,
      value: GuardedEventSource,
    });
  }

  // 5. Lock RTCPeerConnection (prevents WebRTC STUN/TURN real-IP leaks outside mixnet)
  for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection'] as const) {
    if (key in globalThis) {
      const BlockedRtc = function (): never {
        return notifyBlocked('webrtc', 'webrtc://stun-turn-blocked');
      };
      Object.defineProperty(globalThis, key, {
        configurable: false,
        writable: false,
        value: BlockedRtc,
      });
    }
  }

  // 6. Lock WebSocket (topology/Nym-port allowlist only; blocks RPC/echo/arbitrary wss:)
  if (typeof WebSocket !== 'undefined') {
    const OriginalWebSocket = WebSocket;
    class GuardedWebSocket extends OriginalWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        if (!wsAllowed(url, location.origin)) notifyBlocked('websocket', url);
        const parsed = new URL(String(url), location.origin);
        const topologyVerified = learnedNymGatewayHosts.has(parsed.hostname.toLowerCase());
        super(url, protocols);
        if (parsed.protocol === 'wss:') {
          options.onWebSocket?.(parsed.origin, { origin: parsed.origin, topologyVerified });
        }
      }
    }
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: false,
      writable: false,
      value: GuardedWebSocket,
    });
  }

  // 7. Lock WebTransport (HTTP/3 QUIC bypass vector)
  if ('WebTransport' in globalThis) {
    const BlockedWebTransport = function (url?: unknown): never {
      return notifyBlocked('webtransport', url ?? 'webtransport://blocked');
    };
    Object.defineProperty(globalThis, 'WebTransport', {
      configurable: false,
      writable: false,
      value: BlockedWebTransport,
    });
  }

  // 8. Lock Workers (SharedWorker + ServiceWorker + unauthorized blob:/script Workers)
  const authorizedBlobs = new WeakSet<Blob>();
  const authorizedBlobUrls = new Set<string>();
  if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const OriginalBlob = Blob;
    class GuardedBlob extends OriginalBlob {
      constructor(parts?: BlobPart[], opts?: BlobPropertyBag) {
        super(parts, opts);
        if (isNymWorkerBlobParts(parts, opts)) authorizedBlobs.add(this);
      }
    }
    Object.defineProperty(globalThis, 'Blob', {
      configurable: false,
      writable: false,
      value: GuardedBlob,
    });
    const originalCreateObjectURL = URL.createObjectURL.bind(URL);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: false,
      writable: false,
      value: (obj: Blob | MediaSource): string => {
        const href = originalCreateObjectURL(obj);
        if (obj instanceof Blob && authorizedBlobs.has(obj)) authorizedBlobUrls.add(href);
        return href;
      },
    });
    const originalRevokeObjectURL = URL.revokeObjectURL.bind(URL);
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: false,
      writable: false,
      value: (href: string): void => {
        authorizedBlobUrls.delete(href);
        originalRevokeObjectURL(href);
      },
    });
  }
  if (typeof Worker !== 'undefined') {
    const OriginalWorker = Worker;
    class GuardedWorker extends OriginalWorker {
      constructor(scriptURL: string | URL, opts?: WorkerOptions) {
        if (!workerScriptAllowed(scriptURL, location.origin, authorizedBlobUrls)) {
          notifyBlocked('worker', scriptURL);
        }
        super(scriptURL, opts);
      }
    }
    Object.defineProperty(globalThis, 'Worker', {
      configurable: false,
      writable: false,
      value: GuardedWorker,
    });
  }
  if ('SharedWorker' in globalThis) {
    const BlockedSharedWorker = function (url?: unknown): never {
      return notifyBlocked('worker', url ?? 'sharedworker://blocked');
    };
    Object.defineProperty(globalThis, 'SharedWorker', {
      configurable: false,
      writable: false,
      value: BlockedSharedWorker,
    });
  }
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker) {
    try {
      Object.defineProperty(navigator.serviceWorker, 'register', {
        configurable: false,
        writable: false,
        value: async (scriptURL?: unknown): Promise<never> => notifyBlocked('worker', scriptURL ?? 'serviceworker://blocked'),
      });
    } catch { /* non-configurable in restricted environments */ }
  }

  // 9. Lock iframe creation & contentWindow extraction (blocks about:blank iframe realm escape)
  if (typeof Document !== 'undefined' && typeof Document.prototype.createElement === 'function') {
    const originalCreateElement = Document.prototype.createElement;
    Object.defineProperty(Document.prototype, 'createElement', {
      configurable: false,
      writable: false,
      value: function (this: Document, tagName: string, opts?: ElementCreationOptions): HTMLElement {
        if (String(tagName).toLowerCase() === 'iframe') notifyBlocked('iframe', 'iframe://createElement');
        return originalCreateElement.call(this, tagName, opts);
      },
    });
    const originalCreateElementNS = Document.prototype.createElementNS;
    Object.defineProperty(Document.prototype, 'createElementNS', {
      configurable: false,
      writable: false,
      value: function (this: Document, ns: string | null, qualifiedName: string, opts?: ElementCreationOptions): Element {
        if (String(qualifiedName).toLowerCase().endsWith('iframe')) notifyBlocked('iframe', 'iframe://createElementNS');
        return originalCreateElementNS.call(this, ns, qualifiedName, opts);
      },
    });
  }
  if (typeof HTMLIFrameElement !== 'undefined') {
    for (const prop of ['contentWindow', 'contentDocument'] as const) {
      try {
        Object.defineProperty(HTMLIFrameElement.prototype, prop, {
          configurable: false,
          get: (): never => notifyBlocked('iframe', `iframe://${prop}`),
        });
      } catch { /* ignore if non-configurable */ }
    }
  }
}
