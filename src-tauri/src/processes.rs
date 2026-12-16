// starts the workers and waits for them
use std::fs::File;
use std::path::Path;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::models::Manifest;

// error of a cancelled run, same in progress.ts
const CANCELLED: &str = "Cancelled";

// set by the cancel button
static CANCEL_REQUESTED: AtomicBool = AtomicBool::new(false);

// called by the cancel button
#[tauri::command]
pub fn cancel_run() {
    CANCEL_REQUESTED.store(true, Ordering::Relaxed);
}

// reset before every run
pub fn reset_cancel() {
    CANCEL_REQUESTED.store(false, Ordering::Relaxed);
}

// returns an error if the user cancelled
pub fn check_cancel() -> Result<(), String> {
    if CANCEL_REQUESTED.load(Ordering::Relaxed) {
        return Err(CANCELLED.to_string());
    }
    Ok(())
}

// delete the run folder if it was cancelled
pub fn delete_if_cancelled<T>(run_dir: &Path, result: Result<T, String>) -> Result<T, String> {
    if result.as_ref().is_err_and(|e| e == CANCELLED) {
        let _ = std::fs::remove_dir_all(run_dir);
    }
    result
}

// start one worker per chunk
pub fn start_workers(
    run_dir: &Path,
    process_count: usize,
    mode: &str, // "--worker" or "--search-worker"
) -> Result<Vec<Child>, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?; // path of this program
    let mut children = Vec::with_capacity(process_count);

    // for each process
    for process in 0..process_count {
        let errors = File::create(run_dir.join(format!("errors_{process}.txt")))
            .map_err(|e| e.to_string())?;

        let child = Command::new(&exe)
            .arg(mode)
            .arg(run_dir) // run folder
            .arg(process.to_string()) // which chunk to run
            .stderr(errors)
            .spawn()
            .map_err(|e| format!("couldn't start process {process}: {e}"))?;

        children.push(child);
    }

    Ok(children)
}

// wait for every worker and collect the errors
pub fn wait_for_workers(
    run_dir: &Path,
    children: Vec<Child>,
    total: usize, // simulations over all workers
    on_progress: &mut dyn FnMut(usize, usize),
) -> Result<(), String> {
    // last progress of each worker
    let mut finished = vec![0usize; children.len()];
    let mut errors = Vec::new();
    let mut running: Vec<(usize, Child)> = children.into_iter().enumerate().collect();
    on_progress(0, total);

    while !running.is_empty() {
        // stop everything if cancelled
        if let Err(cancelled) = check_cancel() {
            for (_, child) in &mut running {
                let _ = child.kill(); // fine if it already finished
                let _ = child.wait(); // wait until it's gone
            }
            return Err(cancelled);
        }

        // add up the progress
        for (process, count) in finished.iter_mut().enumerate() {
            *count = read_progress(run_dir, process).unwrap_or(*count);
        }
        on_progress(finished.iter().sum(), total);

        running.retain_mut(|(process, child)| match child.try_wait() {
            Ok(Some(status)) => {
                // finished
                if !status.success() {
                    // the worker prints its error to stderr
                    let message =
                        std::fs::read_to_string(run_dir.join(format!("errors_{process}.txt")))
                            .unwrap_or_default();
                    errors.push(format!(
                        "process {process} failed ({status}): {}",
                        message.trim()
                    ));
                }
                false // remove it
            }
            Ok(None) => true, // still running
            Err(e) => {
                errors.push(format!("process {process}: {e}"));
                false
            }
        });
        std::thread::sleep(Duration::from_millis(100)); // back to sleep, we check on you again soon!
    }

    if !errors.is_empty() {
        return Err(errors.join("\n"));
    }
    on_progress(total, total);

    Ok(())
}

// read the strategy and manifest from the run folder
pub fn load_strategy_files(run_dir: &Path) -> Result<(String, Manifest), String> {
    let code = std::fs::read_to_string(run_dir.join("strategy.py")).map_err(|e| e.to_string())?;

    let manifest_text =
        std::fs::read_to_string(run_dir.join("manifest.toml")).map_err(|e| e.to_string())?;
    let manifest = toml::from_str(&manifest_text).map_err(|e| format!("manifest.toml: {e}"))?;

    Ok((code, manifest))
}

// how many simulations a worker finished
fn read_progress(run_dir: &Path, process: usize) -> Option<usize> {
    let text = std::fs::read_to_string(run_dir.join(format!("progress_{process}"))).ok()?;
    text.trim().parse().ok()
}

#[cfg(test)]
#[path = "tests/processes.rs"]
mod tests;
