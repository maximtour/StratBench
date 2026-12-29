import { beforeEach, describe, expect, it, vi } from "vitest";
import { $, enter, fakeCanvas, press, setSize, settle, strategyInfo, text, texts } from "./helpers";

const { invoke, open, drag } = vi.hoisted(() => ({
  invoke: vi.fn(), open: vi.fn(), drag: { send: (_: object) => {} },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (callback: (e: object) => void) => (drag.send = (payload) => callback({ payload })),
  }),
}));

const bar = (close: number) => ({ open: close, high: close, low: close, close, volume: 0 });
const fill = (t: number, quantity: number) => ({ t, ticker: 0, quantity, price: 10, commission: 1 });
const summary = {
  rows: 3, bytes: 1536, first: "2026-01-01T00:00:00", last: "2026-01-03T00:00:00",
  tickers: [{ name: "AAA", kind: "ohlc" }, { name: "TMP", kind: "value" }],
};

// answers of rust, a test can change them
let rust: Record<string, (args: any) => unknown>;

beforeEach(async () => {
  fakeCanvas();
  open.mockReset();
  rust = {
    memory_budget: () => 1024 ** 3,
    import_csv: () => summary,
    load_strategy: () => strategyInfo([["size", "int", 1]]),
    run_monte_carlo: () => "sims.msgpack",
    get_series: ({ ticker }) => ticker === "TMP"
      ? { kind: "value", rows: [{ time: "a", value: -1 }, { time: "b", value: -3 }] }
      : { kind: "ohlc", rows: [{ time: "2026-01-01T09:30:00", ...bar(100) }, { time: "2026-01-01T10:30:00", ...bar(110) }] },
    get_path: ({ index, ticker }) => ticker === "TMP"
      ? { index, total: 3, ticker, prices: [0, -2], series: { kind: "value", rows: [0, -2] } }
      : { index, total: 3, ticker, prices: [100, 90, 110], series: { kind: "ohlc", rows: [bar(100), bar(90), bar(110)] } },
    run_strategy: () => ({
      map: ["AAA", "TMP"], starting_capital: 1000, run_dir: "runs/1", paths: 1, steps: 3,
      bands: Array.from({ length: 5 }, () => [1000, 1000, 1000]),
      stats: [{ total_return: 0, max_drawdown: 0, volatility: 0, sharpe: null, fills: 2, exposure: 1 / 3 }],
      trades: { count: 1, wins: 0, gross_win: 0, gross_loss: 0 },
    }),
    get_fills: () => [fill(1, 5), fill(2, -5)],
  };
  invoke.mockReset().mockImplementation(async (command: string, args: object) => rust[command](args));

  await import("../../src/main");
  window.dispatchEvent(new Event("DOMContentLoaded"));
  await settle();
});

const fail = (message: string) => () => { throw message; };
const called = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
const lastLog = () => $("#console-log li:last-child");
const drop = async (...paths: string[]) => {
  drag.send({ type: "drop", paths });
  await settle();
};
const click = async (id: string) => {
  $(id).click();
  await settle();
};
const disabled = (id: string) => $<HTMLButtonElement>(id).disabled;

// data, sims and strategy loaded
async function loadAll() {
  await drop("C:\\data\\AAA.csv", "C:\\data\\TMP.csv", "C:\\my.zip");
  enter("#mc-count", "3");
  await click("#mc-btn");
}

describe("starting up", () => {
  it("can't do anything yet", () => {
    expect(disabled("#mc-btn")).toBe(true);
    expect(disabled("#run-btn")).toBe(true);
    expect(text("#run-hint")).toBe("Next: add your .csv files.");
  });

  it("logs when the memory can't be read", async () => {
    rust.memory_budget = fail("no access");
    window.dispatchEvent(new Event("DOMContentLoaded"));
    await settle();
    expect(lastLog().textContent).toContain("Couldn't read system memory: no access");
    expect(lastLog().className).toBe("error");
  });
});

describe("dropping files", () => {
  it("sends every file to the right import, in any case", async () => {
    await drop("C:\\data\\AAA.CSV", "/home/me/TMP.csv", "C:\\my.ZIP", "notes.txt");
    expect(called("import_csv")).toEqual([{ paths: ["C:\\data\\AAA.CSV", "/home/me/TMP.csv"] }]);
    expect(called("load_strategy")).toEqual([{ path: "C:\\my.ZIP" }]);
    expect(text("#file-name")).toBe("2 files: AAA.CSV, TMP.csv");
    expect(text("#strat-file-name")).toBe("my.ZIP");
  });

  it("limits the consecutive bars to the most bars of a date", async () => {
    await drop("C:\\data\\AAA.CSV", "/home/me/TMP.csv", "C:\\my.ZIP", "notes.txt");
    await settle();
    $("#sampling-dates").click();
    enter("#sampling-group_bars", "40");
    expect($<HTMLInputElement>("#sampling-group_bars").value).toBe("2");
  });

  it("refuses other files", async () => {
    await drop("notes.txt", "data.csv.bak");
    expect(called("import_csv")).toEqual([]);
    expect(lastLog().className).toBe("error");
  });

  it("highlights where the files will go", () => {
    drag.send({ type: "enter", paths: ["a.csv"] });
    expect($("#drop-zone").classList.contains("dragging")).toBe(true);
    expect($("#strat-drop-zone").classList.contains("dragging")).toBe(false);
    drag.send({ type: "leave" });
    expect($("#drop-zone").classList.contains("dragging")).toBe(false);
  });

  it("opens a file picker on click", async () => {
    open.mockResolvedValueOnce(["a.csv"]).mockResolvedValueOnce("b.zip");
    await click("#drop-zone");
    await click("#strat-drop-zone");
    expect(called("import_csv")).toEqual([{ paths: ["a.csv"] }]);
    expect(called("load_strategy")).toEqual([{ path: "b.zip" }]);
  });

  it("does nothing when the picker is closed", async () => {
    open.mockResolvedValue(null);
    await click("#drop-zone");
    await click("#strat-drop-zone");
    expect(called("import_csv")).toEqual([]);
    expect(called("load_strategy")).toEqual([]);
  });
});

describe("importing data", () => {
  it("shows the facts", async () => {
    await drop("AAA.csv");
    expect(text("#data-tickers")).toBe("AAA (OHLC), TMP (value)");
    expect(text("#data-rows")).toBe("3 each");
    expect(text("#data-size")).toBe("1.5 KB");
    expect(text("#data-first")).toBe("2026-01-01 00:00");
    expect(text("#data-year")).toBe("365");
    expect(texts("#ticker-select option")).toEqual(["AAA", "TMP (value)"]);
    expect(text("#run-hint")).toBe("Next: generate simulations.");
  });

  it.each([
    [0, "0 bytes"], [1023, "1023 bytes"], [1024, "1.0 KB"], [5_400_000, "5.1 MB"],
    [3 * 1024 ** 3, "3.0 GB"], [5000 * 1024 ** 3, "5000.0 GB"],
  ])("shows %d bytes as %s", async (bytes, expected) => {
    rust.import_csv = () => ({ ...summary, bytes });
    await drop("AAA.csv");
    expect(text("#data-size")).toBe(expected);
  });

  it("says unknown when the dates can't be read", async () => {
    rust.import_csv = () => ({ ...summary, first: null, last: null });
    await drop("AAA.csv");
    expect(text("#data-first")).toBe("unknown");
    expect(text("#data-year")).toBe("unknown");
  });

  it("logs a failed import", async () => {
    rust.import_csv = fail("AAA.csv: line 2 is bad");
    await drop("AAA.csv");
    expect($("#drop-zone").classList.contains("failed")).toBe(true);
    expect(lastLog().textContent).toContain("CSV import failed: AAA.csv: line 2 is bad");
    expect(disabled("#mc-btn")).toBe(true);
  });

  it("shows prices with a %, and values with a difference", async () => {
    setSize("#candle-canvas", 600, 300);
    await drop("AAA.csv");
    expect(text("#ro-close")).toBe("110.00");
    expect(text("#ro-change")).toBe("+10.00%");
    expect($("#ro-change").className).toBe("up");
    expect($("#ro-vol-wrap").hidden).toBe(true); // no volume

    enter("#ticker-select", "TMP", "change");
    await settle();
    expect(text("#ro-value")).toBe("-3.000");
    expect(text("#ro-change")).toBe("-2.000"); // -1 to -3
    expect($("#ro-change").className).toBe("down");
  });

  it("throws away the old paths and run", async () => {
    await loadAll();
    await click("#run-btn");
    await drop("AAA.csv");
    expect(text("#sims-loaded")).toBe("None generated");
    expect(texts("#path-list li")).toEqual([]);
    expect($("#trades-empty").hidden).toBe(false);
    expect(disabled("#run-btn")).toBe(true);
  });
});

describe("generating paths", () => {
  it.each(["", "0", "-5", "2.5"])("needs whole numbers, not %j", async (value) => {
    await drop("AAA.csv");
    enter("#mc-count", value);
    expect(disabled("#mc-btn")).toBe(true);
    expect(text("#mc-estimate")).toBe("Enter whole numbers of 1 or more.");
    enter("#mc-count", "1");
    expect(disabled("#mc-btn")).toBe(false);
  });

  it("estimates the memory and stops when it doesn't fit", async () => {
    await drop("AAA.csv");
    enter("#mc-horizon", "2");
    enter("#mc-count", "2");
    // 2 paths * 1536 bytes * 3 bars / 3 rows
    expect(text("#mc-estimate")).toBe("Each path covers about 2 days. Estimated 3.0 KB of 1.0 GB available.");
    enter("#mc-count", "1000000");
    expect(disabled("#mc-btn")).toBe(true);
    expect($("#mc-estimate").className).toBe("hint over");
  });

  it("sends the settings and opens the first path", async () => {
    await drop("AAA.csv");
    enter("#mc-count", "3");
    enter("#mc-horizon", "2");
    await click("#mc-btn");
    expect(called("run_monte_carlo")).toEqual([{ numSims: 3, horizon: 2, sampling: { kind: "PolitisWhite" } }]);
    expect(texts("#path-list li")).toEqual(["Path 1", "Path 2", "Path 3"]);
    expect($("#path-list .active").textContent).toBe("Path 1");
    expect($("#view-paths").hidden).toBe(false);
    expect(text("#run-hint")).toBe("Next: add a strategy .zip.");
  });

  it("enables the button again after an error", async () => {
    await drop("AAA.csv");
    rust.run_monte_carlo = fail("disk full");
    await click("#mc-btn");
    expect(lastLog().textContent).toContain("Generation failed: disk full");
    expect(disabled("#mc-btn")).toBe(false);
    expect(text("#mc-btn")).toBe("Generate");
  });
});

describe("looking at paths", () => {
  beforeEach(loadAll);

  it("draws the line between the lowest and highest price", () => {
    expect($("#path-line").getAttribute("points")).toBe("0,120 300,232 600,8");
    expect(text("#path-change")).toBe("100.00 → 110.00 (+10.00%)");
    expect([text("#axis-max"), text("#axis-min"), text("#axis-end")]).toEqual(["110.00", "90.00", "2"]);
  });

  it("handles a path that never moves", async () => {
    rust.get_path = ({ index, ticker }) =>
      ({ index, total: 3, ticker, prices: [5, 5], series: { kind: "ohlc", rows: [bar(5), bar(5)] } });
    await click("#path-1");
    expect($("#path-line").getAttribute("points")).not.toContain("NaN");
    expect(text("#path-change")).toBe("5.00 → 5.00 (+0.00%)");
  });

  it("opens a path by click and by key, without leaving the list", async () => {
    await click("#path-1");
    expect(text("#view-detail")).toBe("Path 2 of 3");
    const keys: [string, string][] = [
      ["ArrowDown", "Path 3"], ["ArrowDown", "Path 3"], ["ArrowUp", "Path 2"], ["Home", "Path 1"],
      ["ArrowUp", "Path 1"], ["End", "Path 3"],
    ];
    for (const [key, expected] of keys) {
      press($("#path-list"), key);
      await settle();
      expect($("#path-list .active").textContent).toBe(expected);
    }
  });

  it("only has candles for prices", async () => {
    $("#mode-candles").click();
    expect($("#sim-canvas").hidden).toBe(false);
    expect($("#path-view").hidden).toBe(true);

    enter("#ticker-select", "TMP", "change");
    await settle();
    expect(disabled("#mode-candles")).toBe(true);
    expect($("#path-view").hidden).toBe(false);
    expect(text("#path-change")).toBe("0.00 → -2.00 (-2.00)"); // can't divide by 0
  });

  it("logs a path that can't be loaded", async () => {
    rust.get_path = fail("no path 1");
    await click("#path-1");
    expect(lastLog().textContent).toContain("Couldn't load path: no path 1");
  });
});

describe("running the strategy", () => {
  beforeEach(loadAll);

  it("needs valid params", () => {
    expect(disabled("#run-btn")).toBe(false);
    enter($("#param-list input"), "");
    expect(disabled("#run-btn")).toBe(true);
    expect(text("#run-hint")).toBe("Next: fix the highlighted parameters.");
  });

  it("sends the params and shows the results", async () => {
    enter($("#param-list input"), "7");
    await click("#run-btn");
    expect(called("run_strategy")).toEqual([{ params: { size: 7 } }]);
    expect($("#view-results").hidden).toBe(false);
    expect(lastLog().textContent).toContain("Saved to runs/1");
    expect(disabled("#run-btn")).toBe(false);
  });

  it("lists the orders of a path", async () => {
    await click("#run-btn");
    expect(texts("#trades-ticker option")).toEqual(["AAA"]); // values have no candles
    expect(text("#orders-count")).toBe("2 fills");
    expect(called("get_fills")).toEqual([{ index: 0 }]); // only the path on screen
    expect(texts("#orders-body tr:first-child td")).toEqual(["1", "Buy", "5", "10.000", "Long 5"]);
    expect(texts("#orders-body tr:last-child td")).toEqual(["2", "Sell", "5", "10.000", "Exit"]);
  });

  it.each([
    ["Cancelled", "The run was cancelled.", "Strategy run cancelled."],
    ["python broke", "The run failed. The console below says why.", "Strategy run failed: python broke"],
  ])("says what happened when it ends with %s", async (error, shown, logged) => {
    rust.run_strategy = fail(error);
    await click("#run-btn");
    expect(text("#results-empty")).toBe(shown);
    expect(lastLog().textContent).toContain(logged);
    expect(disabled("#run-btn")).toBe(false);
  });
});

describe("testing the real history", () => {
  beforeEach(() => {
    rust.run_history = () => {
      const run = rust.run_strategy({});
      return { real: run, shuffled: run, as_good: 1, p_value: 1 };
    };
  });

  it("says what's missing, and needs no simulations", async () => {
    expect(text("#history-hint")).toBe("Add your .csv files first.");
    await drop("AAA.csv");
    expect(text("#history-hint")).toBe("Add a strategy .zip first.");
    await drop("my.zip");
    expect(disabled("#history-btn")).toBe(false);
    expect(disabled("#run-btn")).toBe(true);
  });

  it.each(["", "0", "2.5", "1000000000"])("doesn't run with %j shuffles", async (value) => {
    await drop("AAA.csv", "my.zip");
    enter("#history-shuffles", value);
    expect(disabled("#history-btn")).toBe(true);
  });

  it("sends the params and shows the result", async () => {
    await drop("AAA.csv", "my.zip");
    enter($("#param-list input"), "7");
    enter("#history-shuffles", "50");
    await click("#history-btn");
    expect(called("run_history")).toEqual([{ params: { size: 7 }, shuffles: 50 }]);
    expect($("#history").hidden).toBe(false);
    expect(lastLog().textContent).toContain("p-value 100.0%. Saved to runs/1");
    expect(disabled("#history-btn")).toBe(false);
  });

  it("logs a failed test", async () => {
    await drop("AAA.csv", "my.zip");
    rust.run_history = fail("python broke");
    await click("#history-btn");
    expect(lastLog().textContent).toContain("Real history test failed: python broke");
    expect(disabled("#history-btn")).toBe(false);
  });
});

describe("importing a strategy", () => {
  it("shows its name", async () => {
    await drop("my.zip");
    expect(text("#strat-loaded")).toBe("Test");
    expect($("#props-empty").hidden).toBe(true);
    expect($("#step-strategy").classList.contains("done")).toBe(true);
  });

  it("logs a failed import", async () => {
    rust.load_strategy = fail("zip is missing strategy.py");
    await drop("my.zip");
    expect($("#strat-drop-zone").classList.contains("failed")).toBe(true);
    expect(lastLog().textContent).toContain("zip is missing strategy.py");
    expect($("#step-strategy").classList.contains("done")).toBe(false);
  });
});

describe("shortcuts", () => {
  it("numbers the tabs in the order they're shown", () => {
    expect(texts("#view-tabs .tab")).toEqual(["Data", "Backtest", "Paths", "Trades", "Results", "Optimise"]);
    document.querySelectorAll<HTMLElement>("#view-tabs .tab").forEach((tab, i) => {
      expect(tab.title).toBe(`Ctrl+${i + 1}`);
      press(window, String(i + 1), { ctrlKey: true });
      expect(tab.classList.contains("active")).toBe(true);
    });
  });

  const shown = () => ["candles", "paths", "trades", "results", "optimisation", "history"].filter((v) => !$(`#view-${v}`).hidden);

  it("ctrl and a number opens a view", () => {
    for (const [key, view] of [["2", "history"], ["3", "paths"], ["6", "optimisation"], ["1", "candles"]]) {
      expect(press(window, key, { ctrlKey: true }).defaultPrevented).toBe(true);
      expect(shown()).toEqual([view]);
    }
  });

  it("ignores other keys and modifiers", () => {
    press(window, "3");
    press(window, "3", { ctrlKey: true, shiftKey: true });
    press(window, "3", { ctrlKey: true, altKey: true });
    for (const key of ["0", "7", "c"]) {
      expect(press(window, key, { ctrlKey: true }).defaultPrevented).toBe(false);
    }
    expect(shown()).toEqual(["candles"]);
  });

  it("does nothing while something is running", () => {
    $("#run-modal").hidden = false;
    press(window, "3", { ctrlKey: true });
    expect(shown()).toEqual(["candles"]);
  });

  it("ctrl+g generates and ctrl+enter runs", async () => {
    await drop("AAA.csv", "my.zip");
    press(window, "g", { ctrlKey: true });
    await settle();
    expect(called("run_monte_carlo")).toHaveLength(1);
    press(window, "Enter", { ctrlKey: true });
    await settle();
    expect(called("run_strategy")).toHaveLength(1);
  });
});

it("clears the console", async () => {
  await drop("notes.txt");
  $("#console-clear").click();
  expect(texts("#console-log li")).toEqual([]);
});
