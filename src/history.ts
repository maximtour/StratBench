// backtest tab, the real result against shuffled data
import { annualise, scaleName } from "./scale";
import {
  analyse, drawDistribution, drawEquity, num, pct, quantile, renderTrades, signedPct, sortedNumbers, tile, watchSize,
  type StrategyRun,
} from "./results";

// same as models.rs
export type HistoryRun = {
  real: StrategyRun;     // one path, the imported data
  shuffled: StrategyRun; // same bars in random orders
  as_good: number;       // shuffles that did at least as well
  p_value: number;       // luck test
};

const UNLIKELY = 0.05; // usual cut-off

const el = (id: string) => document.querySelector<HTMLElement>(id)!;
const median = (values: number[]) => quantile(sortedNumbers(values), 0.5);

let current: HistoryRun | null = null;

function renderTiles({ real, shuffled, as_good, p_value }: HistoryRun) {
  const stats = real.stats[0];
  const typical = (values: number[], format: (x: number) => string) => `shuffled median: ${format(median(values))}`;
  const sharpe = (x: number) => num(annualise(x));

  // green if luck is unlikely
  const luck = tile("Luck test p-value", pct(p_value), `${as_good.toLocaleString()} of ${shuffled.paths.toLocaleString()} shuffles did as well or better`);
  luck.querySelector(".res-tile-value")!.classList.add(p_value <= UNLIKELY ? "up" : "down");

  el("#hist-tiles").replaceChildren(
    tile("Real return", signedPct(stats.total_return), typical(shuffled.stats.map((s) => s.total_return), signedPct)),
    tile("Max drawdown", pct(stats.max_drawdown), typical(shuffled.stats.map((s) => s.max_drawdown), pct)),
    tile(`Sharpe (${scaleName()})`, sharpe(stats.sharpe ?? NaN), typical(shuffled.stats.map((s) => s.sharpe ?? NaN), sharpe)),
    luck,
  );
}

// draw the charts at their current size
export function redrawHistory() {
  if (!current) return;
  const { real, shuffled } = current;
  // one path, so every band is its equity
  drawEquity(el("#hist-equity"), analyse(shuffled), shuffled.bands, real.bands[2]);
  drawDistribution(
    el("#hist-luck"), shuffled.stats.map((s) => s.total_return),
    (x) => signedPct(x, 0), (x) => signedPct(x), null, null, real.stats[0].total_return,
  );
}

// show a finished test, returns a summary
export function showHistory(run: HistoryRun): string {
  current = run;
  el("#history-empty").hidden = true;
  el("#history").hidden = false;

  el("#hist-equity-sub").textContent =
    `${run.real.steps.toLocaleString()} real bars. The bands are the middle 50% and 90% of ${run.shuffled.paths.toLocaleString()} shuffles`;
  el("#hist-luck-sub").textContent = "Returns on the same bars in a random order, which removes any pattern over time. "
    + (run.p_value <= UNLIKELY
      ? "Few shuffles did as well as the real order, so luck is an unlikely explanation."
      : "Enough shuffles did as well as the real order that this could be luck.");
  renderTiles(run);
  renderTrades(el("#hist-trades"), analyse(run.real));
  redrawHistory();

  return `return ${signedPct(run.real.stats[0].total_return)}, luck test p-value ${pct(run.p_value)}`;
}

// keep the charts sized
export const watchHistorySize = () => watchSize(["#hist-equity", "#hist-luck"], redrawHistory);
