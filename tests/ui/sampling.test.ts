import { beforeEach, describe, expect, it } from "vitest";
import { $, enter, text, texts } from "./helpers";

let sampling: typeof import("../../src/sampling");
beforeEach(async () => {
  sampling = await import("../../src/sampling");
  sampling.initSampling();
});

const pick = (kind: string) => enter("#sampling-select", kind, "change");

// type a value, then leave the box
function setBox(key: string, value: string) {
  enter(`#sampling-${key}`, value);
  $(`#sampling-${key}`).dispatchEvent(new Event("change"));
}

describe("technique", () => {
  it("starts on politis white, without settings", () => {
    expect(sampling.getSampling()).toEqual({ kind: "PolitisWhite" });
    expect($("#sampling-cog").hidden).toBe(true);
    expect($("#sampling-settings").hidden).toBe(true);
  });

  it("lists every technique once", () => {
    expect(texts("#sampling-select option")).toEqual(["Random Historic", "Polis-White"]);
  });

  it("sends the settings of random historic", () => {
    pick("RandomHistoric");
    expect(sampling.getSampling()).toEqual({
      kind: "RandomHistoric", window_percent: 0, window_min: 20, window_max: 20,
    });
  });

  it("remembers the settings after switching away and back", () => {
    pick("RandomHistoric");
    setBox("window_percent", "40");
    pick("PolitisWhite");
    expect(sampling.getSampling()).toEqual({ kind: "PolitisWhite" });
    pick("RandomHistoric");
    expect(sampling.getSampling().window_percent).toBe(40);
    expect($<HTMLInputElement>("#sampling-window_percent").value).toBe("40");
  });
});

describe("settings", () => {
  beforeEach(() => pick("RandomHistoric"));

  it("fold out with the cog", () => {
    expect($("#sampling-settings").hidden).toBe(true);
    $("#sampling-cog").click();
    expect($("#sampling-settings").hidden).toBe(false);
    expect($("#sampling-cog").getAttribute("aria-expanded")).toBe("true");
    $("#sampling-cog").click();
    expect($("#sampling-settings").hidden).toBe(true);
  });

  it.each([
    ["window_percent", "150", 100],
    ["window_percent", "-5", 0],
    ["window_percent", "33.6", 34],
    ["window_max", "99999999", 1_000_000],
  ])("keeps %s of %s in its limits", (key, typed, expected) => {
    setBox(key, typed);
    expect(sampling.getSampling()[key]).toBe(expected);
    expect($<HTMLInputElement>(`#sampling-${key}`).value).toBe(String(expected));
  });

  it("never lets a window be 0 bars", () => {
    setBox("window_min", "0");
    expect(sampling.getSampling().window_min).toBe(1);
  });

  it("puts the last value back when the box is left empty", () => {
    setBox("window_max", "30");
    setBox("window_max", "");
    expect(sampling.getSampling().window_max).toBe(30);
    expect($<HTMLInputElement>("#sampling-window_max").value).toBe("30");
  });

  it("moves the max up with the min", () => {
    setBox("window_min", "50");
    expect(sampling.getSampling()).toMatchObject({ window_min: 50, window_max: 50 });
    expect($<HTMLInputElement>("#sampling-window_max").value).toBe("50");
  });

  it("moves the min down with the max", () => {
    setBox("window_max", "5");
    expect(sampling.getSampling()).toMatchObject({ window_min: 5, window_max: 5 });
  });

  it("leaves the other one alone if they don't cross", () => {
    setBox("window_min", "10");
    expect(sampling.getSampling()).toMatchObject({ window_min: 10, window_max: 20 });
  });
});

describe("tooltip", () => {
  it.each([["mouseenter", "mouseleave"], ["focus", "blur"]])("shows on %s and hides on %s", (show, hide) => {
    $("#sampling-select").dispatchEvent(new Event(show));
    expect($("#sampling-tip").hidden).toBe(false);
    expect(text("#sampling-tip .res-tip-title")).toBe("Polis-White");
    $("#sampling-select").dispatchEvent(new Event(hide));
    expect($("#sampling-tip").hidden).toBe(true);
  });

  it("explains the new technique after a change", () => {
    pick("RandomHistoric");
    expect(text("#sampling-tip .res-tip-title")).toBe("Random Historic");
  });
});
