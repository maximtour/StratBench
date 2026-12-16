use super::*;
use crate::tests_common::{
    TestDir, assert_close, lock_python, sim, sim_ohlc, worker_args, write_strategy,
};
use std::collections::HashSet;

fn settings(alpha: f64, max_iterations: usize) -> GradientSettings {
    GradientSettings {
        alpha,
        max_iterations,
        points: 1,
    }
}

// whole numbers from 0, one list per param
fn axes(sizes: &[i64]) -> Vec<Vec<toml::Value>> {
    let values = |&size: &i64| (0..size).map(toml::Value::Integer).collect();
    sizes.iter().map(values).collect()
}

fn job(sizes: &[i64], alpha: f64, max_iterations: usize) -> GradientJob {
    GradientJob {
        target: Target::MedianEquity,
        settings: settings(alpha, max_iterations),
        params: toml::from_str("fixed = 5").unwrap(),
        names: (0..sizes.len()).map(|i| format!("p{i}")).collect(),
        axes: axes(sizes),
        starts: vec![vec![0; sizes.len()]],
        sim_count: 1,
    }
}

// descend and return the points it tested, in order
fn tested_points(job: &GradientJob, start: &[usize], error: fn(&[usize]) -> f64) -> Vec<Vec<usize>> {
    let mut tested = Vec::new();
    descend(
        job,
        start,
        &mut |point| {
            tested.push(point.to_vec());
            Ok(error(point))
        },
        &mut |_| {},
    )
    .unwrap();
    tested
}

fn result() -> VariantResult {
    VariantResult {
        median_equity: 1.0,
        p5_equity: 2.0,
        median_sharpe: Some(3.0),
        median_drawdown: 4.0,
        p95_drawdown: 5.0,
        median_trades: 6.0,
        loss_rate: 7.0,
        ruin_rate: 8.0,
    }
}

// ---------- create_job ----------

#[test]
fn job_only_searches_params_with_several_values() {
    let defaults = toml::from_str("a = 1\nb = 2.0\nc = \"x\"").unwrap();
    let params = toml::from_str(
        "[a]\nrange = { min = 1, max = 3, step = 1 }\n[b]\nrange = { min = 7, max = 7, step = 1 }",
    )
    .unwrap();

    let job = create_job(&defaults, &StrategyParameters { params }, Target::MedianEquity, &settings(0.1, 5), 9).unwrap();

    assert_eq!(job.names, vec!["a"]);
    assert_eq!(job.axes[0].len(), 3);
    assert_eq!(job.params["b"], toml::Value::Float(7.0)); // fixed at its one value
    assert_eq!(job.params["c"].as_str(), Some("x"));
    assert_eq!(job.sim_count, 9);
}

// ---------- starting points ----------

#[test]
fn starts_are_different_and_in_range() {
    let starts = pick_starts(&axes(&[3, 4, 5]), 40).unwrap();

    let unique: HashSet<_> = starts.iter().collect();
    assert_eq!(unique.len(), 40);
    assert!(starts.iter().all(|s| s[0] < 3 && s[1] < 4 && s[2] < 5));
}

#[test]
fn asking_for_too_many_starts_gives_every_combination() {
    let starts = pick_starts(&axes(&[2, 3]), 1000).unwrap();
    let unique: HashSet<_> = starts.into_iter().collect();
    assert_eq!(unique.len(), 6);
}

#[test]
fn too_many_combinations_is_an_error() {
    // 2^70 doesn't fit in 64 bits
    let error = pick_starts(&axes(&[2; 70]), 1).unwrap_err();
    assert!(error.contains("Too many combinations"), "{error}");
}

// ---------- slopes ----------

#[test]
fn slope_points_to_the_better_side() {
    let job = job(&[11], 0.1, 1);
    let mut up_is_better = |p: &[usize]| Ok(-(p[0] as f64));
    let mut down_is_better = |p: &[usize]| Ok(p[0] as f64);

    // scaled to the whole range
    assert_eq!(find_slopes(&job, &[5], -5.0, &mut up_is_better).unwrap(), vec![-10.0]);
    assert_eq!(find_slopes(&job, &[5], 5.0, &mut down_is_better).unwrap(), vec![10.0]);
}

#[test]
fn slope_is_zero_at_the_bottom() {
    let job = job(&[11], 0.1, 1);
    let mut valley = |p: &[usize]| Ok((p[0] as f64 - 5.0).powi(2));
    assert_eq!(find_slopes(&job, &[5], 0.0, &mut valley).unwrap(), vec![0.0]);
}

#[test]
fn slope_takes_the_side_that_drops_the_most() {
    let job = job(&[3], 0.1, 1);
    let errors = [1.0, 5.0, 4.0];
    let mut error_at = |p: &[usize]| Ok(errors[p[0]]);
    // down drops by 4, up only by 1
    assert_eq!(find_slopes(&job, &[1], 5.0, &mut error_at).unwrap(), vec![8.0]);
}

#[test]
fn slopes_never_test_outside_the_range() {
    let job = job(&[3, 3], 0.1, 1);
    let mut tested = Vec::new();
    let mut error_at = |p: &[usize]| {
        tested.push(p.to_vec());
        Ok(0.0)
    };

    find_slopes(&job, &[0, 2], 0.0, &mut error_at).unwrap();

    assert_eq!(tested, vec![vec![1, 2], vec![0, 1]]);
}

// ---------- steps ----------

#[test]
fn flat_slopes_take_no_step() {
    assert_eq!(take_step(&job(&[5, 5], 0.1, 1), &[2, 2], &[0.0, 0.0], 0.1), None);
}

#[test]
fn the_steepest_param_moves_by_alpha_and_the_rest_by_less() {
    let job = job(&[101, 101], 0.1, 1);
    let next = take_step(&job, &[50, 50], &[-4.0, 2.0], 0.1).unwrap();
    assert_eq!(next, vec![60, 45]);
}

#[test]
fn a_tiny_alpha_still_moves_one_step() {
    let job = job(&[5], 0.1, 1);
    assert_eq!(take_step(&job, &[2], &[1.0], 1e-9).unwrap(), vec![1]);
    assert_eq!(take_step(&job, &[2], &[-1.0], 1e-9).unwrap(), vec![3]);
}

#[test]
fn a_big_alpha_stays_in_range() {
    let job = job(&[5], 0.1, 1);
    assert_eq!(take_step(&job, &[2], &[1.0], 10.0).unwrap(), vec![0]);
    assert_eq!(take_step(&job, &[2], &[-1.0], 10.0).unwrap(), vec![4]);
}

// ---------- descending ----------

#[test]
fn descends_to_the_bottom_of_a_bowl() {
    let bowl = |p: &[usize]| (p[0] as f64 - 15.0).powi(2) + (p[1] as f64 - 4.0).powi(2);
    for start in [[0, 0], [20, 20], [0, 20], [15, 4]] {
        let tested = tested_points(&job(&[21, 21], 0.2, 100), &start, bowl);
        assert!(tested.contains(&vec![15, 4]), "from {start:?}");
    }
}

#[test]
fn a_flat_error_stops_after_the_neighbours() {
    let tested = tested_points(&job(&[21], 0.2, 100), &[10], |_| 1.0);
    assert_eq!(tested, vec![vec![10], vec![9], vec![11]]);
}

#[test]
fn never_runs_more_than_the_max_iterations() {
    let job = job(&[1000], 0.001, 3);
    let mut iterations = Vec::new();

    let mut error_at = |p: &[usize]| Ok(-(p[0] as f64));
    descend(&job, &[0], &mut error_at, &mut |i| iterations.push(i)).unwrap();

    assert_eq!(iterations, vec![0, 1, 2]);
}

#[test]
fn zero_iterations_only_tests_the_start() {
    let tested = tested_points(&job(&[5], 0.1, 0), &[3], |_| 1.0);
    assert_eq!(tested, vec![vec![3]]);
}

#[test]
fn an_error_of_the_strategy_stops_the_search() {
    let mut error_at = |_: &[usize]| Err(pyo3::exceptions::PyValueError::new_err("broken"));
    assert!(descend(&job(&[5], 0.1, 5), &[0], &mut error_at, &mut |_| {}).is_err());
}

// ---------- target ----------

#[test]
fn lower_error_is_always_better() {
    let r = result();

    // more is better, so they flip
    assert_eq!(target_error(&r, Target::MedianEquity), -1.0);
    assert_eq!(target_error(&r, Target::P5Equity), -2.0);
    assert_eq!(target_error(&r, Target::MedianSharpe), -3.0);

    // less is better
    assert_eq!(target_error(&r, Target::MedianDrawdown), 4.0);
    assert_eq!(target_error(&r, Target::P95Drawdown), 5.0);
    assert_eq!(target_error(&r, Target::LossRate), 7.0);
    assert_eq!(target_error(&r, Target::RuinRate), 8.0);
}

#[test]
fn results_we_cannot_compare_are_the_worst() {
    let ruined = VariantResult {
        median_sharpe: None,
        median_equity: f64::NAN,
        p5_equity: f64::NEG_INFINITY,
        ..result()
    };
    for target in [Target::MedianSharpe, Target::MedianEquity, Target::P5Equity] {
        assert_eq!(target_error(&ruined, target), WORST_ERROR);
    }
}

#[test]
fn params_at_a_point_use_the_values_of_the_axes() {
    let params = params_at(&job(&[3, 5], 0.1, 1), &[2, 4]);

    assert_eq!(params["p0"].as_integer(), Some(2));
    assert_eq!(params["p1"].as_integer(), Some(4));
    assert_eq!(params["fixed"].as_integer(), Some(5));
}

// ---------- worker ----------

#[test]
fn gradient_worker_finds_the_best_size_and_tests_points_once() {
    let _lock = lock_python();
    let dir = TestDir::new();
    let temp = dir.0.join("temp");
    std::fs::create_dir(&temp).unwrap();

    // price goes up, so the biggest size is best
    let code = "def evaluate(ctx):\n    if ctx.t > 0 or ctx.params['p0'] == 0:\n        return []\n    return [{'ticker': 'AAA', 'side': 'buy', 'quantity': ctx.params['p0']}]";
    let bars = [(10.0, 10.0), (10.0, 10.0), (20.0, 20.0)];
    let mut job = job(&[6], 0.2, 20);
    job.starts = vec![vec![0], vec![3]]; // both cross the same points

    write_strategy(&dir.0, code);
    save_msgpack(&temp.join("job.msgpack"), &(&job, 1)).unwrap();
    save_msgpack(&temp.join("tickers.msgpack"), &vec!["AAA"]).unwrap();
    save_msgpack(&temp.join("path_0.msgpack"), &sim("AAA", sim_ohlc(&bars))).unwrap();

    gradient_worker_main(&worker_args(&temp, "0")).unwrap();

    let tested: Vec<toml::Table> = load_msgpack(&temp.join("tested_0.msgpack")).unwrap();
    let results: Vec<VariantResult> = load_msgpack(&temp.join("results_0.msgpack")).unwrap();
    let sizes: HashSet<i64> = tested.iter().map(|p| p["p0"].as_integer().unwrap()).collect();

    assert_eq!(sizes.len(), tested.len()); // no repeats
    assert_eq!(results.len(), tested.len());
    assert!(sizes.contains(&5));
    let best = results.iter().map(|r| r.median_equity).fold(0.0, f64::max);
    assert_close(best, 1050.0);
    assert_eq!(std::fs::read_to_string(temp.join("progress_0")).unwrap(), "40");
}

#[test]
fn gradient_worker_checks_its_args() {
    assert!(gradient_worker_main(&[]).unwrap_err().starts_with("usage"));

    let error = gradient_worker_main(&["dir".into(), "x".into()]).unwrap_err();
    assert_eq!(error, "process must be a number");
}
