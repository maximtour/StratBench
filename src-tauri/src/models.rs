use pyo3::exceptions::PyKeyError;
use pyo3::prelude::*;
use pyo3::types::PyDict;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ops::Range;
use std::sync::Mutex;

// ----------------------- App -----------------------

// everything the app keeps in memory
#[derive(Default)]
pub struct AppData {
    pub series: Mutex<HashMap<String, Series>>, // ticker -> series
    pub sims: Mutex<Vec<HashMap<String, SimSeries>>>, // sims[path][ticker]
    pub strategy: Mutex<Option<Strategy>>,      // none until imported
    pub fills: Mutex<Vec<Vec<Fill>>>,           // fills of every path of the last run
}

// ----------------------- Strategy -----------------------

// an imported strategy
#[derive(Debug, Clone)]
pub struct Strategy {
    pub manifest: Manifest,
    pub code: String,
    pub resources: HashMap<String, Vec<u8>>,
}

// what the strategy is and what it needs
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Manifest {
    pub name: String,
    pub description: String,
    pub version: String,
    pub author: String,
    pub data: DataRequirements,
    pub capital: CapitalSettings,

    // how orders are filled, optional
    #[serde(default)]
    pub execution: ExecutionSettings,

    // params the user can edit
    pub params: toml::Table,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DataRequirements {
    pub tickers: Vec<String>,
    #[serde(default)]
    pub timeframe: String, // only shown in the ui
    #[serde(default)]
    pub max_lookback: usize,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CapitalSettings {
    pub starting_capital: f64,
    #[serde(default = "default_currency")]
    pub currency: String,
}

fn default_currency() -> String {
    "USD".to_string()
}

// fill rules of a run
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct ExecutionSettings {
    #[serde(default)]
    pub commission_per_order: f64, // flat fee per order
    #[serde(default)]
    pub commission_bps: f64, // fee in basis points of the trade
    #[serde(default)]
    pub slippage_bps: f64, // slippage in basis points
    #[serde(default)]
    pub allow_fractional: bool, // false = whole units only
}

// one param and its type
#[derive(Serialize)]
pub struct ParamInfo {
    pub name: String,
    pub kind: &'static str, // int, float, bool, string or other
    pub value: toml::Value,
}

// sent to the ui after a strategy import
#[derive(Serialize)]
pub struct StrategyInfo {
    pub manifest: Manifest,
    pub params: Vec<ParamInfo>, // same order as the manifest
}

// ----------------------- Data -----------------------

// one ohlc bar
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Bar {
    pub time: String, // required
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    #[serde(default)] // 0 if there is no volume
    pub volume: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DataPoint {
    pub time: String, // required
    pub value: f64,
}

// one imported ticker, ohlc or single values
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", content = "rows", rename_all = "lowercase")]
pub enum Series {
    Ohlc(Vec<Bar>),
    Value(Vec<DataPoint>),
}

impl Series {
    pub fn len(&self) -> usize {
        match self {
            Series::Ohlc(bars) => bars.len(),
            Series::Value(points) => points.len(),
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Series::Ohlc(_) => "ohlc",
            Series::Value(_) => "value",
        }
    }

    pub fn time(&self, i: usize) -> Option<&str> {
        match self {
            Series::Ohlc(bars) => bars.get(i).map(|b| b.time.as_str()),
            Series::Value(points) => points.get(i).map(|p| p.time.as_str()),
        }
    }

    // only keep some rows
    pub fn slice(&self, rows: Range<usize>) -> Series {
        match self {
            Series::Ohlc(bars) => Series::Ohlc(bars[rows].to_vec()),
            Series::Value(points) => Series::Value(points[rows].to_vec()),
        }
    }

    // only keep the last row of each group
    pub fn last_rows(&self, groups: &[Range<usize>]) -> Series {
        let ends = groups.iter().map(|group| group.end - 1);
        match self {
            Series::Ohlc(bars) => Series::Ohlc(ends.map(|i| bars[i].clone()).collect()),
            Series::Value(points) => Series::Value(ends.map(|i| points[i].clone()).collect()),
        }
    }

    // close or value
    pub fn level(&self, i: usize) -> f64 {
        match self {
            Series::Ohlc(bars) => bars[i].close,
            Series::Value(points) => points[i].value,
        }
    }
}

// one csv row, none if the cell is missing
#[derive(Debug, Deserialize)]
pub struct RawRow {
    pub time: String, // required
    pub open: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    pub close: Option<f64>,
    pub volume: Option<f64>,
    pub value: Option<f64>,
}

impl RawRow {
    // ohlc row or flat bar
    pub fn into_bar(self, line: usize) -> Result<Bar, String> {
        if self.time.trim().is_empty() {
            return Err(format!("line {line}: time is empty"));
        }

        let (open, high, low, close) =
            match (self.open, self.high, self.low, self.close, self.value) {
                (Some(o), Some(h), Some(l), Some(c), _) => (o, h, l, c),
                (_, _, _, _, Some(v)) => (v, v, v, v),
                _ => {
                    return Err(format!(
                        "line {line}: needs either open, high, low and close, or a value"
                    ));
                }
            };

        Ok(Bar {
            time: self.time,
            open,
            high,
            low,
            close,
            volume: self.volume.unwrap_or(0.0),
        })
    }
}

// one ticker in the ui
#[derive(Serialize)]
pub struct TickerInfo {
    pub name: String,
    pub kind: &'static str, // ohlc or value
}

// sent to the ui after an import
#[derive(Serialize)]
pub struct ImportSummary {
    pub rows: usize, // rows per ticker
    pub bytes: u64,  // size of all files
    pub first: Option<String>,
    pub last: Option<String>,
    pub tickers: Vec<TickerInfo>, // sorted by name
}

// ----------------------- Sampling -----------------------

// how we pick the days of a path
#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize, Serialize)]
pub enum CarlosSamplingTechnique {
    RandomHistoric, // random bars or windows
    #[default]
    PolitisWhite, // runs of bars, length comes from the data
}

// settings of every technique, each one reads its own
#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(default)]
pub struct SamplingSettings {
    pub window_percent: f64, // chance to pick a window, 0 to 100
    pub window_min: usize,   // min bars per window
    pub window_max: usize,   // max bars per window
    pub group_bars: usize,   // bars of a date that stay together, 0 = off
}

impl Default for SamplingSettings {
    fn default() -> Self {
        Self {
            window_percent: 0.0, // single bars only
            window_min: 1,
            window_max: 1,
            group_bars: 0,
        }
    }
}

// technique + settings, sent by the ui
#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize, Serialize)]
pub struct Sampling {
    pub kind: CarlosSamplingTechnique,
    #[serde(flatten)]
    pub settings: SamplingSettings,
}

// ----------------------- Simulation -----------------------

// one simulated bar, python can read it
#[pyclass(get_all, frozen)]
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct SimBar {
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
}

// one simulated ticker
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", content = "rows", rename_all = "lowercase")]
pub enum SimSeries {
    Ohlc(Vec<SimBar>),
    Value(Vec<f64>),
}

impl SimSeries {
    // close or value
    pub fn levels(&self) -> Vec<f64> {
        match self {
            SimSeries::Ohlc(bars) => bars.iter().map(|b| b.close).collect(),
            SimSeries::Value(values) => values.clone(),
        }
    }

    // length of the series
    pub fn len(&self) -> usize {
        match self {
            SimSeries::Ohlc(bars) => bars.len(),
            SimSeries::Value(values) => values.len(),
        }
    }

    // get the bar at t, values become a flat bar
    pub fn bar(&self, t: usize) -> SimBar {
        match self {
            SimSeries::Ohlc(bars) => bars[t],
            SimSeries::Value(values) => {
                let v = values[t];
                SimBar {
                    open: v,
                    high: v,
                    low: v,
                    close: v,
                    volume: 0.0,
                }
            }
        }
    }
}

// one simulated path of one ticker
#[derive(Serialize)]
pub struct SimPath {
    pub index: usize,      // which path
    pub total: usize,      // how many paths
    pub ticker: String,    // which ticker
    pub prices: Vec<f64>,  // close or value at every t
    pub series: SimSeries, // full series for the candles
}

// ----------------------- Execution -----------------------

// what the strategy sees, updated every step
#[pyclass(name = "Context")]
pub struct Context {
    #[pyo3(get)]
    pub params: Py<PyDict>, // manifest params
    #[pyo3(get)]
    pub tickers: Vec<String>, // every ticker
    #[pyo3(get)]
    pub t: usize, // current bar, orders fill at t + 1
    #[pyo3(get)]
    pub cash: f64, // cash on hand
    #[pyo3(get)]
    pub equity: f64, // cash + positions at the close of t
    pub positions: Vec<f64>, // quantity per ticker, negative = short

    // whole simulation, history() only shows up to t
    pub sim: HashMap<String, SimSeries>,
}

#[pymethods]
impl Context {
    // create the historic window of size n
    fn history(&self, ticker: &str, n: usize) -> PyResult<Vec<SimBar>> {
        let series = self
            .sim
            .get(ticker)
            .ok_or_else(|| PyKeyError::new_err(format!("unknown ticker {ticker}")))?;

        // end is exclusive, we decide on bar t
        let end = self.t + 1;
        let start = end.saturating_sub(n);

        Ok((start..end).map(|i| series.bar(i)).collect())
    }

    // get the current position
    fn position(&self, ticker: &str) -> PyResult<f64> {
        self.tickers
            .iter()
            .position(|x| x == ticker)
            .map(|i| self.positions[i])
            .ok_or_else(|| PyKeyError::new_err(format!("unknown ticker {ticker}")))
    }
}

// one order from evaluate(ctx)
#[derive(Deserialize, Debug, Clone)]
pub struct Order {
    pub ticker: String,
    pub side: Side,
    pub quantity: f64, // units to trade, > 0
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Buy,
    Sell,
}

// state of one simulation
#[derive(Debug, Clone)]
pub struct Account {
    pub cash: f64,           // can go negative
    pub positions: Vec<f64>, // quantity per ticker, negative = short
}

impl Account {
    // new account is empty
    pub fn new(starting_capital: f64, ticker_count: usize) -> Self {
        Account {
            cash: starting_capital,
            positions: vec![0.0; ticker_count],
        }
    }
}

// one executed trade
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Fill {
    pub t: usize,        // bar it filled on
    pub ticker: usize,   // index of the ticker
    pub quantity: f64,   // + bought, - sold
    pub price: f64,      // open after slippage
    pub commission: f64, // fee paid
}

// ----------------------- Results -----------------------

// results of a whole run
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RunResults {
    pub map: Vec<String>, // ticker order
    pub starting_capital: f64,
    pub execution: ExecutionSettings, // fill rules used
    pub sims: Vec<Vec<Fill>>,         // fills of every simulation
}

// how one path did
#[derive(Debug, Clone, Serialize)]
pub struct PathStats {
    pub total_return: f64,       // final / start - 1
    pub max_drawdown: f64,       // worst fall from a peak
    pub volatility: Option<f64>, // std dev of the returns per bar, none under 2 returns
    pub sharpe: Option<f64>,     // mean / std dev per bar, none if it never moved
    pub fills: usize,
    pub exposure: f64, // share of bars with a position
}

// profit of every round trip added up
#[derive(Debug, Clone, Default, Serialize)]
pub struct TradeTotals {
    pub count: usize,
    pub wins: usize,     // made money
    pub gross_win: f64,  // made by the wins
    pub gross_loss: f64, // lost by the rest, positive
}

// sent to the ui after a strategy run, small however many paths
#[derive(Debug, Serialize)]
pub struct StrategyRun {
    pub map: Vec<String>, // ticker order
    pub starting_capital: f64,
    pub paths: usize,
    pub steps: usize,
    pub bands: Vec<Vec<f64>>, // equity quantiles, bands[quantile][t]
    pub stats: Vec<PathStats>,
    pub trades: TradeTotals,
    pub run_dir: String, // where the run was saved
}

// real history against its shuffles
#[derive(Debug, Serialize)]
pub struct HistoryRun {
    pub real: StrategyRun,     // one path, the imported data
    pub shuffled: StrategyRun, // same bars in random orders
    pub as_good: usize,        // shuffles that did at least as well
    pub p_value: f64,          // luck test, low = hard to get by luck
}

// ----------------------- Optimisation -----------------------

// settings to search over
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StrategyParameters {
    pub params: toml::Table,
}

// how a variant did on one path
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathResult {
    pub final_equity: f64,   // how much it made
    pub sharpe: Option<f64>, // per bar, none if ruined
    pub max_drawdown: f64,   // worst fall from a peak, 0.25 = 25%
    pub trades: usize,       // number of fills
}

// how a variant did over all paths
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VariantResult {
    pub median_equity: f64,
    pub p5_equity: f64,             // only 5% of paths ended lower
    pub median_sharpe: Option<f64>, // per bar, none if half were ruined
    pub median_drawdown: f64,
    pub p95_drawdown: f64, // only 5% of paths fell further
    pub median_trades: f64,
    pub loss_rate: f64, // share of paths that lost money
    pub ruin_rate: f64, // share of paths that hit zero
}

// what makes a variant the best
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    MedianSharpe,
    MedianEquity,
    P5Equity,
    MedianDrawdown,
    P95Drawdown,
    LossRate,
    RuinRate,
}

// settings of the gradient search
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradientSettings {
    pub max_iterations: usize, // per starting point
    pub points: usize,         // starting points, the first is the properties value
    pub refinements: u32,      // times a decimal step can halve
}

// type of a searched param
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum ParamKind {
    Int,
    Float,
    Bool,
}

// one param the gradient search moves
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchAxis {
    pub name: String,
    pub kind: ParamKind,
    pub start: f64,  // properties value
    pub step: f64,   // first step size
    pub finest: f64, // smallest step size
    pub low: f64,    // never goes below, keeps the sign
    pub high: f64,   // never goes above
}

// settings of the walk forward search
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchSettings {
    pub target: Target,
    pub gradient: Option<GradientSettings>, // none = brute force
    pub window_percent: f64,                // share of the data per window
    pub sim_count: usize,                   // paths per variant
    pub horizon: usize,                     // steps per path
    pub sampling: Sampling,
    pub processes: usize,
}

// everything a gradient worker needs
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradientJob {
    pub target: Target,
    pub settings: GradientSettings,
    pub params: toml::Table,         // params we don't search
    pub axes: Vec<SearchAxis>,       // params we search
    pub starts: Vec<Vec<f64>>,       // starting points, one value per param
    pub sim_count: usize,
}

// results of a search and its best variant
#[derive(Debug)]
pub struct SearchResults {
    pub search: serde_json::Value, // params and results
    pub best: toml::Table,         // params of the best variant
    pub result: VariantResult,     // how the best variant did
}

// sent to the ui after a search
#[derive(Debug, Serialize)]
pub struct SearchRun {
    pub windows: serde_json::Value, // fit and test of every window
    pub run_dir: String,            // where it was saved
}

#[cfg(test)]
#[path = "tests/models.rs"]
mod tests;
