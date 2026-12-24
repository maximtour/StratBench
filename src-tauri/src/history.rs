// runs the strategy on the real history and on shuffled copies of it
use rand::seq::SliceRandom;
use std::collections::HashMap;
use tauri::{AppHandle, State};

use crate::io::{app_data_dir, load_msgpack, save_sims};
use crate::models::{
    AppData, HistoryRun, PathStats, RunResults, Series, SimBar, SimSeries, Strategy,
};
use crate::processes::reset_cancel;
use crate::simulation::{
    ohlcv_path, progress_reporter, run_simulations, strategy_with_params, summarise_run,
    value_path,
};

const TIE: f64 = 1e-9; // float errors count as a tie

// every ticker exactly as imported
fn real_history(series: &HashMap<String, Series>) -> HashMap<String, SimSeries> {
    let mut path = HashMap::with_capacity(series.len());

    // for every ticker
    for (ticker, s) in series {
        let real = match s {
            Series::Ohlc(bars) => SimSeries::Ohlc(
                bars.iter()
                    .map(|b| SimBar {
                        open: b.open,
                        high: b.high,
                        low: b.low,
                        close: b.close,
                        volume: b.volume,
                    })
                    .collect(),
            ),
            Series::Value(points) => SimSeries::Value(points.iter().map(|p| p.value).collect()),
        };
        path.insert(ticker.clone(), real);
    }

    path
}

// same bars in a random order, all tickers share it
fn shuffled_history(series: &HashMap<String, Series>, rows: usize) -> HashMap<String, SimSeries> {
    // use every day once
    let mut days: Vec<usize> = (1..rows).collect();
    days.shuffle(&mut rand::rng());

    let mut path = HashMap::with_capacity(series.len());

    // start at the first real bar
    for (ticker, s) in series {
        let shuffled = match s {
            Series::Ohlc(bars) => SimSeries::Ohlc(ohlcv_path(bars, 0, &days)),
            Series::Value(points) => SimSeries::Value(value_path(points, 0, &days)),
        };
        path.insert(ticker.clone(), shuffled);
    }

    path
}

// how many shuffles did at least as well, and the p-value
fn luck_test(real: &PathStats, shuffled: &[PathStats]) -> (usize, f64) {
    let as_good = shuffled
        .iter()
        .filter(|s| s.total_return >= real.total_return - TIE)
        .count();

    // the real one counts too, so it's never 0
    (as_good, (as_good + 1) as f64 / (shuffled.len() + 1) as f64)
}

// run the real history and every shuffle
fn test_history(
    series: &HashMap<String, Series>,
    strategy: &Strategy,
    shuffles: usize,
    on_progress: &mut dyn FnMut(usize, usize),
) -> Result<HistoryRun, String> {
    let rows = series.values().map(Series::len).min().unwrap_or(0);

    // the real one goes first
    let mut paths = vec![real_history(series)];
    for _ in 0..shuffles {
        paths.push(shuffled_history(series, rows));
    }

    // save them for the workers
    std::fs::create_dir_all(app_data_dir()).map_err(|e| e.to_string())?;
    let file = app_data_dir().join("history.msgpack");
    save_sims(&file, &paths)?;

    // run them
    let processes = std::thread::available_parallelism().map_or(1, |n| n.get());
    let finished = run_simulations(&file, strategy, processes, on_progress);
    let _ = std::fs::remove_file(&file); // fine if it fails
    let run_dir = finished?;

    // sum them up
    let results: RunResults = load_msgpack(&run_dir.join("results.msgpack"))?;
    Ok(summarise_history(results, &paths, run_dir.display().to_string()))
}

// split the real run from the shuffles
fn summarise_history(
    mut results: RunResults,
    paths: &[HashMap<String, SimSeries>], // real one first
    run_dir: String,
) -> HistoryRun {
    let mut real = results.clone();
    real.sims.truncate(1);
    results.sims.remove(0);

    let (real, _) = summarise_run(real, &paths[..1], run_dir.clone());
    let (shuffled, _) = summarise_run(results, &paths[1..], run_dir);
    let (as_good, p_value) = luck_test(&real.stats[0], &shuffled.stats);

    HistoryRun { real, shuffled, as_good, p_value }
}

// called by the backtest tab
#[tauri::command]
pub async fn run_history(
    app: AppHandle,
    params: toml::Table,
    shuffles: usize,
    state: State<'_, AppData>,
) -> Result<HistoryRun, String> {
    reset_cancel();

    // copy what we need from the state
    let strategy = strategy_with_params(&state, &params)?;
    let series = state.series.lock().unwrap().clone();

    // we need at least 2 rows
    if series.values().map(Series::len).min().unwrap_or(0) < 2 {
        return Err("Import CSVs with at least 2 rows first".to_string());
    }
    if shuffles == 0 {
        return Err("Shuffles must be 1 or more".to_string());
    }

    // use another thread so the ui doesn't freeze
    tauri::async_runtime::spawn_blocking(move || {
        test_history(&series, &strategy, shuffles, &mut progress_reporter(app))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "tests/history.rs"]
mod tests;
