import { beforeEach, describe, expect, it, vi } from "vitest";
import { addArrowKeys, pressButton, selectTab } from "../../src/tabs";
import { press } from "./helpers";

describe("selectTab", () => {
  it("marks a tab and puts it in the tab order", () => {
    const tab = document.createElement("button");
    selectTab(tab, true);
    expect(tab.classList.contains("active")).toBe(true);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.tabIndex).toBe(0);
  });

  it("takes it all back", () => {
    const tab = document.createElement("button");
    selectTab(tab, true);
    selectTab(tab, false);
    expect(tab.classList.contains("active")).toBe(false);
    expect(tab.getAttribute("aria-selected")).toBe("false");
    expect(tab.tabIndex).toBe(-1);
  });
});

describe("pressButton", () => {
  it("marks a button as pressed and back", () => {
    const button = document.createElement("button");
    pressButton(button, true);
    expect(button.className).toBe("active");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    pressButton(button, false);
    expect(button.className).toBe("");
    expect(button.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("addArrowKeys", () => {
  let list: HTMLElement;
  let tabs: HTMLElement[];
  beforeEach(() => {
    document.body.innerHTML =
      `<div><button role="tab">a</button><button>not a tab</button><button role="tab">b</button><button role="tab">c</button></div>`;
    list = document.querySelector("div")!;
    tabs = [...list.querySelectorAll<HTMLElement>("[role=tab]")];
    addArrowKeys(list);
  });

  it.each([
    ["ArrowRight", 0, 1],
    ["ArrowLeft", 1, 0],
    ["ArrowRight", 2, 0], // wraps
    ["ArrowLeft", 0, 2],
  ])("%s moves from tab %d to tab %d", (key, from, to) => {
    const clicked = vi.fn();
    tabs[to].addEventListener("click", clicked);
    tabs[from].focus();
    press(tabs[from], key);
    expect(document.activeElement).toBe(tabs[to]);
    expect(clicked).toHaveBeenCalledOnce();
  });

  it("ignores every other key", () => {
    tabs[0].focus();
    for (const key of ["ArrowDown", "Enter", "a"]) press(tabs[0], key);
    expect(document.activeElement).toBe(tabs[0]);
  });
});
