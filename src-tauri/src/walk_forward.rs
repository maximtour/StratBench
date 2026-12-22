// fits the params on one window, tests them on the next, then slides forward
use std::collections::HashMap;
use std::ops::Range;
use std::path::Path;
use tauri::{AppHandle, State};

use crate::gradient::run_gradient_search;
use crate::io::create_run_dir;
use crate::models::{AppData, SearchRun, SearchSettings, Series, StrategyParameters};
use crate::optimisation::run_search;
use crate::processes::{delete_if_cancelled, reset_cancel};
use crate::sampling::check_sampling;
use crate::simulation::{progress_reporter, strategy_with_params};

// rows to fit and test on, same as optimisation.ts
fn split_windows(rows: usize, window_percent: f64) -> Vec<(Range<usize>, Range<usize>)> {
    // calculate the number of bars will go in a window
    let size = (rows as f64 * window_percent / 100.0 + 1e-9).floor() as usize;

    // calculate the number of windows
    let count = (rows / size - 1).max(1);

    // init the window array
    let mut windows = Vec::with_capacity(count);

    // for every window
    for i in 0..count {
        // mark out where the test window begins
        let test_start = (i + 1) * size;

        // the last test gets the leftover rows
        let test_end = if i == count - 1 {
            rows
        } else {
            test_start + size
        };

        // the tain range
        let a = i * size..test_start;

        // the test range
        let b = test_start..test_end;

        windows.push((a, b));
    }

    windows
}

// cut every ticker to the same rows
fn slice_series(series: &HashMap<String, Series>, rows: &Range<usize>) -> HashMap<String, Series> {
    series
        .iter()
        .map(|(ticker, s)| (ticker.clone(), s.slice(rows.clone())))
        .collect()
}

// first and last time of some rows
fn times(series: &HashMap<String, Series>) -> Vec<Option<&str>> {
    let Some(s) = series.values().next() else {
        return Vec::new();
    };
    vec![s.time(0), s.time(s.len() - 1)]
}

// fit and test every window, returns one result per window
fn walk_forward(
    run_dir: &Path,                   // has the strategy files
    params: &toml::Table,             // params we don't search
    series: &HashMap<String, Series>, // imported data
    param_list: &StrategyParameters,  // params we search
    settings: &SearchSettings,
    on_progress: &mut dyn FnMut(usize, usize),
) -> Result<serde_json::Value, String> {
    // grab our rows
    let rows = series.values().map(Series::len).min().unwrap_or(0);

    // aquire the windows
    let windows = split_windows(rows, settings.window_percent);

    // an empty strategy
    let nothing = StrategyParameters {
        params: toml::Table::new(),
    };

    // init the results array
    let mut results = Vec::with_capacity(windows.len());

    // for every window
    for (i, (fit_rows, test_rows)) in windows.iter().enumerate() {
        // fill the train and test series based on the ranges calculated for the window
        let fit_series = slice_series(series, fit_rows);
        let test_series = slice_series(series, test_rows);

        // progress of all windows, each one is a fit and a test
        let mut fit_total = 0;

        let mut report = |done, total| {
            fit_total = total;
            let work = total + settings.sim_count;
            on_progress(i * work + done, windows.len() * work);
        };

        // find the best params on the training window
        let fit = match &settings.gradient {
            Some(gradient) => run_gradient_search(
                run_dir,
                params,
                &fit_series,
                param_list,
                settings,
                gradient,
                &mut report,
            )?,
            None => run_search(
                run_dir,
                params,
                &fit_series,
                param_list,
                settings,
                &mut report,
            )?,
        };

        // run them on the next window (which is the test series)
        let mut report = |done, total| {
            let work = fit_total + total;
            on_progress(i * work + fit_total + done, windows.len() * work);
        };
        let test = run_search(
            run_dir,
            &fit.best,
            &test_series,
            &nothing,
            settings,
            &mut report,
        )?;

        // result time
        results.push(serde_json::json!({
            "fit": times(&fit_series),
            "test": times(&test_series),
            "best": fit.best,
            "fit_result": fit.result,
            "test_result": test.result,
            "search": fit.search,
        }));
    }

    Ok(serde_json::Value::Array(results))
}

// called by the optimisation tab
#[tauri::command]
pub async fn run_optimisation(
    app: AppHandle,
    params: toml::Table,        // params we don't search
    ranges: StrategyParameters, // params we search
    settings: SearchSettings,
    state: State<'_, AppData>,
) -> Result<SearchRun, String> {
    reset_cancel();
    check_sampling(&settings.sampling)?;

    // copy what we need from the state
    let strategy = strategy_with_params(&state, &params)?;
    let series = state.series.lock().unwrap().clone();

    // use another thread so the ui doesn't freeze
    tauri::async_runtime::spawn_blocking(move || {
        // create the run folder
        let run_dir = create_run_dir()?;

        // save the strategy
        std::fs::write(run_dir.join("strategy.py"), &strategy.code).map_err(|e| e.to_string())?;

        // save the manifest
        let manifest = toml::to_string(&strategy.manifest).map_err(|e| e.to_string())?;
        std::fs::write(run_dir.join("manifest.toml"), manifest).map_err(|e| e.to_string())?;

        let result = walk_forward(
            &run_dir,
            &strategy.manifest.params,
            &series,
            &ranges,
            &settings,
            &mut progress_reporter(app),
        );
        let windows = delete_if_cancelled(&run_dir, result)?;

        // save the results
        std::fs::write(run_dir.join("search.json"), windows.to_string())
            .map_err(|e| e.to_string())?;

        Ok(SearchRun {
            windows,
            run_dir: run_dir.display().to_string(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "tests/walk_forward.rs"]
mod tests;
