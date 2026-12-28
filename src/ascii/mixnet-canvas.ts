// Zero-dependency DPR-snapped Canvas2D ASCII Glyph Engine inspired by asciicn.
// Honors prefers-reduced-motion (data-state="static"), pauses offscreen via
// IntersectionObserver and hidden tabs via visibilitychange (data-state="paused"),
// and allocates zero buffers during the render loop.

export type AsciiRouteState = 'idle' | 'busy' | 'ok' | 'error';

export interface MixnetAsciiHandle {
  setState(state: AsciiRouteState): void;
  setRpcHost(host: string): void;
  setPoolSummary(summary: string): void;
  setShieldVerified(verified: boolean): void;
  setProving(proving: boolean): void;
  pulseRpc(method: string): void;
  flashShield(): void;
  resize(): void;
  destroy(): void;
}

export interface CspAsciiHandle {
  recordBlocked(kind: 'fetch' | 'xhr', count: number): void;
  setNymState(state: 'idle' | 'busy' | 'ok' | 'error', detail?: string): void;
  destroy(): void;
}

const PALETTE = [
  '#1e293b', // 0: subtle grid / faint fiber
  '#4c5f76', // 1: slate frame
  '#8c9db2', // 2: muted label / wire
  '#f3f6fb', // 3: bright ink
  '#10b981', // 4: emerald active
  '#25cb93', // 5: bright emerald pulse
  '#f43f5e', // 6: rose blocked / clearnet barrier
  '#f59e0b', // 7: amber ZK prover
] as const;

const BRAILLE_SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const PACKET_GLYPHS = ['·', '∙', '•', '●', '●'] as const;
const FIELD_RAMP = ' .·∙•:+*#%@';

interface Packet {
  active: boolean;
  progress: number;
  speed: number;
  l1: number;
  l2: number;
  l3: number;
  isLiveRpc: boolean;
}

interface Probe {
  active: boolean;
  progress: number;
  lane: number;
}

class AsciiSurface {
  readonly host: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  cols = 0;
  rows = 0;
  cellW = 8;
  cellH = 15;
  dpr = 1;
  chars: string[] = [];
  colors: Uint8Array = new Uint8Array(0);
  private rafId = 0;
  private lastTick = 0;
  private simTime = 0;
  private visible = true;
  private tabHidden = false;
  private reducedMotion = false;
  private destroyed = false;
  private readonly resizeObs: ResizeObserver | null;
  private readonly interObs: IntersectionObserver | null;
  private readonly mq: MediaQueryList | null;
  private readonly drawFn: (s: AsciiSurface, t: number, dt: number) => void;
  private readonly fixedRows: number;
  private readonly fontPx: number;
  private readonly frameIntervalMs: number;

  constructor(
    host: HTMLElement,
    opts: {
      readonly rows: number;
      readonly fontPx?: number;
      readonly fps?: number;
      readonly draw: (s: AsciiSurface, t: number, dt: number) => void;
    },
  ) {
    this.host = host;
    this.fixedRows = opts.rows;
    this.fontPx = opts.fontPx ?? 12;
    this.frameIntervalMs = 1000 / (opts.fps ?? 20);
    this.drawFn = opts.draw;

    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    host.textContent = '';
    host.appendChild(canvas);
    this.canvas = canvas;

    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('Canvas2D context unavailable');
    this.ctx = ctx;

    this.mq = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    this.reducedMotion = this.mq?.matches ?? false;
    this.tabHidden = typeof document !== 'undefined' ? document.hidden : false;

    this.measureAndResize();

    this.resizeObs = typeof ResizeObserver === 'function'
      ? new ResizeObserver((): void => {
          this.measureAndResize();
          this.renderFrame(this.simTime, 0);
        })
      : null;
    this.resizeObs?.observe(host);

    this.interObs = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries): void => {
          this.visible = entries[0]?.isIntersecting ?? true;
          this.syncLoop();
        }, { threshold: 0.05 })
      : null;
    this.interObs?.observe(host);

    this.mq?.addEventListener?.('change', this.onMotionChange);
    document.addEventListener('visibilitychange', this.onVisibilityChange);

    // Render finished deterministic frame immediately (stillTime = 2.4s)
    this.simTime = 2.4;
    this.renderFrame(this.simTime, 0);
    this.syncLoop();
  }

  private readonly onMotionChange = (ev: MediaQueryListEvent): void => {
    this.reducedMotion = ev.matches;
    this.syncLoop();
  };

  private readonly onVisibilityChange = (): void => {
    this.tabHidden = document.hidden;
    this.syncLoop();
  };

  measureAndResize(): void {
    this.dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(this.host) : null;
    const padX = cs ? (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0) : 0;
    const width = Math.max(220, Math.floor((this.host.clientWidth || 900) - padX));
    const font = `${this.fontPx}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
    this.ctx.font = font;
    const measuredW = this.ctx.measureText('M').width || (this.fontPx * 0.6);
    // Snap cell metrics to whole device pixels for crisp glyph alignment at DPR 1/2/3.
    this.cellW = Math.max(6, Math.round(measuredW * this.dpr) / this.dpr);
    this.cellH = Math.round((this.fontPx * 1.38) * this.dpr) / this.dpr;
    const cols = Math.max(32, Math.floor(width / this.cellW));
    const rows = this.fixedRows;
    const pxW = Math.round(cols * this.cellW * this.dpr);
    const pxH = Math.round(rows * this.cellH * this.dpr);

    if (this.canvas.width !== pxW || this.canvas.height !== pxH) {
      this.canvas.width = pxW;
      this.canvas.height = pxH;
      this.canvas.style.width = `${Math.round(cols * this.cellW)}px`;
      this.canvas.style.height = `${Math.round(rows * this.cellH)}px`;
      this.host.style.minHeight = `${Math.round(rows * this.cellH)}px`;
    }
    if (cols !== this.cols || rows !== this.rows) {
      this.cols = cols;
      this.rows = rows;
      this.chars = new Array<string>(cols * rows).fill(' ');
      this.colors = new Uint8Array(cols * rows);
    }
  }

  clear(): void {
    this.chars.fill(' ');
    this.colors.fill(0);
  }

  put(x: number, y: number, ch: string, colorIdx: number): void {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || xi >= this.cols || yi < 0 || yi >= this.rows) return;
    const idx = yi * this.cols + xi;
    this.chars[idx] = ch;
    this.colors[idx] = colorIdx;
  }

  text(x: number, y: number, str: string, colorIdx: number, maxLen?: number): void {
    const yi = Math.round(y);
    if (yi < 0 || yi >= this.rows) return;
    const limit = maxLen !== undefined ? Math.min(str.length, maxLen) : str.length;
    const startX = Math.round(x);
    for (let i = 0; i < limit; i++) {
      const xi = startX + i;
      if (xi >= 0 && xi < this.cols) {
        const idx = yi * this.cols + xi;
        this.chars[idx] = str[i];
        this.colors[idx] = colorIdx;
      }
    }
  }

  box(x: number, y: number, w: number, h: number, title: string, borderColor: number, titleColor: number): void {
    if (w < 4 || h < 3) return;
    this.put(x, y, '┌', borderColor);
    this.put(x + w - 1, y, '┐', borderColor);
    this.put(x, y + h - 1, '└', borderColor);
    this.put(x + w - 1, y + h - 1, '┘', borderColor);
    for (let cx = x + 1; cx < x + w - 1; cx++) {
      this.put(cx, y, '─', borderColor);
      this.put(cx, y + h - 1, '─', borderColor);
    }
    for (let cy = y + 1; cy < y + h - 1; cy++) {
      this.put(x, cy, '│', borderColor);
      this.put(x + w - 1, cy, '│', borderColor);
    }
    if (title.length > 0 && w > 6) {
      const clipped = ` ${title.slice(0, w - 5)} `;
      this.text(x + 2, y, clipped, titleColor);
    }
  }

  requestImmediatePaint(): void {
    if (!this.destroyed) this.renderFrame(this.simTime, 0);
  }

  private renderFrame(t: number, dt: number): void {
    if (this.cols === 0 || this.rows === 0) return;
    this.clear();
    this.drawFn(this, t, dt);

    const { ctx, dpr, cellW, cellH, cols, rows, chars, colors } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cols * cellW, rows * cellH);
    ctx.font = `${this.fontPx}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
    ctx.textBaseline = 'top';

    let activeColor = -1;
    for (let y = 0; y < rows; y++) {
      const py = y * cellH + 1;
      const rowOff = y * cols;
      for (let x = 0; x < cols; x++) {
        const ch = chars[rowOff + x];
        if (ch === ' ') continue;
        const c = colors[rowOff + x];
        if (c !== activeColor) {
          activeColor = c;
          ctx.fillStyle = PALETTE[c] ?? PALETTE[3];
        }
        ctx.fillText(ch, x * cellW, py);
      }
    }
  }

  private readonly loop = (now: number): void => {
    if (this.destroyed || this.reducedMotion || !this.visible || this.tabHidden) {
      this.rafId = 0;
      return;
    }
    if (this.lastTick === 0) this.lastTick = now;
    const elapsed = now - this.lastTick;
    if (elapsed >= this.frameIntervalMs) {
      const dt = Math.min(0.12, elapsed / 1000);
      this.simTime += dt;
      this.lastTick = now;
      this.renderFrame(this.simTime, dt);
    }
    this.rafId = requestAnimationFrame(this.loop);
  };

  private syncLoop(): void {
    if (this.destroyed) return;
    if (this.reducedMotion) {
      this.host.dataset.state = 'static';
      if (this.rafId !== 0) { cancelAnimationFrame(this.rafId); this.rafId = 0; }
      this.renderFrame(2.4, 0);
      return;
    }
    if (!this.visible || this.tabHidden) {
      this.host.dataset.state = 'paused';
      if (this.rafId !== 0) { cancelAnimationFrame(this.rafId); this.rafId = 0; }
      return;
    }
    this.host.dataset.state = 'running';
    if (this.rafId === 0) {
      this.lastTick = 0;
      this.rafId = requestAnimationFrame(this.loop);
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.rafId !== 0) cancelAnimationFrame(this.rafId);
    this.resizeObs?.disconnect();
    this.interObs?.disconnect();
    this.mq?.removeEventListener?.('change', this.onMotionChange);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }
}

export function mountMixnetAscii(host: HTMLElement): MixnetAsciiHandle {
  let routeState: AsciiRouteState = 'idle';
  let rpcHost = 'bsc-testnet-rpc.publicnode.com';
  let poolSummary = '0x1ec6…baf3 · Groth16';
  let shieldVerified = false;
  let proving = false;
  let lastMethod = '';
  let methodDecay = 0;
  let shieldFlash = 0;

  // Pre-allocated packet pool (zero per-frame heap allocations)
  const packets: Packet[] = Array.from({ length: 12 }, (_, i) => ({
    active: i < 4,
    progress: (i * 0.27) % 1,
    speed: 0.16 + (i % 3) * 0.04,
    l1: i % 3,
    l2: (i + 1) % 3,
    l3: (i + 2) % 3,
    isLiveRpc: false,
  }));

  const probes: Probe[] = Array.from({ length: 6 }, (_, i) => ({
    active: false,
    progress: 0,
    lane: i,
  }));

  let nextSeed = 1337;
  function randInt(max: number): number {
    nextSeed = (nextSeed * 1664525 + 1013904223) >>> 0;
    return nextSeed % max;
  }

  function spawnPacket(isLiveRpc: boolean): void {
    const slot = packets.find((p) => !p.active) ?? packets[0];
    slot.active = true;
    slot.progress = 0;
    slot.speed = isLiveRpc ? 0.52 : (routeState === 'busy' ? 0.34 : 0.19);
    slot.l1 = randInt(3);
    slot.l2 = randInt(3);
    slot.l3 = randInt(3);
    slot.isLiveRpc = isLiveRpc;
  }

  const surface = new AsciiSurface(host, {
    rows: 10,
    fontPx: 12,
    fps: 18,
    draw: (s, t, dt): void => {
      const W = s.cols;
      if (methodDecay > 0) methodDecay = Math.max(0, methodDecay - dt);
      if (shieldFlash > 0) shieldFlash = Math.max(0, shieldFlash - dt);

      // Update packets
      for (const p of packets) {
        if (!p.active) continue;
        p.progress += p.speed * dt;
        if (p.progress >= 1) {
          if (p.isLiveRpc) {
            p.active = false;
          } else {
            p.progress = 0;
            p.l1 = randInt(3);
            p.l2 = randInt(3);
            p.l3 = randInt(3);
            p.speed = routeState === 'busy' ? 0.36 : (routeState === 'ok' ? 0.24 : 0.16);
          }
        }
      }
      // Update shield probes
      for (const pr of probes) {
        if (!pr.active) continue;
        pr.progress += 0.9 * dt;
        if (pr.progress >= 1) pr.active = false;
      }

      // Subtle background lattice specks
      for (let y = 0; y < s.rows; y++) {
        for (let x = 0; x < W; x += 6) {
          if ((x + y * 3) % 12 === 0) s.put(x, y, '·', 0);
        }
      }

      // Compact responsive layout for narrow phones (<74 cols)
      if (W < 74) {
        const bw = Math.max(30, W - 2);
        const activeCol = routeState === 'ok' ? 4 : (routeState === 'busy' ? 5 : (routeState === 'error' ? 6 : 1));
        s.box(1, 0, bw, 3, 'BROWSER · 9-VEC GUARD', proving ? 7 : activeCol, 3);
        const spin = BRAILLE_SPIN[Math.floor(t * 8) % BRAILLE_SPIN.length];
        s.text(3, 1, proving ? `${spin} Groth16 BN254 proving…` : 'EIP-155 · Groth16 · bp1 mem', proving ? 7 : 2, bw - 4);

        const midX = Math.floor(bw / 2);
        s.put(midX, 3, '║', activeCol);
        s.text(midX + 2, 3, routeState === 'ok' ? 'SPHINX WSS · 3-HOP' : 'NYM 3-HOP MIXNET', activeCol, bw - midX - 2);

        s.box(1, 4, bw, 3, 'NYM MIXNET → EXIT IPR', activeCol, routeState === 'ok' ? 5 : 3);
        const barW = Math.max(8, bw - 14);
        const pos = Math.floor((t * 4) % barW);
        for (let i = 0; i < barW; i++) {
          const d = Math.abs(i - pos);
          const ch = d === 0 ? '●' : d === 1 ? '•' : d === 2 ? '∙' : '─';
          s.put(3 + i, 5, ch, d <= 1 ? 5 : 1);
        }
        s.text(bw - 9, 5, '[IPR] ▶', activeCol);

        s.box(1, 7, bw, 3, 'BSC97 · 0x61', routeState === 'ok' ? 4 : 1, 3);
        s.text(3, 8, `${rpcHost.slice(0, Math.max(10, bw - 14))} · 0 LEAKS`, routeState === 'ok' ? 4 : 2, bw - 4);
        return;
      }

      // Full wide desktop 3-hop topology diagram (>=74 cols)
      const leftW = Math.min(22, Math.max(18, Math.floor(W * 0.19)));
      const rightW = Math.min(34, Math.max(26, Math.floor(W * 0.27)));
      const gapW = Math.min(8, Math.max(6, Math.floor((W - leftW - rightW) * 0.14)));
      const midX = leftW + gapW;
      const midW = Math.max(28, W - leftW - rightW - gapW * 2);
      const rightX = midX + midW + gapW;

      const tunnelBorder = routeState === 'ok' ? 4 : (routeState === 'busy' ? 5 : (routeState === 'error' ? 6 : 1));
      const poolBorder = routeState === 'ok' ? 4 : 1;
      const browserBorder = proving ? 7 : (shieldVerified ? 4 : 1);
      const spin = BRAILLE_SPIN[Math.floor(t * 8) % BRAILLE_SPIN.length];

      // 1. Left box: BROWSER
      s.box(0, 0, leftW, 6, 'BROWSER', browserBorder, 3);
      if (proving) {
        s.text(2, 1, `${spin} Groth16 BN254`, 7, leftW - 3);
        const wave = Math.floor(t * 6);
        let lattice = '';
        for (let i = 0; i < Math.min(14, leftW - 4); i++) {
          lattice += ((i + wave) % 3 === 0) ? '▓' : '▒';
        }
        s.text(2, 2, lattice, 7, leftW - 3);
      } else {
        s.text(2, 1, 'Groth16 BN254', 2, leftW - 3);
        s.text(2, 2, 'Offline EIP-155', 2, leftW - 3);
      }
      s.text(2, 3, shieldVerified ? '✓ 9/9 Guard OK' : '◈ 9-Vec Guard', shieldVerified ? 4 : 2, leftW - 3);
      s.text(2, 4, 'bp1 Memory Only', 1, leftW - 3);

      // 2. Wire Browser -> Nym Mixnet (Sphinx WSS)
      const wireY = 3;
      for (let x = leftW; x < midX - 1; x++) s.put(x, wireY, '═', tunnelBorder);
      s.put(midX - 1, wireY, '▶', routeState === 'idle' ? 2 : 5);
      const wssLabel = routeState === 'busy' ? `${spin}WSS` : 'WSS';
      s.text(leftW + Math.max(1, Math.floor((gapW - wssLabel.length) / 2)), wireY - 1, wssLabel, routeState === 'ok' ? 4 : 2);

      // 3. Center box: NYM 3-HOP MIXNET
      const mixTitle = routeState === 'ok'
        ? 'NYM 3-HOP MIXNET · ACTIVE'
        : routeState === 'busy'
          ? `NYM 3-HOP MIXNET · ${spin} SYNC`
          : routeState === 'error'
            ? 'NYM 3-HOP MIXNET · FAIL-CLOSED'
            : 'NYM 3-HOP MIXNET · COVER + POISSON';
      s.box(midX, 0, midW, 7, mixTitle, tunnelBorder, routeState === 'ok' ? 5 : 3);

      const innerLeft = midX + 3;
      const innerSpan = midW - 10;
      const colL1 = innerLeft;
      const colL2 = innerLeft + Math.floor(innerSpan * 0.34);
      const colL3 = innerLeft + Math.floor(innerSpan * 0.68);
      const colIpr = midX + midW - 7;
      const nodeYs = [2, 3, 4] as const;

      s.text(colL1, 1, 'L1', 2);
      s.text(colL2, 1, 'L2', 2);
      s.text(colL3, 1, 'L3', 2);
      s.text(colIpr, 1, 'EXIT', 2);

      // Draw quiet routing mesh fibers between layers
      for (let i = 0; i < 3; i++) {
        const ny = nodeYs[i];
        for (let x = colL1 + 3; x < colL2; x++) s.put(x, ny, '·', 0);
        for (let x = colL2 + 3; x < colL3; x++) s.put(x, ny, '·', 0);
        for (let x = colL3 + 3; x < colIpr; x++) s.put(x, ny, '·', 0);
      }
      // Subtle diagonal Braille connectors
      s.put(Math.floor((colL1 + colL2) / 2) + 1, 2, '⋱', 0);
      s.put(Math.floor((colL2 + colL3) / 2) + 1, 4, '⋰', 0);

      // Draw mixnodes and Exit IPR
      for (let i = 0; i < 3; i++) {
        const ny = nodeYs[i];
        const pulse = Math.floor(t * 2 + i) % 3 === 0 && routeState !== 'idle';
        const nodeCol = routeState === 'ok' ? 4 : (pulse ? 5 : 1);
        s.text(colL1, ny, '[◈]', nodeCol);
        s.text(colL2, ny, '[◈]', nodeCol);
        s.text(colL3, ny, '[◈]', nodeCol);
      }
      s.text(colIpr, 3, '[IPR]', routeState === 'ok' ? 5 : (routeState === 'busy' ? 4 : 2));

      // Draw traveling Sphinx packets across the 3 mix layers
      for (const p of packets) {
        if (!p.active) continue;
        const stage = p.progress * 3;
        let sx = colL1 + 3;
        let ex = colL2 - 1;
        let sy: number = nodeYs[p.l1];
        let ey: number = nodeYs[p.l2];
        let local = stage;
        if (stage >= 2) {
          sx = colL3 + 3;
          ex = colIpr - 1;
          sy = nodeYs[p.l3];
          ey = 3;
          local = stage - 2;
        } else if (stage >= 1) {
          sx = colL2 + 3;
          ex = colL3 - 1;
          sy = nodeYs[p.l2];
          ey = nodeYs[p.l3];
          local = stage - 1;
        }
        const px = sx + (ex - sx) * local;
        const py = sy + (ey - sy) * local;
        const col = p.isLiveRpc ? 5 : (routeState === 'ok' ? 4 : 2);
        const glyph = p.isLiveRpc ? '●' : PACKET_GLYPHS[Math.min(4, Math.floor(local * 4) + 1)];
        s.put(px, py, glyph, col);
        if (px - 1 >= sx) s.put(px - 1, sy + (ey - sy) * Math.max(0, local - 0.18), '∙', p.isLiveRpc ? 4 : 1);
      }

      // Status micro-line inside mixnet bottom row
      const coverText = routeState === 'ok'
        ? 'cover: ON · poisson: ON · 3-hop sphinx'
        : 'cover: armed · lazy WASM on demand';
      s.text(midX + 3, 5, coverText, 1, midW - 5);

      // 4. Wire Exit IPR -> BSC97
      for (let x = midX + midW; x < rightX - 1; x++) s.put(x, wireY, '═', poolBorder);
      s.put(rightX - 1, wireY, '▶', routeState === 'ok' ? 5 : 2);
      const rpcTag = methodDecay > 0 && lastMethod ? lastMethod.replace(/^eth_/, '') : '0x61';
      s.text(midX + midW + 1, wireY - 1, rpcTag.slice(0, Math.max(4, gapW - 2)), methodDecay > 0 ? 5 : 2);

      // 5. Right box: BSC TESTNET 97
      s.box(rightX, 0, rightW, 6, 'BSC TESTNET · 0x61', poolBorder, routeState === 'ok' ? 5 : 3);
      const cleanHost = rpcHost.replace(/^https?:\/\//, '');
      const displayHost = cleanHost.length > rightW - 4 ? cleanHost.slice(0, rightW - 5) + '…' : cleanHost;
      s.text(rightX + 2, 1, displayHost, 3, rightW - 4);
      s.text(rightX + 2, 2, 'TacitEvmPool (Sourcify)', routeState === 'ok' ? 4 : 2, rightW - 4);
      s.text(rightX + 2, 3, poolSummary, routeState === 'ok' ? 5 : 2, rightW - 4);
      if (methodDecay > 0 && lastMethod) {
        s.text(rightX + 2, 4, `▸ ${lastMethod}`, 5, rightW - 4);
      } else {
        s.text(rightX + 2, 4, routeState === 'ok' ? '● Merkle root verified' : '○ Awaiting Nym scan', routeState === 'ok' ? 4 : 1, rightW - 4);
      }

      // 6. Bottom Clearnet Firewall Rail (shows 6-vector + CSP blocking direct clearnet!)
      const railY = 8;
      const wallX = Math.floor(W * 0.32);
      s.put(Math.min(8, leftW - 3), 5, '┬', 1);
      for (let y = 6; y < railY; y++) s.put(Math.min(8, leftW - 3), y, '│', 1);
      s.put(Math.min(8, leftW - 3), railY, '└', 1);
      for (let x = Math.min(8, leftW - 3) + 1; x < wallX; x++) {
        s.put(x, railY, '─', shieldFlash > 0 ? 6 : 1);
      }
      // Draw blocked clearnet probes slamming into the firewall wall
      for (const pr of probes) {
        if (!pr.active) continue;
        const px = Math.min(8, leftW - 3) + 1 + (wallX - Math.min(8, leftW - 3) - 2) * pr.progress;
        s.put(px, railY, '×', 6);
      }

      const wallCol = shieldFlash > 0 ? 6 : (shieldVerified ? 4 : 6);
      const badge = shieldVerified ? '║× BLOCKED║' : '║× GUARD  ║';
      s.text(wallX, railY, badge, wallCol);
      const barrierEnd = wallX + badge.length;
      const barrierLabel = shieldVerified
        ? ' 9/9 CLEARNET VECTORS DENIED (fetch·XHR·Beacon·SSE·WS·RTC·WT·Worker·iframe)'
        : ' DIRECT CLEARNET BLOCKED · 9-Vector JS Guard + HTTP CSP · 0 LEAKS';
      s.text(barrierEnd, railY, barrierLabel, shieldVerified ? 4 : 2, W - barrierEnd - 1);
    },
  });

  return {
    setState(next: AsciiRouteState): void {
      routeState = next;
      if (next === 'ok' || next === 'busy') {
        spawnPacket(false);
      }
      surface.requestImmediatePaint();
    },
    setRpcHost(hostName: string): void {
      rpcHost = hostName;
      surface.requestImmediatePaint();
    },
    setPoolSummary(summary: string): void {
      poolSummary = summary;
      surface.requestImmediatePaint();
    },
    setShieldVerified(verified: boolean): void {
      shieldVerified = verified;
      surface.requestImmediatePaint();
    },
    setProving(active: boolean): void {
      proving = active;
      surface.requestImmediatePaint();
    },
    pulseRpc(method: string): void {
      lastMethod = method;
      methodDecay = 2.6;
      spawnPacket(true);
      surface.requestImmediatePaint();
    },
    flashShield(): void {
      shieldFlash = 1.6;
      for (let i = 0; i < probes.length; i++) {
        probes[i].active = true;
        probes[i].progress = i * 0.14;
      }
      surface.requestImmediatePaint();
    },
    resize(): void {
      surface.measureAndResize();
      surface.requestImmediatePaint();
    },
    destroy(): void {
      surface.destroy();
    },
  };
}

export function mountCspAscii(host: HTMLElement): CspAsciiHandle {
  let blockedFetch = false;
  let blockedXhr = false;
  let violationCount = 0;
  let nymState: 'idle' | 'busy' | 'ok' | 'error' = 'idle';
  let nymDetail = 'Awaiting Nym probe';
  let hitFlash = 0;

  const surface = new AsciiSurface(host, {
    rows: 6,
    fontPx: 12,
    fps: 15,
    draw: (s, t, dt): void => {
      const W = s.cols;
      if (hitFlash > 0) hitFlash = Math.max(0, hitFlash - dt);
      const spin = BRAILLE_SPIN[Math.floor(t * 8) % BRAILLE_SPIN.length];

      if (W < 64) {
        s.text(1, 0, 'CLEARNET -> ║ HTTP CSP ║ x 0 HTTP', blockedFetch || blockedXhr ? 6 : 2, W - 2);
        s.text(1, 1, `  hits:${violationCount} fetch:${blockedFetch ? 'DENY' : 'idle'} xhr:${blockedXhr ? 'DENY' : 'idle'}`, 2, W - 2);
        s.text(1, 3, 'NYM WSS  => ║  wss:    ║ > BSC97', nymState === 'ok' ? 4 : 2, W - 2);
        s.text(1, 4, `  ${nymState === 'busy' ? spin + ' connecting' : nymDetail}`, nymState === 'ok' ? 5 : 2, W - 2);
        return;
      }

      const wallX = Math.floor(W * 0.44);
      const dstX = Math.floor(W * 0.72);

      // Top lane: Direct Clearnet blocked strictly by HTTP CSP
      s.text(1, 1, '[UNGUARDED JS fetch/XHR]', 3);
      for (let x = 26; x < wallX - 1; x++) {
        const ch = hitFlash > 0 && ((x + Math.floor(t * 14)) % 3 === 0) ? '×' : '─';
        s.put(x, 1, ch, hitFlash > 0 ? 6 : 1);
      }
      s.text(wallX, 1, '║✕ HTTP CSP connect-src ║', blockedFetch || blockedXhr ? 6 : 2);
      for (let x = wallX + 26; x < dstX - 1; x++) s.put(x, 1, '·', 0);
      s.text(dstX, 1, `[BSC97/Echo] (${violationCount} blocked)`, blockedFetch || blockedXhr ? 6 : 1, W - dstX - 1);

      // Bottom lane: Nym WSS passes cleanly under exact same CSP
      const nymCol = nymState === 'ok' ? 4 : (nymState === 'busy' ? 5 : (nymState === 'error' ? 6 : 2));
      s.text(1, 4, '[NYM MIX-FETCH WORKER]  ', nymState === 'ok' ? 4 : 3);
      const span = Math.max(4, wallX - 27);
      const pPos = Math.floor((t * 8) % span);
      for (let x = 26; x < wallX - 1; x++) {
        const isPulse = nymState !== 'idle' && Math.abs((x - 26) - pPos) <= 1;
        s.put(x, 4, isPulse ? '●' : '═', isPulse ? 5 : nymCol);
      }
      s.text(wallX, 4, '║▶ wss: NYM MIXNET      ║', nymCol);
      for (let x = wallX + 26; x < dstX - 2; x++) s.put(x, 4, '═', nymCol);
      s.put(dstX - 2, 4, '▶', nymCol);
      const rightTxt = nymState === 'busy' ? `${spin} ${nymDetail}` : nymDetail;
      s.text(dstX, 4, rightTxt, nymState === 'ok' ? 5 : nymCol, W - dstX - 1);
    },
  });

  return {
    recordBlocked(kind: 'fetch' | 'xhr', count: number): void {
      if (kind === 'fetch') blockedFetch = true;
      else blockedXhr = true;
      violationCount = count;
      hitFlash = 1.4;
      surface.requestImmediatePaint();
    },
    setNymState(state: 'idle' | 'busy' | 'ok' | 'error', detail?: string): void {
      nymState = state;
      if (detail !== undefined) nymDetail = detail;
      surface.requestImmediatePaint();
    },
    destroy(): void {
      surface.destroy();
    },
  };
}

export function mountHeroFieldAscii(host: HTMLElement): { destroy(): void } {
  const surface = new AsciiSurface(host, {
    rows: 11,
    fontPx: 12,
    fps: 16,
    draw: (s, t): void => {
      const W = s.cols;
      const H = s.rows;
      for (let y = 0; y < H; y++) {
        const ny = y / Math.max(1, H - 1);
        for (let x = 0; x < W; x++) {
          const nx = x / Math.max(1, W - 1);
          // 3 braided Sphinx packet wave streams flowing left -> right
          const w1 = Math.sin(nx * 7.5 - t * 1.1) * 0.24 + 0.28;
          const w2 = Math.sin(nx * 5.2 - t * 0.8 + 2.1) * 0.26 + 0.52;
          const w3 = Math.sin(nx * 6.4 - t * 0.95 + 4.2) * 0.22 + 0.74;
          const d1 = Math.exp(-Math.pow((ny - w1) * 6.5, 2));
          const d2 = Math.exp(-Math.pow((ny - w2) * 6.5, 2));
          const d3 = Math.exp(-Math.pow((ny - w3) * 6.5, 2));
          const packet = Math.pow(Math.max(0, Math.sin(nx * 18 - t * 3.2 + y * 0.9)), 6) * 0.55;
          // Edge fade so borders stay quiet
          const edge = Math.sin(nx * Math.PI);
          const tone = Math.min(1, (Math.max(d1, d2, d3) * 0.75 + packet * Math.max(d1, d2, d3)) * (0.25 + 0.75 * edge));
          if (tone < 0.14) continue;
          const idx = Math.min(FIELD_RAMP.length - 1, Math.floor(tone * FIELD_RAMP.length));
          const ch = FIELD_RAMP[idx];
          const col = tone > 0.78 ? 5 : (tone > 0.45 ? 4 : (tone > 0.28 ? 1 : 0));
          s.put(x, y, ch, col);
        }
      }
      // Subtle 3-hop node markers anchored along the flow
      const hops = [
        { x: Math.floor(W * 0.12), y: 5, label: '[CLIENT]' },
        { x: Math.floor(W * 0.36), y: 2, label: '[L1]' },
        { x: Math.floor(W * 0.52), y: 8, label: '[L2]' },
        { x: Math.floor(W * 0.68), y: 3, label: '[L3]' },
        { x: Math.floor(W * 0.84), y: 5, label: '[0x61]' },
      ];
      for (const h of hops) {
        if (h.x + h.label.length < W) s.text(h.x, h.y, h.label, 3);
      }
    },
  });
  return { destroy: (): void => surface.destroy() };
}

export function asciiBar(valueMs: number, maxMs: number, width = 8): string {
  const ratio = Math.max(0, Math.min(1, valueMs / Math.max(1, maxMs)));
  const filled = Math.max(1, Math.round(ratio * width));
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}
