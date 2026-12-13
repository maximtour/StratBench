use super::*;
use crate::tests_common::{MANIFEST, bar, manifest, points, sim, sim_ohlc};
use serde_json::json;

// context at bar t, holding 5 aaa and short 3 bbb
fn context(t: usize) -> Context {
    Python::initialize();
    let params = Python::attach(|py| PyDict::new(py).unbind());
    let bars = [(1.0, 1.5), (2.0, 2.5), (3.0, 3.5), (4.0, 4.5)];
    let mut paths = sim("AAA", sim_ohlc(&bars));
    paths.insert("BBB".into(), SimSeries::Value(vec![-1.0, 0.0, 1.0, 2.0]));

    Context {
        params,
        tickers: vec!["AAA".into(), "BBB".into()],
        t,
        cash: 100.0,
        equity: 100.0,
        positions: vec![5.0, -3.0],
        sim: paths,
    }
}

fn opens(bars: &[SimBar]) -> Vec<f64> {
    bars.iter().map(|b| b.open).collect()
}

fn raw_row() -> RawRow {
    RawRow {
        time: "t".into(),
        open: None,
        high: None,
        low: None,
        close: None,
        volume: None,
        value: None,
    }
}

// ---------- series ----------

#[test]
fn ohlc_series_reads_its_bars() {
    let series = Series::Ohlc(vec![bar(1.0, 4.0, 0.5, 2.0), bar(2.0, 5.0, 1.5, 3.0)]);

    assert_eq!(series.len(), 2);
    assert_eq!(series.kind(), "ohlc");
    assert_eq!(series.time(0), Some("2026-01-01"));
    assert_eq!(series.level(1), 3.0); // the close
}

#[test]
fn value_series_reads_its_points() {
    let series = Series::Value(points(&[-1.0, 2.0]));

    assert_eq!(series.len(), 2);
    assert_eq!(series.kind(), "value");
    assert_eq!(series.time(1), Some("t1"));
    assert_eq!(series.level(0), -1.0);
}

#[test]
fn time_past_the_end_is_none() {
    assert_eq!(Series::Ohlc(vec![]).time(0), None);
    assert_eq!(Series::Value(points(&[1.0])).time(1), None);
}

#[test]
fn series_json_has_the_kind_and_rows_the_ui_reads() {
    let json = serde_json::to_value(Series::Value(points(&[1.5]))).unwrap();
    assert_eq!(json, json!({"kind": "value", "rows": [{"time": "t0", "value": 1.5}]}));
}

// ---------- csv rows ----------

#[test]
fn raw_row_keeps_its_ohlc_prices() {
    let row = RawRow {
        open: Some(1.0),
        high: Some(4.0),
        low: Some(0.5),
        close: Some(2.0),
        volume: Some(9.0),
        value: Some(100.0), // ignored
        ..raw_row()
    };

    let bar = row.into_bar(2).unwrap();

    assert_eq!((bar.open, bar.high, bar.low, bar.close), (1.0, 4.0, 0.5, 2.0));
    assert_eq!(bar.volume, 9.0);
}

#[test]
fn raw_row_turns_a_value_into_a_flat_bar() {
    let row = RawRow {
        value: Some(-3.0),
        ..raw_row()
    };

    let bar = row.into_bar(2).unwrap();

    assert_eq!((bar.open, bar.high, bar.low, bar.close), (-3.0, -3.0, -3.0, -3.0));
    assert_eq!(bar.volume, 0.0);
}

#[test]
fn raw_row_needs_every_price() {
    let row = RawRow {
        open: Some(1.0),
        high: Some(2.0),
        low: Some(0.5),
        ..raw_row()
    };
    assert!(row.into_bar(8).unwrap_err().starts_with("line 8: needs either"));
}

#[test]
fn raw_row_needs_a_time() {
    let row = RawRow {
        time: " ".into(),
        value: Some(1.0),
        ..raw_row()
    };
    assert_eq!(row.into_bar(4).unwrap_err(), "line 4: time is empty");
}

// ---------- simulated series ----------

#[test]
fn sim_ohlc_levels_are_the_closes() {
    let series = sim_ohlc(&[(1.0, 2.0), (3.0, 4.0)]);

    assert_eq!(series.levels(), vec![2.0, 4.0]);
    assert_eq!(series.len(), 2);
    assert_eq!(series.bar(1).open, 3.0);
}

#[test]
fn sim_value_becomes_a_flat_bar() {
    let bar = SimSeries::Value(vec![1.0, -7.0]).bar(1);

    assert_eq!((bar.open, bar.high, bar.low, bar.close), (-7.0, -7.0, -7.0, -7.0));
    assert_eq!(bar.volume, 0.0);
}

#[test]
fn empty_sim_series_has_no_levels() {
    assert_eq!(SimSeries::Value(vec![]).len(), 0);
    assert!(SimSeries::Ohlc(vec![]).levels().is_empty());
}

// ---------- strategy context ----------

#[test]
fn history_returns_the_last_bars_oldest_first() {
    assert_eq!(opens(&context(2).history("AAA", 2).unwrap()), vec![2.0, 3.0]);
}

#[test]
fn history_never_shows_the_future() {
    let bars = context(1).history("AAA", 100).unwrap();
    assert_eq!(opens(&bars), vec![1.0, 2.0]);
}

#[test]
fn history_on_the_first_bar_is_one_bar() {
    assert_eq!(opens(&context(0).history("AAA", 5).unwrap()), vec![1.0]);
}

#[test]
fn history_of_zero_bars_is_empty() {
    assert!(context(3).history("AAA", 0).unwrap().is_empty());
}

#[test]
fn history_handles_the_largest_window() {
    assert_eq!(context(3).history("AAA", usize::MAX).unwrap().len(), 4);
}

#[test]
fn history_of_a_value_ticker_is_flat_bars() {
    let bars = context(0).history("BBB", 1).unwrap();
    assert_eq!((bars[0].open, bars[0].close), (-1.0, -1.0));
}

#[test]
fn position_reads_longs_and_shorts() {
    let ctx = context(0);
    assert_eq!(ctx.position("AAA").unwrap(), 5.0);
    assert_eq!(ctx.position("BBB").unwrap(), -3.0);
}

#[test]
fn unknown_tickers_are_a_key_error() {
    let ctx = context(0);
    Python::attach(|py| {
        let history = ctx.history("ZZZ", 1).unwrap_err();
        let position = ctx.position("aaa").unwrap_err(); // case matters

        assert!(history.is_instance_of::<PyKeyError>(py));
        assert!(position.is_instance_of::<PyKeyError>(py));
    });
}

#[test]
fn new_account_only_has_cash() {
    let account = Account::new(500.0, 3);
    assert_eq!(account.cash, 500.0);
    assert_eq!(account.positions, vec![0.0; 3]);
}

// ---------- manifest ----------

#[test]
fn manifest_fills_in_the_optional_fields() {
    let m = manifest();

    assert_eq!(m.capital.currency, "USD");
    assert_eq!(m.data.max_lookback, 0);
    assert_eq!(m.data.timeframe, "");
    assert_eq!(m.execution.commission_per_order, 0.0);
    assert_eq!(m.execution.commission_bps, 0.0);
    assert_eq!(m.execution.slippage_bps, 0.0);
    assert!(!m.execution.allow_fractional);
}

#[test]
fn manifest_needs_every_required_field() {
    let required = [
        "name =",
        "description =",
        "version =",
        "author =",
        "tickers =",
        "starting_capital =",
    ];
    for field in required {
        let lines: Vec<&str> = MANIFEST.lines().filter(|l| !l.starts_with(field)).collect();
        assert!(toml::from_str::<Manifest>(&lines.join("\n")).is_err(), "{field}");
    }
}

#[test]
fn manifest_rejects_the_wrong_type() {
    let text = MANIFEST.replace("1000.0", "\"lots\"");
    assert!(toml::from_str::<Manifest>(&text).is_err());
}

#[test]
fn manifest_keeps_the_order_of_the_params() {
    let text = MANIFEST.replace("size = 2", "zeta = 1\nalpha = 2\nmid = 3");
    let m: Manifest = toml::from_str(&text).unwrap();
    assert_eq!(m.params.keys().collect::<Vec<_>>(), ["zeta", "alpha", "mid"]);
}

#[test]
fn manifest_survives_saving_and_loading() {
    let text = toml::to_string(&manifest()).unwrap();
    let loaded: Manifest = toml::from_str(&text).unwrap();

    assert_eq!(loaded.name, "Test");
    assert_eq!(loaded.capital.starting_capital, 1000.0);
    assert_eq!(loaded.params["size"].as_integer(), Some(2));
}

#[test]
fn manifest_sends_the_timeframe_to_the_ui() {
    let text = MANIFEST.replace("[data]", "[data]\ntimeframe = \"1h\"");
    let m: Manifest = toml::from_str(&text).unwrap();
    assert_eq!(serde_json::to_value(m).unwrap()["data"]["timeframe"], "1h");
}

// ---------- messages from the ui ----------

#[test]
fn sampling_reads_the_flat_settings_from_the_ui() {
    let sampling: Sampling = serde_json::from_value(json!({
        "kind": "RandomHistoric", "window_percent": 50, "window_min": 5, "window_max": 10
    }))
    .unwrap();

    assert_eq!(sampling.kind, CarlosSamplingTechnique::RandomHistoric);
    assert_eq!(sampling.settings.window_percent, 50.0);
    assert_eq!(sampling.settings.window_min, 5);
    assert_eq!(sampling.settings.window_max, 10);
}

#[test]
fn sampling_settings_are_optional() {
    let sampling: Sampling = serde_json::from_value(json!({"kind": "PolitisWhite"})).unwrap();
    assert_eq!(sampling, Sampling::default());
}

#[test]
fn sampling_rejects_an_unknown_technique() {
    assert!(serde_json::from_value::<Sampling>(json!({"kind": "Nope"})).is_err());
}

#[test]
fn every_gradient_target_of_the_ui_is_known() {
    let targets = [
        "median_sharpe",
        "median_equity",
        "p5_equity",
        "median_drawdown",
        "p95_drawdown",
        "loss_rate",
        "ruin_rate",
    ];
    for target in targets {
        assert!(serde_json::from_value::<Target>(json!(target)).is_ok(), "{target}");
    }
}

#[test]
fn order_sides_are_lowercase() {
    assert_eq!(serde_json::from_value::<Side>(json!("buy")).unwrap(), Side::Buy);
    assert_eq!(serde_json::from_value::<Side>(json!("sell")).unwrap(), Side::Sell);
    assert!(serde_json::from_value::<Side>(json!("BUY")).is_err());
}
