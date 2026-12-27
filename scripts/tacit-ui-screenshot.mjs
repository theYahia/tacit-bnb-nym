// Visual-evidence capture for the LOCAL_INTEGRATION preview (UI styling only).
// Connects to an already-running tacit-local-launcher (built dist-local), verifies
// chain1337 qualification + truthful Nym-disconnected status, enrolls the local
// wallet with the "Open wallet" control, and saves desktop + mobile screenshots.
// No transaction, deposit, pay, withdraw or external operation is performed.
//
// Usage: node --experimental-strip-types scripts/tacit-ui-screenshot.mjs <http-port> <evidence-dir>

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const httpPort = Number(process.argv[2] ?? '18721');
const directory = process.argv[3];
if (!directory || !/^evidence\/[a-z0-9-]+$/.test(directory ?? '')) throw new Error('UI_SHOT_OUTPUT_REFUSED');
const origin = `http://127.0.0.1:${httpPort}`;
const url = `${origin}/protected.html`;
const results = [];
const errors = [];
let browser = null;
let failure = null;

async function capture(width, height, label) {
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(90000);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForFunction(() => {
      const panel = document.getElementById('local-lifecycle-panel');
      return panel !== null && !panel.hidden;
    }, undefined, { timeout: 120000 });
    const status = (await page.locator('#local-lifecycle-status').textContent())?.trim() ?? '';
    if (!status.includes('Qualified') || !status.includes('chain1337')) throw new Error('QUALIFIED_STATUS_MISSING');
    const hero = (await page.locator('.hero-status').textContent())?.trim() ?? '';
    if (!hero.includes('Nym disconnected')) throw new Error('NYM_DISCONNECTED_MISSING');

    await page.screenshot({ path: resolve(directory, `${label}-before.png`) });

    await page.locator('#ll-enroll').click();
    await page.waitForFunction(() => (document.getElementById('ll-address')?.textContent ?? '').includes('bp1'), undefined, { timeout: 120000 });

    const address = (await page.locator('#ll-address').textContent())?.trim() ?? '';
    const receive = (await page.locator('#ll-receive-address').textContent())?.trim() ?? '';
    const balance = await page.locator('#ll-balance').getAttribute('data-v');

    await page.screenshot({ path: resolve(directory, `${label}-enrolled.png`) });
    await page.screenshot({ path: resolve(directory, `${label}-enrolled-full.png`), fullPage: true });

    results.push({ width, status, address, receive, balance, screenshots: [`${label}-before.png`, `${label}-enrolled.png`, `${label}-enrolled-full.png`] });
  } finally {
    await context.close();
  }
}

try {
  const root = resolve(import.meta.dirname, '..');
  await mkdir(resolve(root, directory), { recursive: true });
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  await capture(1280, 900, 'desktop');
  await capture(390, 844, 'mobile');
} catch (error) {
  failure = error instanceof Error ? error.message.slice(0, 500) : 'UI_SHOT_FAILURE';
} finally {
  if (browser) await browser.close();
  const receipt = {
    checkedAt: new Date().toISOString(),
    question: 'Does the redesigned wallet render with chain1337 qualified, Nym disconnected, and Open wallet -> bp1 receive on desktop and mobile?',
    status: failure === null && results.length === 2 ? 'PASS' : 'FAIL',
    origin,
    url,
    results,
    errors,
    failure,
    scope: 'Static visual evidence only. No deposit/pay/withdraw, no transaction, no external operation.',
  };
  await writeFile(resolve(process.cwd(), directory, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt, null, 2));
  process.exitCode = failure === null && results.length === 2 ? 0 : 1;
}
