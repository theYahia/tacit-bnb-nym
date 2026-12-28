export type GuardVector = 'fetch' | 'xhr' | 'beacon' | 'eventsource' | 'websocket' | 'webrtc';

export interface DirectGuardOptions {
  readonly onBlocked?: (vector: GuardVector, target: string) => void;
  readonly onWebSocket?: (gatewayOrigin: string) => void;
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
]);

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

export function directAllowed(input: string | URL | Request, origin: string): boolean {
  try {
    const url = new URL(input instanceof Request ? input.url : String(input), origin);
    return !url.username && !url.password && (url.origin === origin || url.origin === 'https://validator.nymtech.net');
  } catch {
    return false;
  }
}

export function wsAllowed(input: string | URL, origin: string): boolean {
  try {
    const url = new URL(String(input), origin);
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    if (BLOCKED_WS_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix))) return false;
    if (url.protocol === 'wss:') return true;
    if (url.protocol === 'ws:') {
      const originUrl = new URL(origin);
      return isLoopbackHost(host) && isLoopbackHost(originUrl.hostname.toLowerCase()) && url.host === originUrl.host;
    }
    return false;
  } catch {
    return false;
  }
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

  // 1. Lock globalThis.fetch
  const originalFetch = globalThis.fetch.bind(globalThis);
  Object.defineProperty(globalThis, 'fetch', {
    configurable: false,
    writable: false,
    value: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (!directAllowed(input, location.origin)) notifyBlocked('fetch', input);
      return await originalFetch(input, init);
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

  // 6. Lock WebSocket (block insecure ws: and RPC/echo wss:, audit Nym gateway wss:)
  if (typeof WebSocket !== 'undefined') {
    const OriginalWebSocket = WebSocket;
    class GuardedWebSocket extends OriginalWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        if (!wsAllowed(url, location.origin)) notifyBlocked('websocket', url);
        const parsed = new URL(String(url), location.origin);
        super(url, protocols);
        if (parsed.protocol === 'wss:') options.onWebSocket?.(parsed.origin);
      }
    }
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: false,
      writable: false,
      value: GuardedWebSocket,
    });
  }
}
