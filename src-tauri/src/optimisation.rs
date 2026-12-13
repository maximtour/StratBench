// runs a strategy with every combination of its params
use pyo3::{
    exceptions::PyRuntimeError,
    prelude::*,
    types::{PyDict, PyModule},
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, State};

use crate::io::{create_run_dir, load_msgpack, save_msgpack};
use crate::models::{
    Account, AppData, Context, Manifest, PathResult, Sampling, SearchRun, Series, SimSeries,
    Strategy, StrategyParameters, VariantResult,
};
use crate::processes::{
    check_cancel, delete_if_cancelled, load_strategy_files, reset_cancel, start_workers,
    wait_for_workers,
};
use crate::sampling::check_sampling;
use crate::simulation::{
    execute, fill_orders, generate_n_sims, progress_reporter, strategy_with_params, value_account,
};

// run every variant over the same paths
// returns the run folder
pub fn run_search(
    strategy: &Strategy,
    series: &HashMap<String, Series>, // imported data
    param_list: &StrategyParameters,  // one setting per param
    sim_count: usize,
    horizon: usize, // steps per path
    sampling: &Sampling,
    processes: usize,
    on_progress: &mut dyn FnMut(usize, usize),
) -> Result<PathBuf, String> {
    // create the strategy variants
    let (variants, searched) = create_variants(&strategy.manifest.params, param_list);

    // create the run folder
    let run_dir = create_run_dir()?;

    // save the strategy
    std::fs::write(run_dir.join("strategy.py"), &strategy.code).map_err(|e| e.to_string())?;

    // save the manifest
    let manifest = toml::to_string(&strategy.manifest).map_err(|e| e.to_string())?;
    std::fs::write(run_dir.join("manifest.toml"), manifest).map_err(|e| e.to_string())?;

    // create the temp folder, deletes itself
    let temp = TempDir(run_dir.join("temp"));
    std::fs::create_dir(&temp.0).map_err(|e| e.to_string())?;

    // save the variants and paths
    save_variants(&temp.0, &variants)?;
    let saved = save_paths(&temp.0, series, sim_count, horizon, sampling);
    delete_if_cancelled(&run_dir, saved)?;

    // split the variants into chunks
    let process_count = save_chunks(&temp.0, variants.len(), sim_count, processes)?;

    // start the processes
    let children = start_workers(&temp.0, process_count, "--search-worker")?;

    // wait for them to finish
    let total = variants.len() * sim_count;
    let finished = wait_for_workers(&temp.0, children, total, on_progress);
    delete_if_cancelled(&run_dir, finished)?;

    // save the results
    save_search(&run_dir, &temp.0, process_count, &variants, &searched)?;

    Ok(run_dir)
}

// folder that deletes itself
pub(crate) struct TempDir(pub(crate) PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        // fine if it fails
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

// save every variant to its own file
fn save_variants(temp_dir: &Path, variants: &[toml::Table]) -> Result<(), String> {
    for (v, variant) in variants.iter().enumerate() {
        save_msgpack(&temp_dir.join(format!("variant_{v}.msgpack")), variant)?;
    }

    Ok(())
}

// save every path to its own file
pub(crate) fn save_paths(
    temp_dir: &Path,
    series: &HashMap<String, Series>,
    sim_count: usize,
    horizon: usize,
    sampling: &Sampling,
) -> Result<(), String> {
    // sort the tickers so runs are repeatable
    let mut tickers: Vec<String> = series.keys().cloned().collect();
    tickers.sort();
    save_msgpack(&temp_dir.join("tickers.msgpack"), &tickers)?;

    // one at a time to save memory
    for i in 0..sim_count {
        check_cancel()?;

        let simulation = generate_n_sims(series, 1, horizon, sampling)
            .pop()
            .ok_or("Import CSVs with at least 2 rows first")?;
        save_msgpack(&temp_dir.join(format!("path_{i}.msgpack")), &simulation)?;
    }

    Ok(())
}

// give each process a range of variants, returns the process count
fn save_chunks(
    temp_dir: &Path,
    variant_count: usize,
    sim_count: usize,
    processes: usize,
) -> Result<usize, String> {
    let chunk_size = variant_count.div_ceil(processes);
    let process_count = variant_count.div_ceil(chunk_size);

    // for each process
    for process in 0..process_count {
        // (inclusive, exclusive)
        let start = process * chunk_size;
        let end = (start + chunk_size).min(variant_count);

        save_msgpack(
            &temp_dir.join(format!("chunk_{process}.msgpack")),
            &(start, end, sim_count),
        )?;
    }

    Ok(process_count)
}

// make every combination of params
// also returns the params we search
fn create_variants(
    defaults: &toml::Table, // manifest params
    param_list: &StrategyParameters,
) -> (Vec<toml::Table>, Vec<String>) {
    // start with the manifest params
    let mut variants = vec![defaults.clone()];
    let mut searched = Vec::new();

    // for every param
    for (name, setting) in &param_list.params {
        let values = setting_values(setting, &defaults[name]);

        if values.len() > 1 {
            searched.push(name.clone());
        }

        // copy every variant once per value
        let mut expanded = Vec::with_capacity(variants.len() * values.len());
        for variant in &variants {
            for value in &values {
                let mut copy = variant.clone();
                copy.insert(name.clone(), value.clone());
                expanded.push(copy);
            }
        }
        variants = expanded;
    }

    (variants, searched)
}

// every value to test
pub(crate) fn setting_values(
    setting: &toml::Value,
    default: &toml::Value, // value from the manifest
) -> Vec<toml::Value> {
    let mut values = Vec::new();

    // use the type from the manifest
    for value in range_values(&setting["range"]) {
        values.push(match default {
            toml::Value::Integer(_) => toml::Value::Integer(value.round() as i64),
            toml::Value::Boolean(_) => toml::Value::Boolean(value != 0.0), // 0 = false, 1 = true
            _ => toml::Value::Float(value),
        });
    }

    values
}

// every value from min to max
fn range_values(range: &toml::Value) -> Vec<f64> {
    // whole number or decimal
    let number = |key: &str| match &range[key] {
        toml::Value::Float(f) => *f,
        toml::Value::Integer(i) => *i as f64,
        _ => unreachable!("the UI only sends numbers"),
    };
    let (min, max, step) = (number("min"), number("max"), number("step"));

    // same count as optimisation.ts
    let count = ((max - min) / step + 1e-9).floor() as usize + 1;

    let mut values = Vec::with_capacity(count);
    for i in 0..count {
        // round off float errors
        let value = min + i as f64 * step;
        values.push((value * 1e12).round() / 1e12);
    }

    values
}

// merge the results, one level per param
pub(crate) fn save_search(
    run_dir: &Path,  // run folder
    temp_dir: &Path, // temp folder
    process_count: usize,
    variants: &[toml::Table],
    searched: &[String], // params we searched
) -> Result<(), String> {
    // put the chunks back together
    let mut variant_results: Vec<VariantResult> = Vec::with_capacity(variants.len());
    for process in 0..process_count {
        let chunk: Vec<VariantResult> =
            load_msgpack(&temp_dir.join(format!("results_{process}.msgpack")))?;
        variant_results.extend(chunk);
    }

    let mut results = serde_json::Value::Null;

    // for every variant
    for (variant, result) in variants.iter().zip(&variant_results) {
        // find the spot of this variant
        let mut spot = &mut results;
        for name in searched {
            let key = match &variant[name] {
                toml::Value::String(s) => s.clone(), // no extra quotes
                other => other.to_string(),
            };
            spot = &mut spot[key];
        }
        *spot = serde_json::json!(result);
    }

    // save the results
    let output = serde_json::json!({ "params": searched, "results": results });
    std::fs::write(run_dir.join("search.json"), output.to_string()).map_err(|e| e.to_string())
}

// entry point of a search worker
// args: <temp_dir> <process>
pub fn search_worker_main(args: &[String]) -> Result<(), String> {
    let [temp_dir, process] = args else {
        return Err("usage: --search-worker <temp_dir> <process>".to_string());
    };
    let temp_dir = Path::new(temp_dir);

    // run folder is one level up
    let run_dir = temp_dir.parent().ok_or("temp folder has no parent")?;
    let (code, manifest) = load_strategy_files(run_dir)?;

    // start python
    Python::initialize();

    run_search_worker(
        temp_dir,
        &temp_dir.join(format!("chunk_{process}.msgpack")),
        &code,
        &manifest,
        &temp_dir.join(format!("results_{process}.msgpack")),
        &temp_dir.join(format!("progress_{process}")),
    )
}

// run every variant in the chunk over every path
fn run_search_worker(
    temp_dir: &Path,      // temp folder
    chunk_path: &Path,    // work file
    strategy: &str,       // strategy code
    manifest: &Manifest,  // capital and fill rules
    output_path: &Path,   // where the results go
    progress_path: &Path, // where the progress goes
) -> Result<(), String> {
    // variants to test and number of paths
    let (start, end, sim_count): (usize, usize, usize) = load_msgpack(chunk_path)?;
    let tickers: Vec<String> = load_msgpack(&temp_dir.join("tickers.msgpack"))?;

    let results = Python::attach(|py| -> PyResult<Vec<VariantResult>> {
        let source = std::ffi::CString::new(strategy)?;
        let mut results = Vec::with_capacity(end - start);
        let mut done = 0;

        // for every variant
        for v in start..end {
            // load the params
            let variant: toml::Table = load_msgpack(&temp_dir.join(format!("variant_{v}.msgpack")))
                .map_err(PyRuntimeError::new_err)?;

            // only keep the summary
            results.push(run_variant(
                py,
                &source,
                &variant,
                temp_dir,
                &tickers,
                sim_count,
                manifest,
                &mut || {
                    // fine if it fails
                    done += 1;
                    let _ = std::fs::write(progress_path, done.to_string());
                },
            )?);
        }

        Ok(results)
    })
    .map_err(|e| e.to_string())?; // catch any errors

    save_msgpack(output_path, &results)
}

// run one variant on every path
pub(crate) fn run_variant(
    py: Python<'_>,
    source: &std::ffi::CStr, // strategy code
    variant: &toml::Table,   // params of the variant
    temp_dir: &Path,         // where the paths are
    tickers: &[String],      // ticker order
    sim_count: usize,
    manifest: &Manifest,       // capital and fill rules
    on_path: &mut dyn FnMut(), // called after every path
) -> PyResult<VariantResult> {
    let params: Py<PyDict> = pythonize::pythonize(py, variant)?
        .cast_into::<PyDict>()?
        .unbind();

    // compile the strategy once per variant
    let module = PyModule::from_code(py, source, c"strategy.py", c"strategy")?;
    let evaluate = module.getattr("evaluate")?;

    // run it on every path
    let mut paths = Vec::with_capacity(sim_count);
    for i in 0..sim_count {
        // load the path
        let simulation: HashMap<String, SimSeries> =
            load_msgpack(&temp_dir.join(format!("path_{i}.msgpack")))
                .map_err(PyRuntimeError::new_err)?;

        paths.push(run_path(
            &evaluate,
            &params,
            &simulation,
            tickers,
            manifest,
        )?);
        on_path();
    }

    Ok(variant_result(&paths, manifest.capital.starting_capital))
}

// run one path and keep how it ended
fn run_path(
    evaluate: &Bound<'_, PyAny>,             // evaluate function
    params: &Py<PyDict>,                     // params of the variant
    simulation: &HashMap<String, SimSeries>, // path
    ticker_map: &[String],                   // ticker order
    manifest: &Manifest,                     // capital and fill rules
) -> PyResult<PathResult> {
    let py = evaluate.py();

    // all series have the same length
    let step_count = simulation[&ticker_map[0]].len();

    // start with only cash
    let mut account = Account::new(manifest.capital.starting_capital, ticker_map.len());
    let mut fills = Vec::new();

    // equity at every close
    let mut equity = vec![account.cash];

    // init the context
    let context = Bound::new(
        py,
        Context {
            params: params.clone_ref(py),
            tickers: ticker_map.to_vec(),
            t: 0,
            cash: account.cash,
            equity: account.cash,
            positions: account.positions.clone(),
            sim: simulation.clone(),
        },
    )?;

    // decide at the close of t, fill at the open of t + 1
    for t in 0..(step_count - 1) {
        // update the context
        {
            let mut ctx = context.borrow_mut();
            ctx.t = t;
            ctx.cash = account.cash;
            ctx.positions = account.positions.clone();
            ctx.equity = equity[t];
        }

        // grab orders
        let orders = execute(evaluate, &context)?;

        // fill them on the next bar
        fill_orders(
            &orders,
            &context.borrow(),
            &mut account,
            &manifest.execution,
            t + 1,
            &mut fills,
        )?;

        equity.push(value_account(&account, simulation, ticker_map, t + 1));
    }

    Ok(path_result(&equity, fills.len()))
}

// work out the results, same formulas as results.ts
fn path_result(equity: &[f64], trades: usize) -> PathResult {
    let mut peak = equity[0];
    let mut max_drawdown: f64 = 0.0;
    let mut returns = Vec::with_capacity(equity.len());

    for t in 1..equity.len() {
        // fall from the highest point
        peak = peak.max(equity[t]);
        max_drawdown = max_drawdown.max((peak - equity[t]) / peak);

        // skip if the equity is gone
        if equity[t - 1] > 0.0 {
            returns.push(equity[t] / equity[t - 1] - 1.0);
        }
    }

    // average return / standard deviation
    let n = returns.len() as f64;
    let mean = returns.iter().sum::<f64>() / n;
    let variance = returns.iter().map(|r| (r - mean).powi(2)).sum::<f64>() / (n - 1.0);

    // none if ruined or nothing moved
    let sharpe = if max_drawdown < 1.0 && variance > 0.0 {
        Some(mean / variance.sqrt())
    } else {
        None
    };

    PathResult {
        final_equity: equity[equity.len() - 1],
        sharpe,
        max_drawdown,
        trades,
    }
}

// sum up a variant over all paths
fn variant_result(paths: &[PathResult], starting_capital: f64) -> VariantResult {
    let mut equity = Vec::with_capacity(paths.len());
    let mut sharpe = Vec::with_capacity(paths.len());
    let mut drawdown = Vec::with_capacity(paths.len());
    let mut trades = Vec::with_capacity(paths.len());
    let mut losses = 0;
    let mut ruins = 0;

    // for every path
    for path in paths {
        let ruined = path.max_drawdown >= 1.0;

        equity.push(path.final_equity);
        drawdown.push(path.max_drawdown);
        trades.push(path.trades as f64);

        // ruined = worst sharpe, nothing moved = 0
        sharpe.push(if ruined {
            f64::NEG_INFINITY
        } else {
            path.sharpe.unwrap_or(0.0)
        });

        if path.final_equity < starting_capital {
            losses += 1;
        }
        if ruined {
            ruins += 1;
        }
    }

    // sort them for the quantiles
    for values in [&mut equity, &mut sharpe, &mut drawdown, &mut trades] {
        values.sort_by(f64::total_cmp);
    }

    let count = paths.len() as f64;
    VariantResult {
        median_equity: quantile(&equity, 0.5),
        p5_equity: quantile(&equity, 0.05),
        median_sharpe: Some(quantile(&sharpe, 0.5)).filter(|s| s.is_finite()),
        median_drawdown: quantile(&drawdown, 0.5),
        p95_drawdown: quantile(&drawdown, 0.95),
        median_trades: quantile(&trades, 0.5),
        loss_rate: losses as f64 / count,
        ruin_rate: ruins as f64 / count,
    }
}

// quantile of a sorted list, same as results.ts
fn quantile(sorted: &[f64], q: f64) -> f64 {
    let position = (sorted.len() - 1) as f64 * q;
    let low = position.floor() as usize;
    let high = (low + 1).min(sorted.len() - 1);

    sorted[low] + (sorted[high] - sorted[low]) * (position - low as f64)
}

// called by the optimisation tab
#[tauri::command]
pub async fn run_optimisation(
    app: AppHandle,
    params: toml::Table,        // params we don't search
    ranges: StrategyParameters, // params we search
    sim_count: usize,
    horizon: usize,
    sampling: Sampling,
    processes: usize,
    state: State<'_, AppData>,
) -> Result<SearchRun, String> {
    reset_cancel();
    check_sampling(&sampling)?;

    // copy what we need from the state
    let strategy = strategy_with_params(&state, &params)?;
    let series = state.series.lock().unwrap().clone();

    // use another thread so the ui doesn't freeze
    tauri::async_runtime::spawn_blocking(move || {
        let run_dir = run_search(
            &strategy,
            &series,
            &ranges,
            sim_count,
            horizon,
            &sampling,
            processes,
            &mut progress_reporter(app),
        )?;

        // read the results back
        let text = std::fs::read(run_dir.join("search.json")).map_err(|e| e.to_string())?;
        let search = serde_json::from_slice(&text).map_err(|e| e.to_string())?;

        Ok(SearchRun {
            search,
            run_dir: run_dir.display().to_string(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "tests/optimisation.rs"]
mod tests;
