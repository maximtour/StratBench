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

describe("keep same dates together", () => {
  const toggle = () => $<HTMLInputElement>("#sampling-dates");

  it("is off and hides its input at the start", () => {
    expect(toggle().checked).toBe(false);
    expect($("#sampling-group").hidden).toBe(true);
    expect(sampling.getSampling()).not.toHaveProperty("group_bars");
  });

  it("shows the input and sends it when on", () => {
    toggle().click();
    expect($("#sampling-group").hidden).toBe(false);
    expect(text("#sampling-group .field-label")).toBe("Number of consecutive bars");
    setBox("group_bars", "6");
    expect(sampling.getSampling()).toEqual({ kind: "PolitisWhite", group_bars: 6 });
  });

  it("remembers the number after switching off and on", () => {
    toggle().click();
    setBox("group_bars", "6");
    toggle().click();
    expect($("#sampling-group").hidden).toBe(true);
    expect(sampling.getSampling()).toEqual({ kind: "PolitisWhite" });
    toggle().click();
    expect(sampling.getSampling().group_bars).toBe(6);
  });

  it.each([["0", 1], ["-3", 1], ["2.6", 3], ["", 2], ["99999999", 1_000_000]])("turns %s into %s", (typed, expected) => {
    toggle().click();
    setBox("group_bars", typed);
    expect(sampling.getSampling().group_bars).toBe(expected);
  });

  it("works with random historic, whose windows then count groups", () => {
    pick("RandomHistoric");
    toggle().click();
    expect(sampling.getSampling()).toEqual({
      kind: "RandomHistoric", window_percent: 0, window_min: 20, window_max: 20, group_bars: 2,
    });
    expect(texts("#sampling-settings .field-label")).toContain("Min window size (groups)");
    toggle().click();
    expect(texts("#sampling-settings .field-label")).toContain("Min window size (bars)");
  });

  it.each(["2024-07-10T00:00:00", "2024-07-10", "1/2/2024 09:30", "02.01.2024 09:30"])("is allowed for %s", (time) => {
    sampling.setSamplingDates([time, time]);
    expect(toggle().disabled).toBe(false);
  });

  // bars per date, like 2024-01-01T09:00
  const dates = (...counts: number[]) =>
    counts.flatMap((count, d) => Array.from({ length: count }, (_, b) => `2024-01-0${d + 1}T0${b}:00`));

  it("drops to the most bars of a date, already while typing", () => {
    toggle().click();
    sampling.setSamplingDates(dates(3, 7, 5));
    expect(text("#sampling-group .field-label")).toBe("Number of consecutive bars (max 7)");
    enter("#sampling-group_bars", "40");
    expect($<HTMLInputElement>("#sampling-group_bars").value).toBe("7");
    expect(sampling.getSampling().group_bars).toBe(7);
    setBox("group_bars", "6");
    expect(sampling.getSampling().group_bars).toBe(6);
  });

  it("drops when new data has fewer bars", () => {
    toggle().click();
    sampling.setSamplingDates(dates(7, 7));
    setBox("group_bars", "6");
    sampling.setSamplingDates(dates(4, 2));
    expect($<HTMLInputElement>("#sampling-group_bars").value).toBe("4");
    expect(sampling.getSampling().group_bars).toBe(4);
  });

  it("switches off for one bar per date, and keeps the number", () => {
    toggle().click();
    sampling.setSamplingDates(dates(1, 1, 1));
    expect(toggle().disabled).toBe(true);
    expect(sampling.getSampling()).not.toHaveProperty("group_bars");
    sampling.setSamplingDates(dates(2, 2));
    toggle().click();
    expect(sampling.getSampling().group_bars).toBe(2);
  });

  it.each([["1720569600"], ["09:30:00"], ["bar 1"], []])("switches off without a date: %s", (...times) => {
    toggle().click();
    sampling.setSamplingDates([...times, ...times]);
    expect(toggle().disabled).toBe(true);
    expect($("#sampling-group").hidden).toBe(true);
    expect(sampling.getSampling()).not.toHaveProperty("group_bars");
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
