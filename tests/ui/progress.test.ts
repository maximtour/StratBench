import { beforeEach, describe, expect, it, vi } from "vitest";
import { $, text } from "./helpers";

const { invoke, listen, stopListening } = vi.hoisted(() => ({
  invoke: vi.fn(), listen: vi.fn(), stopListening: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));

let progress: typeof import("../../src/progress");
let send: (done: number, total: number) => void; // progress event from rust
let finish: (value: unknown) => void;
let fail: (error: unknown) => void;

beforeEach(async () => {
  vi.useFakeTimers();
  stopListening.mockReset();
  invoke.mockReset().mockImplementation(() => new Promise((resolve, reject) => {
    finish = resolve;
    fail = reject;
  }));
  listen.mockReset().mockImplementation(async (_: string, callback: (e: unknown) => void) => {
    send = (done, total) => callback({ payload: { done, total } });
    return stopListening;
  });
  progress = await import("../../src/progress");
  progress.initProgress();
});

describe("isCancelled", () => {
  it("only matches the error of a cancelled run", () => {
    expect(progress.isCancelled("Cancelled")).toBe(true);
    for (const other of ["cancelled", "", null, undefined, new Error("Cancelled")]) {
      expect(progress.isCancelled(other)).toBe(false);
    }
  });
});

describe("the pop-up", () => {
  it("opens, runs the command and blocks the page", async () => {
    void progress.runWithProgress("My run", "paths", "my_command", { a: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect($("#run-modal").hidden).toBe(false);
    expect(text("#run-modal-title")).toBe("My run");
    expect(text("#run-modal-pct")).toBe("0%");
    expect($(".shell").inert).toBe(true);
    expect(invoke).toHaveBeenCalledWith("my_command", { a: 1 });
  });

  it("closes and returns the result", async () => {
    const started = vi.spyOn(globalThis, "setInterval");
    const stopped = vi.spyOn(globalThis, "clearInterval");
    const run = progress.runWithProgress("My run", "paths", "my_command", {});
    await vi.advanceTimersByTimeAsync(0);
    finish("result");
    await expect(run).resolves.toBe("result");
    expect($("#run-modal").hidden).toBe(true);
    expect($(".shell").inert).toBe(false);
    expect(stopListening).toHaveBeenCalledOnce();
    expect(stopped).toHaveBeenCalledWith(started.mock.results[0].value);
  });

  it("closes and passes the error on", async () => {
    const run = progress.runWithProgress("My run", "paths", "my_command", {});
    const checked = expect(run).rejects.toBe("boom");
    await vi.advanceTimersByTimeAsync(0);
    fail("boom");
    await checked;
    expect($("#run-modal").hidden).toBe(true);
    expect(stopListening).toHaveBeenCalledOnce();
  });

  it("starts clean the second time", async () => {
    const first = progress.runWithProgress("One", "paths", "x", {});
    await vi.advanceTimersByTimeAsync(0);
    send(10, 10);
    finish(null);
    await first;

    void progress.runWithProgress("Two", "paths", "x", {});
    await vi.advanceTimersByTimeAsync(0);
    expect(text("#run-modal-pct")).toBe("0%");
    expect(text("#run-progress-text")).toBe("Starting workers…");
    expect($<HTMLButtonElement>("#run-cancel").disabled).toBe(false);
  });
});

describe("progress", () => {
  beforeEach(async () => {
    void progress.runWithProgress("My run", "paths", "my_command", {});
    await vi.advanceTimersByTimeAsync(0);
  });

  it("shows the share, rounded down", () => {
    send(1999, 2000);
    expect(text("#run-modal-pct")).toBe("99%"); // not 100 yet
    expect($("#run-progress").getAttribute("aria-valuenow")).toBe("99");
    expect(text("#run-progress-text")).toBe(`${(1999).toLocaleString()} of ${(2000).toLocaleString()} paths`);
  });

  it("can't be cancelled once everything is done", () => {
    send(5, 5);
    expect(text("#run-modal-pct")).toBe("100%");
    expect(text("#run-progress-text")).toBe("All 5 paths done. Collecting results…");
    expect($<HTMLButtonElement>("#run-cancel").disabled).toBe(true);
  });

  it("handles a total of 0", () => {
    send(0, 0);
    expect(text("#run-modal-pct")).toBe("0%");
    expect($<HTMLButtonElement>("#run-cancel").disabled).toBe(false);
  });

  it("cancels once", () => {
    const cancel = $<HTMLButtonElement>("#run-cancel");
    cancel.click();
    cancel.click(); // disabled now
    expect(invoke.mock.calls.filter(([command]) => command === "cancel_run")).toHaveLength(1);
    expect(cancel.textContent).toBe("Cancelling…");
  });
});

describe("time left", () => {
  beforeEach(async () => {
    void progress.runWithProgress("My run", "paths", "my_command", {});
    await vi.advanceTimersByTimeAsync(0);
  });

  // progress from 0 to done after some seconds
  async function after(seconds: number, done: number, total: number) {
    send(0, total);
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    send(done, total);
  }

  it("is empty before the first update", () => {
    expect(text("#run-time-left")).toBe("");
  });

  it("waits a second before the first guess", async () => {
    await after(0.5, 10, 100);
    expect(text("#run-time-left")).toBe("Estimating time left…");
  });

  it("keeps guessing while nothing moves", async () => {
    await after(5, 0, 100);
    expect(text("#run-time-left")).toBe("Estimating time left…");
  });

  it.each([
    [10, 10, 55, "45 s"],
    [10, 10, 140, "2 min 10 s"],
    [10, 10, 3910, "1 h 5 min"],
    [10, 1000, 1001, "1 s"], // never 0
    [10, 10, 70, "1 min 0 s"],
  ])("after %d s with %d of %d done is %s", async (seconds, done, total, expected) => {
    await after(seconds, done, total);
    expect(text("#run-time-left")).toBe(`About ${expected} left`);
  });

  it("counts the waiting time between updates", async () => {
    await after(10, 10, 20);
    expect(text("#run-time-left")).toBe("About 10 s left");
    await vi.advanceTimersByTimeAsync(10_000); // stuck, so it's slower now
    expect(text("#run-time-left")).toBe("About 20 s left");
  });

  it("is empty when done", async () => {
    await after(10, 20, 20);
    expect(text("#run-time-left")).toBe("");
  });
});
