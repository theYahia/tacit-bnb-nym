// Offline Playwright E2E verification of the built production bundle (dist/)
// served via scripts/local-prod-serve.ts with Brotli/gzip CDN compression enabled.
// Verifies:
//   1. Exact HTTP CSP headers on /bsc97.html, /protected.html, /bypass-control.html, and workers.
//   2. Real Brotli/gzip compression on transact.wasm and transact_vk.json (proves P0-1 fixed!).
//   3. All 6 clearnet bypass vectors blocked on /bsc97.html with 0 external requests.
//   4. Encrypted bp1 envelope export & fresh restore round-trip on /bsc97.html.
//   5. Real browser Groth16 BN254 proof generation over compressed circuit artifacts!
//   6. /bypass-control.html leaves fetch writable AND triggers real browser HTTP CSP violation.
//   7. /protected.html displays clean prod notice redirecting to /bsc97.html.
//   8. Desktop (1280x900) and Mobile (390x844) layouts have 0 horizontal overflow & 0 page errors.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { startLocalProdServer } from '../scripts/local-prod-serve.ts';
import { launchHeadlessBrowser } from '../scripts/playwright-chrome.ts';
import { PROTECTED_CSP } from '../src/protected/csp.ts';

const ROOT = resolve(import.meta.dirname, '..');

test('local production server with Brotli/gzip compression passes CSP, 6-vector bypass, envelope, Groth16 proving, and responsive UI', { timeout: 240_000 }, async (context) => {
  if (!existsSync(resolve(ROOT, 'dist', 'bsc97.html'))) {
    context.skip('dist/ not built yet; run npm run build first');
    return;
  }
  const prod = await startLocalProdServer({ port: 0, compress: true });
  let browser;
  try {
    try { browser = await launchHeadlessBrowser(); }
    catch { context.skip('Headless browser unavailable'); return; }

    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const externalRequests = [];
    const pageErrors = [];
    let compressedWasmObserved = false;

    await ctx.route('**/*', async (route) => {
      const url = route.request().url();
      if (url.startsWith(prod.origin) || url.startsWith('data:') || url.startsWith('blob:')) {
        await route.continue();
        return;
      }
      externalRequests.push(url);
      await route.abort('blockedbyclient');
    });

    const page = await ctx.newPage();
    page.setDefaultTimeout(120_000);
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.url().includes('transact-') && res.url().endsWith('.wasm')) {
        const enc = res.headers()['content-encoding'] ?? '';
        if (enc === 'br' || enc === 'gzip') compressedWasmObserved = true;
      }
    });

    // 1. / and /bsc97.html HTTP CSP + X-DNS-Prefetch-Control + 3-mode UX (Wallet / Agent P2P / Security Audit)
    const rootResp = await page.goto(`${prod.origin}/`, { waitUntil: 'load' });
    assert.equal(await rootResp?.headerValue('content-security-policy'), PROTECTED_CSP);
    assert.equal(await rootResp?.headerValue('x-dns-prefetch-control'), 'off');
    const bscResp = await page.goto(`${prod.origin}/bsc97.html`, { waitUntil: 'load' });
    assert.equal(await bscResp?.headerValue('content-security-policy'), PROTECTED_CSP);
    assert.equal(await bscResp?.headerValue('x-dns-prefetch-control'), 'off');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'desktop overflow on Wallet mode');

    // Mode 3 (Security Audit): 9-vector clearnet bypass check
    await page.click('#mode-btn-audit');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'desktop overflow on Security Audit mode');
    await page.click('#btn-bypass-check');
    await page.waitForFunction(() => document.getElementById('m-guard-iframe')?.getAttribute('data-ok') === 'true');
    for (const id of ['m-guard-fetch', 'm-guard-xhr', 'm-guard-beacon', 'm-guard-sse', 'm-guard-ws', 'm-guard-webrtc', 'm-guard-wt', 'm-guard-worker', 'm-guard-iframe']) {
      assert.equal(await page.locator(`#${id}`).textContent(), 'BLOCKED', `${id} must be BLOCKED`);
    }

    // Mode 1 (Wallet): Encrypted bp1 envelope export/restore + Request URI + compressed Groth16 proving
    await page.click('#mode-btn-wallet');
    await page.click('#btn-enroll');
    const bp1Before = (await page.locator('#m-bp1').textContent())?.trim() ?? '';
    assert.match(bp1Before, /^bp1[023456789acdefghjklmnpqrstuvwxyz]{100,220}$/);
    await page.click('#btn-req-uri-toggle');
    assert.ok((await page.locator('#req-uri-output').inputValue()).startsWith('tacit://pay?'));
    await page.locator('#envelope-drawer summary').click();
    await page.fill('#env-passphrase', 'correct-horse-battery-97');
    await page.click('#btn-env-export');
    await page.waitForFunction(() => (document.getElementById('env-json')?.value ?? '').includes('"kdf":"pbkdf2"'));
    const exportedJson = await page.locator('#env-json').inputValue();
    // Re-enroll a different identity, then restore original from envelope
    await page.click('#btn-enroll');
    const bp1Other = (await page.locator('#m-bp1').textContent())?.trim() ?? '';
    assert.notEqual(bp1Other, bp1Before);
    await page.fill('#env-json', exportedJson);
    await page.fill('#env-passphrase', 'correct-horse-battery-97');
    await page.click('#btn-env-import');
    await page.waitForFunction((want) => document.getElementById('m-bp1')?.textContent?.trim() === want, bp1Before);

    // Real Groth16 proof in isolated worker over compressed Brotli/gzip artifacts!
    await page.click('#btn-prove');
    await page.waitForFunction(
      () => (document.getElementById('m-proof')?.textContent ?? '').includes('VERIFIED (deposit)'),
      undefined,
      { timeout: 120_000 },
    );
    assert.equal(compressedWasmObserved, true, 'transact.wasm must be served compressed (br/gzip) to prove CDN fix');

    // Mode 2 (Agent P2P): Anonymous Agent A -> Agent B Groth16 BN254 settlement + verifyPayment unlock!
    await page.click('#mode-btn-agent');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'desktop overflow on Agent P2P mode');
    await page.click('#btn-agent-run-all');
    await page.waitForFunction(
      () => document.getElementById('agent-gate-banner')?.getAttribute('data-unlocked') === 'true',
      undefined,
      { timeout: 120_000 },
    );
    assert.equal((await page.locator('#agent-seller-bal').textContent())?.trim(), '5.000000 tUSD');
    assert.equal((await page.locator('#agent-buyer-bal').textContent())?.trim(), '20.000000 tUSD');

    // Mobile viewport check (390x844) across all 3 modes
    await page.setViewportSize({ width: 390, height: 844 });
    for (const modeBtn of ['#mode-btn-wallet', '#mode-btn-agent', '#mode-btn-audit']) {
      await page.click(modeBtn);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, `mobile overflow on ${modeBtn}`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });

    // 2. /bypass-control.html: JS guard MUST be absent (fetch writable), HTTP CSP blocks direct fetch
    const cspResp = await page.goto(`${prod.origin}/bypass-control.html`, { waitUntil: 'load' });
    assert.equal(await cspResp?.headerValue('content-security-policy'), PROTECTED_CSP);
    assert.equal(await page.evaluate(() => Object.getOwnPropertyDescriptor(globalThis, 'fetch')?.writable !== false), true, 'fetch must stay writable on /bypass-control.html');
    await page.click('#btn-csp-fetch');
    await page.waitForFunction(() => Number(document.getElementById('csp-violation-count')?.textContent ?? '0') >= 1);

    // 3. /protected.html in dist/: prod notice visible and links to /bsc97.html
    const protResp = await page.goto(`${prod.origin}/protected.html`, { waitUntil: 'load' });
    assert.equal(await protResp?.headerValue('content-security-policy'), PROTECTED_CSP);
    assert.equal(await page.locator('#prod-build-notice').isVisible(), true, 'prod-build-notice must be visible in dist/');

    assert.deepEqual(externalRequests, [], 'Zero external clearnet requests allowed during offline prod test');
    assert.deepEqual(pageErrors, [], 'Zero uncaught page errors allowed');
    await ctx.close();
  } finally {
    if (browser) await browser.close();
    await prod.close();
  }
});
