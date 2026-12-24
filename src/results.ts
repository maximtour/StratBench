// works out the results from the fills and closes
import { annualise, scaleName } from "./scale";

// same as models.rs
export type Fill = {
  t: number;          // bar it filled on
  ticker: number;     // index of the ticker
  quantity: number;   // signed: + bought, - sold
  price: number;      // after slippage
  commission: number;
};

// same as models.rs
type PathStats = {
  total_return: number;      // final / start - 1
  max_drawdown: number;      // worst fall from a peak
  volatility: number | null; // std dev of the returns, per bar
  sharpe: number | null;     // mean / std dev, per bar
  fills: number;
  exposure: number;          // share of bars with a position
};

// profit of every round trip added up
type TradeTotals = { count: number; wins: number; gross_win: number; gross_loss: number };

// same as models.rs, worked out in rust so it stays small
export type StrategyRun = {
  map: string[];
  starting_capital: number;
  paths: number;
  steps: number;
  bands: number[][];   // equity quantiles, bands[quantile][t]
  stats: PathStats[];
  trades: TradeTotals;
  run_dir: string;
};

export type Analysis = {
  start: number;
  steps: number;
  paths: number;
  stats: PathStats[];
  trades: TradeTotals;
};

// ---------- maths ----------

// quantile of a sorted array
export function quantile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, n - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export const sortedNumbers = (values: number[]) =>
  values.filter(Number.isFinite).sort((a, b) => a - b);

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

// ---------- formatting ----------

const signed = (x: number, digits = 1) =>
  Number.isFinite(x) ? `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(digits)}` : "–";
export const pct = (x: number, digits = 1) =>
  Number.isFinite(x) ? `${(x * 100).toFixed(digits)}%` : "–";
export const signedPct = (x: number, digits = 1) => (Number.isFinite(x) ? `${signed(x * 100, digits)}%` : "–");
export const num = (x: number, digits = 2) => (Number.isFinite(x) ? x.toFixed(digits) : "–");
const money = (x: number) =>
  Number.isFinite(x)
    ? x.toLocaleString(undefined, { maximumFractionDigits: Math.abs(x) >= 100 ? 0 : 2 })
    : "–";
const signedMoney = (x: number) =>
  Number.isFinite(x) ? `${x > 0 ? "+" : x < 0 ? "−" : ""}${money(Math.abs(x))}` : "–";

// ---------- svg helpers ----------

const SVG_NS = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  parent?: Element,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  parent?.append(el);
  return el;
}

// round tick values
function niceTicks(min: number, max: number, count: number): number[] {
  if (!(max > min)) return [min];
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const ticks: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) {
    ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  }
  return ticks;
}

// tooltip of a chart
function tooltip(container: HTMLElement): HTMLDivElement {
  const tip = document.createElement("div");
  tip.className = "res-tip";
  tip.hidden = true;
  container.append(tip);
  return tip;
}

function placeTip(tip: HTMLDivElement, container: HTMLElement, x: number, y: number) {
  tip.hidden = false;
  const w = tip.offsetWidth;
  const left = x + 14 + w > container.clientWidth ? x - 14 - w : x + 14;
  tip.style.left = `${Math.max(0, left)}px`;
  tip.style.top = `${Math.max(0, y - tip.offsetHeight / 2)}px`;
}

function tipRows(tip: HTMLDivElement, title: string, rows: [string, string][]) {
  const head = document.createElement("div");
  head.className = "res-tip-title";
  head.textContent = title;
  tip.replaceChildren(
    head,
    ...rows.map(([label, value]) => {
      const row = document.createElement("div");
      row.className = "res-tip-row";
      const l = document.createElement("span");
      l.textContent = label;
      const v = document.createElement("b");
      v.textContent = value;
      row.append(l, v);
      return row;
    }),
  );
}

const MARGIN = { top: 12, right: 16, bottom: 26, left: 64 };

// ---------- equity fan ----------

export function drawEquity(
  container: HTMLElement,
  a: Analysis,
  bands: number[][],
  real: number[] | null = null, // drawn instead of the median
) {
  container.replaceChildren();
  const width = container.clientWidth;
  const height = container.clientHeight;
  if (width < 50 || a.steps === 0) return;

  const plotW = width - MARGIN.left - MARGIN.right;
  const plotH = height - MARGIN.top - MARGIN.bottom;
  const [p5, p25, p50, p75, p95] = bands;
  const main = real ?? p50;
  const mainName = real ? "real" : "median";

  let lo = a.start;
  let hi = a.start;
  for (let t = 0; t < a.steps; t++) {
    lo = Math.min(lo, p5[t], main[t]);
    hi = Math.max(hi, p95[t], main[t]);
  }
  const pad = (hi - lo) * 0.05 || Math.abs(a.start) * 0.05 || 1;
  lo -= pad;
  hi += pad;

  const last = Math.max(a.steps - 1, 1);
  const x = (t: number) => MARGIN.left + (t / last) * plotW;
  const y = (v: number) => MARGIN.top + (1 - (v - lo) / (hi - lo)) * plotH;

  const root = svg("svg", { width, height, class: "res-svg" }, container);

  // grid + y axis
  for (const v of niceTicks(lo, hi, 5)) {
    svg("line", { x1: MARGIN.left, x2: MARGIN.left + plotW, y1: y(v), y2: y(v), class: "res-grid" }, root);
    const label = svg("text", { x: MARGIN.left - 8, y: y(v), class: "res-tick", "text-anchor": "end", "dominant-baseline": "middle" }, root);
    label.textContent = money(v);
  }
  // x axis
  for (const t of niceTicks(0, last, 6)) {
    const label = svg("text", { x: x(t), y: height - 8, class: "res-tick", "text-anchor": "middle" }, root);
    label.textContent = String(t);
  }

  // outer 5-95%, inner 25-75%
  const area = (top: number[], bottom: number[]) => {
    let d = `M${x(0)},${y(top[0])}`;
    for (let t = 1; t < a.steps; t++) d += `L${x(t)},${y(top[t])}`;
    for (let t = a.steps - 1; t >= 0; t--) d += `L${x(t)},${y(bottom[t])}`;
    return d + "Z";
  };
  svg("path", { d: area(p95, p5), class: "res-band-outer" }, root);
  svg("path", { d: area(p75, p25), class: "res-band-inner" }, root);

  // starting capital
  svg("line", { x1: MARGIN.left, x2: MARGIN.left + plotW, y1: y(a.start), y2: y(a.start), class: "res-ref" }, root);
  const startLabel = svg("text", { x: MARGIN.left + 6, y: y(a.start) - 5, class: "res-ref-label" }, root);
  startLabel.textContent = "start";

  // median or real line
  let line = `M${x(0)},${y(main[0])}`;
  for (let t = 1; t < a.steps; t++) line += `L${x(t)},${y(main[t])}`;
  svg("path", { d: line, class: "res-median" }, root);

  // label at the end
  const endLabel = svg("text", { x: x(last) - 4, y: y(main[last]) - 8, class: "res-end-label", "text-anchor": "end" }, root);
  endLabel.textContent = `${mainName} ${money(main[last])}`;

  // hover, crosshair + bands
  const cross = svg("line", { y1: MARGIN.top, y2: MARGIN.top + plotH, class: "res-cross", visibility: "hidden" }, root);
  const dot = svg("circle", { r: 4, class: "res-dot", visibility: "hidden" }, root);
  const tip = tooltip(container);

  root.addEventListener("mousemove", (e) => {
    const bounds = root.getBoundingClientRect();
    const mx = e.clientX - bounds.left;
    if (mx < MARGIN.left || mx > MARGIN.left + plotW) return hide();
    const t = Math.round(((mx - MARGIN.left) / plotW) * last);
    cross.setAttribute("x1", String(x(t)));
    cross.setAttribute("x2", String(x(t)));
    cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", String(x(t)));
    dot.setAttribute("cy", String(y(main[t])));
    dot.setAttribute("visibility", "visible");
    tipRows(tip, `Bar ${t}`, [
      ...(real ? [["Real", money(real[t])] as [string, string]] : []),
      ["95th pct", money(p95[t])],
      ["75th pct", money(p75[t])],
      ["Median", money(p50[t])],
      ["25th pct", money(p25[t])],
      ["5th pct", money(p5[t])],
    ]);
    placeTip(tip, container, x(t), y(main[t]));
  });
  const hide = () => {
    cross.setAttribute("visibility", "hidden");
    dot.setAttribute("visibility", "hidden");
    tip.hidden = true;
  };
  root.addEventListener("mouseleave", hide);
}

// ---------- distribution curve ----------

// how many values are <= x
function countAtOrBelow(sorted: number[], x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// smooth curve of the values, mirrored at the floor
function density(sorted: number[], points: number[], floor: number | null): { ys: number[]; bandwidth: number } {
  const n = sorted.length;
  const m = mean(sorted);
  const sd = Math.sqrt(sorted.reduce((a, v) => a + (v - m) ** 2, 0) / Math.max(n - 1, 1));
  const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25);
  // silverman's rule, with a fallback
  const spread = Math.min(sd, iqr / 1.34) || sd || Math.abs(m) * 0.01 || 1e-3;
  const bandwidth = 0.9 * spread * n ** -0.2;

  const norm = 1 / (n * bandwidth * Math.sqrt(2 * Math.PI));
  const ys = points.map((x) => {
    let sum = 0;
    for (const v of sorted) {
      const z = (x - v) / bandwidth;
      if (z > -6 && z < 6) sum += Math.exp(-0.5 * z * z);
      if (floor !== null) {
        const zr = (x - (2 * floor - v)) / bandwidth; // mirrored at the floor
        if (zr > -6 && zr < 6) sum += Math.exp(-0.5 * zr * zr);
      }
    }
    return sum * norm;
  });
  return { ys, bandwidth };
}

export function drawDistribution(
  container: HTMLElement,
  values: number[],
  format: (x: number) => string,    // axis labels
  tipFormat: (x: number) => string, // hovered value
  marker: number | null, // value to draw a line at
  floor: number | null,  // lowest possible value
  real: number | null = null, // result of the real history
) {
  container.replaceChildren();
  const width = container.clientWidth;
  const height = container.clientHeight;
  const sorted = sortedNumbers(values);
  if (width < 50 || sorted.length === 0) return;

  const left = 16;
  const plotW = width - left - MARGIN.right;
  const plotH = height - MARGIN.top - MARGIN.bottom;
  const baseline = MARGIN.top + plotH;

  // go past the data so the tails reach 0
  const POINTS = 200;
  const { bandwidth } = density(sorted, [], floor);
  let lo = sorted[0] - 3 * bandwidth;
  let hi = sorted[sorted.length - 1] + 3 * bandwidth;
  if (real !== null) {
    // keep the real one in view
    lo = Math.min(lo, real - bandwidth);
    hi = Math.max(hi, real + bandwidth);
  }
  if (floor !== null) lo = Math.max(lo, floor);
  const xs = Array.from({ length: POINTS }, (_, i) => lo + ((hi - lo) * i) / (POINTS - 1));
  const { ys } = density(sorted, xs, floor);
  const top = Math.max(...ys) * 1.08 || 1;

  const x = (v: number) => left + ((v - lo) / (hi - lo)) * plotW;
  const y = (d: number) => MARGIN.top + (1 - d / top) * plotH;

  const root = svg("svg", { width, height, class: "res-svg" }, container);

  for (const v of niceTicks(lo, hi, 5)) {
    svg("line", { x1: x(v), x2: x(v), y1: MARGIN.top, y2: baseline, class: "res-grid" }, root);
    const label = svg("text", { x: x(v), y: height - 8, class: "res-tick", "text-anchor": "middle" }, root);
    label.textContent = format(v);
  }

  // area, then the curve
  let line = `M${x(xs[0])},${y(ys[0])}`;
  for (let i = 1; i < POINTS; i++) line += `L${x(xs[i])},${y(ys[i])}`;
  svg("path", { d: `${line}L${x(hi)},${baseline}L${x(lo)},${baseline}Z`, class: "res-density-fill" }, root);
  svg("path", { d: line, class: "res-density-line" }, root);

  if (marker !== null && marker >= lo && marker <= hi) {
    svg("line", { x1: x(marker), x2: x(marker), y1: MARGIN.top, y2: baseline, class: "res-ref" }, root);
  }

  // label the median
  const median = quantile(sorted, 0.5);
  svg("line", { x1: x(median), x2: x(median), y1: MARGIN.top, y2: baseline, class: "res-median-mark" }, root);
  const medianLabel = svg("text", {
    x: x(median) + 5,
    y: MARGIN.top + 10,
    class: "res-end-label",
    "text-anchor": x(median) > left + plotW - 90 ? "end" : "start",
  }, root);
  if (medianLabel.getAttribute("text-anchor") === "end") medianLabel.setAttribute("x", String(x(median) - 5));
  medianLabel.textContent = `median ${tipFormat(median)}`;

  // mark the real one
  if (real !== null) {
    svg("line", { x1: x(real), x2: x(real), y1: MARGIN.top, y2: baseline, class: "res-real-mark" }, root);
    const flip = x(real) > left + plotW - 90;
    const label = svg("text", {
      x: x(real) + (flip ? -5 : 5),
      y: MARGIN.top + 26, // under the median label
      class: "res-end-label",
      "text-anchor": flip ? "end" : "start",
    }, root);
    label.textContent = `real ${tipFormat(real)}`;
  }

  svg("line", { x1: left, x2: left + plotW, y1: baseline, y2: baseline, class: "res-axis" }, root);

  // hover, crosshair + share of paths
  const cross = svg("line", { y1: MARGIN.top, y2: baseline, class: "res-cross", visibility: "hidden" }, root);
  const dot = svg("circle", { r: 4, class: "res-dot", visibility: "hidden" }, root);
  const tip = tooltip(container);
  const hide = () => {
    cross.setAttribute("visibility", "hidden");
    dot.setAttribute("visibility", "hidden");
    tip.hidden = true;
  };

  root.addEventListener("mousemove", (e) => {
    const mx = e.clientX - root.getBoundingClientRect().left;
    if (mx < left || mx > left + plotW) return hide();
    const i = Math.round(((mx - left) / plotW) * (POINTS - 1));
    const value = xs[i];
    const below = countAtOrBelow(sorted, value) / sorted.length;
    cross.setAttribute("x1", String(x(value)));
    cross.setAttribute("x2", String(x(value)));
    cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", String(x(value)));
    dot.setAttribute("cy", String(y(ys[i])));
    dot.setAttribute("visibility", "visible");
    tipRows(tip, tipFormat(value), [
      ["Paths at or below", pct(below, 0)],
      ["Paths above", pct(1 - below, 0)],
    ]);
    placeTip(tip, container, x(value), y(ys[i]));
  });
  root.addEventListener("mouseleave", hide);
}

// ---------- tiles + tables ----------

export function tile(label: string, value: string, note: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "res-tile";
  const l = document.createElement("span");
  l.className = "res-tile-label";
  l.textContent = label;
  const v = document.createElement("span");
  v.className = "res-tile-value";
  v.textContent = value;
  const n = document.createElement("span");
  n.className = "res-tile-note";
  n.textContent = note;
  el.append(l, v, n);
  return el;
}

function renderTiles(container: HTMLElement, a: Analysis) {
  const returns = sortedNumbers(a.stats.map((s) => s.total_return));
  const drawdowns = sortedNumbers(a.stats.map((s) => s.max_drawdown));
  const losing = a.stats.filter((s) => s.total_return < 0).length;
  const { count, wins } = a.trades;

  container.replaceChildren(
    tile("Median return", signedPct(quantile(returns, 0.5)), `5th to 95th: ${signedPct(quantile(returns, 0.05))} to ${signedPct(quantile(returns, 0.95))}`),
    tile("Chance of a loss", pct(losing / a.paths, 0), `${losing.toLocaleString()} of ${a.paths.toLocaleString()} paths end below start`),
    tile("Median max drawdown", pct(quantile(drawdowns, 0.5)), `95th: ${pct(quantile(drawdowns, 0.95))}`),
    tile("Win rate", count ? pct(wins / count, 0) : "–", `${count.toLocaleString()} round trips`),
  );
}

// one metric per row
const METRICS: { label: string; get: (s: PathStats) => number; format: (x: number) => string }[] = [
  { label: "Total return", get: (s) => s.total_return, format: (x) => signedPct(x) },
  { label: "Max drawdown", get: (s) => s.max_drawdown, format: (x) => pct(x) },
  { get label() { return `Volatility (${scaleName()})`; }, get: (s) => s.volatility ?? NaN, format: (x) => pct(annualise(x), 1) },
  { get label() { return `Sharpe (${scaleName()})`; }, get: (s) => s.sharpe ?? NaN, format: (x) => num(annualise(x), 2) },
  { label: "Fills", get: (s) => s.fills, format: (x) => num(x, 1) },
  { label: "Time in market", get: (s) => s.exposure, format: (x) => pct(x, 0) },
];

function renderStatsTable(table: HTMLTableElement, a: Analysis) {
  const head = document.createElement("thead");
  head.innerHTML = "<tr><th>Across paths</th><th>5th pct</th><th>Median</th><th>Mean</th><th>95th pct</th></tr>";
  const body = document.createElement("tbody");
  for (const m of METRICS) {
    const values = sortedNumbers(a.stats.map(m.get));
    const cells = [
      quantile(values, 0.05),
      quantile(values, 0.5),
      values.length ? mean(values) : NaN,
      quantile(values, 0.95),
    ];
    const row = document.createElement("tr");
    const name = document.createElement("th");
    name.textContent = m.label;
    row.append(name, ...cells.map((c) => {
      const td = document.createElement("td");
      td.textContent = m.format(c);
      return td;
    }));
    body.append(row);
  }
  table.replaceChildren(head, body);
}

export function renderTrades(list: HTMLElement, a: Analysis) {
  const { count, wins, gross_win: grossWin, gross_loss: grossLoss } = a.trades;
  const losses = count - wins;

  const facts: [string, string][] = [
    ["Round trips", count.toLocaleString()],
    ["Per path", num(count / a.paths, 1)],
    ["Average trade", count ? signedMoney((grossWin - grossLoss) / count) : "–"],
    ["Average win", wins ? signedMoney(grossWin / wins) : "–"],
    ["Average loss", losses ? signedMoney(-grossLoss / losses) : "–"],
    ["Profit factor", grossLoss > 0 ? num(grossWin / grossLoss, 2) : "–"],
  ];
  list.replaceChildren(
    ...facts.flatMap(([label, value]) => {
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = value;
      return [dt, dd];
    }),
  );
}

// ---------- public api ----------

let current: { a: Analysis; bands: number[][] } | null = null;

const el = (id: string) => document.querySelector<HTMLElement>(id)!;

// draw the charts at their current size
export function redrawResults() {
  if (!current) return;
  const { a, bands } = current;
  drawEquity(el("#res-equity"), a, bands);
  drawDistribution(el("#res-ret-dist"), a.stats.map((s) => s.total_return), (x) => signedPct(x, 0), (x) => signedPct(x, 1), 0, null);
  drawDistribution(el("#res-dd-dist"), a.stats.map((s) => s.max_drawdown), (x) => pct(x, 0), (x) => pct(x, 1), null, 0);
}

export const analyse = (run: StrategyRun): Analysis =>
  ({ start: run.starting_capital, steps: run.steps, paths: run.paths, stats: run.stats, trades: run.trades });

// show a finished run, returns a summary
export function showResults(run: StrategyRun): string {
  const a = analyse(run);
  current = { a, bands: run.bands };

  el("#results-empty").hidden = true;
  el("#results").hidden = false;
  el("#res-equity-sub").textContent =
    `${a.paths.toLocaleString()} paths × ${a.steps} bars, starting at ${money(a.start)}. Median line with 25–75% and 5–95% bands`;
  renderTiles(el("#res-tiles"), a);
  renderStatsTable(el("#res-table") as HTMLTableElement, a);
  renderTrades(el("#res-trades"), a);
  redrawResults();

  const median = quantile(sortedNumbers(a.stats.map((s) => s.total_return)), 0.5);
  return `${a.paths.toLocaleString()} paths, median return ${signedPct(median)}, ${a.trades.count.toLocaleString()} round trips`;
}

// keep the charts sized
export function watchSize(ids: string[], draw: () => void) {
  let pending = false;
  const observer = new ResizeObserver(() => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      draw();
    });
  });
  for (const id of ids) observer.observe(el(id));
}

export const watchResultsSize = () =>
  watchSize(["#res-equity", "#res-ret-dist", "#res-dd-dist"], redrawResults);
