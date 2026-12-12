// pop-up while the engine runs
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// speed is measured over this window
const SPEED_WINDOW = 15_000;
const MIN_SAMPLES = 10;
const FIRST_ESTIMATE = 1_000; // too jumpy before this many ms

type Sample = { time: number; done: number };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(id)!;

let samples: Sample[] = [];
let total = 0;

// same error as processes.rs
export const isCancelled = (err: unknown) => err === "Cancelled";

// ---------- time left ----------

// 45 -> "45 s", 130 -> "2 min 10 s", 3900 -> "1 h 5 min"
function formatTime(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;

  const minutes = Math.round(s / 60);
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function addSample(done: number) {
  const now = performance.now();
  samples.push({ time: now, done });
  while (samples.length > MIN_SAMPLES && now - samples[0].time > SPEED_WINDOW) samples.shift();
}

// work left / current speed
function showTimeLeft() {
  const label = $("#run-time-left");
  if (samples.length === 0) {
    label.textContent = "";
    return;
  }

  const first = samples[0];
  const last = samples[samples.length - 1];
  const left = total - last.done;
  if (left <= 0) {
    label.textContent = "";
    return;
  }

  const elapsed = performance.now() - first.time;
  const moved = last.done - first.done;
  label.textContent = moved <= 0 || elapsed < FIRST_ESTIMATE
    ? "Estimating time left…"
    : `About ${formatTime((left * elapsed) / moved / 1000)} left`;
}

// ---------- pop-up ----------

// show how many are done
function setProgress(done: number, newTotal: number, unit: string) {
  total = newTotal;
  addSample(done);

  const share = total > 0 ? done / total : 0;
  const percent = Math.floor(share * 100);
  const finished = total > 0 && done >= total;
  $("#run-progress-fill").style.width = `${share * 100}%`;
  $("#run-progress").setAttribute("aria-valuenow", String(percent));
  $("#run-modal-pct").textContent = `${percent}%`;
  $("#run-progress-text").textContent = finished
    ? `All ${total.toLocaleString()} ${unit} done. Collecting results…`
    : `${done.toLocaleString()} of ${total.toLocaleString()} ${unit}`;

  // nothing left to cancel
  if (finished) $<HTMLButtonElement>("#run-cancel").disabled = true;
  showTimeLeft();
}

function openPopup(title: string) {
  samples = [];
  total = 0;
  $("#run-modal-title").textContent = title;
  $("#run-progress-fill").style.width = "0";
  $("#run-modal-pct").textContent = "0%";
  $("#run-progress-text").textContent = "Starting workers…";
  $("#run-time-left").textContent = "";

  const cancel = $<HTMLButtonElement>("#run-cancel");
  cancel.disabled = false;
  cancel.textContent = "Cancel";
  $("#run-modal").hidden = false;

  // keep the focus inside the pop-up, not on cancel
  $(".shell").inert = true;
  $("#run-dialog").focus();
}

function closePopup() {
  $("#run-modal").hidden = true;
  $(".shell").inert = false;
  $("#view-tabs .active").focus();
}

// ---------- public api ----------

// run a rust command with the pop-up
export async function runWithProgress<T>(
  title: string,
  unit: string,
  command: string,
  args: object,
): Promise<T> {
  openPopup(title);
  const stopListening = await listen<{ done: number; total: number }>("run-progress", (e) =>
    setProgress(e.payload.done, e.payload.total, unit),
  );
  // update the time between progress events
  const timer = setInterval(showTimeLeft, 1000);

  try {
    return await invoke<T>(command, { ...args });
  } finally {
    clearInterval(timer);
    stopListening();
    closePopup();
  }
}

export function initProgress() {
  const cancel = $<HTMLButtonElement>("#run-cancel");
  cancel.addEventListener("click", () => {
    cancel.disabled = true;
    cancel.textContent = "Cancelling…";
    invoke("cancel_run"); // the run returns the cancelled error
  });
}
