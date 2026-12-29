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

// how many bars of a date stay together
const GROUP: Setting = {
  key: "group_bars", label: "Number of consecutive bars", min: 1, max: 1_000_000, start: 2,
  help: "Splits every date into groups of this many bars, in time order. The last group of a date gets the rest. Each group is always sampled whole. Use the number of bars in a day to keep whole days",
};
const DATES_HELP = "Splits every date into groups of bars that are always sampled together, in time order";
const NO_DATES = "Needs a date in the time column, like 2024-01-31 or 1/31/2024";
const ONE_BAR = "Needs data with more than one bar per date";

const DEFAULT_KIND: Kind = "PolitisWhite"; // same default as models.rs

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(id)!;

let kind: Kind = DEFAULT_KIND;
let open = false; // settings folded out
let together = false; // keep same dates together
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
  name.textContent = together ? setting.label.replace("(bars)", "(groups)") : setting.label;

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
    if (value > setting.max) input.value = String(setting.max); // drop to the max right away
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

  // windows count groups when dates stay together
  const group = $("#sampling-group");
  group.replaceChildren(settingField(GROUP));
  group.hidden = !together;
  $<HTMLInputElement>("#sampling-dates").checked = together;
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
  values[GROUP.key] = GROUP.start;
  $("#sampling-dates-field").title = DATES_HELP;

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
  $<HTMLInputElement>("#sampling-dates").addEventListener("change", (e) => {
    together = (e.target as HTMLInputElement).checked;
    refresh();
  });

  refresh();
}

// most bars in one date, a date is the part before the T or space, same as sampling.rs
function mostBars(times: string[]): number {
  let most = 0;
  let count = 0;
  let last = "";
  for (const time of times) {
    const date = time.split(/[T ]/, 1)[0];
    count = date === last ? count + 1 : 1;
    last = date;
    most = Math.max(most, count);
  }
  return most;
}

// limit the group to the bars of a date, turn the toggle off if it can't do anything
export function setSamplingDates(times: string[]) {
  const hasDate = /^\d{1,4}([-/.])\d{1,2}\1\d{1,4}(?=[T ]|$)/.test(times[0] ?? "");
  const most = mostBars(times);
  const usable = hasDate && most > 1;

  $<HTMLInputElement>("#sampling-dates").disabled = !usable;
  $("#sampling-dates-field").title = usable ? DATES_HELP : hasDate ? ONE_BAR : NO_DATES;
  if (usable) {
    GROUP.max = most;
    GROUP.label = `Number of consecutive bars (max ${most.toLocaleString()})`;
    values[GROUP.key] = Math.min(values[GROUP.key], most);
  } else {
    together = false;
  }
  refresh();
}

// chosen technique + its settings
export function getSampling(): Sampling {
  const sampling: Sampling = { kind };
  for (const s of TECHNIQUES[kind].settings) sampling[s.key] = values[s.key];
  if (together) sampling[GROUP.key] = values[GROUP.key];

  return sampling;
}
