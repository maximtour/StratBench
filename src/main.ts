import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { getParamValues, onParamsChange, renderStrategy, type StrategyInfo } from "./strategy";
import { initHeatmap } from "./heatmap";
import { barsToTime, setBarsPerYear } from "./scale";
import { addArrowKeys, pressButton, selectTab } from "./tabs";
import { initResize } from "./resize";
import { getSampling, initSampling, setSamplingDates } from "./sampling";
import { initProgress, isCancelled, runWithProgress } from "./progress";
import { initOptimisation, refreshOptimisation, setOptimisationData, setOptimisationStrategy } from "./optimisation";
import { CandleChart, shortTime, type Bar, type TradeMarker } from "./candles";
import { redrawHistory, showHistory, watchHistorySize, type HistoryRun } from "./history";
import { redrawResults, showResults, watchResultsSize, type Fill, type StrategyRun } from "./results";

type SeriesKind = "ohlc" | "value";

// same as models.rs
type TickerInfo = { name: string; kind: SeriesKind };

// same as models.rs
type ImportSummary = {
  rows: number;  // rows per ticker
  bytes: number; // size of all files
  first: string | null;
  last: string | null;
  tickers: TickerInfo[];
};

// same as models.rs
type DataPoint = { time: string; value: number };

// same as models.rs
type Series =
  | { kind: "ohlc"; rows: Bar[] }
  | { kind: "value"; rows: DataPoint[] };

// same as models.rs
type SimBar = {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

// same as models.rs
type SimSeries =
  | { kind: "ohlc"; rows: SimBar[] }
  | { kind: "value"; rows: number[] };

// same as models.rs
type SimPath = {
  index: number;
  total: number;
  ticker: string;
  prices: number[];  // for the line chart
  series: SimSeries; // for the candle chart
};

// turn values into flat bars
function toBars(series: Series): Bar[] {
  if (series.kind === "ohlc") return series.rows;
  return series.rows.map((p) => ({
    time: p.time, open: p.value, high: p.value, low: p.value, close: p.value, volume: 0,
  }));
}

type LogKind = "" | "ok" | "error";

// size of the svg, same as index.html
const CHART_W = 600;
const CHART_H = 240;
const CHART_PAD = 8; // space at the top and bottom

let importedBytes = 0;   // size of the csvs
let importedRows = 0;    // rows per csv
let memoryBudget = 0;    // ram minus 2 gb

// 1536 -> "1.5 kb", 5_400_000 -> "5.1 mb"
function formatSize(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB"];
  let size = bytes;
  let i = 0;
  while (size >= 1024 && i < units.length - 1) {
    size /= 1024;
    i++;
  }
  return i === 0 ? `${size} bytes` : `${size.toFixed(1)} ${units[i]}`;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(id)!;

window.addEventListener("DOMContentLoaded", () => {
  // ---------- console ----------

  const consoleLog = $<HTMLOListElement>("#console-log");

  // add a line to the console
  function log(message: string, kind: LogKind = "") {
    const li = document.createElement("li");
    li.className = kind;
    const time = document.createElement("time");
    time.textContent = new Date().toLocaleTimeString([], { hour12: false });
    const msg = document.createElement("span");
    msg.className = "msg";
    msg.textContent = message;
    li.append(time, msg);
    consoleLog.append(li);
    consoleLog.scrollTop = consoleLog.scrollHeight;
  }

  $("#console-clear").addEventListener("click", () => consoleLog.replaceChildren());

  // ---------- monte carlo settings ----------

  const mcCount = $<HTMLInputElement>("#mc-count");
  const mcHorizon = $<HTMLInputElement>("#mc-horizon"); // steps per path
  const mcBtn = $<HTMLButtonElement>("#mc-btn");
  const mcEstimate = $<HTMLParagraphElement>("#mc-estimate");

  // estimate the memory, disable generate if it won't fit
  function updateMonteCarlo() {
    const n = Number(mcCount.value);
    const horizon = Number(mcHorizon.value);
    const valid = [n, horizon].every((x) => Number.isInteger(x) && x >= 1);

    if (importedBytes === 0) {
      mcBtn.disabled = true; // no data yet
      return;
    }

    if (!valid) {
      mcBtn.disabled = true;
      mcEstimate.textContent = "Enter whole numbers of 1 or more.";
      mcEstimate.className = "hint over";
      return;
    }

    const estimate = n * importedBytes * ((horizon + 1) / importedRows);
    const time = barsToTime(horizon);
    const fits = estimate <= memoryBudget;

    mcBtn.disabled = !fits;
    mcEstimate.textContent = (time ? `Each path covers about ${time}. ` : "")
      + `Estimated ${formatSize(estimate)} of ${formatSize(memoryBudget)} available`
      + (fits ? "." : ". Use fewer simulations or a shorter path.");
    mcEstimate.className = fits ? "hint" : "hint over";
  }

  invoke<number>("memory_budget")
    .then((bytes) => {
      memoryBudget = bytes;
      updateMonteCarlo();
      updateRunButton();
      refreshOptimisation();
    })
    .catch((err) => {
      mcEstimate.textContent = `Couldn't read system memory: ${err}`;
      mcEstimate.className = "hint over";
      log(`Couldn't read system memory: ${err}`, "error");
    });

  mcCount.addEventListener("input", updateMonteCarlo);
  mcHorizon.addEventListener("input", updateMonteCarlo);

  // ---------- viewport tabs ----------

  const VIEWS = ["candles", "history", "paths", "trades", "results", "optimisation"] as const;
  type View = (typeof VIEWS)[number];
  let view: View = "candles";
  const viewDetail = $("#view-detail");
  const details: Record<View, string> = { candles: "", paths: "", trades: "", results: "No run yet", optimisation: "", history: "" };

  function setView(next: View) {
    view = next;
    for (const v of VIEWS) {
      $(`#view-${v}`).hidden = v !== next;
      selectTab($(`#tab-${v}`), v === next);
    }
    viewDetail.textContent = details[next];
    // size may have changed while hidden
    if (next === "candles") candleChart.draw();
    if (next === "paths" && showingCandles()) simChart.draw();
    if (next === "trades") tradesChart.draw();
    if (next === "results") redrawResults();
    if (next === "history") redrawHistory();
    updateToolbar();
  }

  // only show the controls of this view
  function updateToolbar() {
    $("#ticker-control").hidden = view !== "candles" && view !== "paths";
    pathMode.hidden = !(view === "paths" && hasPath);
    tradesControls.hidden = view !== "trades";
    $("#opt-tabs").hidden = view !== "optimisation";
    $("#history-controls").hidden = view !== "history";

    // how to move around the chart
    const hasChart = (view === "candles" && tickers.length > 0)
      || (view === "paths" && hasPath && showingCandles())
      || (view === "trades" && tradesPath !== null);
    $("#chart-hint").hidden = !hasChart;
  }

  function setDetail(v: View, text: string) {
    details[v] = text;
    if (view === v) viewDetail.textContent = text;
  }

  for (const v of VIEWS) $(`#tab-${v}`).addEventListener("click", () => setView(v));
  addArrowKeys($("#view-tabs"));
  watchResultsSize();
  watchHistorySize();
  initResize();

  // ---------- strategy run ----------

  const runBtn = $<HTMLButtonElement>("#run-btn");
  let strategyLoaded = false;
  let simsGenerated = false;
  let running = false;

  // check if we can run, and say what's missing
  function updateRunButton() {
    const paramsValid = getParamValues() !== null;
    runBtn.disabled = running || !strategyLoaded || !simsGenerated || !paramsValid;
    runBtn.textContent = running ? "Running…" : "Run strategy";
    $("#run-hint").textContent = importedBytes === 0
      ? "Next: add your .csv files."
      : !simsGenerated
        ? "Next: generate simulations."
        : !strategyLoaded
          ? "Next: add a strategy .zip."
          : !paramsValid
            ? "Next: fix the highlighted parameters."
            : "Ready to run over every path.";

    // tick the finished steps
    $("#step-data").classList.toggle("done", importedBytes > 0);
    $("#step-sims").classList.toggle("done", simsGenerated);
    $("#step-strategy").classList.toggle("done", strategyLoaded);
    updateHistoryButton();
  }

  // ---------- real history ----------

  const historyBtn = $<HTMLButtonElement>("#history-btn");
  const historyShuffles = $<HTMLInputElement>("#history-shuffles");

  // what's missing, "" if nothing
  function historyProblem(): string {
    const shuffles = Number(historyShuffles.value);
    if (importedBytes === 0) return "Add your .csv files first.";
    if (!strategyLoaded) return "Add a strategy .zip first.";
    if (getParamValues() === null) return "Fix the highlighted parameters.";
    if (!Number.isInteger(shuffles) || shuffles < 1) return "Shuffles must be a whole number of 1 or more.";
    if ((shuffles + 1) * importedBytes > memoryBudget) return "Not enough memory, use fewer shuffles.";
    return "";
  }

  function updateHistoryButton() {
    const problem = historyProblem();
    historyBtn.disabled = running || problem !== "";
    $("#history-hint").textContent = problem;
  }

  historyShuffles.addEventListener("input", updateHistoryButton);
  updateRunButton();

  historyBtn.addEventListener("click", async () => {
    const params = getParamValues();
    running = true;
    updateRunButton();
    const args = { params, shuffles: Number(historyShuffles.value) };

    try {
      const run = await runWithProgress<HistoryRun>("Testing real history", "runs", "run_history", args);
      const summary = showHistory(run);
      setDetail("history", summary);
      log(`Real history: ${summary}. Saved to ${run.real.run_dir}`, "ok");
    } catch (err) {
      if (isCancelled(err)) log("Real history test cancelled.");
      else log(`Real history test failed: ${err}`, "error");
    } finally {
      running = false;
      updateRunButton();
    }
  });

  runBtn.addEventListener("click", async () => {
    const params = getParamValues();
    if (!params) {
      log("Fix the highlighted parameters in Properties first.", "error");
      return;
    }

    running = true;
    updateRunButton();
    setView("results");
    $("#results-empty").textContent = "Running the strategy over every path…";
    const started = performance.now();

    try {
      const run = await runWithProgress<StrategyRun>("Running strategy", "paths", "run_strategy", { params });
      const summary = showResults(run);
      await setTradesRun(run);
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      setDetail("results", summary);
      log(`Strategy run finished in ${seconds}s: ${summary}. Saved to ${run.run_dir}`, "ok");
    } catch (err) {
      if (isCancelled(err)) {
        $("#results-empty").textContent = "The run was cancelled.";
        log("Strategy run cancelled.");
      } else {
        $("#results-empty").textContent = "The run failed. The console below says why.";
        log(`Strategy run failed: ${err}`, "error");
      }
    } finally {
      running = false;
      updateRunButton();
    }
  });

  // ---------- optimisation ----------

  initProgress();
  initHeatmap();
  initSampling();
  initOptimisation({
    memoryBudget: () => memoryBudget,
    formatSize,
    log,
    setDetail: (text) => setDetail("optimisation", text),
  });
  onParamsChange(() => {
    refreshOptimisation();
    updateRunButton();
  });

  // ---------- candle chart ----------

  const candleCanvas = $<HTMLCanvasElement>("#candle-canvas");
  const readout = $("#ohlc-readout");

  // pick the decimals from the price size
  const fmt = (price: number) => {
    const size = Math.abs(price);
    return price.toFixed(size < 1 ? 5 : size < 100 ? 3 : 2);
  };

  // fill a readout, "ro" or "sro"
  // values show a difference instead of a %
  function fillReadout(prefix: string, bar: Bar | null, prev: Bar | null, kind: SeriesKind) {
    if (!bar) return;
    const isValue = kind === "value";
    $(`#${prefix}-time`).textContent = shortTime(bar.time);
    $(`#${prefix}-ohlc`).hidden = isValue;
    $(`#${prefix}-val-wrap`).hidden = !isValue;

    const change = $(`#${prefix}-change`);
    const base = prev ? prev.close : bar.open;

    if (isValue) {
      $(`#${prefix}-value`).textContent = fmt(bar.close);
      const diff = bar.close - base;
      change.textContent = `${diff >= 0 ? "+" : ""}${fmt(diff)}`;
      change.className = diff >= 0 ? "up" : "down";
      return;
    }

    $(`#${prefix}-open`).textContent = fmt(bar.open);
    $(`#${prefix}-high`).textContent = fmt(bar.high);
    $(`#${prefix}-low`).textContent = fmt(bar.low);
    $(`#${prefix}-close`).textContent = fmt(bar.close);
    $(`#${prefix}-vol-wrap`).hidden = bar.volume === 0;
    $(`#${prefix}-volume`).textContent = Math.round(bar.volume).toLocaleString();

    const pct = ((bar.close - base) / base) * 100;
    change.textContent = `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
    change.className = pct >= 0 ? "up" : "down";
  }

  // ---------- tickers ----------

  const tickerSelect = $<HTMLSelectElement>("#ticker-select");
  let tickers: TickerInfo[] = [];
  let currentTicker = "";
  const kindOf = (name: string): SeriesKind =>
    tickers.find((t) => t.name === name)?.kind ?? "ohlc";

  function setTickers(list: TickerInfo[]) {
    tickers = list;
    tickerSelect.replaceChildren(
      ...list.map((t) => {
        const option = document.createElement("option");
        option.value = t.name;
        option.textContent = t.kind === "value" ? `${t.name} (value)` : t.name;
        return option;
      }),
    );
    currentTicker = list[0]?.name ?? "";
    tickerSelect.value = currentTicker;
    tickerSelect.disabled = list.length === 0;
  }

  // switch ticker
  tickerSelect.addEventListener("change", async () => {
    currentTicker = tickerSelect.value;
    try {
      await loadSeries(currentTicker);
      if (pathIndex !== null) await showPath(pathIndex);
    } catch (err) {
      log(`Couldn't show ${currentTicker}: ${err}`, "error");
    }
  });

  const candleChart = new CandleChart(candleCanvas, (bar, prev) =>
    fillReadout("ro", bar, prev, kindOf(currentTicker)),
  );

  // load one ticker for the data tab
  async function loadSeries(ticker: string) {
    const series = await invoke<Series>("get_series", { ticker });
    $("#candles-empty").hidden = true;
    candleCanvas.hidden = false;
    readout.hidden = false;
    candleChart.setBars(toBars(series), series.kind === "value");
    return series;
  }

  // ---------- monte carlo chart ----------

  const pathView = $<HTMLDivElement>("#path-view");
  const chartEmpty = $("#chart-empty");
  const pathChange = $("#path-change");
  const pathLine = document.querySelector<SVGPolylineElement>("#path-line")!;
  const pathStart = document.querySelector<SVGLineElement>("#path-start")!;
  const axisMax = $("#axis-max");
  const axisMin = $("#axis-min");
  const axisEnd = $("#axis-end");

  // simulated candles

  const viewPaths = $("#view-paths");
  const simCanvas = $<HTMLCanvasElement>("#sim-canvas");
  const simReadout = $("#sim-readout");
  const pathMode = $("#path-mode");
  const modeCandlesBtn = $<HTMLButtonElement>("#mode-candles");
  const simChart = new CandleChart(simCanvas, (bar, prev) => fillReadout("sro", bar, prev, simKind));

  type PathMode = "line" | "candles";
  let mode: PathMode = "line";
  let hasPath = false;                 // true once a path is drawn
  let pathIndex: number | null = null; // path on screen
  let simKind: SeriesKind = "ohlc";    // kind of the ticker on screen

  // values only have a line
  const showingCandles = () => mode === "candles" && simKind === "ohlc";

  // show the line or the candles
  function setPathMode(next: PathMode) {
    mode = next;
    const candles = showingCandles();
    pathView.hidden = candles;
    simCanvas.hidden = !candles;
    simReadout.hidden = !candles;
    viewPaths.classList.toggle("candles-mode", candles);
    pressButton($("#mode-line"), !candles);
    pressButton(modeCandlesBtn, candles);
    modeCandlesBtn.disabled = simKind === "value";
    modeCandlesBtn.title = simKind === "value" ? "Value series have no candles" : "";
    if (candles) simChart.draw(); // had no size while hidden
    updateToolbar();
  }

  // clear the old paths
  function resetPaths() {
    hasPath = false;
    pathIndex = null;
    pathView.hidden = true;
    simCanvas.hidden = true;
    simReadout.hidden = true;
    chartEmpty.hidden = false;
    viewPaths.classList.remove("candles-mode");
    $("#sims-loaded").textContent = "None generated";
    simsGenerated = false;
    updateRunButton();
    pathList.replaceChildren();
    $("#path-field").hidden = true;
    setDetail("paths", "");
    clearTradesRun();
  }

  // path list

  const pathList = $<HTMLOListElement>("#path-list");
  const pathCount = $("#path-count");
  const pathToggle = $<HTMLButtonElement>("#path-toggle");

  // fold the list
  pathToggle.addEventListener("click", () => {
    const open = pathToggle.getAttribute("aria-expanded") !== "true";
    pathToggle.setAttribute("aria-expanded", String(open));
    pathList.hidden = !open;
  });

  // one row per path
  function renderPathList(total: number) {
    const rows = document.createDocumentFragment();
    for (let i = 0; i < total; i++) {
      const li = document.createElement("li");
      li.id = `path-${i}`;
      li.dataset.index = String(i);
      li.textContent = `Path ${i + 1}`;
      li.setAttribute("role", "option");
      rows.append(li);
    }
    pathList.replaceChildren(rows);
    pathCount.textContent = `(${total.toLocaleString()})`;
    $("#path-field").hidden = false;
  }

  async function openPath(index: number) {
    try {
      await showPath(index);
      setView("paths");
    } catch (err) {
      log(`Couldn't load path: ${err}`, "error");
    }
  }

  // one handler for the whole list
  pathList.addEventListener("click", (e) => {
    const li = (e.target as HTMLElement).closest<HTMLLIElement>("li[data-index]");
    if (li) openPath(Number(li.dataset.index));
  });

  // arrow keys, home and end
  pathList.addEventListener("keydown", (e) => {
    const last = pathList.children.length - 1;
    const current = pathIndex ?? 0;
    const targets: Record<string, number> = { ArrowUp: current - 1, ArrowDown: current + 1, Home: 0, End: last };
    const next = targets[e.key];
    if (next === undefined) return;

    e.preventDefault(); // don't scroll the list
    if (next >= 0 && next <= last) openPath(next);
  });

  // show a path and highlight it
  async function showPath(index: number) {
    drawPath(await invoke<SimPath>("get_path", { index, ticker: currentTicker }));
    for (const li of pathList.querySelectorAll("li.active")) {
      li.classList.remove("active");
      li.removeAttribute("aria-selected");
    }
    const row = pathList.querySelector<HTMLLIElement>(`li[data-index="${index}"]`);
    row?.classList.add("active");
    row?.setAttribute("aria-selected", "true");
    row?.scrollIntoView({ block: "nearest" });
    pathList.setAttribute("aria-activedescendant", `path-${index}`);
  }

  $("#mode-line").addEventListener("click", () => setPathMode("line"));
  $("#mode-candles").addEventListener("click", () => setPathMode("candles"));

  // draw one path
  function drawPath(path: SimPath) {
    const prices = path.prices;
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const range = max - min || 1; // don't divide by 0
    const lastIndex = Math.max(prices.length - 1, 1);

    const toY = (price: number) =>
      CHART_H - CHART_PAD - ((price - min) / range) * (CHART_H - 2 * CHART_PAD);

    // prices to svg points
    const toPoints = (series: number[]) =>
      series.map((price, t) => `${(t / lastIndex) * CHART_W},${toY(price)}`).join(" ");

    const isValue = path.series.kind === "value";

    pathLine.setAttribute("points", toPoints(prices));

    // dashed line at the start
    const startY = toY(prices[0]);
    pathStart.setAttribute("y1", String(startY));
    pathStart.setAttribute("y2", String(startY));

    // green if up, red if down
    const start = prices[0];
    const end = prices[prices.length - 1];
    const direction = end >= start ? "up" : "down";
    pathLine.setAttribute("class", `chart-line ${direction}`);
    $("#legend-sim").className = `legend legend-sim ${direction}`;

    setDetail("paths", `Path ${path.index + 1} of ${path.total.toLocaleString()}`);

    // values can be negative, show the difference
    const diff = end - start;
    const change = isValue
      ? `${diff >= 0 ? "+" : ""}${diff.toFixed(2)}`
      : `${diff >= 0 ? "+" : ""}${((diff / start) * 100).toFixed(2)}%`;
    pathChange.textContent = `${start.toFixed(2)} → ${end.toFixed(2)} (${change})`;
    pathChange.className = `path-change ${direction}`;

    axisMax.textContent = max.toFixed(2);
    axisMin.textContent = min.toFixed(2);
    axisEnd.textContent = String(prices.length - 1);

    // label the bars by step
    simKind = path.series.kind;
    if (path.series.kind === "ohlc") {
      simChart.setBars(path.series.rows.map((b, t) => ({ ...b, time: `t ${t}` })));
      simChart.fit(); // show the whole path
    }

    chartEmpty.hidden = true;
    hasPath = true;
    pathIndex = path.index;
    setPathMode(mode); // keep the chosen view
  }

  mcBtn.addEventListener("click", async () => {
    const n = Number(mcCount.value);
    const horizon = Number(mcHorizon.value);
    mcBtn.disabled = true;
    mcBtn.textContent = "Generating…";

    try {
      const file = await invoke<string>("run_monte_carlo", { numSims: n, horizon, sampling: getSampling() });
      log(`Generated ${n.toLocaleString()} paths × ${horizon.toLocaleString()} bars. Saved to ${file}`, "ok");
      $("#sims-loaded").textContent = `${n.toLocaleString()} paths × ${horizon.toLocaleString()} bars`;
      simsGenerated = true;
      updateRunButton();
      clearTradesRun(); // old fills are gone
      pathIndex = 0;
      renderPathList(n);
      await showPath(0); // start on the first path
      setView("paths");
    } catch (err) {
      log(`Generation failed: ${err}`, "error");
    } finally {
      mcBtn.textContent = "Generate";
      updateMonteCarlo(); // enable the button again
    }
  });

  // ---------- trades tab ----------

  const tradesControls = $("#trades-controls");
  const tradesTicker = $<HTMLSelectElement>("#trades-ticker");
  const tradesRandom = $<HTMLButtonElement>("#trades-random");
  const tradesEmpty = $("#trades-empty");
  const tradesLayout = $("#trades-layout");
  const ordersBody = $<HTMLTableSectionElement>("#orders-body");
  const ordersCount = $("#orders-count");
  const ordersEmpty = $("#orders-empty");
  const tradesChart = new CandleChart($<HTMLCanvasElement>("#trades-canvas"), (bar, prev) =>
    fillReadout("tro", bar, prev, "ohlc"),
  );

  let lastRun: StrategyRun | null = null; // latest run
  let tradesPath: number | null = null;   // path on screen

  const EPS = 1e-9; // close enough to 0 is flat
  const stateOf = (pos: number) => (pos > EPS ? "long" : pos < -EPS ? "short" : "flat");
  const fmtQty = (q: number) => (Number.isInteger(q) ? q.toLocaleString() : q.toFixed(4));

  function setTradesEmpty(text: string) {
    tradesEmpty.textContent = text;
    tradesEmpty.hidden = false;
    tradesLayout.hidden = true;
    setDetail("trades", "");
  }

  function clearTradesRun() {
    lastRun = null;
    tradesPath = null;
    tradesTicker.replaceChildren();
    tradesTicker.disabled = true;
    tradesRandom.disabled = true;
    setTradesEmpty("Run a strategy to see its trades on a simulated path.");
  }

  // list the tickers and show a random path
  async function setTradesRun(run: StrategyRun) {
    lastRun = run;
    const ohlc = run.map.filter((t) => kindOf(t) === "ohlc");
    tradesTicker.replaceChildren(
      ...ohlc.map((t) => {
        const option = document.createElement("option");
        option.value = t;
        option.textContent = t;
        return option;
      }),
    );
    tradesTicker.disabled = ohlc.length === 0;
    tradesRandom.disabled = ohlc.length === 0 || run.paths === 0;
    if (ohlc.length === 0) {
      setTradesEmpty("This run has no OHLC tickers to chart.");
      return;
    }
    await showRandomTradesPath();
  }

  async function showRandomTradesPath() {
    if (!lastRun || lastRun.paths === 0) return;
    await showTradesPath(Math.floor(Math.random() * lastRun.paths));
  }

  // show one path with its fills
  async function showTradesPath(index: number) {
    if (!lastRun) return;
    const ticker = tradesTicker.value;
    const tickerIndex = lastRun.map.indexOf(ticker);
    const path = await invoke<SimPath>("get_path", { index, ticker });
    if (path.series.kind !== "ohlc") return;

    const bars = path.series.rows.map((b, t) => ({ ...b, time: `t ${t}` }));
    // rust keeps the fills, only this path comes over
    const fills = (await invoke<Fill[]>("get_fills", { index })).filter((f) => f.ticker === tickerIndex);

    // replay the fills to get the positions
    const held = new Int8Array(bars.length);
    const markers: TradeMarker[] = [];
    const rows = document.createDocumentFragment();
    let pos = 0;
    let k = 0;
    for (let t = 0; t < bars.length; t++) {
      while (k < fills.length && fills[k].t === t) {
        const f = fills[k++];
        pos += f.quantity;
        const side = f.quantity > 0 ? "buy" : "sell";
        const state = stateOf(pos);
        markers.push({ index: t, side, state });

        const tr = document.createElement("tr");
        tr.dataset.t = String(t);
        tr.tabIndex = 0;
        tr.title = `Fee ${fmt(f.commission)}`;
        const posText = state === "flat" ? "Exit" : `${state === "long" ? "Long" : "Short"} ${fmtQty(Math.abs(pos))}`;
        const cells: [string, string][] = [
          [String(t), ""],
          [side === "buy" ? "Buy" : "Sell", side],
          [fmtQty(Math.abs(f.quantity)), ""],
          [fmt(f.price), ""],
          [posText, state],
        ];
        for (const [text, cls] of cells) {
          const td = document.createElement("td");
          td.textContent = text;
          if (cls) td.className = cls;
          tr.append(td);
        }
        rows.append(tr);
      }
      held[t] = pos > EPS ? 1 : pos < -EPS ? -1 : 0;
    }

    tradesChart.setBars(bars);
    tradesChart.setTrades(markers, held);
    tradesChart.fit();

    ordersBody.replaceChildren(rows);
    ordersEmpty.hidden = fills.length > 0;
    ordersCount.textContent = `${fills.length.toLocaleString()} fill${fills.length === 1 ? "" : "s"}`;

    tradesPath = index;
    tradesEmpty.hidden = true;
    tradesLayout.hidden = false;
    setDetail("trades", `Path ${index + 1} of ${lastRun.paths.toLocaleString()}`);
  }

  // click an order to centre the chart
  const pickOrder = (e: Event) => {
    const tr = (e.target as HTMLElement).closest<HTMLTableRowElement>("tr[data-t]");
    if (!tr) return;
    for (const row of ordersBody.querySelectorAll("tr.active")) row.classList.remove("active");
    tr.classList.add("active");
    tradesChart.focus(Number(tr.dataset.t));
  };
  ordersBody.addEventListener("click", pickOrder);
  ordersBody.addEventListener("keydown", (e) => {
    if (e.key === "Enter") pickOrder(e);
  });

  tradesRandom.addEventListener("click", () =>
    showRandomTradesPath().catch((err) => log(`Couldn't load path: ${err}`, "error")),
  );

  tradesTicker.addEventListener("change", () => {
    if (tradesPath === null) return;
    showTradesPath(tradesPath).catch((err) => log(`Couldn't load path: ${err}`, "error"));
  });

  clearTradesRun();

  // ---------- file drops ----------

  const dropZone = $("#drop-zone");
  const fileName = $("#file-name");
  const stratDropZone = $("#strat-drop-zone");
  const stratFileName = $("#strat-file-name");

  const isCsv = (path: string) => path.toLowerCase().endsWith(".csv");
  const isZip = (path: string) => path.toLowerCase().endsWith(".zip");
  const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

  // show how an import is going
  type ImportState = "busy" | "has-file" | "failed";
  function setDropZone(zone: HTMLElement, label: HTMLElement, text: string, state: ImportState) {
    label.textContent = text;
    zone.classList.remove("busy", "has-file", "failed");
    zone.classList.add(state);
  }

  // send each dropped file to the right import
  getCurrentWebview().onDragDropEvent((event) => {
    const p = event.payload;

    if (p.type === "enter") {
      // highlight the right drop zone
      dropZone.classList.toggle("dragging", p.paths.some(isCsv));
      stratDropZone.classList.toggle("dragging", p.paths.some(isZip));
    } else if (p.type === "leave" || p.type === "drop") {
      dropZone.classList.remove("dragging");
      stratDropZone.classList.remove("dragging");
    }

    if (p.type !== "drop") return;

    const csvs = p.paths.filter(isCsv);
    const zip = p.paths.find(isZip);

    if (csvs.length === 0 && !zip) {
      log("Drop .csv files for data (one per ticker) or a .zip file for a strategy.", "error");
      return;
    }

    // import straight away
    if (csvs.length > 0) importCsvs(csvs);
    if (zip) importStrategy(zip);
  });

  // click to pick files instead
  dropZone.addEventListener("click", async () => {
    try {
      const paths = await open({ multiple: true, filters: [{ name: "Price data", extensions: ["csv"] }] });
      if (paths) importCsvs(paths);
    } catch (err) {
      log(`Couldn't open the file picker: ${err}`, "error");
    }
  });

  stratDropZone.addEventListener("click", async () => {
    try {
      const path = await open({ filters: [{ name: "Strategy", extensions: ["zip"] }] });
      if (path) importStrategy(path);
    } catch (err) {
      log(`Couldn't open the file picker: ${err}`, "error");
    }
  });

  // ---------- imports ----------

  async function importStrategy(path: string) {
    const name = baseName(path);
    stratDropZone.title = path;
    setDropZone(stratDropZone, stratFileName, `Importing ${name}…`, "busy");

    try {
      const info = await invoke<StrategyInfo>("load_strategy", { path });
      renderStrategy(info);
      setOptimisationStrategy();
      $("#props-empty").hidden = true;
      $("#strat-loaded").textContent = info.manifest.name;
      strategyLoaded = true;
      updateRunButton();
      setDropZone(stratDropZone, stratFileName, name, "has-file");
      log(`Imported strategy "${info.manifest.name}" (${info.params.length} parameters)`, "ok");
    } catch (err) {
      setDropZone(stratDropZone, stratFileName, "Import failed. Fix the .zip and try again", "failed");
      log(`Strategy import failed: ${err}`, "error");
    }
  }

  // import the csvs, one per ticker
  async function importCsvs(paths: string[]) {
    const names = paths.map(baseName);
    const label = names.length === 1 ? names[0] : `${names.length} files: ${names.join(", ")}`;
    dropZone.title = paths.join("\n");
    setDropZone(dropZone, fileName, `Importing ${label}…`, "busy");

    try {
      const summary = await invoke<ImportSummary>("import_csv", { paths });
      const tickerText = summary.tickers
        .map((t) => `${t.name} (${t.kind === "ohlc" ? "OHLC" : "value"})`)
        .join(", ");
      $("#data-tickers").textContent = tickerText;
      $("#data-tickers").title = tickerText; // full list on hover
      $("#data-rows").textContent = `${summary.rows.toLocaleString()} each`;
      $("#data-size").textContent = formatSize(summary.bytes);
      $("#data-first").textContent = shortTime(summary.first ?? "unknown");
      $("#data-last").textContent = shortTime(summary.last ?? "unknown");
      const barsPerYear = setBarsPerYear(summary.first, summary.last, summary.rows);
      $("#data-year").textContent = barsPerYear === null ? "unknown" : Math.round(barsPerYear).toLocaleString();
      $("#data-facts").hidden = false;
      importedBytes = summary.bytes;
      importedRows = summary.rows;
      $("#sim-body").hidden = false;

      // show the first ticker
      setTickers(summary.tickers);
      const ohlcCount = summary.tickers.filter((t) => t.kind === "ohlc").length;
      setOptimisationData(ohlcCount, summary.tickers.length - ohlcCount, summary.rows);
      resetPaths();
      const series = await loadSeries(currentTicker);
      setSamplingDates(series.rows.map((row) => row.time));
      setView("candles");
      updateMonteCarlo();
      setDropZone(dropZone, fileName, label, "has-file");
      log(`Imported ${tickerText}: ${summary.rows.toLocaleString()} rows each`, "ok");
    } catch (err) {
      setDropZone(dropZone, fileName, "Import failed. Fix the files and try again", "failed");
      log(`CSV import failed: ${err}`, "error");
    }
  }

  // ---------- keyboard shortcuts ----------

  // ctrl+1 to 6 = views, ctrl+g = generate, ctrl+enter = run
  window.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || e.shiftKey || e.altKey || e.repeat) return;
    if (!$("#run-modal").hidden) return; // already running

    const numbered = VIEWS[Number(e.key) - 1];
    if (numbered) setView(numbered);
    else if (e.key.toLowerCase() === "g") mcBtn.click();
    else if (e.key === "Enter") runBtn.click();
    else return;
    e.preventDefault();
  });
});
