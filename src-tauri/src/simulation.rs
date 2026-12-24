// makes the simulated paths and runs strategies on them
use pyo3::{
    exceptions::{PyKeyError, PyValueError},
    prelude::*,
    types::{PyDict, PyModule},
};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::vec;
use tauri::{AppHandle, Emitter, State};

use crate::io::{
    app_data_dir, create_run_dir, load_msgpack, load_sims, merge_results, save_msgpack, save_sims,
};
use crate::models::{
    Account, AppData, Bar, Context, DataPoint, ExecutionSettings, Fill, Manifest, Order,
    RunResults, Sampling, Series, Side, SimBar, SimPath, SimSeries, Strategy, StrategyRun,
    TradeTotals,
};
use crate::processes::{
    delete_if_cancelled, load_strategy_files, reset_cancel, start_workers, wait_for_workers,
};
use crate::results::{equity_bands, path_stats, replay_path};
use crate::sampling::{check_sampling, sample_days};

// simulate every ticker `num_sims` times, returns sims[path][ticker]
pub fn generate_n_sims(
    series: &HashMap<String, Series>,
    num_sims: usize,
    horizon: usize,
    sampling: &Sampling,
) -> Vec<HashMap<String, SimSeries>> {
    // all series have the same length
    let len = series.values().map(Series::len).min().unwrap_or(0);
    if len < 2 {
        return Vec::new();
    }

    // pick the days of every path
    let paths = sample_days(series, sampling, num_sims, horizon);
    let mut sims = vec![HashMap::with_capacity(series.len()); num_sims];

    // for every path
    for (sim, days) in sims.iter_mut().zip(&paths) {
        // build every ticker from the same days
        for (ticker, s) in series {
            let path = match s {
                Series::Ohlc(bars) => SimSeries::Ohlc(generate_ohlcv_sim(bars, days)),
                Series::Value(points) => SimSeries::Value(generate_value_sim(points, days)),
            };
            sim.insert(ticker.clone(), path);
        }
    }

    sims
}

// simulate one ohlcv path from the sampled days
// starts at the last real bar
pub fn generate_ohlcv_sim(bars: &[Bar], days: &[usize]) -> Vec<SimBar> {
    ohlcv_path(bars, bars.len() - 1, days)
}

// build an ohlcv path from any real bar
pub(crate) fn ohlcv_path(
    bars: &[Bar],
    first: usize, // bar to start at
    days: &[usize],
) -> Vec<SimBar> {
    let first = &bars[first];

    let start = SimBar {
        open: first.open,
        high: first.high,
        low: first.low,
        close: first.close,
        volume: first.volume,
    };

    let mut path = Vec::with_capacity(days.len() + 1);
    path.push(start);

    let mut prev_close = start.close;

    // one bar per day
    for &i in days {
        let real = &bars[i];

        // move the bar to the current price
        let scale = prev_close / bars[i - 1].close;

        let bar = SimBar {
            open: real.open * scale,
            high: real.high * scale,
            low: real.low * scale,
            close: real.close * scale,
            volume: real.volume,
        };

        prev_close = bar.close;
        path.push(bar);
    }

    path
}

// simulate one value path from the sampled days
// starts at the last real value
pub fn generate_value_sim(points: &[DataPoint], days: &[usize]) -> Vec<f64> {
    value_path(points, points.len() - 1, days)
}

// build a value path from any real value
pub(crate) fn value_path(
    points: &[DataPoint],
    first: usize, // value to start at
    days: &[usize],
) -> Vec<f64> {
    let mut level = points[first].value;

    let mut path = Vec::with_capacity(days.len() + 1);
    path.push(level);

    // one value per day
    for &i in days {
        // add the change, values can be negative so we can't scale
        level += points[i].value - points[i - 1].value;
        path.push(level);
    }

    path
}

// call evaluate(ctx) and read the orders
pub(crate) fn execute(
    evaluate: &Bound<'_, PyAny>,  // evaluate function
    context: &Bound<'_, Context>, // strategy context
) -> PyResult<Vec<Order>> {
    // call evaluate(ctx)
    let output = evaluate.call1((context,))?;

    // read the orders
    pythonize::depythonize::<Vec<Order>>(&output).map_err(|e| {
        PyValueError::new_err(format!(
            "evaluate() must return a list of orders like {{\"ticker\": \"AAPL\", \"side\": \"buy\", \"quantity\": 10}}: {e}"
        ))
    })
}

// cash + positions at the close of t
pub(crate) fn value_account(
    account: &Account,
    sim: &HashMap<String, SimSeries>,
    ticker_map: &[String],
    t: usize,
) -> f64 {
    let holdings: f64 = ticker_map
        .iter()
        .zip(&account.positions)
        .map(|(ticker, &quantity)| quantity * sim[ticker].bar(t).close)
        .sum();

    account.cash + holdings
}

// fill the orders at the open and update the account
pub(crate) fn fill_orders(
    orders: &[Order],
    ctx: &Context, // context of the orders
    account: &mut Account,
    settings: &ExecutionSettings,
    fill_t: usize,
    fills: &mut Vec<Fill>,
) -> PyResult<()> {
    // for every order
    for order in orders {
        // grab the ticker
        let i = ctx
            .tickers
            .iter()
            .position(|t| *t == order.ticker)
            .ok_or_else(|| PyKeyError::new_err(format!("unknown ticker {}", order.ticker)))?;

        // fill price is the open
        let open = ctx.sim[&order.ticker].bar(fill_t).open;

        // we can only fill positive quantities
        if !order.quantity.is_finite() || order.quantity <= 0.0 {
            return Err(PyValueError::new_err(format!(
                "order quantity must be > 0 (got {} for {}); use side to sell",
                order.quantity, order.ticker
            )));
        }

        // + buys, - sells
        let mut quantity = match order.side {
            Side::Buy => order.quantity,
            Side::Sell => -order.quantity,
        };

        if !settings.allow_fractional {
            quantity = quantity.trunc(); // round towards zero
        }
        if quantity == 0.0 {
            continue; // nothing to trade
        }

        // slippage, buy higher and sell lower
        let price = open * (1.0 + quantity.signum() * settings.slippage_bps / 10_000.0);
        let commission = settings.commission_per_order
            + quantity.abs() * price * settings.commission_bps / 10_000.0;

        // execute the order
        account.cash -= quantity * price + commission;
        account.positions[i] += quantity;

        // save the fill
        fills.push(Fill {
            t: fill_t,
            ticker: i,
            quantity,
            price,
            commission,
        });
    }

    Ok(())
}

// run the strategy over every simulation, split across processes
// returns the run folder
pub fn run_simulations(
    simulations_path: &Path,
    strategy: &Strategy,
    process_count: usize,
    on_progress: &mut dyn FnMut(usize, usize),
) -> Result<PathBuf, String> {
    // open the simulations file
    let simulations = load_sims(simulations_path)?;
    let simulation_count = simulations.len();

    // max one process per simulation
    let process_count = process_count.min(simulation_count);

    // create the run folder
    let run_dir = create_run_dir()?;

    // sort the tickers so runs are repeatable
    let mut tickers: Vec<String> = simulations[0].keys().cloned().collect();
    tickers.sort();

    // save what the workers need
    std::fs::write(run_dir.join("strategy.py"), &strategy.code).map_err(|e| e.to_string())?;
    let manifest = toml::to_string(&strategy.manifest).map_err(|e| e.to_string())?;
    std::fs::write(run_dir.join("manifest.toml"), manifest).map_err(|e| e.to_string())?;
    save_msgpack(&run_dir.join("tickers.msgpack"), &tickers)?;

    // split work onto processes
    // each process gets a range of simulations

    let base_process_size = simulation_count / process_count;
    let extra = simulation_count % process_count;

    let mut curr = 0;

    let mut process_ranges = vec![(0, 0); process_count];
    // (inclusive, exclusive)
    for p in 0..process_count {
        let mut range = (curr, curr + base_process_size);

        if p == process_count - 1 {
            range.1 += extra;
        }

        process_ranges[p] = range;
        curr += base_process_size;
    }

    // save the chunk of each process
    for (process, &(start, end)) in process_ranges.iter().enumerate() {
        save_sims(
            &run_dir.join(format!("chunk_{process}.msgpack")),
            &simulations[start..end],
        )?;
    }

    // start the processes
    let children = start_workers(&run_dir, process_count, "--worker")?;

    // wait for them to finish
    let finished = wait_for_workers(&run_dir, children, simulation_count, on_progress);
    delete_if_cancelled(&run_dir, finished)?;

    // merge the results
    let results = merge_results(&run_dir, &process_ranges)?;

    // save the results
    save_msgpack(&run_dir.join("results.msgpack"), &results)?;

    Ok(run_dir)
}

// entry point of a worker
// args: <run_dir> <process>
pub fn worker_main(args: &[String]) -> Result<(), String> {
    let [run_dir, process] = args else {
        return Err("usage: --worker <run_dir> <process>".to_string());
    };
    let run_dir = Path::new(run_dir);
    let process: usize = process
        .parse()
        .map_err(|e| format!("process number {process:?}: {e}"))?;

    // load the inputs
    let (code, manifest) = load_strategy_files(run_dir)?;
    let tickers: Vec<String> = load_msgpack(&run_dir.join("tickers.msgpack"))?;

    // start python
    Python::initialize();

    run_worker(
        &run_dir.join(format!("chunk_{process}.msgpack")),
        &tickers,
        &code,
        &manifest,
        &run_dir.join(format!("results_{process}.msgpack")),
        &run_dir.join(format!("progress_{process}")),
    )
}

// this is what actually does the work in the app
fn run_worker(
    chunk_path: &Path,     // work file
    ticker_map: &[String], // ticker order
    strategy: &str,        // strategy code
    manifest: &Manifest,   // params, capital and fill rules
    output_path: &Path,    // where the results go
    progress_path: &Path,  // where the progress goes
) -> Result<(), String> {
    // load the chunk file
    let chunk = load_sims(chunk_path)?;
    let starting_capital = manifest.capital.starting_capital;

    // start python
    let sims = Python::attach(|py| -> PyResult<Vec<Vec<Fill>>> {
        // compile the strategy once
        let source = std::ffi::CString::new(strategy)?;
        let module = PyModule::from_code(py, &source, c"strategy.py", c"strategy")?;
        let evaluate = module.getattr("evaluate")?;

        // params
        let params: Py<PyDict> = pythonize::pythonize(py, &manifest.params)?
            .cast_into::<PyDict>()?
            .unbind();

        let mut sims = Vec::with_capacity(chunk.len());

        // for every simulation path
        for simulation in chunk {
            // all series have the same length
            let step_count = ticker_map.first().map_or(0, |t| simulation[t].len());

            // start with only cash
            let mut account = Account::new(starting_capital, ticker_map.len());

            // init the trade history
            let mut fills = Vec::new();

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
                    sim: simulation,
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
                    ctx.equity = value_account(&account, &ctx.sim, ticker_map, t);
                }

                // grab orders
                let orders = execute(&evaluate, &context)?;

                // fill them on the next bar
                {
                    let ctx = context.borrow();
                    fill_orders(
                        &orders,
                        &ctx,
                        &mut account,
                        &manifest.execution,
                        t + 1,
                        &mut fills,
                    )?;
                }
            }

            // save the trades
            sims.push(fills);

            // save the progress, fine if it fails
            let _ = std::fs::write(progress_path, sims.len().to_string());
        }

        Ok(sims)
    })
    .map_err(|e| e.to_string())?; // catch any errors

    // results of this worker
    let results = RunResults {
        map: ticker_map.to_vec(),
        starting_capital,
        execution: manifest.execution.clone(),
        sims,
    };
    save_msgpack(output_path, &results)
}

// progress sent to the ui
#[derive(Clone, Serialize)]
struct RunProgress {
    done: usize,  // finished simulations
    total: usize, // all simulations
}

// send the progress to the ui when it changes
pub(crate) fn progress_reporter(app: AppHandle) -> impl FnMut(usize, usize) {
    let mut last = None;
    move |done, total| {
        if last != Some(done) {
            last = Some(done);
            let _ = app.emit("run-progress", RunProgress { done, total });
        }
    }
}

// copy the strategy with the params from the ui
pub(crate) fn strategy_with_params(
    state: &AppData,
    params: &toml::Table, // params from the ui
) -> Result<Strategy, String> {
    let mut strategy = state
        .strategy
        .lock()
        .unwrap()
        .clone()
        .ok_or("Import a strategy first")?;

    for (name, value) in params {
        if let Some(current) = strategy.manifest.params.get_mut(name) {
            *current = match (&*current, value) {
                // js sends 1.0 as 1, turn it back into a decimal
                (toml::Value::Float(_), toml::Value::Integer(i)) => toml::Value::Float(*i as f64),
                _ => value.clone(),
            };
        }
    }

    Ok(strategy)
}

// called by the run strategy button
#[tauri::command]
pub async fn run_strategy(
    app: AppHandle,
    params: toml::Table,
    state: State<'_, AppData>,
) -> Result<StrategyRun, String> {
    reset_cancel();

    // copy what we need from the state
    let strategy = strategy_with_params(&state, &params)?;
    let sims = state.sims.lock().unwrap().clone();

    // use another thread so the ui doesn't freeze
    let (run, fills) = tauri::async_runtime::spawn_blocking(move || {
        // paths saved by the generate button
        let sims_path = app_data_dir().join("simulations.msgpack");
        let processes = std::thread::available_parallelism().map_or(1, |n| n.get());

        let mut report = progress_reporter(app);
        let run_dir = run_simulations(&sims_path, &strategy, processes, &mut report)?;
        let results: RunResults = load_msgpack(&run_dir.join("results.msgpack"))?;
        Ok::<_, String>(summarise_run(results, &sims, run_dir.display().to_string()))
    })
    .await
    .map_err(|e| e.to_string())??;

    // the trades tab asks for one path at a time
    *state.fills.lock().unwrap() = fills;
    Ok(run)
}

// replay every path, only the summary goes to the ui
pub fn summarise_run(
    results: RunResults,
    sims: &[HashMap<String, SimSeries>],
    run_dir: String,
) -> (StrategyRun, Vec<Vec<Fill>>) {
    let start = results.starting_capital;
    let mut trades = TradeTotals::default();
    let mut equity = Vec::with_capacity(results.sims.len());
    let mut stats = Vec::with_capacity(results.sims.len());
    for (fills, sim) in results.sims.iter().zip(sims) {
        // closes value the positions
        let closes: Vec<Vec<f64>> = results.map.iter().map(|t| sim[t].levels()).collect();
        let (curve, exposure) = replay_path(fills, &closes, start, &mut trades);
        stats.push(path_stats(&curve, start, fills.len(), exposure));
        equity.push(curve);
    }

    let run = StrategyRun {
        steps: equity.first().map_or(0, Vec::len),
        bands: equity_bands(&equity),
        paths: results.sims.len(),
        map: results.map,
        starting_capital: start,
        stats,
        trades,
        run_dir,
    };
    (run, results.sims)
}

// fills of one path of the last run
#[tauri::command]
pub fn get_fills(index: usize, state: State<'_, AppData>) -> Result<Vec<Fill>, String> {
    let fills = state.fills.lock().unwrap();
    fills.get(index).cloned().ok_or_else(|| format!("No path {} in the last run", index + 1))
}

// called by the generate button
#[tauri::command]
pub async fn run_monte_carlo(
    num_sims: usize,
    horizon: usize,
    sampling: Sampling,
    state: State<'_, AppData>,
) -> Result<String, String> {
    check_sampling(&sampling)?;

    // copy the series
    let series: HashMap<String, Series> = state.series.lock().unwrap().clone();

    // we need at least 2 rows
    if series.values().map(Series::len).min().unwrap_or(0) < 2 {
        return Err("Import CSVs with at least 2 rows first".to_string());
    }

    // use another thread so the ui doesn't freeze
    let (sims, file) = tauri::async_runtime::spawn_blocking(move || {
        let sims = generate_n_sims(&series, num_sims, horizon, &sampling);

        let out = app_data_dir().join("simulations.msgpack");
        std::fs::create_dir_all(app_data_dir()).map_err(|e| e.to_string())?;

        // save to disk
        save_sims(&out, &sims).map_err(|e| e.to_string())?;

        Ok::<_, String>((sims, out.display().to_string()))
    })
    .await
    .map_err(|e| e.to_string())??;

    // keep the paths in memory
    *state.sims.lock().unwrap() = sims;

    Ok(file) // where the file went
}

// called when a path is clicked
#[tauri::command]
pub fn get_path(
    index: usize,
    ticker: String,
    state: State<'_, AppData>,
) -> Result<SimPath, String> {
    let sims = state.sims.lock().unwrap();

    let series = sims
        .get(index)
        .ok_or(format!("no path {index} (there are {})", sims.len()))?
        .get(&ticker)
        .ok_or(format!("no ticker {ticker} in path {index}"))?
        .clone();

    Ok(SimPath {
        index,
        total: sims.len(),
        ticker,
        prices: series.levels(), // for the line chart
        series,                  // for the candle chart
    })
}

#[cfg(test)]
#[path = "tests/simulation.rs"]
mod tests;
