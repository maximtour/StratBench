// checks the machine we run on

// total ram minus 2 gb
#[tauri::command]
pub fn memory_budget() -> Result<u64, String> {
    const HEADROOM: u64 = 2 * 1024 * 1024 * 1024;

    let mut sys = sysinfo::System::new().map_err(|e| e.to_string())?;
    sys.refresh_memory();
    Ok(sys.total_memory().saturating_sub(HEADROOM))
}

#[cfg(test)]
#[path = "tests/system.rs"]
mod tests;
