import { beforeEach, describe, expect, it } from "vitest";

let scale: typeof import("../../src/scale");
beforeEach(async () => {
  scale = await import("../../src/scale");
});

// 1 bar per day over a leap cycle
const daily = () => scale.setBarsPerYear("2020-01-01", "2024-01-01", 1462);

describe("setBarsPerYear", () => {
  it("counts the gaps between the bars, not the bars", () => {
    expect(daily()).toBeCloseTo(365.25, 6);
  });

  it("reads dates with a time", () => {
    const perYear = scale.setBarsPerYear("2026-01-01T00:00:00", "2026-01-02T00:00:00", 25);
    expect(perYear).toBeCloseTo(24 * 365.25, 6);
  });

  it("reads unix seconds and milliseconds the same", () => {
    const seconds = scale.setBarsPerYear("1700000000", "1700086400", 2);
    const millis = scale.setBarsPerYear(" 1700000000000 ", "1700086400000", 2);
    expect(seconds).toBeCloseTo(365.25, 6);
    expect(millis).toBe(seconds);
  });

  it.each([
    ["missing dates", null, null],
    ["text that is not a date", "bar one", "bar two"],
    ["one bad date", "2026-01-01", "soon"],
    ["the same date twice", "2026-01-01", "2026-01-01"],
    ["dates that go backwards", "2026-01-02", "2026-01-01"],
  ])("is null for %s", (_, first, last) => {
    expect(scale.setBarsPerYear(first, last, 10)).toBeNull();
  });

  it("forgets the old data", () => {
    daily();
    scale.setBarsPerYear(null, null, 10);
    expect(scale.scaleName()).toBe("per bar");
  });
});

describe("annualise", () => {
  it("leaves the number alone without dates", () => {
    expect(scale.annualise(0.5)).toBe(0.5);
    expect(scale.scaleName()).toBe("per bar");
  });

  it("multiplies by the square root of the bars per year", () => {
    daily();
    expect(scale.annualise(0.1)).toBeCloseTo(0.1 * Math.sqrt(365.25), 9);
    expect(scale.annualise(-0.1)).toBeLessThan(0);
    expect(scale.scaleName()).toBe("annualised");
  });
});

describe("barsToTime", () => {
  it("is empty without dates", () => {
    expect(scale.barsToTime(100)).toBe("");
  });

  it.each([
    [2, "2 days"],
    [1, "24 hours"], // days start at 2
    [10.5, "10.5 days"],
    [59, "59 days"],
    [60, "2 months"],
    [365, "1 year"],
    [731, "2 years"],
    [0.5, "12 hours"],
    [1 / 24, "60 minutes"],
    [1 / 1440, "1 minute"],
    [0, "0 minutes"],
  ])("shows %d daily bars as %s", (bars, expected) => {
    daily();
    expect(scale.barsToTime(bars)).toBe(expected);
  });
});
