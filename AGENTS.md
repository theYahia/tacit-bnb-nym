# AGENTS.md — bnb-nym-demo

## Browser / Playwright Launch Invariant
- Always launch Playwright Chromium/Chrome via `launchHeadlessBrowser()` from `scripts/playwright-chrome.ts` (or pass a writable `CHROME_CONFIG_HOME` in `env`).
- Never call raw `chromium.launch({ channel: 'chrome', headless: true })` without `CHROME_CONFIG_HOME`: inside agent sandboxes where `~/.config` is mounted read-only, Chrome aborts with `SIGTRAP` (`chrome_crashpad_handler: --database is required`).

## Verification
- Typecheck: `npm run typecheck`
- Tests: `npm test` / `npm run test:ui`
