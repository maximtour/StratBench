use super::*;
use crate::tests_common::{TestDir, lock_cancel, write_strategy};
use std::process::Stdio;

// small process that stands in for a worker
fn shell(command: &str, errors: Stdio) -> Child {
    let (program, flag) = if cfg!(windows) { ("cmd", "/C") } else { ("sh", "-c") };
    Command::new(program)
        .arg(flag)
        .arg(command)
        .stdout(Stdio::null())
        .stderr(errors)
        .spawn()
        .unwrap()
}

fn working_worker() -> Child {
    shell("exit 0", Stdio::null())
}

// prints an error and fails
fn failing_worker(dir: &TestDir, process: usize, message: &str) -> Child {
    let errors = File::create(dir.0.join(format!("errors_{process}.txt"))).unwrap();
    shell(&format!("echo {message}>&2&& exit 3"), errors.into())
}

// ---------- cancelling ----------

#[test]
fn cancel_stays_set_until_the_next_run() {
    let _lock = lock_cancel();
    reset_cancel();
    assert_eq!(check_cancel(), Ok(()));

    cancel_run();
    assert_eq!(check_cancel(), Err("Cancelled".to_string()));
    assert_eq!(check_cancel(), Err("Cancelled".to_string()));

    reset_cancel();
    assert_eq!(check_cancel(), Ok(()));
}

#[test]
fn a_cancelled_run_deletes_its_folder() {
    let dir = TestDir::new();
    dir.write("temp/path_0.msgpack", "x");

    let result = delete_if_cancelled(&dir.0, Err::<(), _>(CANCELLED.to_string()));

    assert_eq!(result, Err(CANCELLED.to_string()));
    assert!(!dir.0.exists());
}

#[test]
fn finished_and_failed_runs_keep_their_folder() {
    let dir = TestDir::new();

    assert_eq!(delete_if_cancelled(&dir.0, Ok(())), Ok(()));
    assert_eq!(delete_if_cancelled(&dir.0, Err::<(), _>("boom".into())), Err("boom".into()));
    assert!(dir.0.exists());
}

#[test]
fn cancelling_without_a_folder_is_fine() {
    let dir = TestDir::new();
    let missing = dir.0.join("missing");
    assert!(delete_if_cancelled(&missing, Err::<(), _>(CANCELLED.to_string())).is_err());
}

// ---------- waiting for workers ----------

#[test]
fn waiting_reports_the_start_and_the_end() {
    let _lock = lock_cancel();
    reset_cancel();
    let dir = TestDir::new();
    let mut seen = Vec::new();

    let children = vec![working_worker(), working_worker()];
    let result = wait_for_workers(&dir.0, children, 10, &mut |done, total| seen.push((done, total)));

    assert_eq!(result, Ok(()));
    assert_eq!(seen.first(), Some(&(0, 10)));
    assert_eq!(seen.last(), Some(&(10, 10)));
}

#[test]
fn waiting_adds_up_the_progress_of_every_worker() {
    let _lock = lock_cancel();
    reset_cancel();
    let dir = TestDir::new();
    dir.write("progress_0", "3");
    dir.write("progress_1", "4");
    let mut seen = Vec::new();

    let children = vec![working_worker(), working_worker()];
    wait_for_workers(&dir.0, children, 10, &mut |done, _| seen.push(done)).unwrap();

    assert!(seen.contains(&7), "{seen:?}");
}

#[test]
fn waiting_for_no_workers_finishes() {
    let _lock = lock_cancel();
    reset_cancel();
    let dir = TestDir::new();
    assert_eq!(wait_for_workers(&dir.0, vec![], 0, &mut |_, _| {}), Ok(()));
}

#[test]
fn a_failed_worker_returns_what_it_printed() {
    let _lock = lock_cancel();
    reset_cancel();
    let dir = TestDir::new();
    let children = vec![working_worker(), failing_worker(&dir, 1, "strategy_broke")];

    let error = wait_for_workers(&dir.0, children, 2, &mut |_, _| {}).unwrap_err();

    assert!(error.starts_with("process 1 failed"), "{error}");
    assert!(error.ends_with("strategy_broke"), "{error}");
}

#[test]
fn every_failed_worker_is_listed() {
    let _lock = lock_cancel();
    reset_cancel();
    let dir = TestDir::new();
    let children = vec![failing_worker(&dir, 0, "first"), failing_worker(&dir, 1, "second")];

    let error = wait_for_workers(&dir.0, children, 2, &mut |_, _| {}).unwrap_err();

    assert_eq!(error.lines().count(), 2);
    assert!(error.contains("first") && error.contains("second"), "{error}");
}

#[test]
fn cancelling_stops_the_workers_early() {
    let _lock = lock_cancel();
    reset_cancel();
    let dir = TestDir::new();
    let slow = if cfg!(windows) { "ping -n 20 127.0.0.1" } else { "sleep 20" };
    let children = vec![shell(slow, Stdio::null())];
    let started = std::time::Instant::now();

    // cancel on the first progress update
    let result = wait_for_workers(&dir.0, children, 1, &mut |_, _| cancel_run());
    reset_cancel();

    assert_eq!(result, Err(CANCELLED.to_string()));
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn workers_need_a_run_folder() {
    let dir = TestDir::new();
    assert!(start_workers(&dir.0.join("missing"), 1, "--worker").is_err());
}

// ---------- files ----------

#[test]
fn loads_the_strategy_and_manifest() {
    let dir = TestDir::new();
    write_strategy(&dir.0, "code");

    let (code, manifest) = load_strategy_files(&dir.0).unwrap();

    assert_eq!(code, "code");
    assert_eq!(manifest.name, "Test");
}

#[test]
fn missing_strategy_files_are_an_error() {
    let dir = TestDir::new();
    assert!(load_strategy_files(&dir.0).is_err());

    dir.write("strategy.py", "code"); // still no manifest
    assert!(load_strategy_files(&dir.0).is_err());
}

#[test]
fn a_broken_manifest_is_named_in_the_error() {
    let dir = TestDir::new();
    dir.write("strategy.py", "code");
    dir.write("manifest.toml", "name = ");

    let error = load_strategy_files(&dir.0).unwrap_err();
    assert!(error.starts_with("manifest.toml:"), "{error}");
}

#[test]
fn progress_is_none_until_it_can_be_read() {
    let dir = TestDir::new();
    assert_eq!(read_progress(&dir.0, 0), None); // no file yet

    // read while the worker is still writing
    for text in ["", "abc", "-1"] {
        dir.write("progress_0", text);
        assert_eq!(read_progress(&dir.0, 0), None, "{text:?}");
    }

    dir.write("progress_0", " 12\n");
    assert_eq!(read_progress(&dir.0, 0), Some(12));
}
