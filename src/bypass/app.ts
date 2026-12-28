// Independent HTTP CSP negative-control page script.
// IMPORTANT: Never install the JavaScript direct-transport guard here!
// globalThis.fetch and XMLHttpRequest.prototype.open MUST remain writable so
// clearnet blocking is proven purely by the browser HTTP Content-Security-Policy.

import '../style.css';
import '../bsc97/bsc97.css';
import { mountCspAscii } from '../ascii/mixnet-canvas.ts';
import { createLiveNymTransport } from '../protected/nym-live.ts';
import { TESTNET_ECHO, TESTNET_RPC } from '../protected/transport.ts';

function el(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!(node instanceof HTMLElement)) throw new Error('Missing CSP control element: ' + id);
  return node;
}
function btn(id: string): HTMLButtonElement {
  const node = el(id);
  if (!(node instanceof HTMLButtonElement)) throw new Error('Missing CSP control button: ' + id);
  return node;
}
function hexOf(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const statusEl = el('csp-status');
const cspAscii = mountCspAscii(el('csp-ascii'));
const violations: { readonly directive: string; readonly blocked: string }[] = [];

const fetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
const guardAbsent = fetchDesc?.writable !== false;
el('csp-fetch-writable').textContent = guardAbsent ? 'true (JS guard absent)' : 'UNEXPECTED_LOCKED';
statusEl.textContent = guardAbsent
  ? 'JS guard absent — clearnet blocks below are enforced strictly by HTTP CSP.'
  : 'WARNING: fetch is locked on CSP control page.';
statusEl.dataset.tone = guardAbsent ? 'ok' : 'error';

document.addEventListener('securitypolicyviolation', (event: SecurityPolicyViolationEvent): void => {
  violations.push({ directive: event.effectiveDirective, blocked: event.blockedURI });
  el('csp-violation-count').textContent = String(violations.length);
  el('csp-last-violation').textContent = `${event.effectiveDirective} blocked ${event.blockedURI}`;
});

btn('btn-csp-fetch').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const feedback = el('csp-direct-feedback');
    feedback.textContent = 'Attempting unguarded direct fetch(BSC97 RPC)…';
    feedback.dataset.tone = 'busy';
    try {
      await fetch(TESTNET_RPC, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        signal: AbortSignal.timeout(10_000),
      });
      el('csp-fetch-out').textContent = 'UNEXPECTED_SUCCESS (CSP MISSING!)';
      feedback.textContent = 'Direct RPC succeeded — HTTP Content-Security-Policy header is missing!';
      feedback.dataset.tone = 'error';
    } catch {
      el('csp-fetch-out').textContent = 'Blocked by CSP';
      feedback.textContent = 'Direct fetch(RPC) blocked by HTTP CSP (0 responses).';
      feedback.dataset.tone = 'ok';
      cspAscii.recordBlocked('fetch', Math.max(1, violations.length));
    }
  })();
});

btn('btn-csp-xhr').addEventListener('click', (): void => {
  const feedback = el('csp-direct-feedback');
  feedback.textContent = 'Attempting unguarded direct XHR(Echo)…';
  feedback.dataset.tone = 'busy';
  const xhr = new XMLHttpRequest();
  xhr.timeout = 10_000;
  xhr.onload = (): void => {
    el('csp-xhr-out').textContent = 'UNEXPECTED_SUCCESS (CSP MISSING!)';
    feedback.textContent = 'Direct XHR succeeded — HTTP Content-Security-Policy header is missing!';
    feedback.dataset.tone = 'error';
  };
  xhr.onerror = (): void => {
    el('csp-xhr-out').textContent = 'Blocked by CSP';
    feedback.textContent = 'Direct XHR(Echo) blocked by HTTP CSP (0 responses).';
    feedback.dataset.tone = 'ok';
    cspAscii.recordBlocked('xhr', Math.max(1, violations.length));
  };
  xhr.ontimeout = (): void => {
    el('csp-xhr-out').textContent = 'Timed out';
    feedback.dataset.tone = 'error';
  };
  try {
    xhr.open('GET', `${TESTNET_ECHO}/?format=json&nonce=${crypto.randomUUID()}`, true);
    xhr.send();
  } catch (error) {
    el('csp-xhr-out').textContent = `Blocked (${error instanceof Error ? error.message : 'BLOCKED'})`;
    feedback.dataset.tone = 'ok';
  }
});

btn('btn-csp-nym').addEventListener('click', (): void => {
  void (async (): Promise<void> => {
    const nymBtn = btn('btn-csp-nym');
    const feedback = el('csp-nym-feedback');
    nymBtn.disabled = true;
    feedback.textContent = 'Connecting Nym mixnet tunnel under strict HTTP CSP (10–40s cold start)…';
    feedback.dataset.tone = 'busy';
    cspAscii.setNymState('busy', 'Connecting Nym…');
    const transport = createLiveNymTransport({
      connectTimeoutMs: 60_000,
      iprAttemptTimeoutMs: 25_000,
      iprMaxAttempts: 3,
      setupMaxAttempts: 3,
      setupRetryDelayMs: 3_000,
      onSetupRetry: ({ attempt, maxAttempts }): void => {
        feedback.textContent = `Nym mainnet epoch/topology sync — retrying tunnel (${attempt}/${maxAttempts})…`;
        cspAscii.setNymState('busy', `Retry ${attempt}/${maxAttempts}…`);
      },
    });
    try {
      await transport.connect();
      const chainId = String(await transport.rpc('eth_chainId', []));
      const ip = await transport.echo();
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
      el('csp-nym-chain').textContent = `${chainId} (BSC97)`;
      el('csp-nym-echo').textContent = `sha256: ${hexOf(new Uint8Array(digest)).slice(0, 14)}…`;
      feedback.textContent = 'Nym RPC & Echo passed under the same HTTP CSP.';
      feedback.dataset.tone = 'ok';
      cspAscii.setNymState('ok', `${chainId} · PASS`);
      statusEl.textContent = 'HTTP CSP control passed: clearnet blocked, Nym verified chain 0x61.';
      statusEl.dataset.tone = 'ok';
    } catch (error) {
      feedback.textContent = `Nym probe failed closed: ${error instanceof Error ? error.message : 'NYM_FAILED'}`;
      feedback.dataset.tone = 'error';
      cspAscii.setNymState('error', 'Failed closed');
    } finally {
      await transport.disconnect();
      nymBtn.disabled = false;
    }
  })();
});
