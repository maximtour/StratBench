// helpers shared by the tests
import { vi } from "vitest";
import type { ParamKind, StrategyInfo } from "../../src/strategy";

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(id)!;
export const text = (id: string) => $(id).textContent;
export const texts = (selector: string) =>
  [...document.querySelectorAll(selector)].map((el) => el.textContent);

// type into a box or pick an option
export function enter(target: string | HTMLElement, value: string, event = "input") {
  const input = (typeof target === "string" ? $(target) : target) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event(event, { bubbles: true }));
}

export function press(target: EventTarget, key: string, extra: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra });
  target.dispatchEvent(event);
  return event;
}

// let every waiting promise finish
export const settle = () => new Promise((done) => setTimeout(done, 0));

// strategy with some params
export function strategyInfo(params: [string, ParamKind, unknown][] = []): StrategyInfo {
  return {
    manifest: {
      name: "Test",
      description: "About it",
      version: "1.2.0",
      author: "me",
      data: { tickers: ["AAA", "BBB"], timeframe: "1h", max_lookback: 1500 },
      capital: { starting_capital: 100000, currency: "USD" },
    },
    params: params.map(([name, kind, value]) => ({ name, kind, value })),
  };
}

// give a chart a size, jsdom has no layout
export function setSize(target: string | HTMLElement, width: number, height: number) {
  const el = typeof target === "string" ? $(target) : target;
  Object.defineProperty(el, "clientWidth", { value: width, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: height, configurable: true });
}

// canvas that only remembers what was drawn
export function fakeCanvas() {
  const ctx = {
    setTransform: vi.fn(), clearRect: vi.fn(), fillText: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn(),
    save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), closePath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
    moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fill: vi.fn(), arc: vi.fn(), setLineDash: vi.fn(),
    measureText: () => ({ width: 10 }),
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
  return ctx;
}
