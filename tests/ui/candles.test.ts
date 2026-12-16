import { beforeEach, describe, expect, it, vi } from "vitest";
import { CandleChart, shortTime, type Bar } from "../../src/candles";
import { fakeCanvas, setSize } from "./helpers";

const bar = (i: number): Bar => ({
  time: `t ${i}`, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1,
});
const bars = (count: number) => Array.from({ length: count }, (_, i) => bar(i));

// 600 px of plot, 70 px of axis
const PLOT = 600;

let canvas: HTMLCanvasElement;
let ctx: ReturnType<typeof fakeCanvas>;
let onHover: ReturnType<typeof vi.fn<(bar: Bar | null, prev: Bar | null) => void>>;
let chart: CandleChart;

beforeEach(() => {
  ctx = fakeCanvas();
  canvas = document.createElement("canvas");
  setSize(canvas, PLOT + 70, 300);
  onHover = vi.fn();
  chart = new CandleChart(canvas, onHover);
});

// jsdom has no offsetX
function mouse(type: string, x: number, y = 100, extra: object = {}) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true });
  Object.assign(event, extra);
  Object.defineProperty(event, "offsetX", { value: x });
  Object.defineProperty(event, "offsetY", { value: y });
  canvas.dispatchEvent(event);
  return event;
}

const zoom = (deltaY: number, x = PLOT / 2) => mouse("wheel", x, 100, { deltaY });

// index of the bar at x
function barAt(x: number): number {
  onHover.mockClear();
  mouse("mousemove", x);
  return Number(onHover.mock.lastCall![0]!.time.slice(2));
}
const view = () => [barAt(0), barAt(PLOT - 0.01)];

describe("shortTime", () => {
  it.each([
    ["2026-01-01T09:00:00", "2026-01-01 09:00"],
    ["2026-01-01T09:30:00", "2026-01-01 09:30"],
    ["2026-01-01T00:00:00Z", "2026-01-01 00:00"],
    ["2026-01-01T09:30:00.000+01:00", "2026-01-01 09:30"],
    ["2026-01-01T09:30:15", "2026-01-01 09:30:15"],
    ["2026-01-01 09:00", "2026-01-01 09:00"], // no seconds
    ["2026-01-01T09:30+01:00", "2026-01-01 09:30+01:00"],
    ["2026-01-01", "2026-01-01"],
    ["1700000000", "1700000000"],
    ["", ""],
  ])("turns %j into %j", (time, expected) => {
    expect(shortTime(time)).toBe(expected);
  });
});

describe("the view", () => {
  it("starts on the latest 150 bars", () => {
    chart.setBars(bars(1000));
    expect(view()).toEqual([850, 999]);
  });

  it("shows every bar if there are less", () => {
    chart.setBars(bars(20));
    expect(view()).toEqual([0, 19]);
  });

  it("fits every bar, also on double click", () => {
    chart.setBars(bars(1000));
    chart.fit();
    expect(view()).toEqual([0, 999]);

    chart.setBars(bars(1000));
    mouse("dblclick", 0);
    expect(view()).toEqual([0, 999]);
  });

  it("centres on a bar", () => {
    chart.setBars(bars(1000));
    chart.focus(500);
    expect(barAt(PLOT / 2)).toBe(500);
  });

  it("zooms in to centre on a bar when everything is in view", () => {
    chart.setBars(bars(1000));
    chart.fit();
    chart.focus(500);
    const [first, last] = view();
    expect(last - first).toBe(60);
    expect(barAt(PLOT / 2)).toBe(500);
  });

  it("stays inside the data when centring on the ends", () => {
    chart.setBars(bars(1000));
    chart.focus(0);
    expect(view()[0]).toBe(0);
    chart.focus(999);
    expect(view()[1]).toBe(999);
  });
});

describe("zooming", () => {
  it("keeps the bar under the cursor", () => {
    chart.setBars(bars(1000));
    chart.focus(500);
    const before = barAt(200);
    zoom(-1, 200);
    expect(barAt(200)).toBe(before);
  });

  it("stops at 10 bars and at all the bars", () => {
    chart.setBars(bars(1000));
    for (let i = 0; i < 100; i++) zoom(-1);
    const [first, last] = view();
    expect(last - first).toBeLessThanOrEqual(10);

    for (let i = 0; i < 100; i++) zoom(1);
    expect(view()).toEqual([0, 999]);
  });

  it("can't zoom past the bars of a short series", () => {
    chart.setBars(bars(3));
    for (let i = 0; i < 20; i++) zoom(-1);
    expect(view()).toEqual([0, 2]);
  });

  it("only stops the page scroll when there are bars", () => {
    expect(zoom(1).defaultPrevented).toBe(false);
    chart.setBars(bars(50));
    expect(zoom(1).defaultPrevented).toBe(true);
  });
});

describe("dragging", () => {
  it("pans with the mouse and stops at the ends", () => {
    chart.setBars(bars(1000)); // 850 to 999, 4 px each
    mouse("mousedown", 100);
    mouse("mousemove", 140); // 10 bars back
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(view()).toEqual([840, 989]);

    mouse("mousedown", 100);
    mouse("mousemove", -5000);
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(view()).toEqual([850, 999]);
  });

  it("stops when the button is released outside", () => {
    chart.setBars(bars(1000));
    mouse("mousedown", 100);
    expect(canvas.classList.contains("grabbing")).toBe(true);
    window.dispatchEvent(new MouseEvent("mouseup"));
    expect(canvas.classList.contains("grabbing")).toBe(false);
    mouse("mousemove", 300);
    expect(view()).toEqual([850, 999]);
  });
});

describe("hovering", () => {
  it("gives the bar under the cursor and the one before", () => {
    chart.setBars(bars(150));
    mouse("mousemove", 41); // 4 px per bar
    expect(onHover).toHaveBeenLastCalledWith(bar(10), bar(9));
  });

  it("gives no previous bar for the first one", () => {
    chart.setBars(bars(150));
    mouse("mousemove", 0);
    expect(onHover).toHaveBeenLastCalledWith(bar(0), null);
  });

  it("goes back to the last bar when the mouse leaves", () => {
    chart.setBars(bars(150));
    mouse("mousemove", 0);
    mouse("mouseleave", 0);
    expect(onHover).toHaveBeenLastCalledWith(bar(149), bar(148));
  });

  it("uses the last bar over the price axis", () => {
    chart.setBars(bars(150));
    mouse("mousemove", PLOT + 10);
    expect(onHover).toHaveBeenLastCalledWith(bar(149), bar(148));
  });
});

describe("drawing", () => {
  it("draws nothing without bars or without room", () => {
    chart.draw();
    setSize(canvas, 50, 300); // smaller than the axis
    chart.setBars(bars(10));
    expect(ctx.fillRect).not.toHaveBeenCalled();
    expect(onHover).not.toHaveBeenCalled();
  });

  it("draws one solid body per rising bar", () => {
    chart.setBars(bars(10));
    expect(ctx.fillRect).toHaveBeenCalledTimes(10);
    expect(ctx.strokeRect).not.toHaveBeenCalled();
  });

  it("draws falling bars hollow", () => {
    chart.setBars([{ ...bar(0), open: 101, close: 100 }]);
    expect(ctx.strokeRect).toHaveBeenCalledOnce();
  });

  it("centres the wick on the body at any zoom", () => {
    for (let n = 10; n <= 150; n++) {
      ctx.fillRect.mockClear();
      ctx.moveTo.mockClear();
      chart.setBars(bars(n));
      const wicks = ctx.moveTo.mock.calls.map(([x]) => x);
      for (const [left, , width] of ctx.fillRect.mock.calls) {
        expect(wicks).toContain(left + width / 2);
      }
    }
  });

  it("merges the bars when they don't fit", () => {
    chart.setBars(bars(1500)); // 600 px has room for 150
    ctx.fillRect.mockClear();
    chart.fit();
    expect(ctx.fillRect).toHaveBeenCalledTimes(150);
  });

  it("has no candles in line mode", () => {
    chart.setBars(bars(10), true);
    expect(ctx.fillRect).not.toHaveBeenCalled();
  });

  it("handles a flat or negative price", () => {
    for (const price of [0, 5, -5]) {
      const flat = { time: "t 0", open: price, high: price, low: price, close: price, volume: 0 };
      expect(() => chart.setBars([flat, flat], true)).not.toThrow();
    }
  });
});

describe("trades", () => {
  const labels = () => ctx.fillText.mock.calls.map(([label]) => label).filter((l) => /^(Long|Short|Exit)$/.test(l));

  it("labels the fills with the position after them", () => {
    chart.setBars(bars(50));
    chart.setTrades([
      { index: 1, side: "buy", state: "long" },
      { index: 2, side: "sell", state: "short" },
      { index: 3, side: "buy", state: "flat" },
    ], null);
    expect(labels()).toEqual(["Long", "Short", "Exit"]);
    expect(ctx.arc).toHaveBeenCalledOnce(); // only the exit is a circle
  });

  it("skips the fills that are off screen", () => {
    chart.setBars(bars(1000));
    chart.setTrades([{ index: 5, side: "buy", state: "long" }], null);
    expect(labels()).toEqual([]);
  });

  it("drops the text when there are more than 80", () => {
    const trades = Array.from({ length: 81 }, (_, index) => ({ index, side: "buy" as const, state: "long" as const }));
    chart.setBars(bars(150));
    chart.setTrades(trades.slice(1), null);
    expect(labels()).toHaveLength(80);

    ctx.fillText.mockClear();
    chart.setTrades(trades, null);
    expect(labels()).toHaveLength(0);
  });

  it("shades one band per position", () => {
    chart.setBars(bars(10), true); // line mode, so only bands use fillRect
    chart.setTrades([], new Int8Array([0, 1, 1, 1, 0, -1, -1, 1, 0, 0]));
    const widths = ctx.fillRect.mock.calls.map(([, , width]) => Math.round(width));
    expect(widths).toEqual([180, 120, 60]); // 60 px per bar
  });

  it("forgets the trades when the bars change", () => {
    chart.setBars(bars(50));
    chart.setTrades([{ index: 1, side: "buy", state: "long" }], null);
    ctx.fillText.mockClear();
    chart.setBars(bars(50));
    expect(labels()).toEqual([]);
  });
});
