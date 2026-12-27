import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Browser, LaunchOptions } from 'playwright';

async function ensureWritableDir(dir: string): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function launchHeadlessBrowser(options: LaunchOptions = {}): Promise<Browser> {
  const channel = options.channel ?? (process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'));
  const baseEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env ?? process.env)) {
    if (value !== undefined) baseEnv[key] = String(value);
  }

  let tempConfigHome: string | undefined;
  const existingConfigHome = baseEnv.CHROME_CONFIG_HOME && baseEnv.CHROME_CONFIG_HOME.length > 0
    ? baseEnv.CHROME_CONFIG_HOME
    : undefined;

  if (!existingConfigHome || !(await ensureWritableDir(existingConfigHome))) {
    tempConfigHome = await mkdtemp(join(tmpdir(), 'pw-chrome-cfg-'));
    baseEnv.CHROME_CONFIG_HOME = tempConfigHome;
  }

  const cleanup = async (): Promise<void> => {
    if (!tempConfigHome) return;
    const dir = tempConfigHome;
    tempConfigHome = undefined;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const browser = await chromium.launch({
      headless: true,
      ...options,
      channel,
      env: baseEnv,
    });
    const originalClose = browser.close.bind(browser);
    browser.close = async (closeOptions?: Parameters<Browser['close']>[0]): Promise<void> => {
      try {
        await originalClose(closeOptions);
      } finally {
        await cleanup();
      }
    };
    return browser;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
