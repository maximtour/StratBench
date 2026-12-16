// drag handles that resize panels, sizes are kept between runs

type Splitter = {
  handle: HTMLElement;
  target: HTMLElement;   // gets the size
  prop: string;          // css variable or "width"
  axis: "x" | "y";
  sign: 1 | -1;          // -1 when dragging left or up makes it bigger
  min: number;
  max: () => number;
};

const storeKey = "stratbench.sizes";

function loadSizes(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(storeKey) ?? "{}");
  } catch {
    return {};
  }
}

function saveSize(id: string, px: number | null) {
  const sizes = loadSizes();
  if (px === null) delete sizes[id];
  else sizes[id] = Math.round(px);
  localStorage.setItem(storeKey, JSON.stringify(sizes));
}

function applySize(s: Splitter, px: number | null) {
  s.target.style.setProperty(s.prop, px === null ? "" : `${px}px`);
}

function currentSize(s: Splitter): number {
  const box = s.handle.parentElement!.getBoundingClientRect();
  return s.axis === "x" ? box.width : box.height;
}

function clamp(s: Splitter, px: number) {
  return Math.min(Math.max(px, s.min), Math.max(s.min, s.max()));
}

// drag, arrow keys, double-click to reset
function wire(id: string, s: Splitter) {
  const saved = loadSizes()[id];
  if (saved !== undefined) applySize(s, clamp(s, saved));

  s.handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = s.axis === "x" ? e.clientX : e.clientY;
    const size = currentSize(s);
    s.handle.setPointerCapture(e.pointerId);
    document.body.classList.add(s.axis === "x" ? "resizing-x" : "resizing-y");

    const move = (m: PointerEvent) => {
      const delta = (s.axis === "x" ? m.clientX : m.clientY) - start;
      applySize(s, clamp(s, size + s.sign * delta));
    };
    const up = () => {
      s.handle.removeEventListener("pointermove", move);
      s.handle.removeEventListener("pointerup", up);
      s.handle.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing-x", "resizing-y");
      saveSize(id, currentSize(s));
    };
    s.handle.addEventListener("pointermove", move);
    s.handle.addEventListener("pointerup", up);
    s.handle.addEventListener("pointercancel", up);
  });

  s.handle.addEventListener("keydown", (e) => {
    const keys = s.axis === "x" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
    const dir = e.key === keys[0] ? -1 : e.key === keys[1] ? 1 : 0;
    if (dir === 0) return;
    e.preventDefault();
    const px = clamp(s, currentSize(s) + s.sign * dir * 16);
    applySize(s, px);
    saveSize(id, px);
  });

  s.handle.addEventListener("dblclick", () => {
    applySize(s, null);
    saveSize(id, null);
  });
}

// every element with data-split="id" becomes a handle
export function initResize() {
  const shell = document.querySelector<HTMLElement>(".shell")!;
  const vw = () => window.innerWidth;
  const vh = () => window.innerHeight;
  const paneMax = (handle: HTMLElement) => () => handle.parentElement!.parentElement!.clientWidth - 280;

  const specs: Record<string, Omit<Splitter, "handle" | "target"> & { target?: HTMLElement }> = {
    left:    { prop: "--left-w",    axis: "x", sign: 1,  min: 180, max: () => vw() * 0.4, target: shell },
    right:   { prop: "--right-w",   axis: "x", sign: -1, min: 220, max: () => vw() * 0.45, target: shell },
    console: { prop: "--console-h", axis: "y", sign: -1, min: 70,  max: () => vh() * 0.6, target: shell },
  };

  for (const handle of document.querySelectorAll<HTMLElement>("[data-split]")) {
    const id = handle.dataset.split!;
    const spec = specs[id] ?? { prop: "width", axis: "x", sign: -1, min: 200, max: paneMax(handle) };
    wire(id, { ...spec, handle, target: spec.target ?? handle.parentElement! } as Splitter);
  }
}
