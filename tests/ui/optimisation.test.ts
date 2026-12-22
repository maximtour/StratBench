import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ParamKind } from "../../src/strategy";
import { $, enter, settle, strategyInfo, text, texts } from "./helpers";

const { runWithProgress } = vi.hoisted(() => ({ runWithProgress: vi.fn() }));
vi.mock("../../src/progress", () => ({
  runWithProgress,
  isCancelled: (err: unknown) => err === "Cancelled",
}));

const GB = 1024 ** 3;
let optimisation: typeof import("../../src/optimisation");
let strategy: typeof import("../../src/strategy");
let memory: number;
const log = vi.fn();
const setDetail = vi.fn();

beforeEach(async () => {
  memory = 16 * GB;
  log.mockReset();
  setDetail.mockReset();
  runWithProgress.mockReset();
  strategy = await import("../../src/strategy");
  optimisation = await import("../../src/optimisation");
  (await import("../../src/sampling")).initSampling();
  (await import("../../src/heatmap")).initHeatmap();
  optimisation.initOptimisation({ memoryBudget: () => memory, formatSize: (b) => `${b} B`, log, setDetail });
  enter("#opt-processes", "4");
});

const button = () => $<HTMLButtonElement>("#opt-run");
const row = (i: number) => document.querySelectorAll<HTMLElement>("#opt-ranges tr")[i];
const box = (i: number, key: "min" | "max" | "step") =>
  row(i).querySelector<HTMLInputElement>(`input[aria-label$=" ${key}"]`)!;
const tick = (i: number) => row(i).querySelector<HTMLInputElement>("input[type=checkbox]")!.click();
const range = (i: number) => (["min", "max", "step"] as const).map((key) => Number(box(i, key).value));
const count = (i: number) => row(i).querySelector(".opt-count")!.textContent;

function load(...params: [string, ParamKind, unknown][]) {
  strategy.renderStrategy(strategyInfo(params));
  optimisation.setOptimisationStrategy();
}

// type into min, max and step
function setRange(i: number, min: string, max: string, step: string) {
  enter(box(i, "min"), min);
  enter(box(i, "max"), max);
  enter(box(i, "step"), step);
}

// one param from 1 to 5, ready to run
function ready() {
  optimisation.setOptimisationData(1, 0, 1000);
  load(["a", "int", 10]);
  tick(0);
  setRange(0, "1", "5", "1");
}

describe("the starting range", () => {
  it.each<[ParamKind, number, number[]]>([
    ["int", 20, [10, 30, 5]],
    ["int", 1, [1, 3, 1]],   // stays above 0
    ["int", 0, [-2, 2, 1]],
    ["int", -20, [-30, -10, 5]],
    ["float", 0.4, [0.2, 0.6, 0.1]],
    ["float", 0, [-0.2, 0.2, 0.1]],
    ["float", 0.1, [0.04, 0.16, 0.03]],
  ])("of %s %d is %j", (kind, value, expected) => {
    load(["a", kind, value]);
    expect(range(0)).toEqual(expected);
  });

  it("never starts at or below 0 for a positive param", () => {
    for (const value of [1, 2, 3, 4, 7, 100]) {
      load(["a", "int", value], ["b", "float", value / 100]);
      expect(range(0)[0]).toBeGreaterThan(0);
      expect(range(1)[0]).toBeGreaterThan(0);
    }
  });

  it("leaves out text and lists, and says so", () => {
    load(["a", "int", 1], ["mode", "string", "x"], ["list", "other", []]);
    expect(document.querySelectorAll("#opt-ranges tr")).toHaveLength(1);
    expect(text("#opt-fixed")).toContain("mode, list");
  });
});

describe("counting the values", () => {
  beforeEach(() => {
    optimisation.setOptimisationData(1, 0, 1000);
    load(["a", "float", 1], ["b", "int", 5], ["c", "bool", true]);
  });

  it("uses the properties value until it's ticked", () => {
    expect(count(0)).toBe("fixed at 1");
    expect(count(2)).toBe("fixed at true");
    expect(box(0, "min").disabled).toBe(true);
    tick(0);
    expect(box(0, "min").disabled).toBe(false);
  });

  it.each([
    ["0.1", "0.5", "0.1", "5 values"],
    ["0", "0.3", "0.1", "4 values"], // 0.3 / 0.1 is below 3
    ["1", "6", "2", "3 values"],
    ["-1", "1", "0.5", "5 values"],
    ["3", "3", "1", "1 value"],
  ])("counts %s to %s by %s as %s", (min, max, step, expected) => {
    tick(0);
    setRange(0, min, max, step);
    expect(count(0)).toBe(expected);
  });

  it.each([
    ["", "5", "1", "Enter a number in each box."],
    ["1", "5", "0", "Step must be greater than 0."],
    ["1", "5", "-1", "Step must be greater than 0."],
    ["5", "1", "1", "Max must be at least min."],
    ["1", "5", "0.5", "Use whole numbers for min, max and step."],
  ])("explains what's wrong with %j to %j by %j", (min, max, step, message) => {
    tick(1); // the whole number
    setRange(1, min, max, step);
    expect(count(1)).toBe(message);
    expect(row(1).classList.contains("invalid")).toBe(true);
    expect(text("#opt-variants")).toBe("–");
    expect(button().disabled).toBe(true);
    expect(text("#opt-blocked")).toBe("Fix the highlighted ranges.");
  });

  it("multiplies the params, a bool counts as 2", () => {
    tick(0);
    tick(1);
    tick(2);
    setRange(0, "1", "3", "1");
    setRange(1, "1", "4", "1");
    enter("#opt-paths", "10");
    expect(text("#opt-variants")).toBe("24");
    // 4 windows, each 24 variants + 1 test
    expect(text("#opt-backtests")).toBe("1,000");
  });

  it("turns red past a million backtests", () => {
    tick(1);
    setRange(1, "1", "999", "1");
    enter("#opt-window", "50"); // only one window
    enter("#opt-horizon", "1");
    enter("#opt-paths", "1000");
    expect($("#opt-backtests").classList.contains("over")).toBe(false);
    enter("#opt-paths", "1001");
    expect($("#opt-backtests").classList.contains("over")).toBe(true);
  });
});

describe("what's missing before a run", () => {
  it("goes through the steps in order", () => {
    expect(text("#opt-blocked")).toBe("Add a strategy .zip first.");
    load(["a", "int", 10]);
    expect(text("#opt-blocked")).toBe("Add your .csv files first.");
    optimisation.setOptimisationData(0, 1, 1000); // only values is fine
    expect(text("#opt-blocked")).toBe("Tick at least one parameter to search.");
    tick(0);
    expect(text("#opt-blocked")).toBe("");
    expect(button().disabled).toBe(false);
  });

  it.each([
    ["#opt-paths", "Number of paths must be a whole number of 1 or more."],
    ["#opt-horizon", "Path length must be a whole number of 1 or more."],
    ["#opt-processes", "Processes must be a whole number of 1 or more."],
  ])("checks %s", (id, message) => {
    ready();
    for (const bad of ["", "0", "-1", "1.5"]) {
      enter(id, bad);
      expect(text("#opt-blocked")).toBe(message);
      expect(button().disabled).toBe(true);
    }
    enter(id, "1");
    expect(button().disabled).toBe(false);
  });

  it("needs valid values in properties", () => {
    strategy.onParamsChange(() => optimisation.refreshOptimisation());
    ready();
    enter($("#param-list input"), "");
    expect(text("#opt-blocked")).toBe("Fix the highlighted values in Properties.");
  });

  it("needs enough memory", () => {
    ready();
    memory = 1024;
    optimisation.refreshOptimisation();
    expect(text("#opt-blocked")).toContain("Not enough RAM");
    expect($("#opt-ram").classList.contains("over")).toBe(true);
  });
});

describe("the window size", () => {
  beforeEach(ready); // 1000 rows

  it.each([
    ["20", "200 bars", "Slides forward 3 times."],
    ["25", "250 bars", "Slides forward 2 times."],
    ["33.3", "333 bars", "Slides forward 1 time."],
    ["32.3", "323 bars", "Slides forward 1 time."], // no float errors
    ["50", "500 bars", "Too big to slide forward."],
    ["99.8", "998 bars", "Too big to slide forward."],
  ])("of %s%% fits on %s", (percent, bars, slides) => {
    enter("#opt-window", percent);
    expect(text("#opt-window-note")).toContain(bars);
    expect(text("#opt-window-note")).toContain(slides);
    expect(button().disabled).toBe(false);
  });

  it.each([
    ["", "Window size must be above 0 and below 100."],
    ["0", "Window size must be above 0 and below 100."],
    ["-20", "Window size must be above 0 and below 100."],
    ["100", "Window size must be above 0 and below 100."],
    ["0.1", "Window size is too small, 2 or more bars are needed to fit on."],
    ["99.9", "Window size is too big, 2 or more bars are needed to test on."],
  ])("can't be %j", (percent, message) => {
    enter("#opt-window", percent);
    expect(text("#opt-blocked")).toBe(message);
    expect(text("#opt-window-note")).toBe("");
    expect(text("#opt-backtests")).toBe("–");
    expect(button().disabled).toBe(true);
  });

  it("is checked again when the data changes", () => {
    optimisation.setOptimisationData(1, 0, 9);
    expect(text("#opt-blocked")).toContain("too small"); // 20% of 9 is 1 bar
    optimisation.setOptimisationData(1, 0, 10);
    expect(text("#opt-blocked")).toBe("");
  });
});

describe("gradient descent", () => {
  beforeEach(() => {
    ready();
    $("#opt-method-gradient").click();
  });

  it("shows its settings", () => {
    expect($("#opt-gradient").hidden).toBe(false);
    $("#opt-method-brute").click();
    expect($("#opt-gradient").hidden).toBe(true);
  });

  it("hides the ranges and shows where each param starts", () => {
    load(["a", "int", 10], ["b", "bool", true]);
    tick(0);
    expect(row(0).querySelectorAll("input[type=number]")).toHaveLength(0);
    expect(row(1).querySelector(".opt-both")).toBeNull();
    expect(count(0)).toBe("starts at 10");
    expect(count(1)).toBe("fixed at true");
    expect([...document.querySelectorAll<HTMLElement>(".opt-range-col")].every((th) => th.hidden)).toBe(true);
    expect(text("#opt-count-head")).toBe("Start");

    // back to brute force
    $("#opt-method-brute").click();
    expect(range(0)).toEqual([4, 16, 3]);
    expect(text("#opt-count-head")).toBe("Values");
  });

  it("ignores bad ranges", () => {
    $("#opt-method-brute").click();
    setRange(0, "5", "1", "1");
    expect(text("#opt-blocked")).toBe("Fix the highlighted ranges.");
    $("#opt-method-gradient").click();
    expect(text("#opt-blocked")).toBe("");
  });

  it("counts the points it can test", () => {
    enter("#opt-iterations", "10");
    enter("#opt-points", "2");
    // 2 starts, each 1 + 10 * (2 neighbours + 1 step)
    expect(text("#opt-variants")).toBe("Up to 62");
  });

  it.each([
    ["#opt-iterations", ["", "0", "2.5"], "Max iterations must be a whole number of 1 or more."],
    ["#opt-points", ["", "0", "2.5"], "Starting points must be a whole number of 1 or more."],
    ["#opt-refinements", ["", "-1", "1.5", "11"], "Refinements must be a whole number from 0 to 10."],
  ])("checks %s", (id, bad, message) => {
    for (const value of bad) {
      enter(id, value);
      expect(text("#opt-blocked")).toBe(message);
    }
  });

  it("allows no refinements", () => {
    enter("#opt-refinements", "0");
    expect(text("#opt-blocked")).toBe("");
  });
});

describe("running", () => {
  const result = {
    median_equity: 1, p5_equity: 1, median_sharpe: 1, median_drawdown: 0, p95_drawdown: 0,
    median_trades: 1, loss_rate: 0, ruin_rate: 0,
  };
  const found = {
    windows: [{
      fit: ["2024-01-01", "2024-06-30"],
      test: ["2024-07-01", "2024-12-31"],
      best: { a: 1 },
      fit_result: result,
      test_result: result,
      search: { params: ["a"], results: { "1": result } },
    }],
    run_dir: "runs/7",
  };

  beforeEach(() => {
    ready();
    enter("#opt-paths", "50");
    enter("#opt-horizon", "20");
  });

  it("sends the ticked ranges for brute force", async () => {
    runWithProgress.mockResolvedValue(found);
    button().click();
    await settle();
    expect(runWithProgress).toHaveBeenCalledWith("Running optimisation", "backtests", "run_optimisation", {
      params: { a: 10 },
      ranges: { params: { a: { range: { min: 1, max: 5, step: 1 } } } },
      settings: {
        target: "median_sharpe",
        gradient: null,
        window_percent: 20,
        sim_count: 50,
        horizon: 20,
        sampling: { kind: "PolitisWhite" },
        processes: 4,
      },
    });
  });

  it("doesn't search params that are not ticked", async () => {
    runWithProgress.mockResolvedValue(found);
    load(["a", "int", 10], ["b", "int", 20]);
    tick(1);
    button().click();
    await settle();
    const args = runWithProgress.mock.lastCall![3];
    expect(Object.keys(args.ranges.params)).toEqual(["b"]);
    expect(args.params).toEqual({ a: 10, b: 20 });
  });

  it("sends the gradient settings and shows its target", async () => {
    runWithProgress.mockResolvedValue(found);
    $("#opt-method-gradient").click();
    enter("#opt-target", "loss_rate", "change");
    enter("#opt-refinements", "2");
    button().click();
    await settle();
    const [, unit, command, args] = runWithProgress.mock.lastCall!;
    expect([unit, command]).toEqual(["steps", "run_optimisation"]);
    expect(args.settings.target).toBe("loss_rate");
    expect(args.settings.gradient).toEqual({ max_iterations: 20, points: 32, refinements: 2 });
    expect(args.ranges).toEqual({ params: { a: {} } }); // starts at the properties value
    expect($<HTMLSelectElement>("#heat-metric").value).toBe("loss_rate");
  });

  it("opens the results when it's done", async () => {
    runWithProgress.mockResolvedValue(found);
    button().click();
    expect(button().disabled).toBe(true); // no second run
    await settle();
    expect($("#opt-results").hidden).toBe(false);
    expect($("#opt-setup").hidden).toBe(true);
    expect(setDetail).toHaveBeenLastCalledWith("1 window × 50 paths × 20 bars");
    expect(log.mock.lastCall![0]).toContain("Saved to runs/7");
    expect(button().disabled).toBe(false);
  });

  it.each([
    ["Cancelled", ["Optimisation cancelled."]],
    ["out of disk", ["Optimisation failed: out of disk", "error"]],
  ])("logs %s and can run again", async (error, logged) => {
    runWithProgress.mockRejectedValue(error);
    button().click();
    await settle();
    expect(log).toHaveBeenCalledWith(...logged);
    expect(button().disabled).toBe(false);
    expect($("#opt-setup").hidden).toBe(false);
  });

  it("throws away the results when the data changes", async () => {
    runWithProgress.mockResolvedValue(found);
    button().click();
    await settle();
    optimisation.setOptimisationData(2, 0, 1000);
    expect($("#opt-layout").hidden).toBe(true);
    expect($("#opt-setup").hidden).toBe(false);
    expect(setDetail).toHaveBeenLastCalledWith("");
  });
});

it("every target is also a metric of the heatmap", () => {
  const values = (id: string) => [...$<HTMLSelectElement>(id).options].map((o) => o.value);
  expect(values("#heat-metric")).toEqual(expect.arrayContaining(values("#opt-target")));
  expect(texts("#opt-target option").length).toBeGreaterThan(0);
});
