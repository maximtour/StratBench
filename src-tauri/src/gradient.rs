// gradient descent from the properties values, finds its own direction and step size
use pyo3::prelude::*;
use rand::Rng;
use std::collections::HashMap;
use std::path::Path;

use crate::io::{load_msgpack, save_msgpack};
use crate::models::{
    GradientJob, GradientSettings, Manifest, ParamKind, SearchAxis, SearchResults,
    SearchSettings, Series, StrategyParameters, Target, VariantResult,
};
use crate::optimisation::{TempDir, collect_search, run_variant, save_paths};
use crate::processes::{load_strategy_files, start_workers, wait_for_workers};

// error of a ruined variant
const WORST_ERROR: f64 = 1e100;

// descend from every start over the same paths
pub fn run_gradient_search(
    run_dir: &Path,                   // has the strategy files
    defaults: &toml::Table,           // params we don't search
    series: &HashMap<String, Series>, // imported data
    param_list: &StrategyParameters,  // params we search
    settings: &SearchSettings,
    gradient: &GradientSettings,
    on_progress: &mut dyn FnMut(usize, usize),
) -> Result<SearchResults, String> {
    // pick the starting points
    let job = create_job(
        defaults,
        param_list,
        settings.target,
        gradient,
        settings.sim_count,
    )?;

    // create the temp folder, deletes itself
    let temp = TempDir(run_dir.join("temp"));
    std::fs::create_dir_all(&temp.0).map_err(|e| e.to_string())?;

    // save the paths
    save_paths(
        &temp.0,
        series,
        settings.sim_count,
        settings.horizon,
        &settings.sampling,
    )?;

    // deal the starts out to the processes
    let process_count = settings.processes.min(job.starts.len());
    save_msgpack(&temp.0.join("job.msgpack"), &(&job, process_count))?;

    // start the processes
    let children = start_workers(&temp.0, process_count, "--gradient-worker")?;

    // wait for them to finish
    let total = job.starts.len() * gradient.max_iterations;
    wait_for_workers(&temp.0, children, total, on_progress)?;

    // put the tested variants back together
    let mut variants: Vec<toml::Table> = Vec::new();
    for process in 0..process_count {
        let tested: Vec<toml::Table> =
            load_msgpack(&temp.0.join(format!("tested_{process}.msgpack")))?;
        variants.extend(tested);
    }

    let names: Vec<String> = job.axes.iter().map(|a| a.name.clone()).collect();
    collect_search(&temp.0, process_count, &variants, &names, settings.target)
}

// how every param moves and where it starts
fn create_job(
    defaults: &toml::Table, // manifest params with the properties values
    param_list: &StrategyParameters,
    target: Target,
    settings: &GradientSettings,
    sim_count: usize,
) -> Result<GradientJob, String> {
    let mut axes = Vec::new();

    // for every ticked param
    for name in param_list.params.keys() {
        let default = defaults
            .get(name)
            .ok_or(format!("Unknown parameter {name}"))?;
        let axis = search_axis(name, default, settings.refinements)
            .ok_or(format!("{name} must be a number or true/false to search"))?;
        axes.push(axis);
    }
    if axes.is_empty() {
        return Err("Tick at least one parameter to search".to_string());
    }

    Ok(GradientJob {
        target,
        starts: pick_starts(&axes, settings.points),
        settings: settings.clone(),
        params: defaults.clone(),
        axes,
        sim_count,
    })
}

// how a param moves, none if it can't be searched
fn search_axis(name: &str, default: &toml::Value, refinements: u32) -> Option<SearchAxis> {
    let (kind, start) = match default {
        toml::Value::Integer(i) => (ParamKind::Int, *i as f64),
        toml::Value::Float(f) => (ParamKind::Float, *f),
        toml::Value::Boolean(b) => (ParamKind::Bool, if *b { 1.0 } else { 0.0 }),
        _ => return None,
    };

    // first step is a quarter of the value, same as optimisation.ts
    let quarter = start.abs() / 4.0;
    let (step, finest) = match kind {
        ParamKind::Int => (quarter.round().max(1.0), 1.0),
        ParamKind::Bool => (1.0, 1.0),
        ParamKind::Float => {
            // one digit, 0.37 -> 0.09
            let digit = 10f64.powf(quarter.log10().floor());
            let step = if quarter > 0.0 { (quarter / digit).round() * digit } else { 0.1 };
            (step, step / 2f64.powi(refinements as i32))
        }
    };

    // smallest grid value above 0, so it keeps its sign
    let nearest_zero = start.abs() - ((start.abs() / finest).ceil() - 1.0) * finest;
    let (low, high) = match kind {
        ParamKind::Bool => (0.0, 1.0),
        _ if start > 0.0 => (nearest_zero, f64::INFINITY),
        _ if start < 0.0 => (f64::NEG_INFINITY, -nearest_zero),
        _ => (f64::NEG_INFINITY, f64::INFINITY),
    };

    Some(SearchAxis { name: name.to_string(), kind, start, step, finest, low, high })
}

// nearest value a whole number of finest steps from the start, inside the bounds
fn snap(axis: &SearchAxis, x: f64) -> f64 {
    let steps = ((x - axis.start) / axis.finest).round();
    let value = (axis.start + steps * axis.finest).clamp(axis.low, axis.high);
    (value * 1e12).round() / 1e12 // round off float errors
}

// the properties values first, then random points around them
fn pick_starts(axes: &[SearchAxis], points: usize) -> Vec<Vec<f64>> {
    let mut rng = rand::rng();
    let mut starts = vec![axes.iter().map(|a| a.start).collect::<Vec<f64>>()];

    while starts.len() < points {
        // up to 4 first steps away, about the whole value
        let start = axes
            .iter()
            .map(|a| snap(a, a.start + rng.random_range(-4.0..=4.0) * a.step))
            .collect();
        starts.push(start);
    }

    starts
}

// gradient descent from one start
fn descend(
    job: &GradientJob,
    start: &[f64],
    error_at: &mut dyn FnMut(&[f64]) -> PyResult<f64>, // tests a point
    on_iteration: &mut dyn FnMut(usize),
) -> PyResult<()> {
    let mut point = start.to_vec();
    let mut error = error_at(&point)?;
    let mut steps: Vec<f64> = job.axes.iter().map(|a| a.step).collect();

    for i in 0..job.settings.max_iterations {
        on_iteration(i);

        // nothing better a step away, look closer or stop
        let slopes = find_slopes(job, &point, &steps, error, error_at)?;
        let Some(mut next) = take_step(job, &point, &steps, &slopes, false) else {
            if !shrink(job, &mut steps) {
                break;
            }
            continue;
        };

        let mut next_error = error_at(&next)?;
        if next_error < error {
            grow(job, &mut steps); // right way, go faster
        } else {
            // went too far, the best neighbour is better and already tested
            next = take_step(job, &point, &steps, &slopes, true).unwrap();
            next_error = error_at(&next)?;
        }

        point = next;
        error = next_error;
    }

    Ok(())
}

// double every step
fn grow(job: &GradientJob, steps: &mut [f64]) {
    for (axis, step) in job.axes.iter().zip(steps.iter_mut()) {
        if axis.kind != ParamKind::Bool {
            *step *= 2.0;
        }
    }
}

// halve every step, false if they're already the finest
fn shrink(job: &GradientJob, steps: &mut [f64]) -> bool {
    let mut changed = false;
    for (axis, step) in job.axes.iter().zip(steps.iter_mut()) {
        if *step > axis.finest {
            let half = if axis.kind == ParamKind::Int { (*step / 2.0).round() } else { *step / 2.0 };
            *step = half.max(axis.finest);
            changed = true;
        }
    }
    changed
}

// error drop of a step along every param, 0 = can't improve
fn find_slopes(
    job: &GradientJob,
    point: &[f64],
    steps: &[f64],
    error: f64, // error at the point
    error_at: &mut dyn FnMut(&[f64]) -> PyResult<f64>,
) -> PyResult<Vec<f64>> {
    let mut slopes = vec![0.0; point.len()];

    // for every param
    for (i, axis) in job.axes.iter().enumerate() {
        let mut best = error;

        // try one step down and one step up
        for direction in [-1.0, 1.0] {
            let mut neighbour = point.to_vec();
            neighbour[i] = snap(axis, point[i] + direction * steps[i]);
            if neighbour[i] == point[i] {
                continue; // at the edge
            }

            // keep the side that drops the most
            let neighbour_error = error_at(&neighbour)?;
            if neighbour_error < best {
                best = neighbour_error;
                slopes[i] = direction * (best - error);
            }
        }
    }

    Ok(slopes)
}

// move downhill, none if it's flat
fn take_step(
    job: &GradientJob,
    point: &[f64],
    steps: &[f64],
    slopes: &[f64],
    only_steepest: bool, // just the best neighbour
) -> Option<Vec<f64>> {
    // find the steepest param
    let mut steepest = 0;
    for i in 1..slopes.len() {
        if slopes[i].abs() > slopes[steepest].abs() {
            steepest = i;
        }
    }
    if slopes[steepest] == 0.0 {
        return None;
    }

    // the steepest one moves a whole step, the rest by less
    let mut next = point.to_vec();
    for (i, axis) in job.axes.iter().enumerate() {
        if only_steepest && i != steepest {
            continue;
        }
        let change = -slopes[i] / slopes[steepest].abs() * steps[i];
        next[i] = snap(axis, point[i] + change);
    }

    Some(next)
}

// error of a variant, lower = better
pub(crate) fn target_error(result: &VariantResult, target: Target) -> f64 {
    let error = match target {
        Target::MedianSharpe => result.median_sharpe.map_or(WORST_ERROR, |s| -s),
        Target::MedianEquity => -result.median_equity,
        Target::P5Equity => -result.p5_equity,
        Target::MedianDrawdown => result.median_drawdown,
        Target::P95Drawdown => result.p95_drawdown,
        Target::LossRate => result.loss_rate,
        Target::RuinRate => result.ruin_rate,
    };

    if error.is_finite() {
        error
    } else {
        WORST_ERROR
    }
}

// params at a point
fn params_at(job: &GradientJob, point: &[f64]) -> toml::Table {
    let mut params = job.params.clone();
    for (axis, &value) in job.axes.iter().zip(point) {
        let value = match axis.kind {
            ParamKind::Int => toml::Value::Integer(value.round() as i64),
            ParamKind::Float => toml::Value::Float(value),
            ParamKind::Bool => toml::Value::Boolean(value != 0.0),
        };
        params.insert(axis.name.clone(), value);
    }

    params
}

// entry point of a gradient worker
// args: <temp_dir> <process>
pub fn gradient_worker_main(args: &[String]) -> Result<(), String> {
    let [temp_dir, process] = args else {
        return Err("usage: --gradient-worker <temp_dir> <process>".to_string());
    };
    let temp_dir = Path::new(temp_dir);
    let process: usize = process.parse().map_err(|_| "process must be a number")?;

    // run folder is one level up
    let run_dir = temp_dir.parent().ok_or("temp folder has no parent")?;
    let (code, manifest) = load_strategy_files(run_dir)?;

    // start python
    Python::initialize();

    run_gradient_worker(temp_dir, process, &code, &manifest)
}

// descend from every start of this process
fn run_gradient_worker(
    temp_dir: &Path, // temp folder
    process: usize,
    strategy: &str,      // strategy code
    manifest: &Manifest, // capital and fill rules
) -> Result<(), String> {
    let (job, process_count): (GradientJob, usize) = load_msgpack(&temp_dir.join("job.msgpack"))?;
    let tickers: Vec<String> = load_msgpack(&temp_dir.join("tickers.msgpack"))?;
    let progress_path = temp_dir.join(format!("progress_{process}"));

    let mut errors: HashMap<Vec<u64>, f64> = HashMap::new(); // points we already tested
    let mut tested: Vec<toml::Table> = Vec::new();
    let mut results: Vec<VariantResult> = Vec::new();

    Python::attach(|py| -> PyResult<()> {
        let source = std::ffi::CString::new(strategy)?;

        // test a point, only once
        let mut error_at = |point: &[f64]| -> PyResult<f64> {
            let key: Vec<u64> = point.iter().map(|v| v.to_bits()).collect();
            if let Some(error) = errors.get(&key) {
                return Ok(*error);
            }

            let params = params_at(&job, point);
            let result = run_variant(
                py,
                &source,
                &params,
                temp_dir,
                &tickers,
                job.sim_count,
                manifest,
                &mut || {},
            )?;
            let error = target_error(&result, job.target);

            errors.insert(key, error);
            tested.push(params);
            results.push(result);
            Ok(error)
        };

        // every nth start is ours
        for (done, start) in (process..job.starts.len())
            .step_by(process_count)
            .enumerate()
        {
            descend(&job, &job.starts[start], &mut error_at, &mut |i| {
                // fine if it fails
                let finished = done * job.settings.max_iterations + i;
                let _ = std::fs::write(&progress_path, finished.to_string());
            })?;
        }

        // the last one can stop early
        let count = (process..job.starts.len()).step_by(process_count).len();
        let finished = count * job.settings.max_iterations;
        let _ = std::fs::write(&progress_path, finished.to_string());

        Ok(())
    })
    .map_err(|e| e.to_string())?; // catch any errors

    save_msgpack(&temp_dir.join(format!("tested_{process}.msgpack")), &tested)?;
    save_msgpack(
        &temp_dir.join(format!("results_{process}.msgpack")),
        &results,
    )
}

#[cfg(test)]
#[path = "tests/gradient.rs"]
mod tests;
