// shows the strategy and its params

// same as models.rs
export type Manifest = {
  name: string;
  description: string;
  version: string;
  author: string;
  data: { tickers: string[]; timeframe: string; max_lookback: number };
  capital: { starting_capital: number; currency: string };
};

export type ParamKind = "int" | "float" | "bool" | "string" | "other";

type ParamInfo = {
  name: string;
  kind: ParamKind;
  value: unknown;
};

export type StrategyInfo = {
  manifest: Manifest;
  params: ParamInfo[];
};

// how a param is set
export type ParamState = {
  name: string;
  kind: ParamKind;
  value: unknown;
};

let params: ParamState[] = [];
let onChange: () => void = () => {};

// error message, "" if it's fine
function valueError(p: ParamState): string {
  if (p.kind !== "int" && p.kind !== "float") return "";
  const v = p.value as number;
  if (!Number.isFinite(v)) return "Enter a number.";
  if (p.kind === "int" && !Number.isInteger(v)) return "Enter a whole number.";
  return "";
}

// ---------- public api ----------

// every param and its value
export const getParams = (): readonly ParamState[] => params;

// runs when a value changes
export function onParamsChange(callback: () => void) {
  onChange = callback;
}

// current values, null if any are invalid
export function getParamValues(): Record<string, unknown> | null {
  const values: Record<string, unknown> = {};

  for (const p of params) {
    if (valueError(p)) return null;
    if (p.kind !== "other") values[p.name] = p.value;
  }
  return values;
}

// set some params and light them up
export function setParamValues(values: Record<string, unknown>) {
  for (const p of params) {
    if (p.name in values) p.value = values[p.name];
  }
  renderParams();

  for (const row of document.querySelectorAll<HTMLElement>("#param-list .param-row")) {
    row.classList.toggle("applied", row.dataset.param! in values);
  }
  onChange();
}

export function renderStrategy(info: StrategyInfo) {
  const m = info.manifest;
  const $ = (id: string) => document.querySelector<HTMLElement>(id)!;

  $("#strat-name").textContent = m.name;
  $("#strat-meta").textContent = [m.version && `v${m.version}`, m.author && `by ${m.author}`]
    .filter(Boolean)
    .join(", ");
  $("#strat-desc").textContent = m.description;

  const tickers = $("#strat-tickers");
  tickers.replaceChildren(
    ...m.data.tickers.map((t) => {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = t;
      return chip;
    }),
  );

  $("#strat-timeframe").textContent = m.data.timeframe || "not set";
  $("#strat-lookback").textContent = `${m.data.max_lookback.toLocaleString()} bars`;
  $("#strat-capital").textContent =
    `${m.capital.starting_capital.toLocaleString()} ${m.capital.currency}`;

  params = info.params.map((p) => ({ ...p }));

  renderParams();
  onChange();
  $("#strat-view").hidden = false;
}

// ---------- rendering ----------

function renderParams() {
  const list = document.querySelector<HTMLDivElement>("#param-list")!;

  if (params.length === 0) {
    const empty = document.createElement("p");
    empty.className = "param-empty";
    empty.textContent = "This strategy has no parameters.";
    list.replaceChildren(empty);
  } else {
    list.replaceChildren(...params.map(renderRow));
  }
}

export const KIND_LABEL: Record<ParamKind, string> = {
  int: "integer",
  float: "decimal",
  bool: "true / false",
  string: "text",
  other: "fixed",
};

function renderRow(p: ParamState): HTMLElement {
  const row = document.createElement("div");
  row.className = "param-row";
  row.dataset.param = p.name;

  const top = document.createElement("div");
  top.className = "param-top";

  const name = document.createElement("span");
  name.className = "param-name";
  name.textContent = p.name;

  const kind = document.createElement("span");
  kind.className = "param-kind";
  kind.textContent = KIND_LABEL[p.kind];

  top.append(name, kind);
  row.append(top);

  // can't be edited, just show it
  if (p.kind === "other") {
    const fixed = document.createElement("p");
    fixed.className = "param-fixed";
    fixed.textContent = JSON.stringify(p.value);
    row.append(fixed);
    return row;
  }

  const inputs = document.createElement("div");
  inputs.className = "param-inputs";
  const error = document.createElement("p");
  error.className = "param-error";
  error.setAttribute("role", "alert");

  // check the row after every edit
  const refresh = () => {
    error.textContent = valueError(p);
    row.classList.toggle("invalid", error.textContent !== "");
    inputs.querySelector("input")?.setAttribute("aria-invalid", String(error.textContent !== ""));
    onChange();
  };

  if (p.kind === "bool") {
    const label = document.createElement("label");
    label.className = "param-check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = p.value === true;
    box.addEventListener("change", () => {
      p.value = box.checked;
      refresh();
    });
    label.append(box, "Enabled");
    inputs.append(label);
  } else if (p.kind === "string") {
    inputs.append(field("Value", "text", String(p.value), (v) => (p.value = v), refresh));
  } else {
    inputs.append(
      field("Value", "number", String(p.value), (v) => (p.value = Number(v)), refresh, p.kind),
    );
  }

  row.append(inputs, error);
  return row;
}

// input box with a label
function field(
  labelText: string,
  type: "text" | "number",
  value: string,
  set: (v: string) => void,
  after: () => void,
  kind?: ParamKind,
): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = "param-field";
  label.textContent = labelText;

  const input = document.createElement("input");
  input.className = "input";
  input.type = type;
  input.value = value;
  if (type === "number") input.step = kind === "int" ? "1" : "any";

  input.addEventListener("input", () => {
    // empty box = nan
    set(type === "number" && input.value.trim() === "" ? "NaN" : input.value);
    after();
  });

  label.append(input);
  return label;
}
