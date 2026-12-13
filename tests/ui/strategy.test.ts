import { beforeEach, describe, expect, it, vi } from "vitest";
import { $, enter, strategyInfo, text, texts } from "./helpers";

let strategy: typeof import("../../src/strategy");
beforeEach(async () => {
  strategy = await import("../../src/strategy");
});

const row = (name: string) => $(`[data-param="${name}"]`);
const box = (name: string) => row(name).querySelector("input")!;

describe("renderStrategy", () => {
  it("shows the manifest", () => {
    strategy.renderStrategy(strategyInfo());
    expect(text("#strat-name")).toBe("Test");
    expect(text("#strat-meta")).toBe("v1.2.0, by me");
    expect(text("#strat-desc")).toBe("About it");
    expect(text("#strat-timeframe")).toBe("1h");
    expect(text("#strat-lookback")).toBe(`${(1500).toLocaleString()} bars`);
    expect(text("#strat-capital")).toBe(`${(100000).toLocaleString()} USD`);
    expect(texts("#strat-tickers .chip")).toEqual(["AAA", "BBB"]);
    expect($("#strat-view").hidden).toBe(false);
  });

  it("leaves out what the manifest doesn't have", () => {
    const info = strategyInfo();
    info.manifest.author = "";
    info.manifest.data.timeframe = "";
    strategy.renderStrategy(info);
    expect(text("#strat-meta")).toBe("v1.2.0");
    expect(text("#strat-timeframe")).toBe("not set");

    info.manifest.version = "";
    strategy.renderStrategy(info);
    expect(text("#strat-meta")).toBe("");
  });

  it("says when there are no params", () => {
    strategy.renderStrategy(strategyInfo());
    expect(text("#param-list")).toBe("This strategy has no parameters.");
    expect(strategy.getParamValues()).toEqual({});
  });

  it("replaces the params of the last strategy", () => {
    strategy.renderStrategy(strategyInfo([["old", "int", 1]]));
    strategy.renderStrategy(strategyInfo([["new", "int", 2]]));
    expect(strategy.getParamValues()).toEqual({ new: 2 });
    expect(texts(".param-name")).toEqual(["new"]);
  });

  it("shows html in a name as text", () => {
    const info = strategyInfo([["<b>x</b>", "int", 1]]);
    info.manifest.name = "<img src=x>";
    strategy.renderStrategy(info);
    expect(text("#strat-name")).toBe("<img src=x>");
    expect(document.querySelector("#strat-view img, #param-list b")).toBeNull();
  });

  it("doesn't change the imported params when one is edited", () => {
    const info = strategyInfo([["size", "int", 1]]);
    strategy.renderStrategy(info);
    enter(box("size"), "5");
    expect(info.params[0].value).toBe(1);
  });
});

describe("editing params", () => {
  beforeEach(() => {
    strategy.renderStrategy(strategyInfo([
      ["size", "int", 10],
      ["rate", "float", 0.5],
      ["fast", "bool", true],
      ["mode", "string", "slow"],
      ["list", "other", ["A"]],
    ]));
  });

  it("starts with the manifest values, without the fixed ones", () => {
    expect(strategy.getParamValues()).toEqual({ size: 10, rate: 0.5, fast: true, mode: "slow" });
    expect(text(".param-fixed")).toBe('["A"]');
    expect(row("list").querySelector("input")).toBeNull();
  });

  it("turns the text of a number box into a number", () => {
    enter(box("size"), "-3");
    enter(box("rate"), "1e-3");
    expect(strategy.getParamValues()).toMatchObject({ size: -3, rate: 0.001 });
  });

  it("keeps text as text, even if it's empty or a number", () => {
    enter(box("mode"), "5");
    expect(strategy.getParamValues()).toMatchObject({ mode: "5" });
    enter(box("mode"), "");
    expect(strategy.getParamValues()).toMatchObject({ mode: "" });
  });

  it("reads the checkbox", () => {
    box("fast").click();
    expect(strategy.getParamValues()).toMatchObject({ fast: false });
  });

  it.each([
    ["size", "", "Enter a number."],
    ["size", "1.5", "Enter a whole number."],
    ["rate", "", "Enter a number."],
  ])("marks %s as invalid for %j", (name, value, message) => {
    enter(box(name), value);
    expect(strategy.getParamValues()).toBeNull();
    expect(row(name).classList.contains("invalid")).toBe(true);
    expect(row(name).querySelector(".param-error")!.textContent).toBe(message);
    expect(box(name).getAttribute("aria-invalid")).toBe("true");
  });

  it("clears the error once it's fixed", () => {
    enter(box("size"), "");
    enter(box("size"), "0");
    expect(strategy.getParamValues()).toMatchObject({ size: 0 });
    expect(row("size").classList.contains("invalid")).toBe(false);
    expect(box("size").getAttribute("aria-invalid")).toBe("false");
  });

  it("calls back after every change", () => {
    const changed = vi.fn();
    strategy.onParamsChange(changed);
    enter(box("size"), "1");
    box("fast").click();
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe("setParamValues", () => {
  beforeEach(() => strategy.renderStrategy(strategyInfo([["a", "int", 1], ["b", "bool", false]])));

  it("only changes and highlights the given params", () => {
    strategy.setParamValues({ a: 7 });
    expect(strategy.getParamValues()).toEqual({ a: 7, b: false });
    expect(box("a").value).toBe("7");
    expect(row("a").classList.contains("applied")).toBe(true);
    expect(row("b").classList.contains("applied")).toBe(false);
  });

  it("can set a value to false or 0", () => {
    strategy.setParamValues({ a: 0, b: true });
    strategy.setParamValues({ b: false });
    expect(strategy.getParamValues()).toEqual({ a: 0, b: false });
  });

  it("ignores params the strategy doesn't have", () => {
    strategy.setParamValues({ nope: 1 });
    expect(strategy.getParamValues()).toEqual({ a: 1, b: false });
  });

  it("calls back once", () => {
    const changed = vi.fn();
    strategy.onParamsChange(changed);
    strategy.setParamValues({ a: 2, b: true });
    expect(changed).toHaveBeenCalledOnce();
  });
});
