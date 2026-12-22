use super::*;
use crate::tests_common::{
    TestDir, assert_close, bar, lock_python, ohlc, points, sim, sim_ohlc, strategy, worker_args,
    write_strategy,
};
use tauri::Manager;
use tauri::async_runtime::block_on;
use tauri::test::{MockRuntime, mock_app};

// context of aaa (ohlc) and bbb (values)
fn context() -> Context {
    Python::initialize();
    let mut paths = sim("AAA", sim_ohlc(&[(10.0, 11.0), (20.0, 21.0)]));
    paths.insert("BBB".into(), SimSeries::Value(vec![5.0, 6.0]));

    Context {
        params: Python::attach(|py| PyDict::new(py).unbind()),
        tickers: vec!["AAA".into(), "BBB".into()],
        t: 0,
        cash: 1000.0,
        equity: 1000.0,
        positions: vec![0.0, 0.0],
        sim: paths,
    }
}

fn order(ticker: &str, side: Side, quantity: f64) -> Order {
    Order {
        ticker: ticker.into(),
        side,
        quantity,
    }
}

// fill orders on bar 1 with 1000 cash
fn fill(orders: &[Order], settings: &ExecutionSettings) -> PyResult<(Account, Vec<Fill>)> {
    let mut account = Account::new(1000.0, 2);
    let mut fills = Vec::new();
    fill_orders(orders, &context(), &mut account, settings, 1, &mut fills)?;
    Ok((account, fills))
}

// run evaluate(ctx) and read its orders
fn evaluate(body: &str) -> PyResult<Vec<Order>> {
    let _lock = lock_python();
    let code = std::ffi::CString::new(format!("def evaluate(ctx):\n    {body}")).unwrap();
    Python::attach(|py| {
        let module = PyModule::from_code(py, &code, c"test.py", c"test_evaluate")?;
        execute(&module.getattr("evaluate")?, &Bound::new(py, context())?)
    })
}

// run a whole worker over some paths of aaa
fn run(code: &str, paths: &[&[(f64, f64)]]) -> Result<RunResults, String> {
    let _lock = lock_python();
    let dir = TestDir::new();
    let sims: Vec<_> = paths.iter().map(|bars| sim("AAA", sim_ohlc(bars))).collect();

    write_strategy(&dir.0, code);
    save_msgpack(&dir.0.join("tickers.msgpack"), &vec!["AAA"]).unwrap();
    save_sims(&dir.0.join("chunk_0.msgpack"), &sims).unwrap();

    worker_main(&worker_args(&dir.0, "0"))?;

    let done = std::fs::read_to_string(dir.0.join("progress_0")).unwrap();
    assert_eq!(done, paths.len().to_string());
    load_msgpack(&dir.0.join("results_0.msgpack"))
}

fn app() -> tauri::App<MockRuntime> {
    let app = mock_app();
    app.manage(AppData::default());
    app
}

// ---------- making paths ----------

#[test]
fn ohlc_path_starts_at_the_last_real_bar() {
    let bars = [bar(10.0, 12.0, 9.0, 11.0), bar(11.0, 14.0, 10.0, 13.0)];
    let path = generate_ohlcv_sim(&bars, &[]);

    assert_eq!(path.len(), 1);
    assert_eq!((path[0].open, path[0].high, path[0].low, path[0].close), (11.0, 14.0, 10.0, 13.0));
}

#[test]
fn ohlc_path_keeps_the_returns_of_the_real_days() {
    // day 1 goes up 10%, day 2 goes down 50%
    let bars = [
        bar(100.0, 100.0, 100.0, 100.0),
        bar(105.0, 120.0, 90.0, 110.0),
        bar(100.0, 110.0, 50.0, 55.0),
    ];

    let path = generate_ohlcv_sim(&bars, &[1, 1, 2]);

    assert_close(path[1].open, 55.0 * 1.05);
    assert_close(path[1].high, 55.0 * 1.2);
    assert_close(path[1].low, 55.0 * 0.9);
    assert_close(path[1].close, 55.0 * 1.1);
    assert_close(path[2].close, 55.0 * 1.21);
    assert_close(path[3].close, 55.0 * 1.21 * 0.5);
}

#[test]
fn ohlc_path_does_not_scale_the_volume() {
    let bars = [bar(1.0, 1.0, 1.0, 1.0), bar(100.0, 100.0, 100.0, 100.0)];
    let path = generate_ohlcv_sim(&bars, &[1, 1]);
    assert!(path.iter().all(|b| b.volume == 10.0));
}

#[test]
fn value_path_adds_the_real_changes() {
    // changes are +3 and -5
    let path = generate_value_sim(&points(&[0.0, 3.0, -2.0]), &[1, 2, 2]);
    assert_eq!(path, vec![-2.0, 1.0, -4.0, -9.0]);
}

#[test]
fn value_path_without_days_is_the_last_value() {
    assert_eq!(generate_value_sim(&points(&[1.0, 7.0]), &[]), vec![7.0]);
}

#[test]
fn sims_have_every_path_ticker_and_step() {
    let series = HashMap::from([
        ("AAA".to_string(), ohlc(&[1.0, 2.0, 3.0])),
        ("BBB".to_string(), Series::Value(points(&[1.0, 2.0, 3.0]))),
    ]);

    let sims = generate_n_sims(&series, 4, 6, &Sampling::default());

    assert_eq!(sims.len(), 4);
    for path in &sims {
        assert!(matches!(path["AAA"], SimSeries::Ohlc(_)));
        assert!(matches!(path["BBB"], SimSeries::Value(_)));
        assert_eq!((path["AAA"].len(), path["BBB"].len()), (7, 7)); // + the starting bar
    }
}

#[test]
fn tickers_of_a_path_share_the_same_days() {
    // bbb is always twice aaa
    let series = HashMap::from([
        ("AAA".to_string(), ohlc(&[1.0, 3.0, 2.0, 5.0, 4.0])),
        ("BBB".to_string(), ohlc(&[2.0, 6.0, 4.0, 10.0, 8.0])),
    ]);

    for path in generate_n_sims(&series, 5, 50, &Sampling::default()) {
        for (a, b) in path["AAA"].levels().iter().zip(path["BBB"].levels()) {
            assert!((b / a - 2.0).abs() < 1e-9);
        }
    }
}

#[test]
fn too_little_data_makes_no_sims() {
    let one_row = HashMap::from([("AAA".to_string(), ohlc(&[1.0]))]);
    assert!(generate_n_sims(&one_row, 3, 5, &Sampling::default()).is_empty());
    assert!(generate_n_sims(&HashMap::new(), 3, 5, &Sampling::default()).is_empty());
}

// ---------- reading orders ----------

#[test]
fn reads_the_orders_of_a_strategy() {
    let orders = evaluate(
        "return [{'ticker': 'AAA', 'side': 'buy', 'quantity': 10}, {'ticker': 'BBB', 'side': 'sell', 'quantity': 0.5}]",
    )
    .unwrap();

    assert_eq!(orders.len(), 2);
    assert_eq!((orders[0].ticker.as_str(), orders[0].side, orders[0].quantity), ("AAA", Side::Buy, 10.0));
    assert_eq!((orders[1].ticker.as_str(), orders[1].side, orders[1].quantity), ("BBB", Side::Sell, 0.5));
}

#[test]
fn no_orders_is_an_empty_list() {
    assert!(evaluate("return []").unwrap().is_empty());
}

#[test]
fn bad_orders_explain_the_right_format() {
    let bad = [
        "pass", // returns none
        "return 5",
        "return [{'ticker': 'AAA'}]",
        "return [{'ticker': 'AAA', 'side': 'hold', 'quantity': 1}]",
        "return [{'ticker': 'AAA', 'side': 'buy', 'quantity': 'all'}]",
    ];
    for body in bad {
        let error = evaluate(body).unwrap_err().to_string();
        assert!(error.contains("must return a list of orders"), "{body}: {error}");
    }
}

#[test]
fn errors_of_the_strategy_are_passed_on() {
    let error = evaluate("return 1 / 0").unwrap_err().to_string();
    assert!(error.contains("ZeroDivisionError"), "{error}");
}

#[test]
fn a_strategy_can_read_its_context() {
    let body = "return [{'ticker': ctx.tickers[0], 'side': 'buy', 'quantity': ctx.history('AAA', 1)[-1].close + ctx.cash}]";
    assert_eq!(evaluate(body).unwrap()[0].quantity, 1011.0);
}

// ---------- filling orders ----------

#[test]
fn a_buy_fills_at_the_open() {
    let (account, fills) = fill(&[order("AAA", Side::Buy, 3.0)], &Default::default()).unwrap();

    assert_eq!(account.cash, 1000.0 - 3.0 * 20.0);
    assert_eq!(account.positions, vec![3.0, 0.0]);
    let f = &fills[0];
    assert_eq!((f.t, f.ticker, f.quantity, f.price, f.commission), (1, 0, 3.0, 20.0, 0.0));
}

#[test]
fn a_sell_without_a_position_goes_short() {
    let (account, fills) = fill(&[order("AAA", Side::Sell, 3.0)], &Default::default()).unwrap();

    assert_eq!(account.cash, 1000.0 + 3.0 * 20.0);
    assert_eq!(account.positions, vec![-3.0, 0.0]);
    assert_eq!(fills[0].quantity, -3.0);
}

#[test]
fn value_tickers_fill_at_the_value() {
    let (account, fills) = fill(&[order("BBB", Side::Buy, 2.0)], &Default::default()).unwrap();
    assert_eq!((fills[0].ticker, fills[0].price), (1, 6.0));
    assert_eq!(account.positions, vec![0.0, 2.0]);
}

#[test]
fn slippage_is_always_against_us() {
    let settings = ExecutionSettings {
        slippage_bps: 100.0, // 1%
        ..Default::default()
    };
    let orders = [order("AAA", Side::Buy, 1.0), order("AAA", Side::Sell, 1.0)];

    let (account, fills) = fill(&orders, &settings).unwrap();

    assert_close(fills[0].price, 20.2);
    assert_close(fills[1].price, 19.8);
    assert_close(account.cash, 999.6);
}

#[test]
fn commission_is_flat_plus_a_share_of_the_trade() {
    let settings = ExecutionSettings {
        commission_per_order: 1.5,
        commission_bps: 50.0, // 0.5%
        ..Default::default()
    };
    let orders = [order("AAA", Side::Buy, 10.0), order("AAA", Side::Sell, 10.0)];

    let (account, fills) = fill(&orders, &settings).unwrap();

    // 1.5 + 0.5% of 200, paid both ways
    assert_close(fills[0].commission, 2.5);
    assert_close(fills[1].commission, 2.5);
    assert_close(account.cash, 995.0);
}

#[test]
fn quantities_round_towards_zero() {
    let orders = [order("AAA", Side::Buy, 2.9), order("BBB", Side::Sell, 2.9)];
    let (account, _) = fill(&orders, &Default::default()).unwrap();
    assert_eq!(account.positions, vec![2.0, -2.0]);
}

#[test]
fn an_order_that_rounds_to_zero_is_skipped() {
    let settings = ExecutionSettings {
        commission_per_order: 5.0,
        ..Default::default()
    };
    let (account, fills) = fill(&[order("AAA", Side::Buy, 0.9)], &settings).unwrap();

    assert!(fills.is_empty());
    assert_eq!(account.cash, 1000.0); // no fee
}

#[test]
fn fractional_quantities_are_kept_when_allowed() {
    let settings = ExecutionSettings {
        allow_fractional: true,
        ..Default::default()
    };
    let (account, _) = fill(&[order("AAA", Side::Buy, 0.25)], &settings).unwrap();
    assert_eq!(account.positions[0], 0.25);
    assert_eq!(account.cash, 995.0);
}

#[test]
fn zero_and_negative_quantities_are_an_error() {
    for quantity in [0.0, -1.0] {
        let error = fill(&[order("AAA", Side::Buy, quantity)], &Default::default()).unwrap_err();
        assert!(error.to_string().contains("must be > 0"), "{error}");
    }
}

#[test]
fn quantities_that_are_not_finite_are_an_error() {
    for quantity in [f64::NAN, f64::INFINITY] {
        assert!(fill(&[order("AAA", Side::Buy, quantity)], &Default::default()).is_err());
    }
}

#[test]
fn an_unknown_ticker_is_an_error() {
    let error = fill(&[order("ZZZ", Side::Buy, 1.0)], &Default::default()).unwrap_err();
    assert!(error.to_string().contains("unknown ticker ZZZ"), "{error}");
}

#[test]
fn cash_can_go_below_zero() {
    let (account, _) = fill(&[order("AAA", Side::Buy, 100.0)], &Default::default()).unwrap();
    assert_eq!(account.cash, -1000.0);
}

#[test]
fn several_orders_add_up() {
    let orders = [order("AAA", Side::Buy, 5.0), order("AAA", Side::Sell, 8.0)];
    let (account, fills) = fill(&orders, &Default::default()).unwrap();

    assert_eq!(account.positions[0], -3.0);
    assert_eq!(fills.len(), 2);
}

// ---------- account value ----------

#[test]
fn account_value_uses_the_closes() {
    let ctx = context();
    let account = Account {
        cash: 100.0,
        positions: vec![2.0, -3.0],
    };
    // 2 * 21 - 3 * 6
    assert_eq!(value_account(&account, &ctx.sim, &ctx.tickers, 1), 124.0);
}

#[test]
fn a_flat_account_is_worth_its_cash() {
    let ctx = context();
    let account = Account::new(50.0, 2);
    assert_eq!(value_account(&account, &ctx.sim, &ctx.tickers, 0), 50.0);
}

// ---------- worker ----------

const BARS: &[(f64, f64)] = &[(10.0, 11.0), (12.0, 13.0), (14.0, 15.0)];

#[test]
fn orders_fill_on_the_bar_after_the_decision() {
    let code = "def evaluate(ctx):\n    return [{'ticker': 'AAA', 'side': 'buy', 'quantity': ctx.params['size']}]";
    let results = run(code, &[BARS]).unwrap();

    // no decision on the last bar, nothing to fill on
    let fills: Vec<_> = results.sims[0].iter().map(|f| (f.t, f.price, f.quantity)).collect();
    assert_eq!(fills, vec![(1, 12.0, 2.0), (2, 14.0, 2.0)]);
    assert_eq!(results.map, vec!["AAA"]);
    assert_eq!(results.starting_capital, 1000.0);
}

#[test]
fn every_path_starts_with_a_new_account() {
    // only buys if it's flat with all its cash
    let code = "def evaluate(ctx):\n    if ctx.position('AAA') != 0 or ctx.cash != 1000 or ctx.equity != 1000:\n        return []\n    return [{'ticker': 'AAA', 'side': 'buy', 'quantity': 1}]";
    let results = run(code, &[BARS, BARS, BARS]).unwrap();

    assert_eq!(results.sims.len(), 3);
    assert!(results.sims.iter().all(|fills| fills.len() == 1));
}

#[test]
fn equity_moves_with_the_close() {
    // bought 1 at 12, the close is 13
    let code = "def evaluate(ctx):\n    if ctx.t == 0:\n        return [{'ticker': 'AAA', 'side': 'buy', 'quantity': 1}]\n    assert ctx.cash == 988 and ctx.equity == 1001, ctx.equity\n    return []";
    assert!(run(code, &[BARS]).is_ok());
}

#[test]
fn a_strategy_that_crashes_fails_the_worker() {
    let error = run("def evaluate(ctx):\n    raise ValueError('oh no')", &[BARS]).unwrap_err();
    assert!(error.contains("oh no"), "{error}");
}

#[test]
fn code_that_does_not_compile_fails_the_worker() {
    let error = run("def evaluate(ctx:", &[BARS]).unwrap_err();
    assert!(error.contains("SyntaxError"), "{error}");
}

#[test]
fn a_path_with_only_the_starting_bar_has_no_trades() {
    let code = "def evaluate(ctx):\n    raise ValueError('never called')";
    assert!(run(code, &[&BARS[..1]]).unwrap().sims[0].is_empty());
}

#[test]
fn worker_needs_both_args_and_a_number() {
    assert!(worker_main(&[]).unwrap_err().starts_with("usage"));
    assert!(worker_main(&["dir".into()]).unwrap_err().starts_with("usage"));

    let error = worker_main(&["dir".into(), "abc".into()]).unwrap_err();
    assert!(error.contains("process number"), "{error}");
}

#[test]
fn worker_needs_a_run_folder() {
    let dir = TestDir::new();
    assert!(worker_main(&worker_args(&dir.0, "0")).is_err());
}

// ---------- params from the ui ----------

#[test]
fn ui_params_replace_the_manifest_ones() {
    let state = AppData::default();
    *state.strategy.lock().unwrap() = Some(strategy(""));
    let params = toml::from_str("size = 9\nunknown = 1").unwrap();

    let changed = strategy_with_params(&state, &params).unwrap();

    assert_eq!(changed.manifest.params["size"].as_integer(), Some(9));
    assert!(!changed.manifest.params.contains_key("unknown"));

    // the imported one stays the same
    let original = state.strategy.lock().unwrap().clone().unwrap();
    assert_eq!(original.manifest.params["size"].as_integer(), Some(2));
}

#[test]
fn whole_numbers_stay_decimals_for_decimal_params() {
    let mut imported = strategy("");
    imported.manifest.params = toml::from_str("rate = 0.5").unwrap();
    let state = AppData::default();
    *state.strategy.lock().unwrap() = Some(imported);

    // js sends 1.0 as 1
    let changed = strategy_with_params(&state, &toml::from_str("rate = 1").unwrap()).unwrap();

    assert_eq!(changed.manifest.params["rate"], toml::Value::Float(1.0));
}

#[test]
fn params_need_a_strategy() {
    let error = strategy_with_params(&AppData::default(), &toml::Table::new()).unwrap_err();
    assert_eq!(error, "Import a strategy first");
}

// ---------- commands ----------

#[test]
fn get_path_returns_the_series_and_its_prices() {
    let app = app();
    let state = app.state::<AppData>();
    state.sims.lock().unwrap().push(sim("AAA", SimSeries::Value(vec![0.0])));
    state.sims.lock().unwrap().push(sim("AAA", sim_ohlc(BARS)));

    let path = get_path(1, "AAA".into(), app.state()).unwrap();

    assert_eq!((path.index, path.total, path.ticker.as_str()), (1, 2, "AAA"));
    assert_eq!(path.prices, vec![11.0, 13.0, 15.0]);
    assert_eq!(path.series.len(), 3);
}

#[test]
fn get_path_explains_what_is_missing() {
    let app = app();
    let state = app.state::<AppData>();
    state.sims.lock().unwrap().push(sim("AAA", sim_ohlc(BARS)));

    let error = get_path(1, "AAA".into(), app.state()).err().unwrap();
    assert_eq!(error, "no path 1 (there are 1)");

    let error = get_path(0, "ZZZ".into(), app.state()).err().unwrap();
    assert_eq!(error, "no ticker ZZZ in path 0");
}

#[test]
fn monte_carlo_needs_at_least_2_rows() {
    let app = app();
    let state = app.state::<AppData>();
    assert!(block_on(run_monte_carlo(1, 1, Sampling::default(), app.state())).is_err());

    state.series.lock().unwrap().insert("AAA".into(), ohlc(&[1.0]));
    let error = block_on(run_monte_carlo(1, 1, Sampling::default(), app.state())).unwrap_err();
    assert_eq!(error, "Import CSVs with at least 2 rows first");
}

// ---------- summing up a run ----------

fn fill_at(t: usize, quantity: f64, price: f64) -> Fill {
    Fill {
        t,
        ticker: 0,
        quantity,
        price,
        commission: 0.0,
    }
}

// buys 10 at 10 on every path
fn two_paths() -> (RunResults, Vec<HashMap<String, SimSeries>>) {
    let results = RunResults {
        map: vec!["AAA".into()],
        starting_capital: 1000.0,
        sims: vec![vec![fill_at(1, 10.0, 10.0)], vec![fill_at(1, 10.0, 10.0)]],
        ..Default::default()
    };
    let sims = vec![
        sim("AAA", sim_ohlc(&[(10.0, 10.0), (10.0, 10.0), (10.0, 12.0)])),
        sim("AAA", sim_ohlc(&[(10.0, 10.0), (10.0, 10.0), (10.0, 9.0)])),
    ];
    (results, sims)
}

#[test]
fn run_summary_has_the_bands_stats_and_trades() {
    let (results, sims) = two_paths();
    let (run, fills) = summarise_run(results, &sims, "runs/1".into());

    assert_eq!((run.paths, run.steps, run.run_dir.as_str()), (2, 3, "runs/1"));
    assert_eq!(run.bands[2], vec![1000.0, 1000.0, 1005.0]); // median of 1020 and 990
    assert_close(run.stats[0].total_return, 0.02);
    assert_close(run.stats[1].total_return, -0.01);
    assert_eq!((run.trades.count, run.trades.wins), (2, 1));
    assert_eq!(fills.len(), 2); // kept for the trades tab
}

#[test]
fn run_summary_sends_no_fills_or_closes() {
    let (results, sims) = two_paths();
    let (run, _) = summarise_run(results, &sims, String::new());
    let json = serde_json::to_value(&run).unwrap();
    let keys: Vec<&str> = json.as_object().unwrap().keys().map(String::as_str).collect();
    assert!(!keys.contains(&"sims") && !keys.contains(&"closes"), "{keys:?}");
}

#[test]
fn get_fills_returns_one_path_of_the_last_run() {
    let app = app();
    let (results, sims) = two_paths();
    *app.state::<AppData>().fills.lock().unwrap() = summarise_run(results, &sims, String::new()).1;

    let fills = get_fills(1, app.state()).unwrap();
    assert_eq!((fills.len(), fills[0].t), (1, 1));
    assert_eq!(get_fills(2, app.state()).err().unwrap(), "No path 3 in the last run");
}
