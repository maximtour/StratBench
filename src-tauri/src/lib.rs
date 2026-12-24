mod gradient; // gradient descent parameter search
mod history; // real history and the luck test
mod io; // importing and saving files
pub mod models;
mod optimisation; // brute-force parameter search
mod processes; // starts the worker processes
mod results; // sums up a strategy run
mod sampling; // picks the days of each path
mod simulation; // makes the paths and runs strategies
mod system; // checks the memory
mod validation;
mod walk_forward; // fits and tests the search on sliding windows

#[cfg(test)]
#[path = "tests/common.rs"]
mod tests_common; // helpers of the tests

use models::AppData;

// worker modes, called from main.rs
pub use gradient::gradient_worker_main as run_gradient_worker;
pub use optimisation::search_worker_main as run_search_worker;
pub use simulation::worker_main as run_worker;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init()) // file picker
        .manage(AppData::default())
        .invoke_handler(tauri::generate_handler![
            history::run_history,
            io::import_csv,
            io::get_series,
            io::load_strategy,
            processes::cancel_run,
            simulation::run_monte_carlo,
            simulation::get_path,
            simulation::get_fills,
            simulation::run_strategy,
            system::memory_budget,
            walk_forward::run_optimisation,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
