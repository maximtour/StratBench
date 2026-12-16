use super::*;
use crate::processes::{cancel_run, reset_cancel};
use crate::tests_common::{
    TestDir, assert_close, lock_cancel, lock_python, ohlc, sim, sim_ohlc, worker_args,
    write_strategy,
};

fn table(text: &str) -> toml::Table {
    toml::from_str(text).unwrap()
}

fn range(min: &str, max: &str, step: &str) -> toml::Value {
    let text = format!("range = {{ min = {min}, max = {max}, step = {step} }}");
    toml::Value::Table(table(&text))
}

// params to search from (name, min, max, step)
fn search(ranges: &[(&str, &str, &str, &str)]) -> StrategyParameters {
    let mut params = toml::Table::new();
    for (name, min, max, step) in ranges {
        params.insert(name.to_string(), range(min, max, step));
    }
    StrategyParameters { params }
}

fn path(final_equity: f64, sharpe: Option<f64>, max_drawdown: f64, trades: usize) -> PathResult {
    PathResult {
        final_equity,
        sharpe,
        max_drawdown,
        trades,
    }
}

fn floats(min: &str, max: &str, step: &str) -> Vec<f64> {
    range_values(&range(min, max, step)["range"])
}

// ---------- ranges ----------

#[test]
fn a_range_includes_both_ends() {
    assert_eq!(floats("1", "5", "2"), vec![1.0, 3.0, 5.0]);
}

#[test]
fn a_range_stops_before_the_max_if_the_step_does_not_fit() {
    assert_eq!(floats("1", "6", "2"), vec![1.0, 3.0, 5.0]);
}

#[test]
fn a_range_has_no_float_errors() {
    assert_eq!(floats("0.1", "0.5", "0.1"), vec![0.1, 0.2, 0.3, 0.4, 0.5]);
    assert_eq!(floats("0", "0.3", "0.1"), vec![0.0, 0.1, 0.2, 0.3]); // 0.3 / 0.1 is below 3
}

#[test]
fn a_range_can_be_one_value() {
    assert_eq!(floats("3", "3", "1"), vec![3.0]);
    assert_eq!(floats("3", "4", "10"), vec![3.0]); // step is too big
}

#[test]
fn a_range_can_be_negative() {
    assert_eq!(floats("-1", "1", "1"), vec![-1.0, 0.0, 1.0]);
}

#[test]
fn values_use_the_type_of_the_manifest() {
    let setting = range("0", "1", "1");

    let ints = setting_values(&setting, &toml::Value::Integer(5));
    let floats = setting_values(&setting, &toml::Value::Float(5.0));
    let bools = setting_values(&setting, &toml::Value::Boolean(true));

    assert_eq!(ints, vec![toml::Value::Integer(0), toml::Value::Integer(1)]);
    assert_eq!(floats, vec![toml::Value::Float(0.0), toml::Value::Float(1.0)]);
    assert_eq!(bools, vec![toml::Value::Boolean(false), toml::Value::Boolean(true)]);
}

// ---------- variants ----------

#[test]
fn variants_are_every_combination() {
    let defaults = table("a = 0\nb = 0\nfixed = \"x\"");
    let params = search(&[("a", "1", "2", "1"), ("b", "10", "30", "10")]);

    let (variants, searched) = create_variants(&defaults, &params);

    let pairs: Vec<_> = variants
        .iter()
        .map(|v| (v["a"].as_integer().unwrap(), v["b"].as_integer().unwrap()))
        .collect();
    assert_eq!(pairs, vec![(1, 10), (1, 20), (1, 30), (2, 10), (2, 20), (2, 30)]);
    assert_eq!(searched, vec!["a", "b"]);
    assert!(variants.iter().all(|v| v["fixed"].as_str() == Some("x")));
}

#[test]
fn a_param_with_one_value_is_set_but_not_searched() {
    let (variants, searched) = create_variants(&table("a = 0"), &search(&[("a", "7", "7", "1")]));

    assert_eq!(variants.len(), 1);
    assert_eq!(variants[0]["a"].as_integer(), Some(7));
    assert!(searched.is_empty());
}

#[test]
fn nothing_to_search_is_the_manifest_params() {
    let defaults = table("a = 3");
    let (variants, searched) = create_variants(&defaults, &search(&[]));

    assert_eq!(variants, vec![defaults]);
    assert!(searched.is_empty());
}

// ---------- chunks ----------

// (start, end, sims) of every chunk
fn chunks(variants: usize, processes: usize) -> Vec<(usize, usize, usize)> {
    let dir = TestDir::new();
    let count = save_chunks(&dir.0, variants, 5, processes).unwrap();

    let mut chunks = Vec::new();
    for process in 0..count {
        chunks.push(load_msgpack(&dir.0.join(format!("chunk_{process}.msgpack"))).unwrap());
    }
    chunks
}

#[test]
fn chunks_cover_every_variant_once() {
    for variants in 1..20 {
        for processes in 1..10 {
            let mut next = 0;
            for (start, end, sims) in chunks(variants, processes) {
                assert_eq!((start, sims), (next, 5));
                assert!(end > start, "empty chunk");
                next = end;
            }
            assert_eq!(next, variants, "{variants} variants on {processes}");
        }
    }
}

#[test]
fn there_are_never_more_chunks_than_processes_or_variants() {
    assert_eq!(chunks(2, 8).len(), 2);
    assert!(chunks(9, 4).len() <= 4);
}

// ---------- one path ----------

#[test]
fn path_result_of_a_winning_path() {
    let result = path_result(&[100.0, 110.0, 132.0], 4);

    // returns are 10% and 20%
    let deviation = 0.005_f64.sqrt();
    assert_eq!(result.final_equity, 132.0);
    assert_eq!(result.max_drawdown, 0.0);
    assert_eq!(result.trades, 4);
    assert_close(result.sharpe.unwrap(), 0.15 / deviation);
}

#[test]
fn drawdown_is_the_worst_fall_from_a_peak() {
    // 200 to 100 is worse than 400 to 300
    let result = path_result(&[100.0, 200.0, 100.0, 400.0, 300.0], 0);
    assert_close(result.max_drawdown, 0.5);
}

#[test]
fn drawdown_starts_at_the_starting_capital() {
    assert_close(path_result(&[100.0, 80.0, 90.0], 0).max_drawdown, 0.2);
}

#[test]
fn a_path_that_never_moves_has_no_sharpe() {
    let result = path_result(&[100.0, 100.0, 100.0], 0);
    assert_eq!(result.sharpe, None);
    assert_eq!(result.max_drawdown, 0.0);
}

#[test]
fn a_ruined_path_has_no_sharpe() {
    for equity in [[100.0, 0.0, 0.0], [100.0, 110.0, 0.0], [100.0, 110.0, -50.0]] {
        let result = path_result(&equity, 1);
        assert_eq!(result.sharpe, None);
        assert!(result.max_drawdown >= 1.0);
    }
}

#[test]
fn a_path_too_short_for_a_deviation_has_no_sharpe() {
    assert_eq!(path_result(&[100.0], 0).sharpe, None);
    assert_eq!(path_result(&[100.0, 110.0], 0).sharpe, None);
}

// ---------- all paths ----------

#[test]
fn quantile_of_known_lists() {
    let values = [1.0, 2.0, 3.0, 4.0];
    assert_eq!(quantile(&values, 0.0), 1.0);
    assert_eq!(quantile(&values, 0.5), 2.5); // between two values
    assert_eq!(quantile(&values, 1.0), 4.0);
    assert_eq!(quantile(&[7.0], 0.95), 7.0);
}

#[test]
fn variant_result_sums_up_the_paths() {
    // not sorted on purpose
    let paths = [
        path(120.0, Some(0.3), 0.1, 6),
        path(90.0, Some(-0.1), 0.4, 2),
        path(110.0, Some(0.2), 0.2, 4),
    ];

    let result = variant_result(&paths, 100.0);

    assert_eq!(result.median_equity, 110.0);
    assert_close(result.p5_equity, 92.0);
    assert_eq!(result.median_sharpe, Some(0.2));
    assert_eq!(result.median_drawdown, 0.2);
    assert_close(result.p95_drawdown, 0.38);
    assert_eq!(result.median_trades, 4.0);
    assert_close(result.loss_rate, 1.0 / 3.0);
    assert_eq!(result.ruin_rate, 0.0);
}

#[test]
fn ending_at_the_start_is_not_a_loss() {
    let result = variant_result(&[path(100.0, None, 0.0, 0)], 100.0);
    assert_eq!(result.loss_rate, 0.0);
    assert_eq!(result.median_sharpe, Some(0.0)); // nothing moved
}

#[test]
fn ruined_paths_have_the_worst_sharpe() {
    let good = path(120.0, Some(0.3), 0.1, 1);
    let ruined = path(0.0, None, 1.0, 1);

    let one_of_three = variant_result(&[good.clone(), ruined.clone(), good.clone()], 100.0);
    assert_eq!(one_of_three.median_sharpe, Some(0.3));
    assert_close(one_of_three.ruin_rate, 1.0 / 3.0);

    // half or more has no median
    let half = variant_result(&[good, ruined.clone()], 100.0);
    assert_eq!(half.median_sharpe, None);
    assert_eq!(half.ruin_rate, 0.5);

    assert_eq!(variant_result(&[ruined], 100.0).median_sharpe, None);
}

// ---------- files ----------

#[test]
fn temp_folder_deletes_itself() {
    let dir = TestDir::new();
    let path = dir.0.join("temp");
    std::fs::create_dir(&path).unwrap();
    std::fs::write(path.join("file"), "x").unwrap();

    drop(TempDir(path.clone()));

    assert!(!path.exists());
}

#[test]
fn saves_sorted_tickers_and_every_path() {
    let _lock = lock_cancel();
    reset_cancel();
    let dir = TestDir::new();
    let series = HashMap::from([
        ("BBB".to_string(), ohlc(&[1.0, 2.0, 3.0])),
        ("AAA".to_string(), ohlc(&[1.0, 2.0, 3.0])),
    ]);

    save_paths(&dir.0, &series, 2, 4, &Sampling::default()).unwrap();

    let tickers: Vec<String> = load_msgpack(&dir.0.join("tickers.msgpack")).unwrap();
    assert_eq!(tickers, vec!["AAA", "BBB"]);
    for i in 0..2 {
        let path: HashMap<String, SimSeries> =
            load_msgpack(&dir.0.join(format!("path_{i}.msgpack"))).unwrap();
        assert_eq!(path["AAA"].len(), 5);
    }
}

#[test]
fn saving_paths_needs_data() {
    let _lock = lock_cancel();
    reset_cancel();
    let dir = TestDir::new();
    let error = save_paths(&dir.0, &HashMap::new(), 1, 4, &Sampling::default()).unwrap_err();
    assert!(error.contains("at least 2 rows"), "{error}");
}

#[test]
fn saving_paths_stops_when_cancelled() {
    let _lock = lock_cancel();
    cancel_run();
    let dir = TestDir::new();
    let series = HashMap::from([("AAA".to_string(), ohlc(&[1.0, 2.0]))]);

    let result = save_paths(&dir.0, &series, 5, 4, &Sampling::default());
    reset_cancel();

    assert_eq!(result, Err("Cancelled".to_string()));
    assert!(!dir.0.join("path_0.msgpack").exists());
}

// collect a search, variants split over 2 workers
// the last variant ends with the most money
fn collect(variants: &[toml::Table], searched: &[&str], target: Target) -> SearchResults {
    let dir = TestDir::new();
    let mut results = Vec::new();
    for i in 0..variants.len() {
        results.push(variant_result(&[path(i as f64, None, 0.0, 0)], 0.0));
    }
    let (first, second) = results.split_at(variants.len().div_ceil(2));
    save_msgpack(&dir.0.join("results_0.msgpack"), &first).unwrap();
    save_msgpack(&dir.0.join("results_1.msgpack"), &second).unwrap();

    let searched: Vec<String> = searched.iter().map(|s| s.to_string()).collect();
    collect_search(&dir.0, 2, variants, &searched, target).unwrap()
}

fn search_json(variants: &[toml::Table], searched: &[&str]) -> serde_json::Value {
    collect(variants, searched, Target::MedianEquity).search
}

#[test]
fn the_best_variant_comes_from_the_target() {
    let variants = [table("a = 1"), table("a = 2"), table("a = 3")];

    let most_money = collect(&variants, &["a"], Target::MedianEquity);
    assert_eq!(most_money.best, variants[2]);
    assert_eq!(most_money.result.median_equity, 2.0);

    // all the same, keep the first
    let tied = collect(&variants, &["a"], Target::RuinRate);
    assert_eq!(tied.best, variants[0]);
    assert_eq!(tied.result.median_equity, 0.0);
}

#[test]
fn search_json_has_one_level_per_param() {
    let defaults = table("a = 0\nb = 0.0\nc = false");
    let params = search(&[("a", "1", "2", "1"), ("b", "0.5", "1.0", "0.5"), ("c", "0", "1", "1")]);
    let (variants, _) = create_variants(&defaults, &params);

    let json = search_json(&variants, &["a", "b", "c"]);

    assert_eq!(json["params"], serde_json::json!(["a", "b", "c"]));
    assert_eq!(json["results"]["1"]["0.5"]["false"]["median_equity"], 0.0);
    assert_eq!(json["results"]["1"]["1.0"]["true"]["median_equity"], 3.0);
    assert_eq!(json["results"]["2"]["1.0"]["true"]["median_equity"], 7.0);
}

#[test]
fn search_json_without_params_is_one_result() {
    let json = search_json(&[table("a = 1")], &[]);
    assert_eq!(json["results"]["median_equity"], 0.0);
}

#[test]
fn search_json_keys_have_no_extra_quotes() {
    let json = search_json(&[table("mode = \"fast\"")], &["mode"]);
    assert!(json["results"]["fast"].is_object(), "{json}");
}

// ---------- worker ----------

// run a search worker with sizes 1 and 2 over one path
fn run_worker(code: &str) -> Result<Vec<VariantResult>, String> {
    let _lock = lock_python();
    let dir = TestDir::new();
    let temp = dir.0.join("temp");
    std::fs::create_dir(&temp).unwrap();
    write_strategy(&dir.0, code);

    let bars = [(10.0, 10.0), (10.0, 10.0), (20.0, 20.0)];
    save_variants(&temp, &[table("size = 1"), table("size = 2")]).unwrap();
    save_msgpack(&temp.join("tickers.msgpack"), &vec!["AAA"]).unwrap();
    save_msgpack(&temp.join("path_0.msgpack"), &sim("AAA", sim_ohlc(&bars))).unwrap();
    save_chunks(&temp, 2, 1, 1).unwrap();

    search_worker_main(&worker_args(&temp, "0"))?;

    assert_eq!(std::fs::read_to_string(temp.join("progress_0")).unwrap(), "2");
    load_msgpack(&temp.join("results_0.msgpack"))
}

#[test]
fn search_worker_runs_every_variant_with_its_params() {
    // buy at 10, ends at 20
    let code = "def evaluate(ctx):\n    if ctx.t > 0:\n        return []\n    return [{'ticker': 'AAA', 'side': 'buy', 'quantity': ctx.params['size']}]";
    let results = run_worker(code).unwrap();

    assert_eq!(results.len(), 2);
    assert_eq!(results[0].median_equity, 1010.0);
    assert_eq!(results[1].median_equity, 1020.0);
    assert_eq!(results[0].median_trades, 1.0);
}

#[test]
fn search_worker_fails_when_the_strategy_does() {
    let error = run_worker("def evaluate(ctx):\n    return ctx.params['nope']").unwrap_err();
    assert!(error.contains("nope"), "{error}");
}

#[test]
fn search_worker_checks_its_args() {
    assert!(search_worker_main(&[]).unwrap_err().starts_with("usage"));
    let dir = TestDir::new();
    assert!(search_worker_main(&worker_args(&dir.0.join("temp"), "0")).is_err());
}
