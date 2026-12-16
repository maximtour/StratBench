// gradient descent from random points
use pyo3::prelude::*;
use std::collections::HashMap;
use std::path::Path;

use crate::io::{load_msgpack, save_msgpack};
use crate::models::{
    GradientJob, GradientSettings, Manifest, SearchResults, SearchSettings, Series,
    StrategyParameters, Target, VariantResult,
};
use crate::optimisation::{TempDir, collect_search, run_variant, save_paths, setting_values};
use crate::processes::{load_strategy_files, start_workers, wait_for_workers};

// error of a ruined variant
const WORST_ERROR: f64 = 1e100;

// descend from every start over the same paths
pub fn run_gradient_search(
    run_dir: &Path,                   // has the strategy files
    defaults: &toml::Table,           // params we don't search
    series: &HashMap<String, Series>, // imported data
    param_list: &StrategyParameters,  // one setting per param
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

    collect_search(
        &temp.0,
        process_count,
        &variants,
        &job.names,
        settings.target,
    )
}

// list the values of every param and pick the starts
fn create_job(
    defaults: &toml::Table, // manifest params
    param_list: &StrategyParameters,
    target: Target,
    settings: &GradientSettings,
    sim_count: usize,
) -> Result<GradientJob, String> {
    let mut params = defaults.clone();
    let mut names = Vec::new();
    let mut axes = Vec::new();

    // for every param
    for (name, setting) in &param_list.params {
        let mut values = setting_values(setting, &defaults[name]);

        if values.len() > 1 {
            names.push(name.clone());
            axes.push(values);
        } else {
            params.insert(name.clone(), values.remove(0)); // nothing to search
        }
    }

    Ok(GradientJob {
        target,
        starts: pick_starts(&axes, settings.points)?,
        settings: settings.clone(),
        params,
        names,
        axes,
        sim_count,
    })
}

// pick random starting points
fn pick_starts(axes: &[Vec<toml::Value>], points: usize) -> Result<Vec<Vec<usize>>, String> {
    // count every combination
    let mut total: usize = 1;
    for values in axes {
        total = total
            .checked_mul(values.len())
            .ok_or("Too many combinations, use bigger steps")?;
    }

    // never picks the same one twice
    let picked = rand::seq::index::sample(&mut rand::rng(), total, points.min(total));

    let mut starts = Vec::with_capacity(picked.len());
    for mut number in picked {
        // turn the number into one index per param
        let mut start = Vec::with_capacity(axes.len());
        for values in axes {
            start.push(number % values.len());
            number /= values.len();
        }
        starts.push(start);
    }

    Ok(starts)
}

// gradient descent from one start
fn descend(
    job: &GradientJob,
    start: &[usize],
    error_at: &mut dyn FnMut(&[usize]) -> PyResult<f64>, // tests a point
    on_iteration: &mut dyn FnMut(usize),
) -> PyResult<()> {
    let mut point = start.to_vec();
    let mut error = error_at(&point)?;
    let mut alpha = job.settings.alpha;

    for i in 0..job.settings.max_iterations {
        on_iteration(i);

        // stop at the bottom
        let slopes = find_slopes(job, &point, error, error_at)?;
        let Some(next) = take_step(job, &point, &slopes, alpha) else {
            break;
        };

        // keep it if it's better
        let next_error = error_at(&next)?;
        if next_error < error {
            point = next;
            error = next_error;
        } else {
            alpha /= 2.0; // went too far
        }
    }

    Ok(())
}

// slope of the error along every param, 0 = can't improve
fn find_slopes(
    job: &GradientJob,
    point: &[usize],
    error: f64, // error at the point
    error_at: &mut dyn FnMut(&[usize]) -> PyResult<f64>,
) -> PyResult<Vec<f64>> {
    let mut slopes = vec![0.0; point.len()];

    // for every param
    for (axis, values) in job.axes.iter().enumerate() {
        let mut best = error;

        // try one step down and one step up
        for direction in [-1.0, 1.0] {
            let index = point[axis] as f64 + direction;
            if index < 0.0 || index >= values.len() as f64 {
                continue;
            }

            let mut neighbour = point.to_vec();
            neighbour[axis] = index as usize;

            // keep the side that drops the most
            let neighbour_error = error_at(&neighbour)?;
            if neighbour_error < best {
                best = neighbour_error;
                slopes[axis] = direction * (best - error) * (values.len() - 1) as f64;
            }
        }
    }

    Ok(slopes)
}

// move downhill, none if it's flat
fn take_step(
    job: &GradientJob,
    point: &[usize],
    slopes: &[f64],
    alpha: f64, // 0.1 = 10% of the range
) -> Option<Vec<usize>> {
    // find the steepest param
    let mut steepest = 0;
    for axis in 1..slopes.len() {
        if slopes[axis].abs() > slopes[steepest].abs() {
            steepest = axis;
        }
    }
    if slopes[steepest] == 0.0 {
        return None;
    }

    let mut next = point.to_vec();
    for (axis, values) in job.axes.iter().enumerate() {
        let last = (values.len() - 1) as f64;

        // the steepest one moves by alpha, the rest by less
        let mut change = (-alpha * slopes[axis] / slopes[steepest].abs() * last).round();

        // always move at least one step
        if axis == steepest && change == 0.0 {
            change = -slopes[axis].signum();
        }
        next[axis] = (point[axis] as f64 + change).clamp(0.0, last) as usize;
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
fn params_at(job: &GradientJob, point: &[usize]) -> toml::Table {
    let mut params = job.params.clone();
    for (axis, name) in job.names.iter().enumerate() {
        params.insert(name.clone(), job.axes[axis][point[axis]].clone());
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

    let mut errors: HashMap<Vec<usize>, f64> = HashMap::new(); // points we already tested
    let mut tested: Vec<toml::Table> = Vec::new();
    let mut results: Vec<VariantResult> = Vec::new();

    Python::attach(|py| -> PyResult<()> {
        let source = std::ffi::CString::new(strategy)?;

        // test a point, only once
        let mut error_at = |point: &[usize]| -> PyResult<f64> {
            if let Some(error) = errors.get(point) {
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

            errors.insert(point.to_vec(), error);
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
