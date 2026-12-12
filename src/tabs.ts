// marks tabs and buttons as chosen

// one tab, only the chosen one is in the tab order
export function selectTab(tab: HTMLElement, chosen: boolean) {
  tab.classList.toggle("active", chosen);
  tab.setAttribute("aria-selected", String(chosen));
  tab.tabIndex = chosen ? 0 : -1;
}

// one button of a toggle
export function pressButton(button: HTMLElement, chosen: boolean) {
  button.classList.toggle("active", chosen);
  button.setAttribute("aria-pressed", String(chosen));
}

// arrow keys move between the tabs
export function addArrowKeys(tablist: HTMLElement) {
  tablist.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;

    const tabs = [...tablist.querySelectorAll<HTMLElement>("[role=tab]")];
    const current = tabs.indexOf(document.activeElement as HTMLElement);
    const next = tabs[(current + step + tabs.length) % tabs.length];
    next.focus();
    next.click();
  });
}
