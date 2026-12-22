import { beforeEach, describe, expect, it } from "vitest";
import type { StrategyRun } from "../../src/results";
import { $, setSize, text, texts } from "./helpers";

let results: typeof import("../../src/results");
beforeEach(async () => {
  results = await import("../../src/results");
});

type PathStats = StrategyRun["stats"][number];
type Totals = StrategyRun["trades"];

// rust replays the fills, see src-tauri/src/tests/results.rs
const path = (total_return: number, extra: Partial<PathStats> = {}): PathStats => ({
  total_return, max_drawdown: 0.1, volatility: 0.01, sharpe: 0.1, fills: 2, exposure: 0.5, ...extra,
});
const totals = (count = 0, wins = 0, gross_win = 0, gross_loss = 0): Totals => ({ count, wins, gross_win, gross_loss });
const flat = (steps: number) => Array.from({ length: 5 }, () => Array<number>(steps).fill(1000));

function run(stats: PathStats[], trades = totals(), bands = flat(3)): StrategyRun {
  return {
    map: ["AAA"], starting_capital: 1000, paths: stats.length, steps: bands[0].length,
    bands, stats, trades, run_dir: "runs/1",
  };
}

// values of the tables and tiles by name
function fact(name: string) {
  return [...document.querySelectorAll("#res-trades dt")]
    .find((dt) => dt.textContent === name)!.nextElementSibling!.textContent;
}
function tile(name: string) {
  const el = [...document.querySelectorAll(".res-tile")]
    .find((t) => t.querySelector(".res-tile-label")!.textContent === name)!;
  return [el.querySelector(".res-tile-value")!.textContent, el.querySelector(".res-tile-note")!.textContent];
}
// 5th, median, mean, 95th
function stats(name: string) {
  const row = [...document.querySelectorAll("#res-table tbody tr")]
    .find((tr) => tr.querySelector("th")!.textContent!.startsWith(name))!;
  return [...row.querySelectorAll("td")].map((td) => td.textContent);
}

describe("profit of the trades", () => {
  it("averages the trades from the totals", () => {
    // a win of 20 and a loss of 10
    results.showResults(run([path(0.01)], totals(2, 1, 20, 10)));
    expect(fact("Round trips")).toBe("2");
    expect(fact("Per path")).toBe("2.0");
    expect(fact("Average trade")).toBe("+5");
    expect(fact("Average win")).toBe("+20");
    expect(fact("Average loss")).toBe("−10");
    expect(fact("Profit factor")).toBe("2.00");
    expect(tile("Win rate")).toEqual(["50%", "2 round trips"]);
  });

  it("has no profit factor without losses", () => {
    results.showResults(run([path(0.01)], totals(1, 1, 5, 0)));
    expect(fact("Profit factor")).toBe("–");
    expect(fact("Average loss")).toBe("–");
  });
});

describe("stats of the paths", () => {
  it("shows dashes and zeros when nothing was traded", () => {
    const summary = results.showResults(run([path(0, { volatility: 0, sharpe: null })]));
    expect(summary).toBe("1 paths, median return 0.0%, 0 round trips");
    expect(tile("Win rate")[0]).toBe("–");
    expect(tile("Chance of a loss")[0]).toBe("0%");
    expect(stats("Sharpe")).toEqual(["–", "–", "–", "–"]);
    expect(fact("Average trade")).toBe("–");
  });

  it("shows a dash when there were too few returns", () => {
    results.showResults(run([path(0, { volatility: null, sharpe: null })]));
    expect(stats("Volatility")).toEqual(["–", "–", "–", "–"]);
  });

  it("shows the drawdown, fills and time in market", () => {
    results.showResults(run([path(0, { max_drawdown: 0.25, fills: 3, exposure: 0.25 })]));
    expect(stats("Max drawdown")[1]).toBe("25.0%");
    expect(stats("Fills")[1]).toBe("3.0");
    expect(stats("Time in market")[1]).toBe("25%");
  });

  it("annualises when the dates are known", async () => {
    const scale = await import("../../src/scale");
    scale.setBarsPerYear("2020-01-01", "2024-01-01", 1462);
    results.showResults(run([path(0, { volatility: 0.1 })]));
    expect(stats("Volatility (annualised)")[1]).toBe("191.1%"); // 10% * sqrt(365.25)
  });

  it("counts the losing paths", () => {
    results.showResults(run([path(0.2), path(-0.2), path(0), path(-0.5)]));
    // ending at the start is not a loss
    expect(tile("Chance of a loss")).toEqual(["50%", "2 of 4 paths end below start"]);
  });

  it("takes the quantiles over all the paths", () => {
    results.showResults(run([path(0.2), path(0), path(0.1)]));
    expect(stats("Total return")).toEqual(["+1.0%", "+10.0%", "+10.0%", "+19.0%"]);
  });
});

describe("charts", () => {
  const CHARTS = ["#res-equity", "#res-ret-dist", "#res-dd-dist"];
  const sized = () => CHARTS.forEach((id) => setSize(id, 600, 300));
  // ends at 1020 and 990
  const bands = [[1000, 1000, 990], [1000, 1000, 997.5], [1000, 1000, 1005], [1000, 1000, 1012.5], [1000, 1000, 1020]];
  const example = () => run([path(0.02), path(-0.01)], totals(2, 1, 20, 10), bands);

  it("shows the results and hides the empty text", () => {
    results.showResults(example());
    expect($("#results").hidden).toBe(false);
    expect($("#results-empty").hidden).toBe(true);
    expect(text("#res-equity-sub")).toContain("2 paths × 3 bars");
  });

  it("draws nothing before the first run", () => {
    sized();
    results.redrawResults();
    expect(texts("svg.res-svg")).toEqual([]);
  });

  it("waits with drawing until there's room", () => {
    results.showResults(example());
    expect(texts("svg.res-svg")).toEqual([]);
    sized();
    results.redrawResults();
    expect(texts("svg.res-svg")).toHaveLength(3);
  });

  it("replaces the old charts", () => {
    sized();
    results.showResults(example());
    results.showResults(example());
    for (const id of CHARTS) expect($(id).querySelectorAll("svg")).toHaveLength(1);
  });

  it("never draws a number that isn't one", () => {
    sized();
    const broken = /NaN|Infinity/;
    const runs = [
      example(),
      run([path(0, { volatility: 0, sharpe: null })]), // nothing moves
      run([path(0, { volatility: null, sharpe: null })], totals(), flat(2)), // shortest path
    ];
    for (const r of runs) {
      results.showResults(r);
      for (const id of CHARTS) expect($(id).innerHTML).not.toMatch(broken);
    }
  });

  it("shows the bands of the hovered bar", () => {
    sized();
    results.showResults(example());
    const chart = $("#res-equity svg");
    chart.dispatchEvent(new MouseEvent("mousemove", { clientX: 64 + 520 })); // right edge
    const tip = $("#res-equity .res-tip");
    expect(tip.hidden).toBe(false);
    expect(tip.querySelector(".res-tip-title")!.textContent).toBe("Bar 2");
    expect(tip.textContent).toContain(`Median${(1005).toLocaleString()}`);

    chart.dispatchEvent(new MouseEvent("mousemove", { clientX: 10 })); // over the axis
    expect(tip.hidden).toBe(true);
  });

  it("shows how many paths are below the hovered return", () => {
    sized();
    results.showResults(example());
    const chart = $("#res-ret-dist svg");
    const tip = $("#res-ret-dist .res-tip");
    chart.dispatchEvent(new MouseEvent("mousemove", { clientX: 16 }));
    expect(tip.textContent).toContain("Paths at or below0%");
    chart.dispatchEvent(new MouseEvent("mousemove", { clientX: 584 }));
    expect(tip.textContent).toContain("Paths at or below100%");
  });
});
