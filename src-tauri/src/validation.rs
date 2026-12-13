use crate::models::{Bar, DataPoint, Manifest, Strategy};

// columns an ohlc csv needs
pub const OHLC_COLUMNS: [&str; 5] = ["time", "open", "high", "low", "close"];

// columns a value csv needs
pub const VALUE_COLUMNS: [&str; 2] = ["time", "value"];

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SeriesKind {
    Ohlc,
    Value,
}

// check if a csv is ohlc or single values
pub fn detect_series_kind(headers: &csv::StringRecord) -> Result<SeriesKind, String> {
    let has = |col: &str| headers.iter().any(|h| h == col);

    if OHLC_COLUMNS.iter().all(|c| has(c)) {
        return Ok(SeriesKind::Ohlc);
    }
    if VALUE_COLUMNS.iter().all(|c| has(c)) {
        return Ok(SeriesKind::Value);
    }

    let missing: Vec<&str> = OHLC_COLUMNS.into_iter().filter(|c| !has(c)).collect();
    Err(format!(
        "CSV must be OHLC (time, open, high, low, close, volume optional) or a single value (time, value). Missing OHLC column(s): {}",
        missing.join(", ")
    ))
}

// check a value row, can be zero or negative
pub fn validate_point(point: &DataPoint, line: usize) -> Result<(), String> {
    if point.time.trim().is_empty() {
        return Err(format!("line {line}: time is empty"));
    }
    if !point.value.is_finite() {
        return Err(format!("line {line}: value must be a finite number"));
    }
    Ok(())
}

// check the prices of a bar make sense
pub fn validate_bar(bar: &Bar, line: usize) -> Result<(), String> {
    let prices = [bar.open, bar.high, bar.low, bar.close];
    if prices.iter().any(|p| !p.is_finite() || *p <= 0.0) {
        return Err(format!(
            "line {line}: open, high, low and close must be positive numbers"
        ));
    }
    if bar.high < bar.open.max(bar.close) || bar.low > bar.open.min(bar.close) {
        return Err(format!(
            "line {line}: high must be the highest price and low the lowest (open {}, high {}, low {}, close {})",
            bar.open, bar.high, bar.low, bar.close
        ));
    }
    if !bar.volume.is_finite() || bar.volume < 0.0 {
        return Err(format!("line {line}: volume can't be negative"));
    }
    Ok(())
}

// check the manifest values make sense
pub fn validate_manifest(m: &Manifest) -> Result<(), String> {
    if m.name.trim().is_empty() {
        return Err("manifest.toml: name is empty".into());
    }
    if m.data.tickers.is_empty() {
        return Err("manifest.toml: data.tickers must list at least one ticker".into());
    }
    if !(m.capital.starting_capital > 0.0) {
        return Err("manifest.toml: capital.starting_capital must be greater than 0".into());
    }
    Ok(())
}

// check the strategy has an evaluate function
pub fn validate_strategy(strategy: &Strategy) -> Result<(), Box<dyn std::error::Error>> {
    let code = &strategy.code;

    if !code.lines().any(|line| line.starts_with("def evaluate(")) {
        return Err("strategy.py must define a top-level evaluate(ctx) function".into());
    }

    Ok(())
}

#[cfg(test)]
#[path = "tests/validation.rs"]
mod tests;
