// candle chart on a canvas
// scroll to zoom, drag to pan, double-click to fit

// same as models.rs
export type Bar = {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

// one candle, can be several bars merged
type Candle = { index: number; open: number; high: number; low: number; close: number };

// one fill on the chart
export type TradeMarker = {
  index: number;
  side: "buy" | "sell";
  state: "long" | "short" | "flat"; // position after the fill
};

const COLORS = {
  up: "#2ebd85",
  down: "#e5535f",
  downText: "#f27d86", // lighter for small text
  grid: "#1f1f21",
  axisText: "#a0a0a8",
  crosshair: "#85858c",
  labelBg: "#2563eb",
  line: "#4f8cff", // line mode
  longBand: "rgba(46, 189, 133, 0.07)",  // long position
  shortBand: "rgba(229, 83, 95, 0.08)", // short position
  flat: "#c8c8ce",
};

const MARKER = 6;           // triangle half-width
const MAX_LABELS = 80;      // no text past this many
const STATE_TEXT = { long: "Long", short: "Short", flat: "Exit" };

const AXIS_W = 70;        // price axis on the right
const AXIS_H = 24;        // time axis at the bottom
const PAD_TOP = 14;
const MIN_VISIBLE = 10;   // max zoom
const DEFAULT_VISIBLE = 150;
const MIN_SLOT_PX = 4;    // merge the bars below this
const FONT = '11px "Inter", "Segoe UI", system-ui, sans-serif';

export class CandleChart {
  private bars: Bar[] = [];
  private start = 0;   // first visible bar
  private count = 0;   // visible bars
  private mouse: { x: number; y: number } | null = null;
  private drag: { x: number; start: number } | null = null;
  private lineMode = false; // line instead of candles
  private markers: TradeMarker[] = [];
  private held: Int8Array | null = null; // 1 long, -1 short, 0 flat
  private ctx: CanvasRenderingContext2D;

  constructor(
    private canvas: HTMLCanvasElement,
    // called with the bar under the cursor
    private onHover: (bar: Bar | null, prev: Bar | null) => void,
  ) {
    this.ctx = canvas.getContext("2d")!;
    new ResizeObserver(() => this.draw()).observe(canvas);

    canvas.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    canvas.addEventListener("mousedown", (e) => {
      this.drag = { x: e.offsetX, start: this.start };
      canvas.classList.add("grabbing");
    });
    window.addEventListener("mouseup", () => {
      this.drag = null;
      canvas.classList.remove("grabbing");
    });
    canvas.addEventListener("mousemove", (e) => this.onMove(e));
    canvas.addEventListener("mouseleave", () => {
      this.mouse = null;
      this.draw();
    });
    canvas.addEventListener("dblclick", () => this.fit());
  }

  // set the bars, as a line or candles
  setBars(bars: Bar[], line = false) {
    this.bars = bars;
    this.lineMode = line;
    this.markers = [];
    this.held = null;
    this.count = Math.min(bars.length, DEFAULT_VISIBLE);
    this.start = bars.length - this.count; // show the latest bars
    this.draw();
  }

  // set the fills and positions
  setTrades(markers: TradeMarker[], held: Int8Array | null) {
    this.markers = markers;
    this.held = held;
    this.draw();
  }

  // centre the view on a bar
  focus(index: number) {
    if (this.count >= this.bars.length) this.count = Math.min(this.bars.length, 60);
    this.start = index + 0.5 - this.count / 2;
    this.clampView();
    this.draw();
  }

  fit() {
    this.start = 0;
    this.count = this.bars.length;
    this.draw();
  }

  // ---------- interaction ----------

  private plotWidth() {
    return this.canvas.clientWidth - AXIS_W;
  }

  private clampView() {
    const n = this.bars.length;
    this.count = Math.min(Math.max(this.count, Math.min(MIN_VISIBLE, n)), n);
    this.start = Math.min(Math.max(this.start, 0), n - this.count);
  }

  private onWheel(e: WheelEvent) {
    if (this.bars.length === 0) return;
    e.preventDefault();

    // zoom around the cursor
    const frac = Math.min(Math.max(e.offsetX / this.plotWidth(), 0), 1);
    const anchor = this.start + frac * this.count;
    this.count *= e.deltaY > 0 ? 1.15 : 1 / 1.15;
    this.clampView();
    this.start = anchor - frac * this.count;
    this.clampView();
    this.draw();
  }

  private onMove(e: MouseEvent) {
    this.mouse = { x: e.offsetX, y: e.offsetY };
    if (this.drag) {
      const dx = e.offsetX - this.drag.x;
      this.start = this.drag.start - (dx / this.plotWidth()) * this.count;
      this.clampView();
    }
    this.draw();
  }

  // ---------- drawing ----------

  draw() {
    const { canvas, ctx } = this;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = FONT;

    if (this.bars.length === 0 || w <= AXIS_W || h <= AXIS_H + PAD_TOP) return;

    const plotW = w - AXIS_W;
    const plotH = h - AXIS_H - PAD_TOP;

    // merge the bars if there's no room
    const bucket = Math.max(1, Math.ceil(this.count / (plotW / MIN_SLOT_PX)));
    const candles = this.buildCandles(bucket);
    if (candles.length === 0) return;

    // price range on screen
    let lo = Infinity;
    let hi = -Infinity;
    for (const c of candles) {
      lo = Math.min(lo, c.low);
      hi = Math.max(hi, c.high);
    }
    // leave room for the triangles
    const range = hi - lo || hi * 0.01 || 1;
    const markerPx = this.markers.length > 0 ? 30 : 0;
    const pad = range * 0.06 + (range * markerPx) / Math.max(1, plotH - 2 * markerPx);
    lo -= pad;
    hi += pad;

    const xOf = (index: number) => ((index - this.start) / this.count) * plotW;
    const yOf = (price: number) => PAD_TOP + ((hi - price) / (hi - lo)) * plotH;
    const priceAt = (y: number) => hi - ((y - PAD_TOP) / plotH) * (hi - lo);

    // grid + price labels
    const step = niceStep((hi - lo) / Math.max(2, Math.floor(plotH / 50)));
    const decimals = Math.max(0, -Math.floor(Math.log10(step)));
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (let p = Math.ceil(lo / step) * step; p <= hi; p += step) {
      const y = Math.round(yOf(p)) + 0.5;
      line(ctx, 0, y, plotW, y, COLORS.grid);
      ctx.fillStyle = COLORS.axisText;
      ctx.fillText(p.toFixed(decimals), plotW + 8, y);
    }

    // time labels every 110px
    const everyBars = Math.max(bucket, Math.ceil((110 / plotW) * this.count / bucket) * bucket);
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const first = Math.ceil(this.start / everyBars) * everyBars;
    for (let i = first; i < this.start + this.count; i += everyBars) {
      const bar = this.bars[i];
      if (!bar) continue;
      const x = Math.round(xOf(i + 0.5)) + 0.5;
      const label = shortTime(bar.time);
      const half = ctx.measureText(label).width / 2;
      if (x - half < 0 || x + half > plotW) continue; // would be cut off
      line(ctx, x, PAD_TOP, x, PAD_TOP + plotH, COLORS.grid);
      ctx.fillStyle = COLORS.axisText;
      ctx.fillText(label, x, PAD_TOP + plotH + 6);
    }

    // candles
    const slot = (bucket / this.count) * plotW;
    const bodyW = Math.floor(slot * 0.7) | 1; // odd so the wick is centred
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotW, h);
    ctx.clip();

    // shade the positions, green long and red short
    const held = this.held;
    if (held) {
      const from = Math.max(0, Math.floor(this.start));
      const to = Math.min(held.length, Math.ceil(this.start + this.count));
      let runStart = from;
      for (let i = from; i <= to; i++) {
        if (i < to && held[i] === held[runStart]) continue;
        if (held[runStart] !== 0) {
          ctx.fillStyle = held[runStart] > 0 ? COLORS.longBand : COLORS.shortBand;
          ctx.fillRect(xOf(runStart), PAD_TOP, xOf(i) - xOf(runStart), plotH);
        }
        runStart = i;
      }
    }

    if (this.lineMode) {
      // one point per bar
      ctx.strokeStyle = COLORS.line;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      candles.forEach((c, k) => {
        const x = xOf(c.index + bucket / 2);
        const y = yOf(c.close);
        if (k === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }

    for (const c of this.lineMode ? [] : candles) {
      const up = c.close >= c.open;
      const color = up ? COLORS.up : COLORS.down;
      const cx = Math.round(xOf(c.index + bucket / 2));
      const left = cx - Math.floor(bodyW / 2);
      const top = Math.round(yOf(Math.max(c.open, c.close)));
      const bodyH = Math.max(1, Math.round(yOf(Math.min(c.open, c.close))) - top);

      if (up || bodyW < 3) {
        // solid candle
        line(ctx, cx + 0.5, yOf(c.high), cx + 0.5, yOf(c.low), color);
        ctx.fillStyle = color;
        ctx.fillRect(left, top, bodyW, bodyH);
      } else {
        // hollow candle
        line(ctx, cx + 0.5, yOf(c.high), cx + 0.5, top, color);
        line(ctx, cx + 0.5, top + bodyH, cx + 0.5, yOf(c.low), color);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.strokeRect(left + 0.5, top + 0.5, bodyW - 1, Math.max(0, bodyH - 1));
      }
    }

    this.drawMarkers(candles, bucket, xOf, yOf);
    ctx.restore();

    // crosshair and readout
    const m = this.mouse;
    if (m && m.x < plotW && m.y > PAD_TOP && m.y < PAD_TOP + plotH && !this.drag) {
      ctx.setLineDash([3, 3]);
      line(ctx, 0, m.y + 0.5, plotW, m.y + 0.5, COLORS.crosshair);
      line(ctx, m.x + 0.5, PAD_TOP, m.x + 0.5, PAD_TOP + plotH, COLORS.crosshair);
      ctx.setLineDash([]);

      // price tag
      const label = priceAt(m.y).toFixed(decimals + 1);
      ctx.fillStyle = COLORS.labelBg;
      ctx.fillRect(plotW, m.y - 9, AXIS_W, 18);
      ctx.fillStyle = "#fff";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(label, plotW + 8, m.y);

      const i = Math.floor(this.start + (m.x / plotW) * this.count);
      this.onHover(this.bars[i] ?? null, this.bars[i - 1] ?? null);
    } else {
      const last = this.bars.length - 1;
      this.onHover(this.bars[last], this.bars[last - 1] ?? null);
    }
  }

  // buy and sell triangles
  private drawMarkers(
    candles: Candle[],
    bucket: number,
    xOf: (index: number) => number,
    yOf: (price: number) => number,
  ) {
    if (this.markers.length === 0) return;
    const { ctx } = this;
    const byIndex = new Map(candles.map((c) => [c.index, c]));
    const end = this.start + this.count;
    const visible = this.markers.filter((m) => m.index >= Math.floor(this.start) && m.index < end);
    const labels = visible.length <= MAX_LABELS;
    const stack = new Map<string, number>(); // markers per candle

    ctx.textAlign = "center";
    for (const m of visible) {
      const group = Math.floor(m.index / bucket) * bucket;
      const c = byIndex.get(group);
      if (!c) continue;
      const buy = m.side === "buy";
      const key = `${group}${m.side}`;
      const n = stack.get(key) ?? 0;
      stack.set(key, n + 1);

      const x = xOf(group + bucket / 2);
      const gap = 5 + n * (MARKER * 2 + (labels ? 13 : 3));
      // tip points at the candle
      const tip = buy ? yOf(c.low) + gap : yOf(c.high) - gap;
      const base = buy ? tip + MARKER * 1.6 : tip - MARKER * 1.6;

      if (m.state === "flat") {
        // hollow circle if it closes the position
        const r = MARKER * 0.8;
        ctx.strokeStyle = COLORS.flat;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(x, (tip + base) / 2, r, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        ctx.fillStyle = buy ? COLORS.up : COLORS.down;
        ctx.strokeStyle = "#0c0c0d";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, tip);
        ctx.lineTo(x - MARKER, base);
        ctx.lineTo(x + MARKER, base);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }

      if (!labels) continue;
      ctx.fillStyle = m.state === "long" ? COLORS.up : m.state === "short" ? COLORS.downText : COLORS.flat;
      ctx.textBaseline = buy ? "top" : "bottom";
      const text = STATE_TEXT[m.state];
      const half = ctx.measureText(text).width / 2;
      const plotW = this.plotWidth();
      const tx = Math.min(Math.max(x, half + 2), plotW - half - 2); // keep it off the edges
      ctx.fillText(text, tx, buy ? base + 2 : base - 2);
    }
  }

  // visible bars, grouped
  private buildCandles(bucket: number): Candle[] {
    const from = Math.max(0, Math.floor(this.start / bucket) * bucket);
    const to = Math.min(this.bars.length, Math.ceil(this.start + this.count));
    const out: Candle[] = [];

    for (let i = from; i < to; i += bucket) {
      const end = Math.min(i + bucket, this.bars.length);
      let high = -Infinity;
      let low = Infinity;
      for (let j = i; j < end; j++) {
        high = Math.max(high, this.bars[j].high);
        low = Math.min(low, this.bars[j].low);
      }
      out.push({ index: i, open: this.bars[i].open, close: this.bars[end - 1].close, high, low });
    }
    return out;
  }
}

function line(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, color: string) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

// round up to 1, 2 or 5
function niceStep(raw: number): number {
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) {
    if (m * pow >= raw) return m * pow;
  }
  return 10 * pow;
}

// "2026-01-01t09:00:00" -> "2026-01-01 09:00"
export function shortTime(time: string): string {
  return time.replace("T", " ").replace(/(\d\d:\d\d):00(\.0+)?(Z|[+-]\d\d:?\d\d)?$/, "$1");
}
