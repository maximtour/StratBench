// helpers shared by the tests
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};

use crate::models::{Bar, DataPoint, Manifest, Series, SimBar, SimSeries, Strategy};

// the cancel flag and the python module are shared by every thread
static CANCEL_LOCK: Mutex<()> = Mutex::new(());
static PYTHON_LOCK: Mutex<()> = Mutex::new(());

// hold this while using the cancel flag
pub fn lock_cancel() -> MutexGuard<'static, ()> {
    CANCEL_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

// hold this while running a strategy
pub fn lock_python() -> MutexGuard<'static, ()> {
    pyo3::Python::initialize();
    PYTHON_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

// temp folder of one test, deletes itself
pub struct TestDir(pub PathBuf);

impl TestDir {
    pub fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);

        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let name = format!("stratbench_test_{}_{id}", std::process::id());
        let dir = std::env::temp_dir().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        TestDir(dir)
    }

    // write a file and return its path
    pub fn write(&self, name: &str, content: impl AsRef<[u8]>) -> String {
        let path = self.0.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, content).unwrap();
        path.display().to_string()
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

// floats are never exactly equal
#[track_caller]
pub fn assert_close(actual: f64, expected: f64) {
    let tolerance = 1e-9 * expected.abs().max(1.0);
    assert!(
        (actual - expected).abs() <= tolerance,
        "expected {expected}, got {actual}"
    );
}

pub fn bar(open: f64, high: f64, low: f64, close: f64) -> Bar {
    Bar {
        time: "2026-01-01".to_string(),
        open,
        high,
        low,
        close,
        volume: 10.0,
    }
}

// flat bars from closes
pub fn ohlc(closes: &[f64]) -> Series {
    Series::Ohlc(closes.iter().map(|&c| bar(c, c, c, c)).collect())
}

pub fn points(values: &[f64]) -> Vec<DataPoint> {
    let mut points = Vec::new();
    for (i, &value) in values.iter().enumerate() {
        points.push(DataPoint {
            time: format!("t{i}"),
            value,
        });
    }
    points
}

// simulated bars from (open, close)
pub fn sim_ohlc(bars: &[(f64, f64)]) -> SimSeries {
    let to_bar = |&(open, close): &(f64, f64)| SimBar {
        open,
        high: open.max(close),
        low: open.min(close),
        close,
        volume: 1.0,
    };
    SimSeries::Ohlc(bars.iter().map(to_bar).collect())
}

pub fn sim(ticker: &str, series: SimSeries) -> HashMap<String, SimSeries> {
    HashMap::from([(ticker.to_string(), series)])
}

pub const MANIFEST: &str = r#"
name = "Test"
description = "A test strategy"
version = "1.0.0"
author = "me"

[data]
tickers = ["AAA"]

[capital]
starting_capital = 1000.0

[params]
size = 2
"#;

pub fn manifest() -> Manifest {
    toml::from_str(MANIFEST).unwrap()
}

pub fn strategy(code: &str) -> Strategy {
    Strategy {
        manifest: manifest(),
        code: code.to_string(),
        resources: HashMap::new(),
    }
}

// strategy files of a run folder
pub fn write_strategy(dir: &Path, code: &str) {
    std::fs::write(dir.join("strategy.py"), code).unwrap();
    std::fs::write(dir.join("manifest.toml"), MANIFEST).unwrap();
}

// args of a worker
pub fn worker_args(dir: &Path, process: &str) -> Vec<String> {
    vec![dir.display().to_string(), process.to_string()]
}
