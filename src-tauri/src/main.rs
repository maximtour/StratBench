// hides the extra console window on windows, do not remove!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // collect the args
    let args: Vec<String> = std::env::args().collect();

    // worker mode, only run the strategy stuff
    let worker_result = match args.get(1).map(String::as_str) {
        Some("--worker") => Some(stratbench_lib::run_worker(&args[2..])),
        Some("--search-worker") => Some(stratbench_lib::run_search_worker(&args[2..])),
        Some("--gradient-worker") => Some(stratbench_lib::run_gradient_worker(&args[2..])),
        _ => None,
    };

    if let Some(result) = worker_result {
        match result {
            Ok(()) => std::process::exit(0), // exit fine
            Err(e) => {
                // error lol
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
    }

    stratbench_lib::run(); // normal start
}
