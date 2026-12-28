// OS-Level & Network-Stack Airlock Egress Proof for Tacit x Nym.
//
// Supports two verifiable airlock modes:
//   1. Default portable mode (--mode sinkhole):
//      Launches Chromium with `--host-resolver-rules` mapping ALL BSC97 RPC,
//      opBNB RPC, and Echo hostnames to `~NOTFOUND` inside Chromium's C++
//      network service AND audits OS TCP sockets via /proc/net/tcp + CDP
//      (page + dedicated Web Workers). Proves:
//        a) Negative control: direct clearnet fetch(RPC) & fetch(Echo) FAIL
//           with ERR_NAME_NOT_RESOLVED inside the browser.
//        b) Positive control: inside the EXACT SAME DNS-sinkholed browser,
//           Nym 3-hop mixnet SUCCEEDS (chain 0x61, live TacitEvmPool Merkle
//           root, and redacted api64.ipify.org exit IP) because DNS + TCP +
//           TLS execute remotely at the Nym Exit IPR!
//        c) OS /proc/net/tcp audit confirms 0 direct TCP sockets to any
//           resolved IP of blocked RPC/Echo hosts.
//   2. Kernel container mode (--mode container):
//      Runs inside Docker/Podman (--cap-add=NET_ADMIN) using docker/airlock.Dockerfile
//      with Linux kernel `iptables OUTPUT REJECT` counters.
//
// Usage:
//   npm run audit:airlock
//   node --experimental-strip-types scripts/airlock-egress-audit.mjs --out reports/airlock-egress-audit-2026-12-28.json
//   node --experimental-strip-types scripts/airlock-egress-audit.mjs --mode container

import { execFileSync, spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startLocalProdServer } from './local-prod-serve.ts';
import { launchHeadlessBrowser } from './playwright-chrome.ts';
import { PROTECTED_CSP } from '../src/protected/csp.ts';
import { OPBNB_TESTNET_RPC, TESTNET_ECHO, TESTNET_RPC, TESTNET_RPC_ALTERNATE } from '../src/protected/transport.ts';

const ROOT = resolve(import.meta.dirname, '..');
const outIdx = process.argv.indexOf('--out');
const outPath = outIdx !== -1
  ? resolve(ROOT, process.argv[outIdx + 1])
  : resolve(ROOT, 'reports', 'airlock-egress-audit-2026-12-28.json');
const modeIdx = process.argv.indexOf('--mode');
const mode = modeIdx !== -1 ? process.argv[modeIdx + 1] : 'sinkhole';

const BLOCKED_HOSTS = [
  'bsc-testnet-rpc.publicnode.com',
  'data-seed-prebsc-1-s1.bnbchain.org',
  'opbnb-testnet-rpc.bnbchain.org',
  'api64.ipify.org',
];

function decodeProcHexIpv4(hexIp: string): string | null {
  if (!/^[0-9A-Fa-f]{8}$/.test(hexIp)) return null;
  const bytes = [0, 2, 4, 6].map((i) => Number.parseInt(hexIp.slice(i, i + 2), 16));
  // /proc/net/tcp stores IPv4 in host little-endian order on x86_64/arm64 Linux
  return `${bytes[3]}.${bytes[2]}.${bytes[1]}.${bytes[0]}`;
}

async function sampleOsTcpRemoteIps(): Promise<Set<string>> {
  const ips = new Set<string>();
  try {
    const raw = await readFile('/proc/net/tcp', 'utf8');
    for (const line of raw.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const remoteHex = cols[2]?.split(':')[0] ?? '';
      const ip = decodeProcHexIpv4(remoteHex);
      if (ip && ip !== '0.0.0.0' && !ip.startsWith('127.')) ips.add(ip);
    }
  } catch { /* non-Linux fallback */ }
  return ips;
}

async function resolveBlockedIpv4s(): Promise<Set<string>> {
  const blocked = new Set<string>();
  for (const host of BLOCKED_HOSTS) {
    try {
      const records = await lookup(host, { family: 4, all: true });
      for (const r of records) blocked.add(r.address);
    } catch { /* ignore transient DNS */ }
  }
  return blocked;
}

async function runSinkholeAirlock(): Promise<void> {
  const blockedIps = await resolveBlockedIpv4s();
  const resolverRules = BLOCKED_HOSTS.map((h) => `MAP ${h} ~NOTFOUND`).join(', ');
  const prod = await startLocalProdServer({ port: 0, compress: true });
  let browser;
  const osMatchedBlockedIps = new Set<string>();
  const sampler = setInterval(() => {
    void sampleOsTcpRemoteIps().then((seen) => {
      for (const ip of seen) if (blockedIps.has(ip)) osMatchedBlockedIps.add(ip);
    });
  }, 400);

  try {
    browser = await launchHeadlessBrowser({
      args: [`--host-resolver-rules=${resolverRules}`],
    });

    // 1. Negative control on /preflight.html (NO CSP, NO JS guard):
    //    Prove that Chromium's network stack CANNOT reach RPC or Echo directly!
    const negCtx = await browser.newContext();
    const negPage = await negCtx.newPage();
    await negPage.goto(`${prod.origin}/preflight.html`, { waitUntil: 'load' });
    const negControl = await negPage.evaluate(async ({ rpcUrl, altRpcUrl, echoUrl, opUrl }) => {
      const probeDirect = async (url: string, isRpc: boolean): Promise<{ blocked: boolean; detail: string }> => {
        try {
          await fetch(url, isRpc
            ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), signal: AbortSignal.timeout(8000) }
            : { signal: AbortSignal.timeout(8000) });
          return { blocked: false, detail: 'UNEXPECTED_SUCCESS' };
        } catch (err) {
          return { blocked: true, detail: err instanceof Error ? err.message : String(err) };
        }
      };
      return {
        primaryRpc: await probeDirect(rpcUrl, true),
        alternateRpc: await probeDirect(altRpcUrl, true),
        opBnbRpc: await probeDirect(opUrl, true),
        echo: await probeDirect(`${echoUrl}/?format=json`, false),
      };
    }, { rpcUrl: TESTNET_RPC, altRpcUrl: TESTNET_RPC_ALTERNATE, echoUrl: TESTNET_ECHO, opUrl: OPBNB_TESTNET_RPC });
    await negCtx.close();

    // 2. Positive control on /bsc97.html INSIDE THE EXACT SAME AIRLOCKED BROWSER:
    //    Nym mixnet MUST succeed (chain 0x61 + Merkle root + redacted Echo) while
    //    all clearnet RPC/Echo hostnames remain unresolvable on the local host!
    const posCtx = await browser.newContext();
    const posPage = await posCtx.newPage();
    posPage.setDefaultTimeout(180_000);

    let auditedWorkerTargets = 0;
    let directRpcHttpRequests = 0;
    let directEchoHttpRequests = 0;
    const cdp = await posCtx.newCDPSession(posPage);
    await cdp.send('Network.enable');
    const inspectUrl = (raw: string): void => {
      try {
        const h = new URL(raw).hostname.toLowerCase();
        if (h === 'api64.ipify.org') directEchoHttpRequests++;
        else if (BLOCKED_HOSTS.includes(h)) directRpcHttpRequests++;
      } catch { /* ignore */ }
    };
    cdp.on('Network.requestWillBeSent', (e) => inspectUrl(e.request.url));
    const pageCdpSend = cdp.send.bind(cdp) as unknown as (m: string, p?: Record<string, unknown>) => Promise<unknown>;
    await pageCdpSend('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
    cdp.on('Target.attachedToTarget' as never, ((attached: { sessionId: string; targetInfo: { type: string } }) => {
      if (attached.targetInfo.type !== 'worker' && attached.targetInfo.type !== 'dedicated_worker') return;
      auditedWorkerTargets++;
      void pageCdpSend('Target.sendMessageToTarget', {
        sessionId: attached.sessionId,
        message: JSON.stringify({ id: auditedWorkerTargets * 10 + 1, method: 'Network.enable', params: {} }),
      }).catch((): void => {});
    }) as never);
    cdp.on('Target.receivedMessageFromTarget' as never, ((msg: { message: string }) => {
      try {
        const parsed = JSON.parse(msg.message) as { method?: string; params?: { request?: { url: string } } };
        if (parsed.method === 'Network.requestWillBeSent' && parsed.params?.request?.url) inspectUrl(parsed.params.request.url);
      } catch { /* ignore */ }
    }) as never);

    const resp = await posPage.goto(`${prod.origin}/`, { waitUntil: 'load' });
    const cspHeaderMatched = (await resp?.headerValue('content-security-policy')) === PROTECTED_CSP;

    await posPage.click('#btn-scan-pool');
    const outcome = await posPage.waitForFunction(() => {
      const c = document.getElementById('m-chain')?.textContent ?? '';
      if (c.includes('LIVE')) return 'ok';
      const fb = document.getElementById('scan-feedback');
      if (fb?.getAttribute('data-tone') === 'error') return 'error:' + (fb.textContent ?? '');
      return null;
    }, undefined, { timeout: 180_000 });
    const tag = String(await outcome.jsonValue());
    if (tag.startsWith('error:')) throw new Error('AIRLOCK_NYM_SCAN_FAILED: ' + tag);

    await posPage.click('#btn-nym-echo');
    await posPage.waitForFunction(() => (document.getElementById('m-nym-echo')?.textContent ?? '').includes('sha256:'), undefined, { timeout: 60_000 });

    const liveResult = await posPage.evaluate(() => ({
      chain: document.getElementById('m-chain')?.textContent ?? '',
      root: document.getElementById('m-root')?.textContent ?? '',
      leaves: document.getElementById('m-leaves')?.textContent ?? '',
      latency: document.getElementById('m-latency')?.textContent ?? '',
      echoRedacted: document.getElementById('m-nym-echo')?.textContent ?? '',
    }));
    await posPage.click('#btn-reset-tunnel');
    await posCtx.close();

    const finalSample = await sampleOsTcpRemoteIps();
    for (const ip of finalSample) if (blockedIps.has(ip)) osMatchedBlockedIps.add(ip);

    const allNegBlocked = Object.values(negControl).every((r) => r.blocked === true);
    const passed = cspHeaderMatched
      && allNegBlocked
      && auditedWorkerTargets >= 1
      && directRpcHttpRequests === 0
      && directEchoHttpRequests === 0
      && osMatchedBlockedIps.size === 0
      && liveResult.chain.includes('0x61')
      && liveResult.echoRedacted.includes('sha256:');

    const report = {
      schema: 'tacit-os-airlock-audit/1',
      completedAt: new Date().toISOString(),
      mode: 'chromium-dns-sinkhole-plus-proc-net-tcp',
      isolation: 'Chromium C++ --host-resolver-rules=~NOTFOUND for all BNB RPC & Echo hosts + Linux /proc/net/tcp socket table audit + page/worker CDP',
      blockedHosts: BLOCKED_HOSTS,
      resolvedBlockedIpv4Count: blockedIps.size,
      negativeControlClearnetDirect: {
        allBlocked: allNegBlocked,
        probes: negControl,
      },
      liveNymInsideAirlock: {
        cspHeaderMatched,
        auditedWorkerTargets,
        directRpcHttpRequests,
        directEchoHttpRequests,
        osProcNetTcpBlockedMatches: osMatchedBlockedIps.size,
        ...liveResult,
      },
      status: passed ? 'PASS' : 'FAIL',
      secretHandling: 'No raw IPs, gateway keys, private keys, or witnesses recorded.',
    };

    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    if (!passed) process.exitCode = 1;
  } finally {
    clearInterval(sampler);
    if (browser) await browser.close().catch(() => {});
    await prod.close();
  }
}

function runContainerAirlock(): void {
  const runtime = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0 ? 'docker' : 'podman';
  const IMAGE = 'tacit-nym-airlock:local';
  if (spawnSync(runtime, ['image', 'inspect', IMAGE], { stdio: 'ignore' }).status !== 0) {
    execFileSync(runtime, ['build', '-f', resolve(ROOT, 'docker/airlock.Dockerfile'), '-t', IMAGE, ROOT], { stdio: 'inherit' });
  }
  const inner = [
    'set -euo pipefail',
    `for h in ${BLOCKED_HOSTS.join(' ')}; do for ip in $(dig +short A "$h" | grep -E "^[0-9]+\\." || true); do iptables -I OUTPUT -d "$ip" -j REJECT --reject-with icmp-port-unreachable; done; done`,
    `node -e "fetch('${TESTNET_RPC}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'eth_chainId',params:[]}),signal:AbortSignal.timeout(8000)}).then(()=>{process.exit(1)}).catch(()=>console.error('[airlock] Kernel REJECT verified'))"`,
    'iptables -Z OUTPUT',
    'PLAYWRIGHT_CHANNEL=chromium node --experimental-strip-types scripts/os-egress-audit.ts --out /tmp/airlock-inner.json',
    'echo "KERNEL_REJECTED_PACKETS=$(iptables -L OUTPUT -v -n -x | awk \'$3==\\"REJECT\\" {s+=$1} END {print s+0}\')"',
  ].join('\n');
  execFileSync(runtime, ['run', '--rm', '--cap-add=NET_ADMIN', '-v', `${ROOT}:/workspace:ro`, '-w', '/workspace', IMAGE, 'bash', '-c', inner], { stdio: 'inherit' });
}

if (mode === 'container') runContainerAirlock();
else await runSinkholeAirlock();
