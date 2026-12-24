// importing and saving files
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, ErrorKind, Read};
use std::path::{Path, PathBuf};
use tauri::State;
use zip::ZipArchive;

use serde::{Serialize, de::DeserializeOwned};
use std::io::{BufWriter, Write};

use crate::models::RunResults;

use crate::models::{
    AppData, Bar, DataPoint, ImportSummary, Manifest, ParamInfo, Series, SimSeries,
    Strategy, StrategyInfo, TickerInfo,
};
use crate::validation::{
    SeriesKind, detect_series_kind, validate_bar, validate_manifest, validate_point,
    validate_strategy,
};

// import the csv of one ticker, ohlc or single values
pub fn import_series(path: &str) -> Result<Series, String> {
    // ignore spaces around the commas
    let mut reader = csv::ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_path(path)
        .map_err(|e| e.to_string())?;

    // ignore case in the headers
    let headers: csv::StringRecord = reader
        .headers()
        .map_err(|e| e.to_string())?
        .iter()
        .map(|h| h.to_lowercase())
        .collect();
    let kind = detect_series_kind(&headers)?;
    reader.set_headers(headers.clone());

    let series = match kind {
        SeriesKind::Ohlc => {
            let mut bars: Vec<Bar> = Vec::new();
            for (i, row) in reader.deserialize::<Bar>().enumerate() {
                let line = i + 2; // skip the header, lines start at 1
                let bar = row.map_err(|e| row_error(&e, line, &headers))?;
                validate_bar(&bar, line)?;
                bars.push(bar);
            }
            Series::Ohlc(bars)
        }
        SeriesKind::Value => {
            let mut points: Vec<DataPoint> = Vec::new();
            for (i, row) in reader.deserialize::<DataPoint>().enumerate() {
                let line = i + 2;
                let point = row.map_err(|e| row_error(&e, line, &headers))?;
                validate_point(&point, line)?;
                points.push(point);
            }
            Series::Value(points)
        }
    };

    if series.len() == 0 {
        return Err("CSV has a header but no rows".into());
    }

    Ok(series)
}

// import one csv per ticker, file name = ticker
pub fn import_tickers(paths: &[String]) -> Result<HashMap<String, Series>, String> {
    let mut all: HashMap<String, Series> = HashMap::new();

    for path in paths {
        let ticker = std::path::Path::new(path)
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or_else(|| format!("{path}: can't get a ticker name from the file name"))?
            .to_string();

        if all.contains_key(&ticker) {
            return Err(format!("Two files are both named {ticker}.csv"));
        }

        let series = import_series(path).map_err(|e| format!("{ticker}.csv: {e}"))?;
        all.insert(ticker, series);
    }

    // all series need the same length
    let longest = all.values().map(Series::len).max().unwrap_or(0);
    let mut short: Vec<String> = all
        .iter()
        .filter(|(_, s)| s.len() < longest)
        .map(|(name, s)| format!("{name} has {} rows", s.len()))
        .collect();

    if !short.is_empty() {
        short.sort();
        return Err(format!(
            "All tickers must have the same number of rows ({longest}). {}",
            short.join(", ")
        ));
    }

    Ok(all)
}

// turn a csv error into a readable message
fn row_error(e: &csv::Error, line: usize, headers: &csv::StringRecord) -> String {
    if let csv::ErrorKind::Deserialize { err, .. } = e.kind() {
        if let csv::DeserializeErrorKind::ParseFloat(_) = err.kind() {
            let column = err
                .field()
                .and_then(|f| headers.get(f as usize))
                .unwrap_or("?");
            return format!("line {line}: column {column} is not a number");
        }
        return format!("line {line}: {}", err.kind());
    }
    format!("line {line}: {e}")
}

// import a strategy zip
// strategy.py, manifest.toml and an optional resources folder
pub fn import_strategy(path: &str) -> Result<Strategy, Box<dyn std::error::Error>> {
    // intake file
    let file = File::open(path)?;

    // keep the zip open to read it
    let mut zip = ZipArchive::new(BufReader::new(file))?;

    // what we're looking for
    let mut code: Option<String> = None;
    let mut manifest: Option<Manifest> = None;
    let mut resources = HashMap::new();

    // scan and check
    for i in 0..zip.len() {
        // grab the item
        let mut item = zip.by_index(i)?;

        // skip folders
        if item.is_dir() {
            continue;
        }

        // copy the name
        let name = item.name()?.to_string();

        if name == "strategy.py" {
            // strategy code
            let mut text = String::new();
            item.read_to_string(&mut text)?;
            code = Some(text);
        } else if name == "manifest.toml" {
            // strategy manifest
            let mut text = String::new();
            item.read_to_string(&mut text)?;
            manifest = Some(toml::from_str(&text).map_err(|e| format!("manifest.toml: {e}"))?);
        } else if name.starts_with("resources/") {
            // extra files
            let mut bytes = Vec::new();
            item.read_to_end(&mut bytes)?;
            resources.insert(name, bytes);
        }
    }

    // the zip needs these files
    let code = code.ok_or("zip is missing strategy.py")?;
    let manifest = manifest.ok_or("zip is missing manifest.toml")?;

    // check the manifest
    validate_manifest(&manifest)?;

    let strategy = Strategy {
        manifest,
        code,
        resources,
    };

    // check the evaluate function
    validate_strategy(&strategy)?;

    // return the strategy
    Ok(strategy)
}

// where the app keeps its files
pub fn app_data_dir() -> PathBuf {
    let mut dir = dirs::data_dir().expect("no data directory on this system");
    dir.push("StratBench");
    dir
}

// save the dictionary
pub fn save_sims(path: &Path, sims: &[HashMap<String, SimSeries>]) -> Result<(), String> {
    // create the file
    let file = File::create(path).map_err(|e| e.to_string())?;

    // init the writer
    let mut writer = BufWriter::new(file);

    // write it as binary
    rmp_serde::encode::write_named(&mut writer, sims).map_err(|e| e.to_string())?;
    writer.flush().map_err(|e| e.to_string())
}

// load the dictionary
pub fn load_sims(path: &Path) -> Result<Vec<HashMap<String, SimSeries>>, String> {
    let reader = BufReader::new(File::open(path).map_err(|e| e.to_string())?);
    rmp_serde::from_read(reader).map_err(|e| e.to_string())
}

// create the next run folder
pub fn create_run_dir() -> Result<PathBuf, String> {
    let runs = app_data_dir().join("runs");
    std::fs::create_dir_all(&runs).map_err(|e| e.to_string())?;

    // find the highest run number
    let highest = std::fs::read_dir(&runs)
        .map_err(|e| e.to_string())?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| entry.file_name().to_str()?.parse::<u64>().ok())
        .max()
        .unwrap_or(0);

    // try the next number until one is free
    let mut id = highest + 1;
    loop {
        let dir = runs.join(id.to_string());
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => id += 1,
            Err(e) => return Err(format!("{}: {e}", dir.display())),
        }
    }
}

// save anything as messagepack
pub fn save_msgpack<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    // create the writer
    let mut w = BufWriter::new(File::create(path).map_err(|e| format!("{}: {e}", path.display()))?);

    // write to the file
    rmp_serde::encode::write_named(&mut w, value).map_err(|e| e.to_string())?;
    w.flush().map_err(|e| e.to_string())
}

// load anything from messagepack
pub fn load_msgpack<T: DeserializeOwned>(path: &Path) -> Result<T, String> {
    // open the file
    let r = BufReader::new(File::open(path).map_err(|e| format!("{}: {e}", path.display()))?);

    // return the type
    rmp_serde::from_read(r).map_err(|e| format!("{}: {e}", path.display()))
}

pub fn merge_results(
    run_dir: &Path,
    process_ranges: &[(usize, usize)],
) -> Result<RunResults, String> {
    // grab the end of the last range
    let total = process_ranges.last().map_or(0, |&(_, end)| end);

    // init our output
    let mut merged = RunResults {
        sims: Vec::with_capacity(total),
        ..Default::default()
    };

    // for each process
    for process in 0..process_ranges.len() {
        // read its results
        let chunk: RunResults = load_msgpack(&run_dir.join(format!("results_{process}.msgpack")))?;

        // map, capital and settings are the same for every worker
        if process == 0 {
            merged.map = chunk.map;
            merged.starting_capital = chunk.starting_capital;
            merged.execution = chunk.execution;
        }

        merged.sims.extend(chunk.sims);
    }

    Ok(merged)
}

// called when a strategy zip is imported
#[tauri::command]
pub async fn load_strategy(
    path: String,
    state: State<'_, AppData>,
) -> Result<StrategyInfo, String> {
    // use another thread so the ui doesn't freeze
    let strategy = tauri::async_runtime::spawn_blocking(move || {
        import_strategy(&path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    let params = strategy
        .manifest
        .params
        .iter()
        .map(|(name, value)| ParamInfo {
            name: name.clone(),
            kind: match value {
                toml::Value::Integer(_) => "int",
                toml::Value::Float(_) => "float",
                toml::Value::Boolean(_) => "bool",
                toml::Value::String(_) => "string",
                _ => "other", // shown but can't be edited
            },
            value: value.clone(),
        })
        .collect();

    let info = StrategyInfo {
        manifest: strategy.manifest.clone(),
        params,
    };

    // keep the strategy loaded
    *state.strategy.lock().unwrap() = Some(strategy);

    Ok(info)
}

// called when csvs are imported
#[tauri::command]
pub async fn import_csv(
    paths: Vec<String>,
    state: State<'_, AppData>,
) -> Result<ImportSummary, String> {
    // total size of the files
    let mut bytes = 0;
    for p in &paths {
        bytes += std::fs::metadata(p).map_err(|e| format!("{p}: {e}"))?.len();
    }

    // use another thread so the ui doesn't freeze
    let series = tauri::async_runtime::spawn_blocking(move || import_tickers(&paths))
        .await
        .map_err(|e| e.to_string())??;

    // tickers sorted by name
    let mut tickers: Vec<TickerInfo> = series
        .iter()
        .map(|(name, s)| TickerInfo {
            name: name.clone(),
            kind: s.kind(),
        })
        .collect();
    tickers.sort_by(|a, b| a.name.cmp(&b.name));

    // take the dates from the first ticker
    let first_series = &series[&tickers[0].name];
    let rows = first_series.len();

    let summary = ImportSummary {
        rows,
        bytes,
        first: first_series.time(0).map(str::to_string),
        last: first_series.time(rows - 1).map(str::to_string),
        tickers,
    };

    // keep the new data, throw away the old sims
    *state.series.lock().unwrap() = series;
    state.sims.lock().unwrap().clear();

    Ok(summary)
}

// called by the data tab
#[tauri::command]
pub fn get_series(ticker: String, state: State<'_, AppData>) -> Result<Series, String> {
    state
        .series
        .lock()
        .unwrap()
        .get(&ticker)
        .cloned()
        .ok_or(format!("no imported ticker {ticker}"))
}

#[cfg(test)]
#[path = "tests/io.rs"]
mod tests;
