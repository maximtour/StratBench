import { beforeEach, describe, expect, it } from "vitest";
import type { HistoryRun } from "../../src/history";
import type { StrategyRun } from "../../src/results";
import { $, setSize, text, texts } from "./helpers";

let history: typeof import("../../src/history");
beforeEach(async () => {
  history = await import("../../src/history");
});

const strategyRun = (returns: number[], equity: number[]): StrategyRun => ({
  map: ["AAA"], starting_capital: 1000, paths: returns.length, steps: equity.length,
  bands: Array.from({ length: 5 }, () => equity),
  stats: returns.map((total_return) => ({ total_return, max_drawdown: 0.1, volatility: 0.01, sharpe: 0.1, fills: 2, exposure: 0.5 })),
  trades: { count: 2, wins: 1, gross_win: 20, gross_loss: 10 }, run_dir: "runs/1",
});

const example = (extra: Partial<HistoryRun> = {}): HistoryRun => ({
  real: strategyRun([0.2], [1000, 1100, 1200]),
  shuffled: strategyRun([0.01, 0.03, -0.02], [1000, 1005, 1010]),
  as_good: 0, p_value: 0.25, ...extra,
});

const tiles = () => [...document.querySelectorAll("#hist-tiles .res-tile")]
  .map((t) => [...t.children].map((c) => c.textContent));

describe("real history", () => {
  it("compares the real result with the shuffles", () => {
    expect(history.showHistory(example())).toBe("return +20.0%, luck test p-value 25.0%");
    expect($("#history").hidden).toBe(false);
    expect($("#history-empty").hidden).toBe(true);
    expect(tiles()).toEqual([
      ["Real return", "+20.0%", "shuffled median: +1.0%"],
      ["Max drawdown", "10.0%", "shuffled median: 10.0%"],
      ["Sharpe (per bar)", "0.10", "shuffled median: 0.10"],
      ["Luck test p-value", "25.0%", "0 of 3 shuffles did as well or better"],
    ]);
  });

  it("only calls luck unlikely at 5% or less", () => {
    history.showHistory(example({ p_value: 0.05 }));
    expect(text("#hist-luck-sub")).toContain("unlikely");
    history.showHistory(example({ p_value: 0.051 }));
    expect(text("#hist-luck-sub")).toContain("could be luck");
  });

  it.each([[0.005, "up"], [0.05, "up"], [0.051, "down"], [1, "down"]])("colours a p-value of %d as %s", (p_value, colour) => {
    history.showHistory(example({ p_value }));
    const values = [...document.querySelectorAll("#hist-tiles .res-tile-value")];
    expect(values.map((v) => v.className)).toEqual([...Array(3).fill("res-tile-value"), `res-tile-value ${colour}`]);
  });

  it("draws the real line and marks it even far from the shuffles", () => {
    for (const id of ["#hist-equity", "#hist-luck"]) setSize(id, 600, 300);
    history.showHistory(example());
    expect(texts("#hist-equity .res-end-label")).toEqual(["real 1,200"]);
    const x = Number($("#hist-luck .res-real-mark").getAttribute("x1"));
    expect(x).toBeGreaterThan(16);
    expect(x).toBeLessThan(600);
  });

  it("never draws a number that isn't one", () => {
    for (const id of ["#hist-equity", "#hist-luck"]) setSize(id, 600, 300);
    const still = strategyRun([0], [1000, 1000]);
    still.stats[0] = { ...still.stats[0], volatility: null, sharpe: null };
    history.showHistory(example({ real: still, shuffled: still, as_good: 1, p_value: 1 }));
    expect($("#history").innerHTML).not.toMatch(/NaN|Infinity/);
    expect(tiles()[2][1]).toBe("–");
  });
});
