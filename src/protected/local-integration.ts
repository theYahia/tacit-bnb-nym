// Compile-time-gated browser adapter for the LOCAL_INTEGRATION build. In the
// default (chain97-blocked) build the integration flag is 'false' and nothing is
// activated by URL parameters or browser storage: the flag is a Vite `define`
// substitution, not a runtime input. In the local build the adapter qualifies the
// loopback relay against chain1337 + exact pool + release identity, then drives
// typed submit/reconcile through the relay. The browser never obtains Anvil RPC,
// accounts, a gas key or raw signed bytes.

import { createRelayClient } from './relay-client.ts';
import type { RelayClient } from './relay-client.ts';
import type { LoopbackRelayPayload } from './loopback-relay.ts';

declare const __PPD_LOCAL_INTEGRATION__: string;
declare const __PPD_LOCAL_RELEASE_HASH__: string;

export const LOCAL_INTEGRATION_CHAIN_ID = '1337' as const;

export interface LocalConfig {
  readonly chainId: string;
  readonly pool: string;
  readonly release: string;
}

export type LocalIntegrationState =
  | { readonly qualified: true; readonly chainId: '1337'; readonly pool: string;
      readonly release: string; readonly bound: string; readonly relay: RelayClient }
  | { readonly qualified: false; readonly reason: string };

export interface LocalIntegrationOptions {
  readonly enabled: boolean;
  readonly releaseHash: string;
  readonly readConfig: () => Promise<LocalConfig | null>;
  readonly client: RelayClient;
}

const POOL = /^0x[0-9a-f]{40}$/;

function isLoopbackBound(bound: string): boolean {
  return bound === '127.0.0.1' || bound === 'localhost';
}

function parseConfig(value: unknown): LocalConfig | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  if (typeof fields.chainId !== 'string' || typeof fields.pool !== 'string' || typeof fields.release !== 'string') return null;
  return { chainId: fields.chainId, pool: fields.pool, release: fields.release };
}

export async function qualifyLocalIntegration(options: LocalIntegrationOptions): Promise<LocalIntegrationState> {
  if (!options.enabled) return { qualified: false, reason: 'LOCAL_INTEGRATION_NOT_IN_BUILD' };
  let config: LocalConfig | null;
  try { config = parseConfig(await options.readConfig()); } catch { return { qualified: false, reason: 'LOCAL_CONFIG_UNAVAILABLE' }; }
  if (config === null) return { qualified: false, reason: 'LOCAL_CONFIG_UNAVAILABLE' };
  if (config.chainId !== LOCAL_INTEGRATION_CHAIN_ID) return { qualified: false, reason: 'LOCAL_CHAIN_MISMATCH' };
  if (!POOL.test(config.pool) || /^0x0{40}$/.test(config.pool)) return { qualified: false, reason: 'LOCAL_POOL_INVALID' };
  if (config.release !== options.releaseHash) return { qualified: false, reason: 'LOCAL_RELEASE_MISMATCH' };
  let capabilities;
  try { capabilities = await options.client.capabilities(); } catch { return { qualified: false, reason: 'LOCAL_RELAY_UNAVAILABLE' }; }
  if (capabilities.chainId !== LOCAL_INTEGRATION_CHAIN_ID) return { qualified: false, reason: 'LOCAL_CHAIN_MISMATCH' };
  if (capabilities.pool !== config.pool.toLowerCase()) return { qualified: false, reason: 'LOCAL_POOL_MISMATCH' };
  if (!isLoopbackBound(capabilities.bound)) return { qualified: false, reason: 'LOCAL_BOUND_NOT_LOOPBACK' };
  return { qualified: true, chainId: '1337', pool: capabilities.pool, release: config.release, bound: capabilities.bound, relay: options.client };
}

export function localIntegrationEnabled(): boolean {
  return typeof __PPD_LOCAL_INTEGRATION__ === 'string' && __PPD_LOCAL_INTEGRATION__ === 'true';
}

async function readLocalConfig(): Promise<LocalConfig | null> {
  const response = await fetch('/local/config', { method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store' });
  if (!response.ok) return null;
  return parseConfig(await response.json());
}

export async function createLocalIntegration(): Promise<LocalIntegrationState> {
  if (!localIntegrationEnabled()) return { qualified: false, reason: 'LOCAL_INTEGRATION_NOT_IN_BUILD' };
  // __PPD_LOCAL_RELEASE_HASH__ already carries the '0x' prefix (Vite define).
  const releaseHash = __PPD_LOCAL_RELEASE_HASH__;
  return await qualifyLocalIntegration({ enabled: true, releaseHash, readConfig: readLocalConfig, client: createRelayClient() });
}

function word(value: bigint): string { return value.toString(16).padStart(64, '0'); }

// Reconstructs the fixed transact head word-for-word so the relay's calldata
// binding accepts it. This is the transport smoke payload only: structurally
// valid and proof-bound, but with synthetic public signals — no real note, value,
// proof or privacy claim.
export function buildBoundCalldata(input: {
  readonly kind: 'payment' | 'exit';
  readonly recipient: string;
  readonly amountWei: string;
  readonly feeWei: string;
  readonly publicSignals: readonly string[];
}): string {
  const limbs = '0'.repeat(8 * 64);
  const signals = input.publicSignals.map((signal) => word(BigInt(signal))).join('');
  const recipientWord = input.kind === 'payment' ? '0'.repeat(64) : '0'.repeat(24) + input.recipient.toLowerCase().slice(2);
  const extAmountWord = input.kind === 'payment' ? word(0n) : word((1n << 256n) - BigInt(input.amountWei));
  return '0xabca2b04' + limbs + signals + recipientWord + extAmountWord + word(0n) + word(BigInt(input.feeWei)) + word(800n) + word(832n);
}

export function buildLocalTransportSmoke(pool: string): LoopbackRelayPayload {
  if (!POOL.test(pool) || /^0x0{40}$/.test(pool)) throw new Error('LOCAL_POOL_INVALID');
  const publicSignals = Object.freeze(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']);
  const recipient = 'bp1' + 'q'.repeat(156);
  const amountWei = '700';
  const feeWei = '0';
  const calldata = buildBoundCalldata({ kind: 'payment', recipient, amountWei, feeWei, publicSignals });
  return Object.freeze({ kind: 'payment' as const, pool: pool.toLowerCase(), recipient, amountWei, feeWei,
    extDataHash: '0x' + '22'.repeat(32), publicSignals, calldata, expiration: '999' });
}
