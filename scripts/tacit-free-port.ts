import { createServer } from 'node:net';
import { once } from 'node:events';
import type { Server } from 'node:net';

// Returns a loopback TCP port that was free at the time of the call by binding
// an ephemeral socket and releasing it. There is a small race between release
// and reuse; callers that need a guaranteed-occupied check (anvil, the local
// launcher) re-verify before binding. Used by tests to avoid colliding with
// foreign preview launchers on fixed ports.
export async function getFreePort(): Promise<number> {
  const server: Server = createServer();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('FREE_PORT_UNAVAILABLE');
    return address.port;
  } finally {
    await server[Symbol.asyncDispose]();
  }
}
