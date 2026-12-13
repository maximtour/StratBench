use super::*;
use crate::models::{ExecutionSettings, Fill};
use crate::tests_common::{MANIFEST, TestDir, ohlc, sim, sim_ohlc, strategy};
use tauri::Manager;
use tauri::async_runtime::block_on;
use tauri::test::{MockRuntime, mock_app};
use zip::write::{SimpleFileOptions, ZipWriter};

const CODE: &str = "def evaluate(ctx):\n    return []\n";
const OHLC: &str = "time,open,high,low,close,volume\na,10,12,9,11,5\nb,11,13,10,12,6\n";

fn import_text(text: impl AsRef<[u8]>) -> Result<Series, String> {
    let dir = TestDir::new();
    import_series(&dir.write("AAA.csv", text))
}

// make a strategy zip
fn write_zip(dir: &TestDir, files: &[(&str, &[u8])]) -> String {
    let path = dir.0.join("strategy.zip");
    let mut zip = ZipWriter::new(File::create(&path).unwrap());
    for (name, content) in files {
        zip.start_file(*name, SimpleFileOptions::default()).unwrap();
        zip.write_all(content).unwrap();
    }
    zip.finish().unwrap();
    path.display().to_string()
}

fn import_zip(files: &[(&str, &[u8])]) -> Result<Strategy, String> {
    let dir = TestDir::new();
    import_strategy(&write_zip(&dir, files)).map_err(|e| e.to_string())
}

// app without a window
fn app() -> tauri::App<MockRuntime> {
    let app = mock_app();
    app.manage(AppData::default());
    app
}

// ---------- csv import ----------

#[test]
fn imports_ohlc_rows_in_order() {
    let Series::Ohlc(bars) = import_text(OHLC).unwrap() else {
        panic!("not ohlc");
    };

    assert_eq!(bars.len(), 2);
    let b = &bars[1];
    assert_eq!((b.open, b.high, b.low, b.close, b.volume), (11.0, 13.0, 10.0, 12.0, 6.0));
    assert_eq!(b.time, "b");
}

#[test]
fn imports_negative_values() {
    let Series::Value(points) = import_text("time,value\na,4.2\nb,-0.5\n").unwrap() else {
        panic!("not values");
    };
    assert_eq!(points[1].value, -0.5);
}

#[test]
fn missing_volume_column_is_zero() {
    let Series::Ohlc(bars) = import_text("time,open,high,low,close\na,10,12,9,11\n").unwrap() else {
        panic!("not ohlc");
    };
    assert_eq!(bars[0].volume, 0.0);
}

#[test]
fn headers_ignore_case_spaces_and_order() {
    let series = import_text(" Close , LOW,High,Open,TIME\n11,9,12,10,a\n").unwrap();
    assert_eq!(series.kind(), "ohlc");
    assert_eq!(series.level(0), 11.0);
}

#[test]
fn extra_columns_are_ignored() {
    let series = import_text("time,value,note\na,1,hello\n").unwrap();
    assert_eq!(series.level(0), 1.0);
}

#[test]
fn reads_files_saved_by_excel() {
    // starts with a byte order mark and has windows line endings
    let series = import_text("\u{feff}time,value\r\na,1\r\nb,2\r\n").unwrap();
    assert_eq!(series.len(), 2);
}

#[test]
fn reads_scientific_notation() {
    assert_eq!(import_text("time,value\na,1.5e3\n").unwrap().level(0), 1500.0);
}

#[test]
fn reads_quoted_times_with_commas() {
    let series = import_text("time,value\n\"Jan 1, 2026\",1\n").unwrap();
    assert_eq!(series.time(0), Some("Jan 1, 2026"));
}

#[test]
fn spaces_after_the_commas_are_fine() {
    let series = import_text("time, value\na, 1.5\n").unwrap();
    assert_eq!(series.level(0), 1.5);
}

#[test]
fn text_in_a_number_column_names_the_line_and_column() {
    let error = import_text("time,open,high,low,close\na,10,12,9,11\nb,10,12,x,11\n").unwrap_err();
    assert_eq!(error, "line 3: column low is not a number");
}

#[test]
fn an_empty_price_is_an_error() {
    let error = import_text("time,open,high,low,close\na,10,,9,11\n").unwrap_err();
    assert_eq!(error, "line 2: column high is not a number");
}

#[test]
fn a_row_with_too_few_columns_is_an_error() {
    let error = import_text("time,value\na,1\nb\n").unwrap_err();
    assert!(error.starts_with("line 3:"), "{error}");
}

#[test]
fn impossible_bars_are_an_error() {
    // high below the close
    let error = import_text("time,open,high,low,close\na,10,10,9,11\n").unwrap_err();
    assert!(error.starts_with("line 2: high must be"), "{error}");
}

#[test]
fn not_a_number_values_are_an_error() {
    assert!(import_text("time,value\na,NaN\n").is_err());
    assert!(import_text("time,value\na,inf\n").is_err());
}

#[test]
fn files_without_rows_are_an_error() {
    assert_eq!(import_text("time,value\n").unwrap_err(), "CSV has a header but no rows");
    assert!(import_text("").is_err());
}

#[test]
fn a_missing_file_is_an_error() {
    assert!(import_series("does/not/exist.csv").is_err());
}

// ---------- several tickers ----------

#[test]
fn the_file_name_is_the_ticker() {
    let dir = TestDir::new();
    let paths = [dir.write("AAA.csv", OHLC), dir.write("brk.b.csv", OHLC)];

    let all = import_tickers(&paths).unwrap();

    assert_eq!(all.len(), 2);
    assert!(all.contains_key("AAA") && all.contains_key("brk.b"));
}

#[test]
fn two_files_with_the_same_name_are_an_error() {
    let dir = TestDir::new();
    let paths = [dir.write("a/AAA.csv", OHLC), dir.write("b/AAA.csv", OHLC)];
    assert_eq!(import_tickers(&paths).unwrap_err(), "Two files are both named AAA.csv");
}

#[test]
fn different_row_counts_list_every_short_ticker() {
    let dir = TestDir::new();
    let paths = [
        dir.write("LONG.csv", "time,value\na,1\nb,2\nc,3\n"),
        dir.write("ZZZ.csv", "time,value\na,1\n"),
        dir.write("AAA.csv", "time,value\na,1\nb,2\n"),
    ];

    let error = import_tickers(&paths).unwrap_err();

    assert!(error.contains("(3)"), "{error}");
    assert!(error.ends_with("AAA has 2 rows, ZZZ has 1 rows"), "{error}");
}

#[test]
fn a_bad_file_is_named_in_the_error() {
    let dir = TestDir::new();
    let paths = [dir.write("GOOD.csv", OHLC), dir.write("BAD.csv", "nope\n1\n")];
    assert!(import_tickers(&paths).unwrap_err().starts_with("BAD.csv: "));
}

#[test]
fn no_files_is_no_tickers() {
    assert!(import_tickers(&[]).unwrap().is_empty());
}

// ---------- strategy zips ----------

#[test]
fn imports_the_code_manifest_and_resources() {
    let strategy = import_zip(&[
        ("strategy.py", CODE.as_bytes()),
        ("manifest.toml", MANIFEST.as_bytes()),
        ("resources/model.bin", &[0, 255, 7]),
        ("notes.txt", b"ignored"),
    ])
    .unwrap();

    assert_eq!(strategy.code, CODE);
    assert_eq!(strategy.manifest.name, "Test");
    assert_eq!(strategy.resources.len(), 1);
    assert_eq!(strategy.resources["resources/model.bin"], vec![0, 255, 7]);
}

#[test]
fn both_files_are_needed() {
    let error = import_zip(&[("manifest.toml", MANIFEST.as_bytes())]).unwrap_err();
    assert_eq!(error, "zip is missing strategy.py");

    let error = import_zip(&[("strategy.py", CODE.as_bytes())]).unwrap_err();
    assert_eq!(error, "zip is missing manifest.toml");
}

#[test]
fn files_inside_a_folder_do_not_count() {
    let error = import_zip(&[
        ("mine/strategy.py", CODE.as_bytes()),
        ("mine/manifest.toml", MANIFEST.as_bytes()),
    ])
    .unwrap_err();
    assert_eq!(error, "zip is missing strategy.py");
}

#[test]
fn an_empty_zip_is_an_error() {
    assert!(import_zip(&[]).is_err());
}

#[test]
fn a_broken_manifest_is_an_error() {
    let files: [(&str, &[u8]); 2] = [("strategy.py", CODE.as_bytes()), ("manifest.toml", b"name = ")];
    assert!(import_zip(&files).unwrap_err().starts_with("manifest.toml:"));
}

#[test]
fn the_manifest_and_code_are_checked() {
    let no_tickers = MANIFEST.replace("[\"AAA\"]", "[]");
    let files = [("strategy.py", CODE.as_bytes()), ("manifest.toml", no_tickers.as_bytes())];
    assert!(import_zip(&files).unwrap_err().contains("data.tickers"));

    let files: [(&str, &[u8]); 2] = [("strategy.py", b"x = 1"), ("manifest.toml", MANIFEST.as_bytes())];
    assert!(import_zip(&files).unwrap_err().contains("evaluate(ctx)"));
}

#[test]
fn code_that_is_not_text_is_an_error() {
    let files: [(&str, &[u8]); 2] = [("strategy.py", &[0xff, 0xfe]), ("manifest.toml", MANIFEST.as_bytes())];
    assert!(import_zip(&files).is_err());
}

#[test]
fn a_file_that_is_not_a_zip_is_an_error() {
    let dir = TestDir::new();
    assert!(import_strategy(&dir.write("strategy.zip", "hello")).is_err());
    assert!(import_strategy("does/not/exist.zip").is_err());
}

// ---------- saving and loading ----------

#[test]
fn sims_survive_saving_and_loading() {
    let dir = TestDir::new();
    let path = dir.0.join("sims.msgpack");
    let mut first = sim("AAA", sim_ohlc(&[(1.0, 2.0), (2.0, 3.0)]));
    first.insert("BBB".into(), SimSeries::Value(vec![-1.5, 0.0]));

    save_sims(&path, &[first, sim("AAA", sim_ohlc(&[(5.0, 6.0)]))]).unwrap();
    let loaded = load_sims(&path).unwrap();

    assert_eq!(loaded.len(), 2);
    assert_eq!(loaded[0]["AAA"].levels(), vec![2.0, 3.0]);
    assert_eq!(loaded[0]["BBB"].levels(), vec![-1.5, 0.0]);
    assert_eq!(loaded[1]["AAA"].bar(0).open, 5.0);
}

#[test]
fn no_sims_survive_saving_and_loading() {
    let dir = TestDir::new();
    let path = dir.0.join("sims.msgpack");
    save_sims(&path, &[]).unwrap();
    assert!(load_sims(&path).unwrap().is_empty());
}

#[test]
fn msgpack_errors_name_the_file() {
    let dir = TestDir::new();

    let missing = load_msgpack::<Vec<String>>(&dir.0.join("missing.msgpack")).unwrap_err();
    assert!(missing.contains("missing.msgpack"), "{missing}");

    let path = dir.write("broken.msgpack", [0xc1]);
    let broken = load_msgpack::<Vec<String>>(Path::new(&path)).unwrap_err();
    assert!(broken.contains("broken.msgpack"), "{broken}");
}

#[test]
fn a_file_that_was_cut_off_is_an_error() {
    let dir = TestDir::new();
    let path = dir.0.join("list.msgpack");
    save_msgpack(&path, &vec!["one", "two", "three"]).unwrap();

    let bytes = std::fs::read(&path).unwrap();
    std::fs::write(&path, &bytes[..bytes.len() - 2]).unwrap();

    assert!(load_msgpack::<Vec<String>>(&path).is_err());
}

#[test]
fn saving_into_a_missing_folder_is_an_error() {
    let dir = TestDir::new();
    assert!(save_msgpack(&dir.0.join("missing/file"), &1).is_err());
    assert!(save_sims(&dir.0.join("missing/file"), &[]).is_err());
}

// ---------- merging results ----------

// results of a worker, one fill per path
fn save_worker(dir: &TestDir, process: usize, bars: &[usize]) {
    let fill = |&t: &usize| {
        vec![Fill {
            t,
            ticker: 0,
            quantity: 1.0,
            price: 10.0,
            commission: 0.0,
        }]
    };
    let results = RunResults {
        map: vec!["AAA".into()],
        starting_capital: 1000.0,
        execution: ExecutionSettings {
            slippage_bps: 5.0,
            ..Default::default()
        },
        sims: bars.iter().map(fill).collect(),
    };
    save_msgpack(&dir.0.join(format!("results_{process}.msgpack")), &results).unwrap();
}

#[test]
fn merged_results_keep_the_order_of_the_paths() {
    let dir = TestDir::new();
    save_worker(&dir, 0, &[1, 2]);
    save_worker(&dir, 1, &[3]);

    let merged = merge_results(&dir.0, &[(0, 2), (2, 3)]).unwrap();

    let order: Vec<usize> = merged.sims.iter().map(|fills| fills[0].t).collect();
    assert_eq!(order, vec![1, 2, 3]);
    assert_eq!(merged.map, vec!["AAA"]);
    assert_eq!(merged.starting_capital, 1000.0);
    assert_eq!(merged.execution.slippage_bps, 5.0);
}

#[test]
fn merging_needs_every_worker() {
    let dir = TestDir::new();
    save_worker(&dir, 0, &[1]);
    assert!(merge_results(&dir.0, &[(0, 1), (1, 2)]).is_err());
}

#[test]
fn merging_nothing_is_empty() {
    let dir = TestDir::new();
    assert!(merge_results(&dir.0, &[]).unwrap().sims.is_empty());
}

// ---------- commands ----------

#[test]
fn load_strategy_tells_the_ui_the_type_of_every_param() {
    let dir = TestDir::new();
    let params = "size = 2\nrate = 0.5\nfast = true\nmode = \"x\"\nlist = [1]";
    let text = MANIFEST.replace("size = 2", params);
    let files = [("strategy.py", CODE.as_bytes()), ("manifest.toml", text.as_bytes())];
    let path = write_zip(&dir, &files);
    let app = app();

    let info = block_on(load_strategy(path, app.state())).unwrap();

    let kinds: Vec<(&str, &str)> = info.params.iter().map(|p| (p.name.as_str(), p.kind)).collect();
    assert_eq!(
        kinds,
        [("size", "int"), ("rate", "float"), ("fast", "bool"), ("mode", "string"), ("list", "other")]
    );
    assert!(app.state::<AppData>().strategy.lock().unwrap().is_some());
}

#[test]
fn a_failed_strategy_import_keeps_the_old_one() {
    let app = app();
    let state = app.state::<AppData>();
    *state.strategy.lock().unwrap() = Some(strategy("old"));

    assert!(block_on(load_strategy("nope.zip".into(), app.state())).is_err());

    assert_eq!(state.strategy.lock().unwrap().as_ref().unwrap().code, "old");
}

#[test]
fn import_csv_sums_up_the_files_and_clears_old_sims() {
    let dir = TestDir::new();
    let values = "time,value\na,1\nb,2\n";
    let paths = vec![dir.write("ZZZ.csv", OHLC), dir.write("AAA.csv", values)];
    let app = app();
    let state = app.state::<AppData>();
    state.sims.lock().unwrap().push(sim("OLD", SimSeries::Value(vec![1.0])));

    let summary = block_on(import_csv(paths, app.state())).unwrap();

    let tickers: Vec<(&str, &str)> = summary.tickers.iter().map(|t| (t.name.as_str(), t.kind)).collect();
    assert_eq!(tickers, [("AAA", "value"), ("ZZZ", "ohlc")]); // sorted
    assert_eq!(summary.rows, 2);
    assert_eq!(summary.bytes as usize, OHLC.len() + values.len());
    assert_eq!((summary.first.as_deref(), summary.last.as_deref()), (Some("a"), Some("b")));
    assert!(state.sims.lock().unwrap().is_empty());
}

#[test]
fn a_failed_csv_import_keeps_the_old_data() {
    let dir = TestDir::new();
    let app = app();
    let state = app.state::<AppData>();
    state.series.lock().unwrap().insert("OLD".into(), ohlc(&[1.0]));
    state.sims.lock().unwrap().push(sim("OLD", SimSeries::Value(vec![1.0])));

    let paths = vec![dir.write("BAD.csv", "nope\n1\n")];
    assert!(block_on(import_csv(paths, app.state())).is_err());

    assert!(state.series.lock().unwrap().contains_key("OLD"));
    assert_eq!(state.sims.lock().unwrap().len(), 1);
}

#[test]
fn get_series_returns_one_ticker() {
    let app = app();
    let state = app.state::<AppData>();
    state.series.lock().unwrap().insert("AAA".into(), ohlc(&[1.0, 2.0]));

    assert_eq!(get_series("AAA".into(), app.state()).unwrap().len(), 2);
    assert_eq!(get_series("ZZZ".into(), app.state()).unwrap_err(), "no imported ticker ZZZ");
}
