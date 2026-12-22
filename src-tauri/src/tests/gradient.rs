use super::*;
use crate::tests_common::{
    TestDir, assert_close, lock_python, sim, sim_ohlc, worker_args, write_strategy,
};
use std::collections::HashSet;

fn settings(max_iterations: usize) -> GradientSettings {
    GradientSettings {
        max_iterations,
        points: 1,
        refinements: 0,
    }
}

// a param with no bounds
fn int_axis(name: &str, start: f64, step: f64) -> SearchAxis {
    SearchAxis {
        name: name.to_string(),
        kind: ParamKind::Int,
        start,
        step,
        finest: 1.0,
        low: f64::NEG_INFINITY,
        high: f64::INFINITY,
    }
}

fn job(axes: Vec<SearchAxis>, max_iterations: usize) -> GradientJob {
    GradientJob {
        target: Target::MedianEquity,
        settings: settings(max_iterations),
        params: toml::from_str("fixed = 5").unwrap(),
        starts: vec![axes.iter().map(|a| a.start).collect()],
        axes,
        sim_count: 1,
    }
}

// descend and return the points it tested, in order
fn tested_points(job: &GradientJob, error: fn(&[f64]) -> f64) -> Vec<Vec<f64>> {
    let mut tested = Vec::new();
    descend(
        job,
        &job.starts[0],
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

// ---------- setting up ----------

#[test]
fn whole_numbers_start_with_a_quarter_and_stay_positive() {
    let axis = search_axis("a", &toml::Value::Integer(10), 3).unwrap();
    assert_eq!((axis.kind, axis.start, axis.step, axis.finest), (ParamKind::Int, 10.0, 3.0, 1.0));
    assert_eq!((axis.low, axis.high), (1.0, f64::INFINITY));

    // negative ones stay negative
    let axis = search_axis("a", &toml::Value::Integer(-8), 3).unwrap();
    assert_eq!((axis.step, axis.low, axis.high), (2.0, f64::NEG_INFINITY, -1.0));
}

#[test]
fn decimals_halve_their_first_step_for_each_refinement() {
    let axis = search_axis("a", &toml::Value::Float(0.37), 2).unwrap();
    assert_close(axis.step, 0.09); // a quarter, one digit
    assert_close(axis.finest, 0.0225);
    assert_close(axis.low, 0.01); // smallest value above 0 it can reach

    // zero can go either way
    let axis = search_axis("a", &toml::Value::Float(0.0), 0).unwrap();
    assert_eq!((axis.step, axis.low, axis.high), (0.1, f64::NEG_INFINITY, f64::INFINITY));
}

#[test]
fn bools_flip_and_text_is_not_searched() {
    let axis = search_axis("a", &toml::Value::Boolean(true), 3).unwrap();
    assert_eq!((axis.start, axis.step, axis.low, axis.high), (1.0, 1.0, 0.0, 1.0));
    assert!(search_axis("a", &toml::Value::String("x".into()), 3).is_none());
}

#[test]
fn job_starts_at_the_properties_values() {
    let defaults = toml::from_str("a = 10\nb = 0.5\nc = \"x\"").unwrap();
    let params = toml::from_str("[a]\n[b]").unwrap();
    let mut settings = settings(5);
    settings.points = 4;

    let job = create_job(&defaults, &StrategyParameters { params }, Target::MedianEquity, &settings, 9).unwrap();

    let names: Vec<&str> = job.axes.iter().map(|a| a.name.as_str()).collect();
    assert_eq!(names, vec!["a", "b"]);
    assert_eq!(job.starts.len(), 4);
    assert_eq!(job.starts[0], vec![10.0, 0.5]);
    assert_eq!(job.params["c"].as_str(), Some("x"));
    assert_eq!(job.sim_count, 9);
}

#[test]
fn job_needs_numbers_it_knows() {
    let defaults: toml::Table = toml::from_str("c = \"x\"").unwrap();
    let make = |params: &str| {
        let params = toml::from_str(params).unwrap();
        create_job(&defaults, &StrategyParameters { params }, Target::MedianEquity, &settings(5), 1).unwrap_err()
    };

    assert!(make("[c]").contains("must be a number"));
    assert!(make("[z]").contains("Unknown parameter z"));
    assert!(make("").contains("Tick at least one"));
}

// ---------- points ----------

#[test]
fn points_snap_to_whole_finest_steps_from_the_start() {
    let mut axis = int_axis("a", 10.0, 3.0);
    axis.low = 1.0;
    assert_eq!(snap(&axis, 12.6), 13.0);
    assert_eq!(snap(&axis, -40.0), 1.0); // never below

    let axis = search_axis("b", &toml::Value::Float(0.37), 2).unwrap();
    assert_close(snap(&axis, 0.38), 0.37); // closer to the start
    assert_close(snap(&axis, 0.385), 0.3925);
}

#[test]
fn random_starts_stay_in_bounds_and_on_the_grid() {
    let axes = vec![
        search_axis("a", &toml::Value::Integer(10), 0).unwrap(),
        search_axis("b", &toml::Value::Boolean(false), 0).unwrap(),
    ];
    let starts = pick_starts(&axes, 200);

    assert_eq!(starts.len(), 200);
    assert_eq!(starts[0], vec![10.0, 0.0]);
    assert!(starts.iter().all(|s| s[0] >= 1.0 && s[0] <= 22.0 && s[0].fract() == 0.0));
    assert!(starts.iter().all(|s| s[1] == 0.0 || s[1] == 1.0));
    assert!(starts.iter().any(|s| s[0] != 10.0)); // not all the same
}

#[test]
fn params_at_a_point_use_the_kind_of_each_param() {
    let mut axes = vec![int_axis("a", 0.0, 1.0), int_axis("b", 0.0, 1.0), int_axis("c", 0.0, 1.0)];
    axes[1].kind = ParamKind::Float;
    axes[2].kind = ParamKind::Bool;
    let params = params_at(&job(axes, 1), &[2.0, 0.25, 1.0]);

    assert_eq!(params["a"].as_integer(), Some(2));
    assert_eq!(params["b"].as_float(), Some(0.25));
    assert_eq!(params["c"].as_bool(), Some(true));
    assert_eq!(params["fixed"].as_integer(), Some(5));
}

// ---------- step sizes ----------

#[test]
fn steps_halve_down_to_the_finest() {
    let mut axes = vec![int_axis("a", 0.0, 5.0), int_axis("b", 0.0, 1.0), int_axis("c", 0.0, 1.0)];
    axes[1].kind = ParamKind::Float;
    axes[1].finest = 0.25;
    axes[2].kind = ParamKind::Bool;
    let job = job(axes, 1);
    let mut steps = vec![5.0, 1.0, 1.0];

    assert!(shrink(&job, &mut steps));
    assert_eq!(steps, vec![3.0, 0.5, 1.0]); // whole numbers stay whole
    assert!(shrink(&job, &mut steps));
    assert!(shrink(&job, &mut steps));
    assert_eq!(steps, vec![1.0, 0.25, 1.0]);
    assert!(!shrink(&job, &mut steps));

    grow(&job, &mut steps);
    assert_eq!(steps, vec![2.0, 0.5, 1.0]); // bools always flip
}

// ---------- slopes ----------

#[test]
fn slope_points_to_the_better_side() {
    let job = job(vec![int_axis("a", 5.0, 1.0)], 1);
    let mut up_is_better = |p: &[f64]| Ok(-p[0]);
    let mut down_is_better = |p: &[f64]| Ok(p[0]);

    assert_eq!(find_slopes(&job, &[5.0], &[2.0], -5.0, &mut up_is_better).unwrap(), vec![-2.0]);
    assert_eq!(find_slopes(&job, &[5.0], &[2.0], 5.0, &mut down_is_better).unwrap(), vec![2.0]);
}

#[test]
fn slope_is_zero_at_the_bottom() {
    let job = job(vec![int_axis("a", 5.0, 1.0)], 1);
    let mut valley = |p: &[f64]| Ok((p[0] - 5.0).powi(2));
    assert_eq!(find_slopes(&job, &[5.0], &[1.0], 0.0, &mut valley).unwrap(), vec![0.0]);
}

#[test]
fn slopes_never_test_past_the_bounds() {
    let mut axis = int_axis("a", 1.0, 1.0);
    axis.low = 1.0;
    let job = job(vec![axis], 1);
    let mut tested = Vec::new();
    let mut error_at = |p: &[f64]| {
        tested.push(p.to_vec());
        Ok(0.0)
    };

    find_slopes(&job, &[1.0], &[4.0], 0.0, &mut error_at).unwrap();

    assert_eq!(tested, vec![vec![5.0]]);
}

// ---------- moving ----------

#[test]
fn flat_slopes_take_no_step() {
    let job = job(vec![int_axis("a", 0.0, 1.0)], 1);
    assert_eq!(take_step(&job, &[2.0], &[1.0], &[0.0], false), None);
}

#[test]
fn the_steepest_param_moves_a_whole_step_and_the_rest_by_less() {
    let job = job(vec![int_axis("a", 0.0, 1.0), int_axis("b", 0.0, 1.0)], 1);
    let next = take_step(&job, &[50.0, 50.0], &[10.0, 10.0], &[-4.0, 2.0], false).unwrap();
    assert_eq!(next, vec![60.0, 45.0]);

    // just the best neighbour
    let next = take_step(&job, &[50.0, 50.0], &[10.0, 10.0], &[-4.0, 2.0], true).unwrap();
    assert_eq!(next, vec![60.0, 50.0]);
}

// ---------- descending ----------

#[test]
fn finds_a_bottom_far_past_the_first_step() {
    // starts at 10 with steps of 3, the best is at 200
    let job = job(vec![int_axis("a", 10.0, 3.0)], 100);
    let tested = tested_points(&job, |p| (p[0] - 200.0).powi(2));
    assert!(tested.contains(&vec![200.0]));
}

#[test]
fn finds_the_bottom_of_a_bowl_in_two_params() {
    let job = job(vec![int_axis("a", 0.0, 2.0), int_axis("b", 40.0, 2.0)], 100);
    let tested = tested_points(&job, |p| (p[0] - 15.0).powi(2) + (p[1] - 4.0).powi(2));
    assert!(tested.contains(&vec![15.0, 4.0]));
}

#[test]
fn zooms_in_on_a_decimal_bottom() {
    let axis = search_axis("a", &toml::Value::Float(1.0), 5).unwrap();
    let finest = axis.finest;
    let job = job(vec![axis], 100);

    let tested = tested_points(&job, |p| (p[0] - 0.4321).powi(2));
    let closest = tested.iter().map(|p| (p[0] - 0.4321).abs()).fold(f64::MAX, f64::min);
    assert!(closest <= finest / 2.0, "{closest}");
}

#[test]
fn keeps_its_sign() {
    let axis = search_axis("a", &toml::Value::Integer(2), 0).unwrap();
    let tested = tested_points(&job(vec![axis], 50), |p| (p[0] + 50.0).powi(2));
    assert!(tested.iter().all(|p| p[0] >= 1.0));
    assert!(tested.contains(&vec![1.0]));
}

#[test]
fn a_flat_error_stops_after_the_neighbours() {
    let tested = tested_points(&job(vec![int_axis("a", 10.0, 1.0)], 100), |_| 1.0);
    assert_eq!(tested, vec![vec![10.0], vec![9.0], vec![11.0]]);
}

#[test]
fn never_runs_more_than_the_max_iterations() {
    let job = job(vec![int_axis("a", 0.0, 1.0)], 3);
    let mut iterations = Vec::new();

    let mut error_at = |p: &[f64]| Ok(-p[0]);
    descend(&job, &[0.0], &mut error_at, &mut |i| iterations.push(i)).unwrap();

    assert_eq!(iterations, vec![0, 1, 2]);
}

#[test]
fn zero_iterations_only_tests_the_start() {
    let tested = tested_points(&job(vec![int_axis("a", 3.0, 1.0)], 0), |_| 1.0);
    assert_eq!(tested, vec![vec![3.0]]);
}

#[test]
fn an_error_of_the_strategy_stops_the_search() {
    let mut error_at = |_: &[f64]| Err(pyo3::exceptions::PyValueError::new_err("broken"));
    let job = job(vec![int_axis("a", 0.0, 1.0)], 5);
    assert!(descend(&job, &[0.0], &mut error_at, &mut |_| {}).is_err());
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

// ---------- worker ----------

#[test]
fn gradient_worker_finds_the_best_size_and_tests_points_once() {
    let _lock = lock_python();
    let dir = TestDir::new();
    let temp = dir.0.join("temp");
    std::fs::create_dir(&temp).unwrap();

    // price goes up, buys the most at p0 = 5
    let code = "def evaluate(ctx):\n    quantity = 10 - abs(ctx.params['p0'] - 5)\n    if ctx.t > 0 or quantity <= 0:\n        return []\n    return [{'ticker': 'AAA', 'side': 'buy', 'quantity': quantity}]";
    let bars = [(10.0, 10.0), (10.0, 10.0), (20.0, 20.0)];
    let mut job = job(vec![int_axis("p0", 1.0, 1.0)], 20);
    job.starts = vec![vec![1.0], vec![9.0]]; // both reach the same points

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
    assert_close(best, 1100.0);
    assert_eq!(std::fs::read_to_string(temp.join("progress_0")).unwrap(), "40");
}

#[test]
fn gradient_worker_checks_its_args() {
    assert!(gradient_worker_main(&[]).unwrap_err().starts_with("usage"));

    let error = gradient_worker_main(&["dir".into(), "x".into()]).unwrap_err();
    assert_eq!(error, "process must be a number");
}
