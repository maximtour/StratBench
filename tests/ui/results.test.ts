import { beforeEach, describe, expect, it } from "vitest";
import type { Fill, StrategyRun } from "../../src/results";
import { $, setSize, text, texts } from "./helpers";

let results: typeof import("../../src/results");
beforeEach(async () => {
  results = await import("../../src/results");
});

const fill = (t: number, quantity: number, price: number, commission = 0, ticker = 0): Fill =>
  ({ t, ticker, quantity, price, commission });

// run over one ticker, one list of closes and fills per path
function run(closes: number[][], sims: Fill[][]): StrategyRun {
  return { map: ["AAA"], starting_capital: 1000, sims, closes: closes.map((c) => [c]), run_dir: "runs/1" };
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
  it("counts a long from its fills and fees", () => {
    // buy 10 at 10, sell at 12, fee of 1 each way
    results.showResults(run([[10, 10, 12]], [[fill(1, 10, 10, 1), fill(2, -10, 12, 1)]]));
    expect(fact("Round trips")).toBe("1");
    expect(fact("Average trade")).toBe("+18");
    expect(stats("Total return")[1]).toBe("+1.8%");
  });

  it("counts a short that falls as a win", () => {
    results.showResults(run([[10, 10, 8]], [[fill(1, -10, 10), fill(2, 10, 8)]]));
    expect(fact("Average win")).toBe("+20");
    expect(tile("Win rate")[0]).toBe("100%");
  });

  it("closes an open trade at the last close", () => {
    results.showResults(run([[10, 10, 15]], [[fill(1, 10, 10)]]));
    expect(fact("Round trips")).toBe("1");
    expect(fact("Average trade")).toBe("+50");
  });

  it("keeps adding and reducing in one trade", () => {
    const fills = [fill(1, 10, 10), fill(2, 10, 12), fill(3, -5, 14), fill(4, -15, 14)];
    results.showResults(run([[10, 10, 12, 14, 14]], [fills]));
    expect(fact("Round trips")).toBe("1");
    expect(fact("Average trade")).toBe("+60"); // 10 * 4 + 10 * 2
  });

  it("splits a fill that flips long to short", () => {
    // long 10 makes 20, then short 5 loses 10
    const fills = [fill(1, 10, 10), fill(2, -15, 12), fill(3, 5, 14)];
    results.showResults(run([[10, 10, 12, 14]], [fills]));
    expect(fact("Round trips")).toBe("2");
    expect(fact("Average win")).toBe("+20");
    expect(fact("Average loss")).toBe("−10");
    expect(fact("Profit factor")).toBe("2.00");
  });

  it("shares the fee of a flip between both trades", () => {
    // 3 of fees, 2 for closing 10 and 1 for opening 5
    const fills = [fill(1, 10, 10), fill(2, -15, 10, 3), fill(3, 5, 10)];
    results.showResults(run([[10, 10, 10, 10]], [fills]));
    expect(fact("Average trade")).toBe("−1.5");
  });

  it("treats tiny leftovers as flat", () => {
    // 0.1 + 0.2 - 0.3 isn't exactly 0
    const fills = [fill(1, 0.1, 10), fill(1, 0.2, 10), fill(2, -0.3, 10)];
    results.showResults(run([[10, 10, 10, 99]], [fills]));
    expect(fact("Round trips")).toBe("1");
    expect(stats("Time in market")[1]).toBe("25%");
  });

  it("keeps the tickers apart", () => {
    const two: StrategyRun = {
      map: ["AAA", "BBB"], starting_capital: 1000, run_dir: "",
      sims: [[fill(1, 1, 10, 0, 0), fill(1, -1, 50, 0, 1)]],
      closes: [[[10, 10, 15], [50, 50, 40]]],
    };
    results.showResults(two);
    expect(fact("Round trips")).toBe("2");
    expect(fact("Average trade")).toBe("+7.5"); // 5 and 10
    expect(stats("Total return")[1]).toBe("+1.5%");
  });

  it("has no profit factor without losses", () => {
    results.showResults(run([[10, 10, 12]], [[fill(1, 1, 10)]]));
    expect(fact("Profit factor")).toBe("–");
    expect(fact("Average loss")).toBe("–");
  });
});

describe("stats of the paths", () => {
  it("shows dashes and zeros when nothing was traded", () => {
    const summary = results.showResults(run([[10, 11, 12]], [[]]));
    expect(summary).toBe("1 paths, median return 0.0%, 0 round trips");
    expect(tile("Win rate")[0]).toBe("–");
    expect(tile("Chance of a loss")[0]).toBe("0%");
    expect(stats("Sharpe")).toEqual(["–", "–", "–", "–"]);
    expect(fact("Average trade")).toBe("–");
  });

  it("finds the worst fall from a peak", () => {
    // 100 units, equity 1000, 2000, 1500, 3000
    const path = run([[10, 10, 20, 15, 30]], [[fill(1, 100, 10)]]);
    results.showResults(path);
    expect(stats("Max drawdown")[1]).toBe("25.0%");
  });

  it("works out sharpe and volatility from the returns", () => {
    // returns of 0%, 10% and -10%
    results.showResults(run([[10, 10, 11, 9.9]], [[fill(1, 100, 10)]]));
    expect(stats("Volatility (per bar)")[1]).toBe("10.0%");
    expect(stats("Sharpe (per bar)")[1]).toBe("0.00");
  });

  it("annualises when the dates are known", async () => {
    const scale = await import("../../src/scale");
    scale.setBarsPerYear("2020-01-01", "2024-01-01", 1462);
    results.showResults(run([[10, 10, 11, 9.9]], [[fill(1, 100, 10)]]));
    expect(stats("Volatility (annualised)")[1]).toBe("191.1%"); // 10% * sqrt(365.25)
  });

  it("counts the losing paths", () => {
    const closes = [[10, 10, 12], [10, 10, 8], [10, 10, 10], [10, 10, 5]];
    results.showResults(run(closes, closes.map(() => [fill(1, 10, 10)])));
    // ending at the start is not a loss
    expect(tile("Chance of a loss")).toEqual(["50%", "2 of 4 paths end below start"]);
  });

  it("takes the quantiles over all the paths", () => {
    const closes = [[10, 10, 30], [10, 10, 10], [10, 10, 20]];
    results.showResults(run(closes, closes.map(() => [fill(1, 10, 10)])));
    expect(stats("Total return")).toEqual(["+1.0%", "+10.0%", "+10.0%", "+19.0%"]);
    expect(fact("Per path")).toBe("1.0");
  });

  it("handles an account that went below zero", () => {
    // 200 units at 10 is 1000 of debt
    results.showResults(run([[10, 10, 4, 4]], [[fill(1, 200, 10)]]));
    expect(stats("Total return")[1]).toBe("−120.0%");
    expect(stats("Max drawdown")[1]).toBe("120.0%");
  });
});

describe("charts", () => {
  const CHARTS = ["#res-equity", "#res-ret-dist", "#res-dd-dist"];
  const sized = () => CHARTS.forEach((id) => setSize(id, 600, 300));
  const example = () => run([[10, 10, 12], [10, 10, 9]], [[fill(1, 10, 10)], [fill(1, 10, 10)]]);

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
      run([[10, 10, 10]], [[]]), // nothing moves
      run([[10, 10]], [[]]),     // shortest path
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
