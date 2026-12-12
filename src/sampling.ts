// sampling dropdown, used for every ticker

// same as models.rs
type Kind = "RandomHistoric" | "PolitisWhite";

// same as models.rs
export type Sampling = { kind: Kind } & Record<string, string | number>;

// one setting of a technique, key matches models.rs
type Setting = {
  key: string;
  label: string;
  help: string;
  min: number;
  max: number;
  start: number;
  atMost?: string;  // can't go above this setting
  atLeast?: string; // can't go below this setting
};

// add new techniques here
type Technique = { label: string; about: string; use: string; settings: Setting[] };
const TECHNIQUES: Record<Kind, Technique> = {
  RandomHistoric: {
    label: "Random Historic",
    about: "Builds each path from real bars picked at random, one at a time or in windows of consecutive bars.",
    use: "Single bars are a good baseline: they remove any link between one bar and the next. Windows keep short patterns intact.",
    settings: [
      {
        key: "window_percent", label: "Window chance (%)", min: 0, max: 100, start: 0,
        help: "How often a pick takes a whole window instead of a single bar. 0 is always single bars, 100 is always windows",
      },
      {
        key: "window_min", label: "Min window size (bars)", min: 1, max: 1_000_000, start: 20, atMost: "window_max",
        help: "The fewest consecutive bars a window can have. Each window gets a random size from min to max",
      },
      {
        key: "window_max", label: "Max window size (bars)", min: 1, max: 1_000_000, start: 20, atLeast: "window_min",
        help: "The most consecutive bars a window can have. Same as the min = every window has that size",
      },
    ],
  },
  PolitisWhite: {
    label: "Polis-White",
    about: "Builds each path from runs of consecutive bars, and works out the best average run length from your data (Politis & White, 2004).",
    use: "Use it when one bar affects the next, like momentum or daily cycles, and you don't want to guess a window size.",
    settings: [],
  },
};

const DEFAULT_KIND: Kind = "PolitisWhite"; // same default as models.rs

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(id)!;

let kind: Kind = DEFAULT_KIND;
let open = false; // settings folded out
const values: Record<string, number> = {}; // value of every setting

// ---------- tooltip ----------

// explain the chosen technique
function showTip(select: HTMLSelectElement) {
  const technique = TECHNIQUES[select.value as Kind];
  const title = document.createElement("div");
  title.className = "res-tip-title";
  title.textContent = technique.label;
  const about = document.createElement("p");
  about.textContent = technique.about;
  const use = document.createElement("p");
  use.textContent = technique.use;

  const tip = $("#sampling-tip");
  tip.replaceChildren(title, about, use);
  tip.hidden = false;

  // keep it inside the window
  const box = select.getBoundingClientRect();
  tip.style.left = `${box.right + 40}px`;
  tip.style.top = `${Math.max(8, Math.min(box.top, window.innerHeight - tip.offsetHeight - 8))}px`;
}

function hideTip() {
  $("#sampling-tip").hidden = true;
}

// ---------- settings ----------

// change another setting and its field
function setValue(key: string, value: number) {
  values[key] = value;
  $<HTMLInputElement>(`#sampling-${key}`).value = String(value);
}

function settingField(setting: Setting): HTMLLabelElement {
  const field = document.createElement("label");
  field.className = "field";
  field.title = setting.help;

  const name = document.createElement("span");
  name.className = "field-label";
  name.textContent = setting.label;

  const input = document.createElement("input");
  input.id = `sampling-${setting.key}`;
  input.className = "input";
  input.type = "number";
  input.min = String(setting.min);
  input.max = String(setting.max);
  input.step = "1";
  input.value = String(values[setting.key]);

  // clamp while typing, show it when done
  input.addEventListener("input", () => {
    if (input.value === "") return;
    const value = Math.round(Number(input.value));
    values[setting.key] = Math.min(setting.max, Math.max(setting.min, value));
  });
  input.addEventListener("change", () => {
    const value = values[setting.key];
    input.value = String(value);

    // move the other one along if they cross
    if (setting.atMost && value > values[setting.atMost]) setValue(setting.atMost, value);
    if (setting.atLeast && value < values[setting.atLeast]) setValue(setting.atLeast, value);
  });

  field.append(name, input);
  return field;
}

// show the settings of the chosen technique
function refresh() {
  const list = TECHNIQUES[kind].settings;
  const cog = $("#sampling-cog");
  const settings = $("#sampling-settings");

  settings.replaceChildren(...list.map(settingField));
  cog.hidden = list.length === 0;
  settings.hidden = list.length === 0 || !open;
  cog.setAttribute("aria-expanded", String(open));
}

// ---------- public api ----------

export function initSampling() {
  const select = $<HTMLSelectElement>("#sampling-select");

  // list the techniques and their starting values
  for (const [k, technique] of Object.entries(TECHNIQUES)) {
    select.add(new Option(technique.label, k));
    for (const s of technique.settings) values[s.key] = s.start;
  }
  select.value = kind;

  select.addEventListener("mouseenter", () => showTip(select));
  select.addEventListener("focus", () => showTip(select));
  select.addEventListener("mouseleave", hideTip);
  select.addEventListener("blur", hideTip);

  select.addEventListener("change", () => {
    kind = select.value as Kind;
    refresh();
    showTip(select);
  });
  $("#sampling-cog").addEventListener("click", () => {
    open = !open;
    refresh();
  });

  refresh();
}

// chosen technique + its settings
export function getSampling(): Sampling {
  const sampling: Sampling = { kind };
  for (const s of TECHNIQUES[kind].settings) sampling[s.key] = values[s.key];

  return sampling;
}
