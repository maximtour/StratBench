use super::*;
use crate::tests_common::{bar, manifest, strategy};

fn headers(columns: &[&str]) -> csv::StringRecord {
    csv::StringRecord::from(columns.to_vec())
}

fn point(time: &str, value: f64) -> DataPoint {
    DataPoint {
        time: time.to_string(),
        value,
    }
}

// ---------- detect_series_kind ----------

#[test]
fn detects_ohlc_without_volume() {
    let kind = detect_series_kind(&headers(&["time", "open", "high", "low", "close"]));
    assert_eq!(kind, Ok(SeriesKind::Ohlc));
}

#[test]
fn detects_ohlc_in_any_column_order() {
    let kind = detect_series_kind(&headers(&["close", "volume", "low", "time", "high", "open"]));
    assert_eq!(kind, Ok(SeriesKind::Ohlc));
}

#[test]
fn detects_single_values() {
    let kind = detect_series_kind(&headers(&["time", "value"]));
    assert_eq!(kind, Ok(SeriesKind::Value));
}

#[test]
fn prefers_ohlc_when_both_kinds_fit() {
    let columns = ["time", "open", "high", "low", "close", "value"];
    assert_eq!(detect_series_kind(&headers(&columns)), Ok(SeriesKind::Ohlc));
}

#[test]
fn falls_back_to_value_when_ohlc_is_incomplete() {
    let kind = detect_series_kind(&headers(&["time", "open", "value"]));
    assert_eq!(kind, Ok(SeriesKind::Value));
}

#[test]
fn lists_only_the_missing_columns() {
    let error = detect_series_kind(&headers(&["time", "open", "close"])).unwrap_err();
    assert!(error.ends_with("Missing OHLC column(s): high, low"), "{error}");
}

#[test]
fn rejects_headers_without_time() {
    assert!(detect_series_kind(&headers(&["open", "high", "low", "close"])).is_err());
    assert!(detect_series_kind(&headers(&["value"])).is_err());
}

#[test]
fn rejects_empty_headers() {
    assert!(detect_series_kind(&headers(&[])).is_err());
}

// ---------- validate_point ----------

#[test]
fn accepts_zero_and_negative_values() {
    for value in [0.0, -0.5, -1e12, 1e12] {
        assert_eq!(validate_point(&point("t", value), 2), Ok(()));
    }
}

#[test]
fn rejects_values_that_are_not_finite() {
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let error = validate_point(&point("t", value), 7).unwrap_err();
        assert_eq!(error, "line 7: value must be a finite number");
    }
}

#[test]
fn rejects_a_point_with_a_blank_time() {
    for time in ["", "   ", "\t"] {
        let error = validate_point(&point(time, 1.0), 3).unwrap_err();
        assert_eq!(error, "line 3: time is empty");
    }
}

// ---------- validate_bar ----------

#[test]
fn accepts_rising_falling_and_flat_bars() {
    assert_eq!(validate_bar(&bar(10.0, 12.0, 9.0, 11.0), 2), Ok(()));
    assert_eq!(validate_bar(&bar(11.0, 12.0, 9.0, 10.0), 2), Ok(()));
    assert_eq!(validate_bar(&bar(10.0, 10.0, 10.0, 10.0), 2), Ok(()));
}

#[test]
fn rejects_zero_and_negative_prices_in_every_column() {
    for bad in [0.0, -1.0] {
        assert!(validate_bar(&bar(bad, 12.0, 9.0, 11.0), 2).is_err());
        assert!(validate_bar(&bar(10.0, bad, 9.0, 11.0), 2).is_err());
        assert!(validate_bar(&bar(10.0, 12.0, bad, 11.0), 2).is_err());
        assert!(validate_bar(&bar(10.0, 12.0, 9.0, bad), 2).is_err());
    }
}

#[test]
fn rejects_prices_that_are_not_finite() {
    assert!(validate_bar(&bar(f64::NAN, 12.0, 9.0, 11.0), 2).is_err());
    assert!(validate_bar(&bar(10.0, f64::INFINITY, 9.0, 11.0), 2).is_err());
}

#[test]
fn rejects_a_high_below_the_open_or_close() {
    assert!(validate_bar(&bar(10.0, 10.5, 9.0, 11.0), 2).is_err());
    assert!(validate_bar(&bar(11.0, 10.5, 9.0, 10.0), 2).is_err());
}

#[test]
fn rejects_a_low_above_the_open_or_close() {
    assert!(validate_bar(&bar(10.0, 12.0, 10.5, 11.0), 2).is_err());
    assert!(validate_bar(&bar(11.0, 12.0, 10.5, 10.0), 2).is_err());
}

#[test]
fn bar_errors_name_the_line() {
    let error = validate_bar(&bar(10.0, 5.0, 9.0, 11.0), 42).unwrap_err();
    assert!(error.starts_with("line 42:"), "{error}");
}

#[test]
fn volume_can_be_zero_but_not_negative_or_infinite() {
    let with_volume = |volume: f64| Bar {
        volume,
        ..bar(10.0, 12.0, 9.0, 11.0)
    };

    assert_eq!(validate_bar(&with_volume(0.0), 2), Ok(()));
    for volume in [-1.0, f64::NAN, f64::INFINITY] {
        assert!(validate_bar(&with_volume(volume), 2).is_err(), "{volume}");
    }
}

// ---------- validate_manifest ----------

#[test]
fn accepts_a_normal_manifest() {
    assert_eq!(validate_manifest(&manifest()), Ok(()));
}

#[test]
fn rejects_a_blank_name() {
    for name in ["", "  "] {
        let mut m = manifest();
        m.name = name.to_string();
        assert!(validate_manifest(&m).unwrap_err().contains("name is empty"));
    }
}

#[test]
fn rejects_a_manifest_without_tickers() {
    let mut m = manifest();
    m.data.tickers.clear();
    assert!(validate_manifest(&m).unwrap_err().contains("data.tickers"));
}

#[test]
fn rejects_capital_that_is_not_positive() {
    for capital in [0.0, -1.0, f64::NAN] {
        let mut m = manifest();
        m.capital.starting_capital = capital;
        let error = validate_manifest(&m).unwrap_err();
        assert!(error.contains("starting_capital"), "{error}");
    }
}

// ---------- validate_strategy ----------

#[test]
fn accepts_a_top_level_evaluate() {
    let code = "import math\n\ndef evaluate(ctx):\n    return []";
    assert!(validate_strategy(&strategy(code)).is_ok());
}

#[test]
fn accepts_windows_line_endings() {
    let code = "x = 1\r\ndef evaluate(ctx):\r\n    return []\r\n";
    assert!(validate_strategy(&strategy(code)).is_ok());
}

#[test]
fn rejects_code_without_a_top_level_evaluate() {
    let bad = [
        "",
        "x = 1",
        "# def evaluate(ctx):",
        "def evaluate_all(ctx):\n    return []",
        "class S:\n    def evaluate(ctx):\n        return []", // inside a class
    ];
    for code in bad {
        assert!(validate_strategy(&strategy(code)).is_err(), "{code}");
    }
}
