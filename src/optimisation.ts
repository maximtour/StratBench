// sets up and runs the walk forward search
import { KIND_LABEL, getParamValues, getParams, type ParamState } from "./strategy";
import { isCancelled, runWithProgress } from "./progress";
import { getSampling } from "./sampling";
import { barsToTime } from "./scale";
import { pressButton } from "./tabs";
import { clearSearchResults, showWalkForward, type SearchRun } from "./heatmap";

// sent to rust for each param, bool is 0 or 1, empty for gradient descent
type ParamSetting = { range?: { min: number; max: number; step: number } };

// one param in the table
type Range = {
  name: string;
  kind: "int" | "float" | "bool";
  search: boolean; // false = use the properties value
  min: number;
  max: number;
  step: number;
};

// what we need from main.ts
type Host = {
  memoryBudget: () => number;
  formatSize: (bytes: number) => string;
  log: (message: string, kind?: "" | "ok" | "error") => void;
  setDetail: (text: string) => void;
};

// show the count in red past this
const LARGE_RUN_COUNT = 1_000_000;

// memory and disk use in bytes
const WORKER_BASE = 15 * 1024 * 1024; // one worker with python
const PATH_RESULT = 80;    // one path result
const VARIANT_RESULT = 2048; // one variant result
const BAR_IN_MEMORY = 40;  // one ohlcv bar
const VALUE_IN_MEMORY = 8; // one value
const BAR_ON_DISK = 73;    // same but on disk
const VALUE_ON_DISK = 9;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(id)!;

let host: Host;
let ranges: Range[] = [];
let tickerCount = { ohlc: 0, value: 0 };
let rowCount = 0; // rows per ticker
let running = false;
let gradient = false; // false = brute force

// ---------- range maths ----------

// count the values, same as optimisation.rs
function rangeCount(r: Range): number | string {
  if (!r.search) return 1;
  if (r.kind === "bool") return 2;

  const numbers = [r.min, r.max, r.step];
  if (!numbers.every(Number.isFinite)) return "Enter a number in each box.";
  if (r.kind === "int" && !numbers.every(Number.isInteger)) {
    return "Use whole numbers for min, max and step.";
  }
  if (r.step <= 0) return "Step must be greater than 0.";
  if (r.max < r.min) return "Max must be at least min.";

  // float errors, 0.1 to 0.5 should give 5
  return Math.floor((r.max - r.min) / r.step + 1e-9) + 1;
}

// all combinations, null if invalid
function variantCount(): number | null {
  let total = 1;
  for (const r of ranges) {
    const count = rangeCount(r);
    if (typeof count === "string") return null;
    total *= count;
  }
  return total;
}

// most variants the search can test, null if invalid
function testedCount(): number | null {
  if (!gradient) return variantCount();

  // each iteration tests both neighbours of every param + the next point
  const searched = ranges.filter((r) => r.search).length;
  const perPoint = 1 + readCount("#opt-iterations") * (2 * searched + 1);
  return readCount("#opt-points") * perPoint;
}

// starting range, 5 values around the current one
function defaultRange(p: ParamState): Range {
  const kind = p.kind as Range["kind"];
  if (kind === "bool") return { name: p.name, kind, search: false, min: 0, max: 1, step: 1 };

  const tidy = (x: number) => Number(x.toPrecision(6)); // round off float errors
  const value = p.value as number;
  const step = kind === "int"
    ? Math.max(1, Math.round(Math.abs(value) / 4))
    : Number((Math.abs(value) / 4).toPrecision(1)) || 0.1;

  // keep positive params above 0
  let min = tidy(value - 2 * step);
  if (value > 0 && min <= 0) min = kind === "int" ? Math.min(step, value) : Math.min(step, tidy(value));

  return { name: p.name, kind, search: false, min, max: tidy(value + 2 * step), step };
}

// ---------- estimates ----------

const readCount = (id: string) => Number($<HTMLInputElement>(id).value);
const isCount = (n: number) => Number.isInteger(n) && n >= 1;

// rows of one window, same as walk_forward.rs
const windowSize = () => Math.floor((rowCount * readCount("#opt-window")) / 100 + 1e-9);

// how often we fit and test, same as walk_forward.rs
const windowCount = () => Math.max(1, Math.floor(rowCount / windowSize()) - 1);

// what's wrong with the window size, "" if nothing
function windowProblem(): string {
  const percent = readCount("#opt-window");
  if (!(percent > 0 && percent < 100)) return "Window size must be above 0 and below 100.";
  if (windowSize() < 2) return "Window size is too small, 2 or more bars are needed to fit on.";
  if (rowCount - windowSize() < 2) return "Window size is too big, 2 or more bars are needed to test on.";
  return "";
}

// processes that get work
const usedProcesses = (variants: number, processes: number) =>
  Math.min(processes, variants, gradient ? readCount("#opt-points") : Infinity);

// ram of the whole search
function estimateRam(variants: number, paths: number, processes: number): number {
  const steps = readCount("#opt-horizon") + 1; // +1 for the starting bar
  const onePath = steps * (tickerCount.ohlc * BAR_IN_MEMORY + tickerCount.value * VALUE_IN_MEMORY);
  const worker = WORKER_BASE + 2 * onePath + paths * PATH_RESULT; // the strategy has its own copy

  return usedProcesses(variants, processes) * worker + windowCount() * variants * VARIANT_RESULT;
}

// size of the temp files
function estimateDisk(paths: number): number {
  const steps = readCount("#opt-horizon") + 1;
  return paths * steps * (tickerCount.ohlc * BAR_ON_DISK + tickerCount.value * VALUE_ON_DISK);
}

// what's wrong with the gradient settings, "" if nothing
function gradientProblem(): string {
  if (!isCount(readCount("#opt-iterations"))) return "Max iterations must be a whole number of 1 or more.";
  if (!isCount(readCount("#opt-points"))) return "Starting points must be a whole number of 1 or more.";
  const refinements = readCount("#opt-refinements");
  const empty = $<HTMLInputElement>("#opt-refinements").value.trim() === ""; // reads as 0
  if (empty || !(Number.isInteger(refinements) && refinements >= 0 && refinements <= 10)) {
    return "Refinements must be a whole number from 0 to 10.";
  }
  return "";
}

// why we can't start, "" if we can
function blockedReason(variants: number | null, paths: number, processes: number): string {
  if (getParams().length === 0 && ranges.length === 0) return "Add a strategy .zip first.";
  if (tickerCount.ohlc + tickerCount.value === 0) return "Add your .csv files first.";
  if (variants === null) return "Fix the highlighted ranges.";
  if (getParamValues() === null) return "Fix the highlighted values in Properties.";
  if (!ranges.some((r) => r.search)) return "Tick at least one parameter to search.";
  if (windowProblem()) return windowProblem();
  if (gradient && gradientProblem()) return gradientProblem();
  if (!isCount(paths)) return "Number of paths must be a whole number of 1 or more.";
  if (!isCount(readCount("#opt-horizon"))) return "Path length must be a whole number of 1 or more.";
  if (!isCount(processes)) return "Processes must be a whole number of 1 or more.";
  if (estimateRam(variants, paths, processes) > host.memoryBudget()) return "Not enough RAM. Use fewer processes, paths or variants.";
  return "";
}

// update the totals and the button
function refreshSummary() {
  const variants = testedCount();
  const paths = readCount("#opt-paths");
  const processes = readCount("#opt-processes");
  const horizon = readCount("#opt-horizon");
  const valid = variants !== null && isCount(paths) && isCount(horizon) && isCount(processes)
    && windowProblem() === "" && (!gradient || gradientProblem() === "");
  const upTo = gradient ? "Up to " : ""; // points can stop early

  const time = isCount(horizon) ? barsToTime(horizon) : "";
  $("#opt-time").textContent = time ? `About ${time} of your data.` : "";

  const count = windowCount();
  $("#opt-window-note").textContent = windowProblem() ? ""
    : `Fits on ${windowSize().toLocaleString()} bars, then tests the best variant on the next ones. `
      + (count === 1 ? "Too big to slide forward." : `Slides forward ${count - 1} time${count === 2 ? "" : "s"}.`);

  $("#opt-variants").textContent = variants === null || (gradient && !valid) ? "–" : upTo + variants.toLocaleString();

  const backtests = valid ? count * (variants + 1) * paths : 0; // +1 for the test
  $("#opt-backtests").textContent = valid ? upTo + backtests.toLocaleString() : "–";
  $("#opt-backtests").classList.toggle("over", backtests > LARGE_RUN_COUNT);

  const ram = valid ? estimateRam(variants, paths, processes) : 0;
  $("#opt-ram").textContent = valid
    ? `${host.formatSize(ram)} of ${host.formatSize(host.memoryBudget())}`
    : "–";
  $("#opt-ram").classList.toggle("over", ram > host.memoryBudget());
  $("#opt-disk").textContent = valid ? host.formatSize(estimateDisk(paths)) : "–";

  const reason = blockedReason(variants, paths, processes);
  $("#opt-blocked").textContent = reason;
  $<HTMLButtonElement>("#opt-run").disabled = running || reason !== "";
}

// ---------- setup table ----------

// number box for a range
function numberCell(r: Range, key: "min" | "max" | "step", refresh: () => void): HTMLElement {
  const td = document.createElement("td");
  const input = document.createElement("input");
  input.className = "input";
  input.type = "number";
  input.step = r.kind === "int" ? "1" : "any";
  input.value = String(r[key]);
  input.disabled = !r.search;
  input.setAttribute("aria-label", `${r.name} ${key}`);

  input.addEventListener("input", () => {
    // empty box = nan
    r[key] = input.value.trim() === "" ? NaN : Number(input.value);
    refresh();
  });

  td.append(input);
  return td;
}

// one row of the table
function renderRange(r: Range): HTMLElement {
  const row = document.createElement("tr");
  row.classList.toggle("off", !r.search);

  // tick + name
  const name = document.createElement("th");
  const label = document.createElement("label");
  const tick = document.createElement("input");
  tick.type = "checkbox";
  tick.checked = r.search;
  tick.addEventListener("change", () => {
    r.search = tick.checked;
    const fresh = renderRange(r);
    row.replaceWith(fresh);
    fresh.querySelector("input")!.focus(); // keep the focus
    refreshSummary();
  });
  const kind = document.createElement("span");
  kind.className = "param-kind";
  kind.textContent = KIND_LABEL[r.kind];
  label.append(tick, r.name, kind);
  name.append(label);

  // value count or error
  const count = document.createElement("td");
  count.className = "opt-count";
  const refresh = () => {
    const n = gradient ? 0 : rangeCount(r); // gradient descent has no range
    const current = getParams().find((p) => p.name === r.name)?.value;
    row.classList.toggle("invalid", typeof n === "string");
    count.textContent = typeof n === "string" ? n
      : !r.search ? `fixed at ${current}`
      : gradient ? `starts at ${current}`
      : `${n.toLocaleString()} value${n === 1 ? "" : "s"}`;
    refreshSummary();
  };

  row.append(name);
  // gradient descent finds its own way, so no range
  if (!gradient && r.kind === "bool") {
    const both = document.createElement("td");
    both.colSpan = 3;
    both.className = "opt-both";
    both.textContent = r.search ? "Tests both true and false" : "";
    row.append(both);
  } else if (!gradient) {
    row.append(numberCell(r, "min", refresh), numberCell(r, "max", refresh), numberCell(r, "step", refresh));
  }
  row.append(count);

  refresh();
  return row;
}

function renderRanges() {
  // gradient descent has no range
  for (const th of document.querySelectorAll<HTMLElement>(".opt-range-col")) th.hidden = gradient;
  $("#opt-count-head").textContent = gradient ? "Start" : "Values";
  $("#opt-ranges").replaceChildren(...ranges.map(renderRange));

  // can't be a range
  const fixed = getParams().filter((p) => p.kind === "string" || p.kind === "other");
  $("#opt-fixed").textContent = fixed.length === 0
    ? ""
    : `Can't be searched, so they use their Properties value: ${fixed.map((p) => p.name).join(", ")}.`;
  refreshSummary();
}

// ---------- running ----------

// extra settings of the gradient search, same as models.rs
const gradientSettings = () => ({
  max_iterations: readCount("#opt-iterations"),
  points: readCount("#opt-points"),
  refinements: readCount("#opt-refinements"),
});

async function runSearch() {
  const params = getParamValues();
  if (!params) return;

  // only the ticked params
  const searched: Record<string, ParamSetting> = {};
  for (const r of ranges) {
    if (!r.search) continue;
    // gradient descent starts at the properties value
    searched[r.name] = gradient ? {} : { range: { min: r.min, max: r.max, step: r.step } };
  }

  const paths = readCount("#opt-paths");
  const horizon = readCount("#opt-horizon");
  const target = $<HTMLSelectElement>("#opt-target").value;
  running = true;
  refreshSummary();
  const started = performance.now();

  try {
    const unit = gradient ? "steps" : "backtests";
    const run = await runWithProgress<SearchRun>("Running optimisation", unit, "run_optimisation", {
      params,
      ranges: { params: searched },
      settings: {
        target,
        gradient: gradient ? gradientSettings() : null,
        window_percent: readCount("#opt-window"),
        sim_count: paths,
        horizon,
        sampling: getSampling(),
        processes: readCount("#opt-processes"),
      },
    });

    showWalkForward(run, params, target);
    const count = run.windows.length;
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const summary = `${count.toLocaleString()} window${count === 1 ? "" : "s"} × ${paths.toLocaleString()} paths × ${horizon.toLocaleString()} bars`;
    host.setDetail(summary);
    host.log(`Optimisation finished in ${seconds}s: ${summary}. Saved to ${run.run_dir}`, "ok");
    setOptimisationTab("results");
  } catch (err) {
    if (isCancelled(err)) host.log("Optimisation cancelled.");
    else host.log(`Optimisation failed: ${err}`, "error");
  } finally {
    running = false;
    refreshSummary();
  }
}

// switch between brute force and gradient descent
function setMethod(useGradient: boolean) {
  gradient = useGradient;
  pressButton($("#opt-method-brute"), !gradient);
  pressButton($("#opt-method-gradient"), gradient);
  $("#opt-gradient").hidden = !gradient;
  $("#opt-about").textContent = gradient
    ? "Tick the parameters to search. They start at their Properties values and find their own way, taking bigger steps while it helps and smaller ones near the best."
    : "Tick the parameters to search. Every combination of their values is tested.";
  renderRanges();
}

function setOptimisationTab(tab: "setup" | "results") {
  for (const t of ["setup", "results"] as const) {
    $(`#opt-${t}`).hidden = t !== tab;
    pressButton($(`#opt-tab-${t}`), t === tab);
  }
}

// ---------- public api ----------

export function initOptimisation(h: Host) {
  host = h;

  const processes = $<HTMLInputElement>("#opt-processes");
  const cores = navigator.hardwareConcurrency;
  processes.value = String(cores);
  $("#opt-cores").textContent = `This computer can run ${cores} at once.`;

  const inputs = ["#opt-window", "#opt-paths", "#opt-horizon", "#opt-processes", "#opt-iterations", "#opt-points", "#opt-refinements"];
  for (const id of inputs) $(id).addEventListener("input", refreshSummary);
  $("#opt-method-brute").addEventListener("click", () => setMethod(false));
  $("#opt-method-gradient").addEventListener("click", () => setMethod(true));
  $("#opt-tab-setup").addEventListener("click", () => setOptimisationTab("setup"));
  $("#opt-tab-results").addEventListener("click", () => setOptimisationTab("results"));
  $("#opt-run").addEventListener("click", runSearch);
  setMethod(false);
}

// new strategy, reset the ranges
export function setOptimisationStrategy() {
  ranges = getParams()
    .filter((p) => p.kind === "int" || p.kind === "float" || p.kind === "bool")
    .map(defaultRange);
  resetResults();
  renderRanges();
}

// new data, reset the results
export function setOptimisationData(ohlc: number, value: number, rows: number) {
  rowCount = rows;
  tickerCount = { ohlc, value };
  resetResults();
  refreshSummary();
}

// redraw the table
export function refreshOptimisation() {
  renderRanges();
}

function resetResults() {
  clearSearchResults();
  host.setDetail("");
  setOptimisationTab("setup");
}
