import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchRun } from "../../src/heatmap";
import { $, enter, fakeCanvas, press, strategyInfo, text, texts } from "./helpers";

let heatmap: typeof import("../../src/heatmap");
let strategy: typeof import("../../src/strategy");

beforeEach(async () => {
  strategy = await import("../../src/strategy");
  heatmap = await import("../../src/heatmap");
  strategy.renderStrategy(strategyInfo([["a", "int", 0], ["b", "float", 0], ["c", "bool", false], ["d", "int", 5]]));
  heatmap.initHeatmap();
});

type Result = Record<string, number | null>;
const result = (equity: number | null, extra: Result = {}) => ({
  median_equity: equity, p5_equity: equity, median_sharpe: equity, median_drawdown: 0.1,
  p95_drawdown: 0.2, median_trades: 3, loss_rate: 0.5, ruin_rate: 0.25, ...extra,
});
const search = (params: string[], results: object) =>
  ({ params, results }) as Parameters<typeof heatmap.showSearchResults>[0];

// a is 2 and 10, b is 0.5, 1.0 and 1.5, best is a 10 and b 1.5
const grid = () => search(["a", "b"], {
  "10": { "0.5": result(4), "1.0": result(5), "1.5": result(6) },
  "2": { "0.5": result(1), "1.0": result(2), "1.5": result(3) },
});

// one param with many values
const line = (count: number) =>
  search(["a"], Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), result(i)])));

const cells = () => [...document.querySelectorAll<HTMLElement>(".heat-cell")];
const cell = (key: string) => $(`.heat-cell[data-key="${key}"]`);

// click at a new spot, the same one twice is a double-click
let spot = 0;
function clickCell(key: string, x = (spot += 10)) {
  cell(key).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x }));
}
const ranking = () => [...document.querySelectorAll<HTMLElement>("#rank-body tr")].map((r) => r.dataset.key);

describe("reading the results", () => {
  it("counts every variant and draws a cell for each", () => {
    expect(heatmap.showSearchResults(grid(), {})).toBe(6);
    expect(cells()).toHaveLength(6);
    expect($("#opt-layout").hidden).toBe(false);
    expect($("#opt-empty").hidden).toBe(true);
  });

  it("sorts the axes as numbers, with the biggest y on top", () => {
    heatmap.showSearchResults(grid(), {});
    expect(text("#heat-x-name")).toBe("b"); // most values goes across
    expect(text("#heat-y-name")).toBe("a");
    expect(texts(".heat-x-label")).toEqual(["0.5", "1", "1.5"]);
    expect(texts(".heat-y-label")).toEqual(["10", "2"]); // not "2", "10"
  });

  it("turns the keys of a bool back into true and false", () => {
    heatmap.showSearchResults(search(["c"], { false: result(1), true: result(2) }), {});
    clickCell("true");
    expect(strategy.getParamValues()).toMatchObject({ c: true });
    clickCell("false");
    expect(strategy.getParamValues()).toMatchObject({ c: false });
  });

  it("only has a list when nothing was searched", () => {
    expect(heatmap.showSearchResults(search([], result(1)), {})).toBe(1);
    expect($("#heat-panel").hidden).toBe(true);
    expect(ranking()).toHaveLength(1);
  });

  it("has one row and no second axis for one param", () => {
    heatmap.showSearchResults(line(5), {});
    expect(cells()).toHaveLength(5);
    expect($<HTMLSelectElement>("#heat-y").disabled).toBe(true);
    expect(text("#heat-y-name")).toBe("");
  });

  it("leaves gaps for variants that were not tested", () => {
    // gradient descent skips most of them
    heatmap.showSearchResults(search(["a", "b"], { "1": { "1.0": result(1) }, "2": { "2.0": result(2) } }), {});
    expect(cells()).toHaveLength(2);
  });

  it("spaces the columns by how far apart the values are", () => {
    heatmap.showSearchResults(search(["a"], { "0": result(1), "1": result(2), "4": result(3) }), {});
    expect(texts(".heat-x-label")).toEqual(["0", "1", "", "", "4"]);
    expect(cells().map((c) => c.style.gridArea)).toEqual(["1 / 2", "1 / 3", "1 / 6"]);
  });

  it("never spreads an axis past 500 columns", () => {
    heatmap.showSearchResults(search(["b"], { "0": result(1), "0.001": result(2), "1000": result(3) }), {});
    // 0 and 0.001 stay next to each other, 1000 is 500 columns on
    expect(texts(".heat-x-label")).toHaveLength(502);
    expect(cells().map((c) => c.style.gridArea)).toEqual(["1 / 2", "1 / 3", "1 / 503"]);
  });

  it("paints only the tested variants in a big spread out image", () => {
    const ctx = fakeCanvas();
    const row = () => ({ "0": result(1), "1": result(2), "100": result(3) });
    heatmap.showSearchResults(search(["a", "d"], { "0": row(), "1": row(), "100": row() }), {});
    const image = ctx.putImageData.mock.calls[0][0] as { data: Uint8ClampedArray };
    const alpha = (col: number, row: number) => image.data[(row * 101 + col) * 4 + 3];
    expect($<HTMLCanvasElement>(".heat-image").width).toBe(101);
    expect([alpha(0, 0), alpha(100, 100), alpha(1, 99)]).toEqual([255, 255, 255]);
    expect(alpha(50, 50)).toBe(0); // a gap
    expect(image.data.filter((_, i) => i % 4 === 3 && image.data[i] > 0)).toHaveLength(9);
  });

  it("clears everything", () => {
    heatmap.showSearchResults(grid(), {});
    heatmap.clearSearchResults();
    expect($("#opt-layout").hidden).toBe(true);
    expect($("#opt-empty").hidden).toBe(false);
  });
});

describe("walk forward", () => {
  // 2 windows, the best a is 10 and then 2
  const walk = () => ({
    windows: [["10", 5, 3], ["2", 4, 1]].map(([a, fit, test], i) => ({
      fit: [`2024-0${i + 1}-01`, `2024-0${i + 1}-28`],
      test: [`2024-0${i + 2}-01`, `2024-0${i + 2}-28`],
      best: { a: Number(a), d: 5 },
      fit_result: result(fit as number),
      test_result: result(test as number, i === 1 ? { median_sharpe: null } : {}),
      search: search(["a"], { [a]: result(fit as number), "7": result(0) }),
    })),
    run_dir: "",
  }) as unknown as SearchRun;
  // label and value of each row of the i
  const details = () => {
    $("#walk-info").dispatchEvent(new Event("pointerenter"));
    return [...document.querySelectorAll("#walk-tip .res-tip-row")].map((r) => [
      r.firstChild!.textContent, r.querySelector("b")!.textContent,
    ]);
  };

  it("shows how the best params did on the next window", () => {
    heatmap.showWalkForward(walk(), {}, "median_equity");
    expect(details()).toEqual([
      ["Best parameters", "a 2"], ["Fit", "4"], ["Test", "1"],
      ["Fitted on", "2024-02-01 to 2024-02-28"], ["Tested on", "2024-03-01 to 2024-03-28"],
    ]);
    expect(text("#walk-tip .res-tip-title")).toBe("Window 2");
    expect(text("#walk-tip p")).toContain("median final equity");

    enter("#walk-select", "0", "change");
    expect(details()[0]).toEqual(["Best parameters", "a 10"]);
    $("#walk-info").dispatchEvent(new Event("pointerleave"));
    expect($("#walk-tip").hidden).toBe(true);
  });

  it("shows a dash for a missing value", () => {
    heatmap.showWalkForward(walk(), {}, "median_sharpe");
    expect(details()[2]).toEqual(["Test", "–"]);
  });

  it("starts on the newest window and opens the others", () => {
    heatmap.showWalkForward(walk(), {}, "median_equity");
    expect(texts("#walk-select option")).toEqual(["Median results", "Window 1", "Window 2"]);
    expect($<HTMLSelectElement>("#walk-select").value).toBe("1");
    expect(ranking()).toEqual(["2", "7"]);

    enter("#walk-select", "0", "change");
    expect(ranking()).toEqual(["10", "7"]);
  });

  it("takes the median of each cell over the windows that tested it", () => {
    heatmap.showWalkForward(walk(), {}, "median_equity");
    enter("#walk-select", "median", "change");
    expect(ranking()).toEqual(["10", "2", "7"]);
    expect(texts("#rank-body tr td:nth-child(2)")).toEqual(["5", "4", "0"]);

    expect(details()).toEqual([
      ["Fit", "5"], ["Test", "2"], // 4.5 and 2 rounded
      ["Fitted on", "2024-01-01 to 2024-02-28"], ["Tested on", "2024-02-01 to 2024-03-28"],
    ]);
    expect(text("#walk-tip .res-tip-title")).toBe("Median of 2 windows");
  });

  it("is missing when half the windows have no value", () => {
    heatmap.showWalkForward(walk(), {}, "median_sharpe");
    enter("#walk-select", "median", "change");
    expect(details()[1]).toEqual(["Test", "–"]); // 3 and null
  });
});

describe("the ranking", () => {
  it("puts the highest equity first", () => {
    heatmap.showSearchResults(grid(), {});
    expect(ranking()).toEqual(["10|1.5", "10|1", "10|0.5", "2|1.5", "2|1", "2|0.5"]);
    expect(text("#rank-note")).toBe("6 variants");
  });

  it("puts the lowest drawdown first", () => {
    const run = search(["a"], {
      "1": result(1, { median_drawdown: 0.3 }), "2": result(1, { median_drawdown: 0.1 }),
    });
    heatmap.showSearchResults(run, {}, "median_drawdown");
    expect(ranking()).toEqual(["2", "1"]);
    expect($<HTMLSelectElement>("#heat-metric").value).toBe("median_drawdown");
  });

  it("puts missing values last and shows a dash", () => {
    heatmap.showSearchResults(search(["a"], { "1": result(null), "2": result(-5), "3": result(1) }), {});
    expect(ranking()).toEqual(["3", "2", "1"]);
    expect(texts("#rank-body tr:last-child td")).toEqual(["3", "–", "25.0%", "1"]);
    expect(cell("1").classList.contains("no-value")).toBe(true);
  });

  it("changes with the metric, and shows ruined only once", () => {
    heatmap.showSearchResults(grid(), {});
    expect(texts("#rank-head th")).toEqual(["#", "Result", "Ruined", "a", "b"]);
    enter("#rank-metric", "ruin_rate", "change");
    expect(texts("#rank-head th")).toEqual(["#", "Ruined", "a", "b"]);
  });

  it("stops at 500 rows", () => {
    heatmap.showSearchResults(line(501), {});
    expect(ranking()).toHaveLength(500);
    expect(text("#rank-note")).toBe("Top 500 of 501");
  });

  it("says variant for one", () => {
    heatmap.showSearchResults(line(1), {});
    expect(text("#rank-note")).toBe("1 variant");
  });

  it("never shows minus zero", () => {
    heatmap.showSearchResults(search(["a"], { "1": result(-0.0001) }), {});
    expect(cell("1").textContent).toBe("0.00");
  });
});

describe("colours", () => {
  it("goes from dark for the worst to bright for the best", () => {
    heatmap.showSearchResults(grid(), {});
    expect(cell("2|0.5").style.background).toBe("rgb(18, 35, 61)");
    expect(cell("10|1.5").style.background).toBe("rgb(204, 227, 253)");
    expect(text("#heat-best")).toBe("Best 6.00");
    expect(text("#heat-worst")).toBe("Worst 1.00");
  });

  it("flips when lower is better", () => {
    const run = search(["a"], { "1": result(1, { loss_rate: 0 }), "2": result(1, { loss_rate: 1 }) });
    heatmap.showSearchResults(run, {}, "loss_rate");
    expect(cell("1").style.background).toBe("rgb(204, 227, 253)");
    expect(text("#heat-best")).toBe("Best 0.0%");
  });

  it("handles variants that are all the same", () => {
    heatmap.showSearchResults(search(["a"], { "1": result(2), "2": result(2) }), {});
    expect(cell("1").style.background).toBe(cell("2").style.background);
    expect(cell("1").style.background).not.toContain("NaN");
  });

  it("hides the legend when every value is missing", () => {
    heatmap.showSearchResults(search(["a"], { "1": result(null), "2": result(null) }), {});
    expect($("#heat-legend").hidden).toBe(true);
  });

  it("only writes the numbers when there's room", () => {
    heatmap.showSearchResults(line(9), {});
    expect(cells().every((c) => c.textContent !== "")).toBe(true);
    heatmap.showSearchResults(line(10), {});
    expect(cells().every((c) => c.textContent === "")).toBe(true);
  });
});

describe("picking a variant", () => {
  it("sets its params and the ones that were not searched", () => {
    heatmap.showSearchResults(grid(), { d: 99 });
    strategy.setParamValues({ d: 1 }); // changed after the search
    clickCell("2|1");
    expect(strategy.getParamValues()).toMatchObject({ a: 2, b: 1, d: 99 });
    expect(cell("2|1").classList.contains("selected")).toBe(true);
    expect($("#rank-body tr.active").dataset.key).toBe("2|1");
    expect(text("#opt-applied")).toContain("Applied to Properties");
  });

  it("only has one selected at a time", () => {
    heatmap.showSearchResults(grid(), {});
    clickCell("2|1");
    clickCell("10|0.5");
    expect(document.querySelectorAll(".heat-cell.selected")).toHaveLength(1);
    expect(cell("10|0.5").classList.contains("selected")).toBe(true);
    expect(document.querySelectorAll("#rank-body tr.active")).toHaveLength(1);
  });

  it("works from the list, with the mouse and enter", () => {
    heatmap.showSearchResults(grid(), {});
    const rows = document.querySelectorAll<HTMLElement>("#rank-body tr");
    rows[0].querySelector("td")!.click();
    expect(strategy.getParamValues()).toMatchObject({ a: 10, b: 1.5 });
    press(rows[5], " ");
    expect(strategy.getParamValues()).toMatchObject({ a: 10 }); // only enter
    press(rows[5], "Enter");
    expect(strategy.getParamValues()).toMatchObject({ a: 2, b: 0.5 });
  });

  it("is forgotten after a new search", () => {
    heatmap.showSearchResults(grid(), {});
    clickCell("2|1");
    heatmap.showSearchResults(grid(), {});
    expect(document.querySelector(".heat-cell.selected")).toBeNull();
  });
});

describe("axes", () => {
  const cube = () => search(["a", "b", "c"], {
    "1": { "1.0": { false: result(1), true: result(2) }, "2.0": { false: result(3), true: result(4) } },
    "2": { "1.0": { false: result(5), true: result(6) }, "2.0": { false: result(7), true: result(8) } },
  });

  it("shows the slice of the best variant", () => {
    heatmap.showSearchResults(cube(), {});
    expect(cells().map((c) => c.dataset.key)).toEqual(["1|2|true", "2|2|true", "1|1|true", "2|1|true"]);
    expect($("#heat-slice").hidden).toBe(false);
    expect($<HTMLSelectElement>("#heat-slice select").selectedOptions[0].text).toBe("true");
  });

  it("changes the slice", () => {
    heatmap.showSearchResults(cube(), {});
    enter($("#heat-slice select"), "0", "change");
    expect(cells().every((c) => c.dataset.key!.endsWith("|false"))).toBe(true);
  });

  it("swaps them when both would be the same", () => {
    heatmap.showSearchResults(grid(), {}); // b across, a up
    enter("#heat-x", "0", "change");
    expect(text("#heat-x-name")).toBe("a");
    expect(text("#heat-y-name")).toBe("b");
    expect($<HTMLSelectElement>("#heat-y").value).toBe("1");
    expect(cells()).toHaveLength(6);
  });

  it("puts a new param on an axis and slices the old one", () => {
    heatmap.showSearchResults(cube(), {});
    enter("#heat-x", "2", "change");
    expect(text("#heat-x-name")).toBe("c");
    expect(text("#heat-slice label")).toContain("a");
  });
});

describe("the tooltip", () => {
  it("shows the params and every metric, then hides", () => {
    heatmap.showSearchResults(grid(), {});
    cell("2|1").dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    expect($("#heat-tip").hidden).toBe(false);
    expect(text("#heat-tip .res-tip-title")).toBe("a 2, b 1");
    expect(texts("#heat-tip .res-tip-row")).toHaveLength(8);
    $("#heat-grid").dispatchEvent(new MouseEvent("pointerleave"));
    expect($("#heat-tip").hidden).toBe(true);
  });
});

describe("big heatmaps", () => {
  it("paints an image past 1500 cells", () => {
    const ctx = fakeCanvas();
    heatmap.showSearchResults(line(1501), {});
    expect(cells()).toHaveLength(0);
    expect(ctx.putImageData).toHaveBeenCalledOnce();
    expect($<HTMLCanvasElement>(".heat-image").width).toBe(1501);
  });

  it("keeps the buttons at 1500 cells", () => {
    heatmap.showSearchResults(line(1500), {});
    expect(cells()).toHaveLength(1500);
    expect(document.querySelector(".heat-image")).toBeNull();
  });
});

describe("zooming", () => {
  // the grid is 100 px, drawn at the next frame
  function wheel(deltaY: number) {
    const area = { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 } as DOMRect;
    vi.spyOn($("#heat-grid"), "getBoundingClientRect").mockReturnValue(area);
    vi.spyOn($(".heat-x-label"), "getBoundingClientRect").mockReturnValue({ left: 0, top: 100 } as DOMRect);
    $("#heat-grid").dispatchEvent(new WheelEvent("wheel", { deltaY, clientX: 50, clientY: 50, cancelable: true }));
  }

  beforeEach(() => {
    vi.stubGlobal("DOMRect", class {
      constructor(public left: number, public top: number, public width: number, public height: number) {}
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((draw) => {
      queueMicrotask(() => draw(0));
      return 0;
    });
  });

  it("shows less cells, but never less than 4", async () => {
    heatmap.showSearchResults(line(20), {});
    wheel(-1);
    await Promise.resolve();
    expect(cells()).toHaveLength(17); // 20 / 1.15
    expect($("#heat-grid").classList.contains("zoomed")).toBe(true);

    for (let i = 0; i < 30; i++) {
      wheel(-1);
      await Promise.resolve();
    }
    expect(cells()).toHaveLength(4);
  });

  it("zooms out to all the cells", async () => {
    heatmap.showSearchResults(line(20), {});
    wheel(-1);
    await Promise.resolve();
    for (let i = 0; i < 5; i++) {
      wheel(1);
      await Promise.resolve();
    }
    expect(cells()).toHaveLength(20);
    expect($("#heat-grid").classList.contains("zoomed")).toBe(false);
  });

  it("fits every cell on a double-click", async () => {
    heatmap.showSearchResults(line(20), {});
    wheel(-1);
    await Promise.resolve();
    clickCell("10", 5);
    clickCell("10", 5);
    await Promise.resolve();
    expect(cells()).toHaveLength(20);
  });

  it("moves to a variant that's off screen", async () => {
    heatmap.showSearchResults(line(20), {});
    for (let i = 0; i < 30; i++) {
      wheel(-1);
      await Promise.resolve();
    }
    expect(document.querySelector('.heat-cell[data-key="19"]')).toBeNull();
    $("#rank-body tr").click(); // the best is 19
    expect(cell("19").classList.contains("selected")).toBe(true);
  });
});
