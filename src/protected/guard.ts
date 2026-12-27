export function directAllowed(input: string | URL | Request, origin: string): boolean {
  const url = new URL(input instanceof Request ? input.url : String(input), origin);
  return !url.username && !url.password && (url.origin === origin || url.origin === 'https://validator.nymtech.net');
}

export function installDirectGuard(): void {
  const originalFetch = globalThis.fetch.bind(globalThis);
  Object.defineProperty(globalThis, 'fetch', { configurable: false, writable: false,
    value: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (!directAllowed(input, location.origin)) throw new Error('DIRECT_TRANSPORT_BLOCKED');
      return await originalFetch(input, init);
    },
  });
  const originalOpen = XMLHttpRequest.prototype.open;
  Object.defineProperty(XMLHttpRequest.prototype, 'open', { configurable: false, writable: false,
    value: function (this: XMLHttpRequest, method: string, url: string | URL, async = true, username?: string | null, password?: string | null): void {
      if (!directAllowed(url, location.origin)) throw new Error('DIRECT_TRANSPORT_BLOCKED');
      originalOpen.call(this, method, url, async, username, password);
    },
  });
}
