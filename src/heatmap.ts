// walk forward table, heatmap and ranked list of a search
import { shortTime } from "./candles";
import { annualise, scaleName } from "./scale";
import { getParams, setParamValues } from "./strategy";

// same as models.rs
type VariantResult = {
  median_equity: number | null;
  p5_equity: number | null;
  median_sharpe: number | null; // null if half were ruined
  median_drawdown: number | null;
  p95_drawdown: number | null;
  median_trades: number | null;
  loss_rate: number | null;
  ruin_rate: number | null;
};

// one level per param
type ResultNode = { [value: string]: ResultNode } | VariantResult;

type Search = { params: string[]; results: ResultNode };

// same as walk_forward.rs
type WalkWindow = {
  fit: [string, string];  // first and last time
  test: [string, string];
  best: Record<string, unknown>; // params of the best variant
  fit_result: VariantResult;
  test_result: VariantResult;
  search: Search;
};

// same as models.rs
export type SearchRun = { windows: WalkWindow[]; run_dir: string };

type Value = number | boolean;
type Variant = { values: Value[]; result: VariantResult }; // same order as the names

type Metric = {
  key: keyof VariantResult;
  label: string;
  best: "high" | "low";
  format: (x: number) => string;
};

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const whole = (x: number) => Math.round(x).toLocaleString();

const METRICS: Metric[] = [
  {
    key: "median_sharpe",
    get label() { return `Median Sharpe (${scaleName()})`; }, // changes with the data
    best: "high",
    format: (x) => annualise(x).toFixed(2).replace(/^-0\.00$/, "0.00"),
  },
  { key: "median_equity", label: "Median final equity", best: "high", format: whole },
  { key: "p5_equity", label: "5th percentile final equity", best: "high", format: whole },
  { key: "median_drawdown", label: "Median max drawdown", best: "low", format: pct },
  { key: "p95_drawdown", label: "95th percentile max drawdown", best: "low", format: pct },
  { key: "loss_rate", label: "Paths that lost money", best: "low", format: pct },
  { key: "ruin_rate", label: "Paths ruined", best: "low", format: pct },
  { key: "median_trades", label: "Median trades", best: "high", format: (x) => x.toFixed(0) },
];
const RUINED = METRICS.find((m) => m.key === "ruin_rate")!;

// blue, dark = worst and bright = best
const RAMP = [[18, 35, 61], [14, 61, 126], [27, 100, 190], [51, 140, 237], [132, 185, 243], [204, 227, 253]];

// max rows in the list
const MAX_ROWS = 500;

// no numbers past this many cells
const LABEL_COLUMNS = 9;
const LABEL_ROWS = 16;

// paint an image past this many cells
const MAX_BUTTONS = 1500;
const NO_VALUE = [27, 27, 29]; // same as --panel-2

// most columns an axis spreads out to
const MAX_SLOTS = 500;

const MIN_CELLS = 4;  // max zoom
const DRAG_START = 4; // pixels before a click is a drag
const DOUBLE_CLICK = 400; // ms between the clicks

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(id)!;

let names: string[] = [];       // params we searched
let axes: Value[][] = [];       // every value of each param
let slots: (Value | null)[][] = []; // columns of each axis, null is a gap
let slotOf: Map<Value, number>[] = []; // column of each value
let variants: Variant[] = [];
let byKey = new Map<string, Variant>();
let baseParams: Record<string, unknown> = {}; // params we didn't search
let slice: Value[] = [];        // value of the params not on an axis
let selected: Variant | null = null;
let zoom = { x: 0, y: 0, cols: 1, rows: 1 };   // cells in view
let score: (v: Variant) => number | null = () => null; // colour of each variant
let drawPending = false;
let dragged = false;            // moved, so not a click
let axisChoice = { x: 0, y: 1 }; // params on the axes, -1 = none

// ---------- reading the results ----------

const keyOf = (values: Value[]) => values.join("|");
const metricOf = (id: string) => METRICS.find((m) => m.key === $<HTMLSelectElement>(id).value)!;

// turn the keys back into values
function parseValue(name: string, text: string): Value {
  const kind = getParams().find((p) => p.name === name)?.kind;
  return kind === "bool" ? text === "true" : Number(text);
}

// list every variant
function collect(node: ResultNode, values: Value[], out: Variant[]) {
  if (values.length === names.length) {
    out.push({ values, result: node as VariantResult });
    return;
  }
  const name = names[values.length];
  for (const [text, child] of Object.entries(node as { [value: string]: ResultNode })) {
    collect(child, [...values, parseValue(name, text)], out);
  }
}

// sort best first, missing values last
function ranked(metric: Metric): Variant[] {
  const sign = metric.best === "high" ? -1 : 1;
  return [...variants].sort((a, b) => {
    const x = a.result[metric.key];
    const y = b.result[metric.key];
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return sign * (x - y);
  });
}

const formatMetric = (metric: Metric, v: Variant) => {
  const value = v.result[metric.key];
  return value === null ? "–" : metric.format(value);
};

// ---------- colour ----------

// how good a value is, 0 to 1
function goodness(metric: Metric): (v: Variant) => number | null {
  let min = Infinity;
  let max = -Infinity;
  for (const v of variants) {
    const x = v.result[metric.key];
    if (x === null) continue;
    min = Math.min(min, x);
    max = Math.max(max, x);
  }

  return (v) => {
    const x = v.result[metric.key];
    if (x === null) return null;
    const share = max > min ? (x - min) / (max - min) : 1;
    return metric.best === "high" ? share : 1 - share;
  };
}

function rampColour(share: number): number[] {
  const position = share * (RAMP.length - 1);
  const low = Math.min(Math.floor(position), RAMP.length - 2);
  return RAMP[low].map((c, i) => Math.round(c + (RAMP[low + 1][i] - c) * (position - low)));
}

// ---------- tooltip ----------

// show the tooltip next to the cell
function showTip(v: Variant, cell: DOMRect) {
  const tip = $("#heat-tip");
  const title = document.createElement("div");
  title.className = "res-tip-title";
  title.textContent = names.map((n, i) => `${n} ${v.values[i]}`).join(", ");

  const rows = METRICS.map((m) => {
    const row = document.createElement("div");
    row.className = "res-tip-row";
    const value = document.createElement("b");
    value.textContent = formatMetric(m, v);
    row.append(m.label, value);
    return row;
  });
  tip.replaceChildren(title, ...rows);
  tip.hidden = false;

  // keep it inside the window
  const { width, height } = tip.getBoundingClientRect();
  const left = cell.right + 8 + width > window.innerWidth ? cell.left - width - 8 : cell.right + 8;
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.max(8, Math.min(cell.top, window.innerHeight - height - 8))}px`;
}

const hideTip = () => ($("#heat-tip").hidden = true);

// ---------- heatmap ----------

// space the values out by how far apart they are
function spread(values: Value[]): (Value | null)[] {
  const xs = values.map(Number);
  let smallest = Infinity;
  for (let i = 1; i < xs.length; i++) smallest = Math.min(smallest, xs[i] - xs[i - 1]);
  const unit = Math.max(smallest, (xs[xs.length - 1] - xs[0]) / MAX_SLOTS);

  const out: (Value | null)[] = [values[0]];
  for (let i = 1; i < xs.length; i++) {
    const gaps = Math.max(1, Math.round((xs[i] - xs[i - 1]) / unit));
    for (let k = 1; k < gaps; k++) out.push(null);
    out.push(values[i]);
  }
  return out;
}

// variant at x, y, none in a gap
function variantAt(x: Value | null, y: Value | null): Variant | undefined {
  const hasY = axisChoice.y >= 0;
  if (x === null || (hasY && y === null)) return undefined;
  const values = [...slice];
  values[axisChoice.x] = x;
  if (hasY) values[axisChoice.y] = y!;
  return byKey.get(keyOf(values));
}

// column and row of a variant, null if it's in another slice
function slotAt(v: Variant): { col: number; row: number } | null {
  const { x, y } = axisChoice;
  if (!v.values.every((value, i) => i === x || i === y || value === slice[i])) return null;
  const col = slotOf[x].get(v.values[x])!;
  const row = y < 0 ? 0 : slots[y].length - 1 - slotOf[y].get(v.values[y])!;
  return { col, row };
}

function heatCell(v: Variant, metric: Metric, share: number | null, showLabel: boolean): HTMLElement {
  const cell = document.createElement("button");
  cell.type = "button";
  cell.className = "heat-cell";
  cell.dataset.key = keyOf(v.values);
  cell.classList.toggle("selected", v === selected);
  cell.setAttribute(
    "aria-label",
    `${names.map((n, i) => `${n} ${v.values[i]}`).join(", ")}: ${metric.label} ${formatMetric(metric, v)}`,
  );

  if (share === null) {
    cell.classList.add("no-value");
  } else {
    cell.style.background = `rgb(${rampColour(share).join(",")})`;
    cell.classList.toggle("bright", share > 0.48); // dark text on bright cells
  }
  if (showLabel) cell.textContent = formatMetric(metric, v);

  return cell;
}

// labels of the columns in view, blank if there's no room
function axisLabels(values: (Value | null)[], from: number, shown: number, most: number): string[] {
  const every = Math.ceil(shown / most);
  const out: string[] = [];
  let last = -Infinity;
  for (let i = 0; i < from + shown; i++) {
    const show = values[i] !== null && i - last >= every;
    if (show) last = i;
    if (i >= from) out.push(show ? String(values[i]) : "");
  }
  return out;
}

function axisLabel(text: string, className: string, area: string): HTMLElement {
  const label = document.createElement("span");
  label.className = className;
  label.textContent = text;
  label.style.gridArea = area;
  return label;
}

// redraw everything
function drawHeatmap() {
  const metric = metricOf("#heat-metric");
  score = goodness(metric);
  drawCells();

  $("#heat-x-name").textContent = names[axisChoice.x];
  $("#heat-y-name").textContent = axisChoice.y < 0 ? "" : names[axisChoice.y];
  drawLegend(metric);
}

// y values, biggest at the top
const yValues = (): (Value | null)[] =>
  axisChoice.y < 0 ? [null] : [...slots[axisChoice.y]].reverse();

// cells in view
function inView() {
  const allXs = slots[axisChoice.x];
  const allYs = yValues();
  const cols = Math.round(zoom.cols);
  const rows = Math.round(zoom.rows);
  const left = Math.min(Math.round(zoom.x), allXs.length - cols);
  const top = Math.min(Math.round(zoom.y), allYs.length - rows);
  return { left, top, xs: allXs.slice(left, left + cols), ys: allYs.slice(top, top + rows) };
}

type Draw = (v: Variant, col: number, row: number) => void;

// every variant in view with its column and row, row by row
function eachCell(draw: Draw) {
  const { xs, ys } = inView();
  ys.forEach((y, row) => xs.forEach((x, col) => {
    const v = variantAt(x, y);
    if (v) draw(v, col, row);
  }));
}

// same in any order, loops over whichever is fewer
function eachInView(draw: Draw) {
  const { left, top, xs, ys } = inView();
  if (xs.length * ys.length <= variants.length) return eachCell(draw);
  for (const v of variants) {
    const at = slotAt(v);
    if (!at) continue;
    const col = at.col - left;
    const row = at.row - top;
    if (col >= 0 && col < xs.length && row >= 0 && row < ys.length) draw(v, col, row);
  }
}

// paint the cells as an image
function cellImage(cols: number, rows: number): HTMLElement {
  const canvas = document.createElement("canvas");
  canvas.className = "heat-image";
  canvas.width = cols;
  canvas.height = rows;
  canvas.style.gridArea = `1 / 2 / ${rows + 1} / ${cols + 2}`;

  const ctx = canvas.getContext("2d")!;
  const image = ctx.createImageData(cols, rows);
  eachInView((v, col, row) => {
    const share = score(v);
    const colour = share === null ? NO_VALUE : rampColour(share);
    image.data.set([...colour, 255], (row * cols + col) * 4);
  });
  ctx.putImageData(image, 0, 0);
  return canvas;
}

// only draw the cells in view
function drawCells() {
  hideTip();
  const metric = metricOf("#heat-metric");
  const grid = $("#heat-grid");
  const focused = grid.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;

  const { left, top, xs, ys } = inView();
  const cols = xs.length;
  const rows = ys.length;
  const showLabel = cols <= LABEL_COLUMNS && rows <= LABEL_ROWS;
  const asImage = cols * rows > MAX_BUTTONS;

  // fit the longest label
  const longest = Math.max(...yValues().map((y) => (y === null ? 0 : String(y).length)));
  grid.style.gridTemplateColumns = `calc(${longest}ch + 6px) repeat(${cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr)) max-content`;
  grid.style.gap = asImage || Math.max(cols, rows) > 40 ? "0" : "2px";
  grid.classList.toggle("zoomed", cols < slots[axisChoice.x].length || rows < yValues().length);

  const cells = document.createDocumentFragment();
  const addCell = (v: Variant, col: number, row: number) => {
    const cell = heatCell(v, metric, score(v), showLabel);
    cell.style.gridArea = `${row + 1} / ${col + 2}`;
    cells.append(cell);
  };
  if (asImage) {
    cells.append(cellImage(cols, rows));
    // keep the outline of the selected cell
    const at = selected && slotAt(selected);
    const col = at ? at.col - left : -1;
    const row = at ? at.row - top : -1;
    if (col >= 0 && col < cols && row >= 0 && row < rows) addCell(selected!, col, row);
  } else {
    eachCell(addCell);
  }

  axisLabels(yValues(), top, rows, 20).forEach((text, i) => cells.append(axisLabel(text, "heat-y-label", `${i + 1} / 1`)));
  axisLabels(slots[axisChoice.x], left, cols, 12)
    .forEach((text, i) => cells.append(axisLabel(text, "heat-x-label", `${rows + 1} / ${i + 2}`)));
  grid.replaceChildren(cells);

  // give the focus back
  if (focused) grid.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus();
}

// ---------- zoom and pan ----------

// show every cell
function fitZoom() {
  zoom = { x: 0, y: 0, cols: slots[axisChoice.x].length, rows: yValues().length };
}

// keep the view inside the heatmap
function clampZoom() {
  const width = slots[axisChoice.x].length;
  const height = yValues().length;
  zoom.cols = Math.min(Math.max(zoom.cols, MIN_CELLS), width);
  zoom.rows = Math.min(Math.max(zoom.rows, MIN_CELLS), height);
  zoom.x = Math.min(Math.max(zoom.x, 0), width - zoom.cols);
  zoom.y = Math.min(Math.max(zoom.y, 0), height - zoom.rows);
}

// pan to a variant if it's off screen
function showVariant(v: Variant) {
  const { col: x, row: y } = slotAt(v)!; // v is in the slice
  const { left, top, xs, ys } = inView();
  if (x < left || x >= left + xs.length) zoom.x = x + 0.5 - zoom.cols / 2;
  if (y < top || y >= top + ys.length) zoom.y = y + 0.5 - zoom.rows / 2;
  clampZoom();
}

// area of the cells on screen
function cellArea(): DOMRect {
  const grid = $("#heat-grid").getBoundingClientRect();
  const label = $("#heat-grid .heat-x-label").getBoundingClientRect(); // first label
  return new DOMRect(label.left, grid.top, grid.right - label.left, label.top - grid.top);
}

// variant under the mouse
function cellUnder(e: Event): { v: Variant; cell: DOMRect } | null {
  const target = e.target as HTMLElement;
  const button = target.closest<HTMLElement>(".heat-cell");
  if (button) return { v: byKey.get(button.dataset.key!)!, cell: button.getBoundingClientRect() };
  if (!target.matches(".heat-image") || drawPending) return null;

  // work it out from the mouse
  const { clientX, clientY } = e as MouseEvent;
  const area = target.getBoundingClientRect();
  const { xs, ys } = inView();
  const width = area.width / xs.length;
  const height = area.height / ys.length;
  const col = Math.min(Math.max(Math.floor((clientX - area.left) / width), 0), xs.length - 1);
  const row = Math.min(Math.max(Math.floor((clientY - area.top) / height), 0), ys.length - 1);
  const v = variantAt(xs[col], ys[row]);
  return v ? { v, cell: new DOMRect(area.left + col * width, area.top + row * height, width, height) } : null;
}

// redraw once per frame
function scheduleCells() {
  if (drawPending) return;
  drawPending = true;
  requestAnimationFrame(() => {
    drawPending = false;
    if (variants.length === 0) return; // results were cleared
    drawCells();
    hideTip(); // focus shows the tooltip
  });
}

// zoom around the cursor
function onWheel(e: WheelEvent) {
  e.preventDefault();
  if (drawPending) return; // wait for the redraw
  const area = cellArea();
  const shareX = Math.min(Math.max((e.clientX - area.left) / area.width, 0), 1);
  const shareY = Math.min(Math.max((e.clientY - area.top) / area.height, 0), 1);
  const anchorX = zoom.x + shareX * zoom.cols;
  const anchorY = zoom.y + shareY * zoom.rows;

  const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15;
  zoom.cols *= factor;
  zoom.rows *= factor;
  clampZoom();
  zoom.x = anchorX - shareX * zoom.cols;
  zoom.y = anchorY - shareY * zoom.rows;
  clampZoom();
  scheduleCells();
}

// drag to pan
function initPan(grid: HTMLElement) {
  let start: { mouseX: number; mouseY: number; x: number; y: number; area: DOMRect } | null = null;

  grid.addEventListener("pointerdown", (e) => {
    dragged = false;
    if (e.button !== 0 || drawPending) return;
    start = { mouseX: e.clientX, mouseY: e.clientY, x: zoom.x, y: zoom.y, area: cellArea() };
  });

  grid.addEventListener("pointermove", (e) => {
    if (!start) return;
    if (e.buttons === 0) return stop(); // released outside
    const dx = e.clientX - start.mouseX;
    const dy = e.clientY - start.mouseY;
    if (!dragged) {
      if (Math.hypot(dx, dy) < DRAG_START) return;
      dragged = true;
      grid.setPointerCapture(e.pointerId); // keep panning outside
      grid.classList.add("grabbing");
      hideTip();
    }

    zoom.x = start.x - (dx / start.area.width) * zoom.cols;
    zoom.y = start.y - (dy / start.area.height) * zoom.rows;
    clampZoom();
    scheduleCells();
  });

  const stop = () => {
    start = null;
    grid.classList.remove("grabbing");
  };
  grid.addEventListener("pointerup", stop);
  grid.addEventListener("pointercancel", stop);
}

// one handler for the whole grid
function initGrid() {
  const grid = $("#heat-grid");
  const tipFor = (e: Event) => {
    const under = grid.classList.contains("grabbing") ? null : cellUnder(e);
    if (under) showTip(under.v, under.cell);
    else hideTip();
  };

  // redrawing breaks dblclick, time it ourselves
  let lastClick = { time: -Infinity, x: 0, y: 0 };
  grid.addEventListener("click", (e) => {
    if (dragged) return;
    const near = Math.hypot(e.clientX - lastClick.x, e.clientY - lastClick.y) < DRAG_START;
    if (near && e.timeStamp - lastClick.time < DOUBLE_CLICK) {
      lastClick.time = -Infinity;
      fitZoom();
      scheduleCells();
      return;
    }

    lastClick = { time: e.timeStamp, x: e.clientX, y: e.clientY };
    const under = cellUnder(e);
    if (under) selectVariant(under.v);
  });
  grid.addEventListener("pointermove", tipFor);
  grid.addEventListener("pointerleave", hideTip);
  grid.addEventListener("focusin", tipFor);
  grid.addEventListener("focusout", hideTip);

  grid.addEventListener("wheel", onWheel, { passive: false });
  initPan(grid);
}

// colour bar with the worst and best value
function drawLegend(metric: Metric) {
  const order = ranked(metric).filter((v) => v.result[metric.key] !== null);
  $("#heat-legend").hidden = order.length === 0;
  if (order.length === 0) return;

  $("#heat-worst").textContent = `Worst ${formatMetric(metric, order[order.length - 1])}`;
  $("#heat-best").textContent = `Best ${formatMetric(metric, order[0])}`;
  $("#heat-ramp").style.background = `linear-gradient(90deg, ${RAMP.map((c) => `rgb(${c.join(",")})`).join(",")})`;
}

// ---------- heatmap controls ----------

function fillSelect(select: HTMLSelectElement, options: [string, string][], value: string) {
  select.replaceChildren(...options.map(([v, text]) => new Option(text, v)));
  select.value = value;
}

// picker for each param not on an axis
function drawSliceControls() {
  const fields = names.flatMap((name, i) => {
    if (i === axisChoice.x || i === axisChoice.y) return [];

    const label = document.createElement("label");
    label.className = "opt-control";
    const select = document.createElement("select");
    select.className = "input";
    fillSelect(select, axes[i].map((v, k) => [String(k), String(v)]), String(axes[i].indexOf(slice[i])));
    select.addEventListener("change", () => {
      slice[i] = axes[i][Number(select.value)];
      drawHeatmap();
    });
    label.append(name, select);
    return [label];
  });

  $("#heat-slice").replaceChildren(...fields);
  $("#heat-slice").hidden = fields.length === 0;
}

// same param on both axes = swap them
function setAxis(axis: "x" | "y", param: number) {
  const other = axis === "x" ? "y" : "x";
  if (axisChoice[other] === param) axisChoice[other] = axisChoice[axis];
  axisChoice[axis] = param;

  $<HTMLSelectElement>("#heat-x").value = String(axisChoice.x);
  $<HTMLSelectElement>("#heat-y").value = String(axisChoice.y);
  fitZoom();
  drawSliceControls();
  drawHeatmap();
}

// ---------- ranked list ----------

function listRow(v: Variant, rank: number, columns: Metric[]): HTMLElement {
  const row = document.createElement("tr");
  row.dataset.key = keyOf(v.values);
  row.tabIndex = 0;
  row.classList.toggle("active", v === selected);

  // results first so they stay visible
  const texts = [String(rank), ...columns.map((m) => formatMetric(m, v)), ...v.values.map(String)];
  for (const text of texts) {
    const td = document.createElement("td");
    td.textContent = text;
    row.append(td);
  }
  return row;
}

function drawList() {
  const metric = metricOf("#rank-metric");
  // always show how often it blew up
  const columns = metric === RUINED ? [RUINED] : [metric, RUINED];
  const order = ranked(metric);

  const head = document.createElement("tr");
  const titles: [string, string][] = [
    ["#", "Rank"],
    ...columns.map((m): [string, string] => [m === RUINED ? "Ruined" : "Result", m.label]),
    ...names.map((n): [string, string] => [n, n]),
  ];
  for (const [text, title] of titles) {
    const th = document.createElement("th");
    th.textContent = text;
    th.title = title;
    head.append(th);
  }
  $("#rank-head").replaceChildren(head);
  $("#rank-body").replaceChildren(...order.slice(0, MAX_ROWS).map((v, i) => listRow(v, i + 1, columns)));
  $("#rank-note").textContent = order.length > MAX_ROWS
    ? `Top ${MAX_ROWS} of ${order.length.toLocaleString()}`
    : `${order.length.toLocaleString()} variant${order.length === 1 ? "" : "s"}`;
}

// ---------- selecting a variant ----------

// use the params of a variant and highlight it
function selectVariant(v: Variant) {
  selected = v;
  slice = [...v.values]; // show the right slice

  // set the other params back too
  const searched = Object.fromEntries(names.map((n, i) => [n, v.values[i]]));
  setParamValues({ ...baseParams, ...searched });

  if (names.length > 0) {
    showVariant(v);
    drawSliceControls();
    drawCells();
  }

  for (const row of $("#rank-body").querySelectorAll<HTMLElement>("tr")) {
    const active = row.dataset.key === keyOf(v.values);
    row.classList.toggle("active", active);
    if (active) row.scrollIntoView({ block: "nearest" });
  }
  $("#opt-applied").textContent = "Applied to Properties. Press Run strategy to test it.";
}

// list the metrics, keep the choice
function fillMetricSelects() {
  const metrics = METRICS.map((m): [string, string] => [m.key, m.label]);
  for (const id of ["#heat-metric", "#rank-metric"]) {
    const select = $<HTMLSelectElement>(id);
    fillSelect(select, metrics, select.value || "median_sharpe");
  }
}

// ---------- median of the windows ----------

const MEDIAN = "median"; // dropdown value

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// null if half or more are missing, same as models.rs
function medianOrNull(xs: (number | null)[]): number | null {
  const known = xs.filter((x): x is number => x !== null);
  return known.length * 2 > xs.length ? median(known) : null;
}

function medianResult(results: VariantResult[]): VariantResult {
  const keys = Object.keys(results[0]) as (keyof VariantResult)[];
  return Object.fromEntries(keys.map((k) => [k, medianOrNull(results.map((r) => r[k]))])) as VariantResult;
}

// every result with the keys to reach it
function leaves(node: ResultNode, depth: number, path: string[], out: [string[], VariantResult][]) {
  if (path.length === depth) {
    out.push([path, node as VariantResult]);
    return;
  }
  for (const [text, child] of Object.entries(node as { [value: string]: ResultNode })) {
    leaves(child, depth, [...path, text], out);
  }
}

// median of each variant over the windows that tested it
function medianSearch(windows: WalkWindow[]): Search {
  const params = windows[0].search.params;
  const found = new Map<string, { path: string[]; results: VariantResult[] }>();
  for (const w of windows) {
    const out: [string[], VariantResult][] = [];
    leaves(w.search.results, params.length, [], out);
    for (const [path, result] of out) {
      const key = path.join("|");
      if (!found.has(key)) found.set(key, { path, results: [] });
      found.get(key)!.results.push(result);
    }
  }

  if (params.length === 0) return { params, results: medianResult([...found.values()][0].results) };

  // build the tree back
  type Tree = { [value: string]: ResultNode };
  const results: Tree = {};
  for (const { path, results: list } of found.values()) {
    let node = results;
    for (const text of path.slice(0, -1)) node = (node[text] ??= {}) as Tree;
    node[path[path.length - 1]] = medianResult(list);
  }
  return { params, results };
}

// ---------- walk forward ----------

let walk: { run: SearchRun; params: Record<string, unknown>; metric: Metric; median: Search } | null = null;

const span = (times: [string, string]) => times.map(shortTime).join(" to ");

// what the i shows
function walkDetails(choice: string): { title: string; rows: [string, string][] } {
  const { run, metric } = walk!;
  const value = (result: VariantResult) => formatMetric(metric, { values: [], result });

  if (choice === MEDIAN) {
    const ws = run.windows;
    const last = ws[ws.length - 1];
    return {
      title: `Median of ${ws.length} window${ws.length === 1 ? "" : "s"}`,
      rows: [
        ["Fit", value(medianResult(ws.map((w) => w.fit_result)))],
        ["Test", value(medianResult(ws.map((w) => w.test_result)))],
        ["Fitted on", span([ws[0].fit[0], last.fit[1]])],
        ["Tested on", span([ws[0].test[0], last.test[1]])],
      ],
    };
  }

  const w = run.windows[Number(choice)];
  return {
    title: `Window ${Number(choice) + 1}`,
    rows: [
      ["Best parameters", w.search.params.map((name) => `${name} ${w.best[name]}`).join(", ") || "–"],
      ["Fit", value(w.fit_result)],
      ["Test", value(w.test_result)],
      ["Fitted on", span(w.fit)],
      ["Tested on", span(w.test)],
    ],
  };
}

// show the details under the i
function showWalkTip() {
  if (!walk) return;
  const { title, rows } = walkDetails($<HTMLSelectElement>("#walk-select").value);
  const head = document.createElement("div");
  head.className = "res-tip-title";
  head.textContent = title;
  const lines = rows.map(([label, text]) => {
    const row = document.createElement("div");
    row.className = "res-tip-row";
    const value = document.createElement("b");
    value.textContent = text;
    row.append(label, value);
    return row;
  });
  const note = document.createElement("p");
  note.textContent = `Fit and test are the ${walk.metric.label.toLowerCase()} of the best parameters.`;

  const tip = $("#walk-tip");
  tip.replaceChildren(head, ...lines, note);
  tip.hidden = false;

  // below the i, inside the window
  const box = $("#walk-info").getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - tip.offsetWidth - 8))}px`;
  tip.style.top = `${box.bottom + 6}px`;
}

const hideWalkTip = () => ($("#walk-tip").hidden = true);

// open a window or the median
function showWindow(choice: string) {
  const { run, params, metric, median } = walk!;
  const search = choice === MEDIAN ? median : run.windows[Number(choice)].search;
  showSearchResults(search, params, metric.key);
}

function initWalk() {
  const select = $<HTMLSelectElement>("#walk-select");
  select.addEventListener("change", () => {
    hideWalkTip();
    showWindow(select.value);
  });

  const info = $("#walk-info");
  info.addEventListener("pointerenter", showWalkTip);
  info.addEventListener("pointerleave", hideWalkTip);
  info.addEventListener("focus", showWalkTip);
  info.addEventListener("blur", hideWalkTip);
  info.addEventListener("click", showWalkTip);
  info.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideWalkTip();
  });
}

// ---------- public api ----------

// list every window and the median, start on the newest window
export function showWalkForward(run: SearchRun, params: Record<string, unknown>, target: string) {
  const metric = METRICS.find((m) => m.key === target)!;
  walk = { run, params, metric, median: medianSearch(run.windows) };

  const options: [string, string][] = [
    [MEDIAN, "Median results"],
    ...run.windows.map((_, i): [string, string] => [String(i), `Window ${i + 1}`]),
  ];
  fillSelect($("#walk-select"), options, String(run.windows.length - 1));
  hideWalkTip();
  showWindow(String(run.windows.length - 1));
}

// show a search, returns the variant count
export function showSearchResults(
  search: Search,
  params: Record<string, unknown>,
  target?: string, // metric to start on
): number {
  fillMetricSelects();
  if (target) {
    $<HTMLSelectElement>("#heat-metric").value = target;
    $<HTMLSelectElement>("#rank-metric").value = target;
  }
  names = search.params;
  baseParams = params;
  selected = null;
  variants = [];
  collect(search.results, [], variants);
  byKey = new Map(variants.map((v) => [keyOf(v.values), v]));

  // sort the values, the keys are text
  axes = names.map((_, i) =>
    [...new Set(variants.map((v) => v.values[i]))].sort((a, b) => Number(a) - Number(b)),
  );
  slots = axes.map(spread);
  slotOf = slots.map((column) => {
    const at = new Map<Value, number>();
    column.forEach((value, i) => value !== null && at.set(value, i));
    return at;
  });

  $("#opt-applied").textContent = "Click a cell or a row to use its parameters.";
  $("#opt-empty").hidden = true;
  $("#opt-layout").hidden = false;

  // start on the best variant
  slice = [...ranked(metricOf("#heat-metric"))[0].values];

  // only one param, no second axis
  const options = names.map((n, i): [string, string] => [String(i), n]);
  // start with the two biggest params
  const widest = names.map((_, i) => i).sort((a, b) => axes[b].length - axes[a].length || a - b);
  axisChoice = { x: widest[0] ?? 0, y: widest[1] ?? -1 };
  $("#heat-panel").hidden = names.length === 0;
  fillSelect($("#heat-x"), options, String(axisChoice.x));
  fillSelect($("#heat-y"), names.length > 1 ? options : [["-1", "None"]], String(axisChoice.y));
  $<HTMLSelectElement>("#heat-y").disabled = names.length < 2;

  if (names.length > 0) {
    fitZoom();
    drawSliceControls();
    drawHeatmap();
  }
  drawList();
  return variants.length;
}

export function clearSearchResults() {
  variants = [];
  selected = null;
  walk = null;
  hideTip();
  hideWalkTip();
  $("#opt-empty").hidden = false;
  $("#opt-layout").hidden = true;
}

export function initHeatmap() {
  fillMetricSelects();
  initGrid();
  initWalk();
  $("#heat-metric").addEventListener("change", drawHeatmap);
  $("#rank-metric").addEventListener("change", drawList);

  for (const axis of ["x", "y"] as const) {
    const select = $<HTMLSelectElement>(`#heat-${axis}`);
    select.addEventListener("change", () => setAxis(axis, Number(select.value)));
  }

  // one handler for the whole list
  const pick = (e: Event) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("tr[data-key]");
    if (row) selectVariant(byKey.get(row.dataset.key!)!);
  };
  $("#rank-body").addEventListener("click", pick);
  $("#rank-body").addEventListener("keydown", (e) => {
    if (e.key === "Enter") pick(e);
  });
}
