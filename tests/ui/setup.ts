// runs before every test, fresh page and fresh modules
import { afterEach, beforeEach, vi } from "vitest";
import page from "../../index.html?raw";

// jsdom can't do these
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", FakeResizeObserver);
Element.prototype.scrollIntoView = () => {};
Element.prototype.setPointerCapture = () => {};

// remember the window listeners so tests don't leak into each other
const addListener = window.addEventListener.bind(window);
let listeners: [string, EventListenerOrEventListenerObject][] = [];
window.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
  listeners.push([type, listener]);
  addListener(type, listener, options as AddEventListenerOptions);
};

beforeEach(() => {
  vi.resetModules();
  document.body.innerHTML = new DOMParser().parseFromString(page, "text/html").body.innerHTML;
});

afterEach(() => {
  for (const [type, listener] of listeners) window.removeEventListener(type, listener);
  listeners = [];
  vi.useRealTimers();
});
