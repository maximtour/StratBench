use super::*;

#[test]
fn memory_budget_leaves_2_gb_free() {
    let mut sys = sysinfo::System::new().unwrap();
    sys.refresh_memory();
    let total = sys.total_memory();

    let budget = memory_budget().unwrap();

    assert_eq!(budget, total.saturating_sub(2 * 1024 * 1024 * 1024));
}
