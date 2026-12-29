use super::*;
use crate::tests_common::{assert_close, ohlc, points};

const KINDS: [CarlosSamplingTechnique; 2] = [
    CarlosSamplingTechnique::RandomHistoric,
    CarlosSamplingTechnique::PolitisWhite,
];

fn windows(percent: f64, min: usize, max: usize) -> SamplingSettings {
    SamplingSettings {
        window_percent: percent,
        window_min: min,
        window_max: max,
        ..Default::default()
    }
}

// repeatable noise from -1 to 1
fn noise(count: usize) -> Vec<f64> {
    let mut state: u64 = 42;
    let mut values = Vec::with_capacity(count);
    for _ in 0..count {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        values.push((state >> 33) as f64 / (1u64 << 30) as f64 - 1.0);
    }
    values
}

// every value keeps most of the last one
fn sticky_noise(count: usize) -> Vec<f64> {
    let mut last = 0.0;
    let mut values = Vec::with_capacity(count);
    for x in noise(count) {
        last = 0.9 * last + x;
        values.push(last);
    }
    values
}

// steps that just go to the next day
fn steps_in_order(days: &[usize], len: usize) -> usize {
    days.windows(2).filter(|p| p[1] == next_day(p[0], len)).count()
}

// ---------- check_sampling ----------

#[test]
fn accepts_min_below_or_equal_to_max() {
    for (min, max) in [(1, 1), (1, 5), (5, 5)] {
        let sampling = Sampling {
            settings: windows(50.0, min, max),
            ..Default::default()
        };
        assert_eq!(check_sampling(&sampling), Ok(()));
    }
}

#[test]
fn rejects_min_above_max() {
    let sampling = Sampling {
        settings: windows(50.0, 6, 5),
        ..Default::default()
    };
    assert!(check_sampling(&sampling).is_err());
}

// ---------- small helpers ----------

#[test]
fn next_day_wraps_to_day_one() {
    assert_eq!(next_day(1, 5), 2);
    assert_eq!(next_day(4, 5), 1); // day 0 has no previous bar
    assert_eq!(next_day(1, 2), 1);
}

#[test]
fn shortest_series_picks_the_smallest() {
    let (a, b) = (ohlc(&[1.0, 2.0, 3.0]), ohlc(&[1.0, 2.0]));
    assert_eq!(shortest_series(&[&a, &b]), 2);
    assert_eq!(shortest_series(&[]), 0);
}

#[test]
fn changes_are_returns_for_ohlc() {
    let returns = changes(&ohlc(&[100.0, 110.0, 99.0]));

    assert_eq!(returns.len(), 2);
    assert_close(returns[0], 0.1);
    assert_close(returns[1], -0.1);
}

#[test]
fn changes_are_differences_for_values() {
    // can't divide by zero
    let differences = changes(&Series::Value(points(&[-1.0, 0.0, 2.0])));
    assert_eq!(differences, vec![1.0, 2.0]);
}

#[test]
fn changes_of_one_row_are_empty() {
    assert!(changes(&ohlc(&[100.0])).is_empty());
}

#[test]
fn autocovariance_at_lag_zero_is_the_variance() {
    assert_close(autocovariance(&[-1.0, 0.0, 1.0], 0), 2.0 / 3.0);
}

#[test]
fn autocovariance_is_negative_when_values_flip() {
    assert_close(autocovariance(&[1.0, -1.0, 1.0, -1.0], 1), -0.75);
}

#[test]
fn autocovariance_past_the_end_is_zero() {
    assert_eq!(autocovariance(&[1.0, -1.0], 5), 0.0);
}

// ---------- block length ----------

#[test]
fn flat_data_has_a_block_length_of_one() {
    assert_eq!(politis_white_block_length(&[0.0; 50]), 1.0);
    assert_eq!(politis_white_block_length(&[0.5]), 1.0);
}

#[test]
fn sticky_data_needs_longer_blocks_than_noise() {
    let random = politis_white_block_length(&noise(1000));
    let sticky = politis_white_block_length(&sticky_noise(1000));
    assert!(sticky > 2.0 * random, "random {random}, sticky {sticky}");
}

#[test]
fn block_length_is_close_to_the_theory() {
    // best length when every value keeps 0.9 of the last one
    let (n, keep) = (10_000.0_f64, 0.9_f64);
    let ratio = 2.0 * keep / (1.0 - keep * keep);
    let expected = (n * ratio * ratio).cbrt();

    let length = politis_white_block_length(&sticky_noise(10_000));

    assert!((length / expected - 1.0).abs() < 0.3, "expected {expected}, got {length}");
}

#[test]
fn block_length_stays_in_its_limits() {
    for count in [2, 3, 5, 10, 100, 1000] {
        let n = count as f64;
        let most = (3.0 * n.sqrt()).min(n / 3.0).ceil().max(1.0);
        let length = politis_white_block_length(&sticky_noise(count));
        assert!((1.0..=most).contains(&length), "{count} values gave {length}");
    }
}

// ---------- random historic ----------

#[test]
fn random_historic_has_the_right_shape() {
    let series = ohlc(&[1.0, 2.0, 3.0, 4.0]);
    let paths = sample_random_historic(&[&series], 7, 25, &windows(0.0, 1, 1));

    assert_eq!(paths.len(), 7);
    assert!(paths.iter().all(|days| days.len() == 25));
}

#[test]
fn random_historic_only_picks_days_with_a_previous_bar() {
    let series = ohlc(&[1.0, 2.0, 3.0, 4.0]);
    for percent in [0.0, 50.0, 100.0] {
        let paths = sample_random_historic(&[&series], 5, 200, &windows(percent, 1, 6));
        assert!(paths.iter().flatten().all(|day| (1..4).contains(day)));
    }
}

#[test]
fn a_window_as_long_as_the_path_is_in_order() {
    let series = ohlc(&[1.0; 10]);
    // longer than the data, so it has to wrap
    let paths = sample_random_historic(&[&series], 5, 30, &windows(100.0, 30, 30));

    for days in &paths {
        assert_eq!(steps_in_order(days, 10), 29);
    }
}

#[test]
fn a_window_never_makes_the_path_too_long() {
    let series = ohlc(&[1.0; 10]);
    let paths = sample_random_historic(&[&series], 3, 5, &windows(100.0, 100, 100));
    assert!(paths.iter().all(|days| days.len() == 5));
}

#[test]
fn window_sizes_do_nothing_at_zero_percent() {
    let series = ohlc(&[1.0; 1000]);
    let paths = sample_random_historic(&[&series], 1, 500, &windows(0.0, 500, 500));

    // a window would keep all 499 steps in order
    assert!(steps_in_order(&paths[0], 1000) < 100);
}

// ---------- politis white ----------

#[test]
fn politis_white_has_the_right_shape_and_days() {
    let series = ohlc(&[1.0, 2.0, 1.5, 3.0, 2.0]);
    let paths = sample_politis_white(&[&series], 4, 50, &SamplingSettings::default());

    assert_eq!(paths.len(), 4);
    assert!(paths.iter().all(|days| days.len() == 50));
    assert!(paths.iter().flatten().all(|day| (1..5).contains(day)));
}

#[test]
fn politis_white_keeps_runs_of_sticky_data() {
    // add up the noise so the changes are sticky
    let mut level = 0.0;
    let mut values = Vec::new();
    for x in sticky_noise(1000) {
        level += x;
        values.push(level);
    }

    let series = Series::Value(points(&values));
    let paths = sample_politis_white(&[&series], 1, 2000, &SamplingSettings::default());

    assert!(steps_in_order(&paths[0], 1000) > 1500);
}

// ---------- same dates together ----------

// one bar per count, `counts[d]` bars on date d
fn dated(counts: &[usize]) -> Series {
    let total = counts.iter().sum();
    let mut rows = points(&vec![1.0; total]);
    let dates = counts.iter().enumerate().flat_map(|(d, &count)| (0..count).map(move |b| (d, b)));
    for (row, (d, b)) in rows.iter_mut().zip(dates) {
        row.time = format!("2024-01-{:02}T{:02}:{:02}:00", d + 1, b / 60, b % 60);
    }
    Series::Value(rows)
}

fn grouped(kind: CarlosSamplingTechnique, size: usize) -> Sampling {
    Sampling {
        kind,
        settings: SamplingSettings { group_bars: size, ..Default::default() },
    }
}

#[test]
fn a_date_splits_into_groups_plus_the_rest() {
    let sizes: Vec<usize> = group_bars(&dated(&[40, 40]), 80, 6).iter().map(Range::len).collect();
    assert_eq!(sizes, [6, 6, 6, 6, 6, 6, 4, 6, 6, 6, 6, 6, 6, 4]);
}

#[test]
fn groups_never_cross_a_date() {
    assert_eq!(group_bars(&dated(&[2, 1, 3]), 6, 2), [0..2, 2..3, 3..5, 5..6]);
    assert_eq!(group_bars(&dated(&[2, 1, 3]), 6, 100), [0..2, 2..3, 3..6]);
}

#[test]
fn dates_can_end_with_a_space() {
    let mut rows = points(&[1.0; 3]);
    for (row, time) in rows.iter_mut().zip(["1/2/2024 09:30", "1/2/2024 16:00", "1/3/2024 09:30"]) {
        row.time = time.to_string();
    }
    assert_eq!(group_bars(&Series::Value(rows), 3, 5), [0..2, 2..3]);
}

#[test]
fn whole_groups_are_sampled_in_order() {
    let series = HashMap::from([("AAA".to_string(), dated(&[2; 20]))]);
    for kind in KINDS {
        let paths = sample_days(&series, &grouped(kind, 2), 20, 101);
        for path in &paths {
            assert_eq!(path.len(), 101);
            for pair in path.chunks(2) {
                assert_eq!(pair[0] % 2, 0, "a day starts with its first bar");
                assert!(pair.len() == 1 || pair[1] == pair[0] + 1);
            }
        }
        // not just one day after the other
        assert!(paths.iter().any(|p| steps_in_order(p, 40) < 100));
    }
}

#[test]
fn every_ticker_can_be_shorter_than_the_dates() {
    let series = HashMap::from([("AAA".to_string(), dated(&[2; 20])), ("BBB".to_string(), dated(&[2; 5]))]);
    for kind in KINDS {
        let paths = sample_days(&series, &grouped(kind, 2), 5, 50);
        assert!(paths.iter().flatten().all(|&day| day < 10));
    }
}

#[test]
fn one_group_still_works() {
    let series = HashMap::from([("AAA".to_string(), dated(&[4]))]);
    for kind in KINDS {
        assert_eq!(sample_days(&series, &grouped(kind, 9), 1, 7), [[1, 2, 3, 1, 2, 3, 1]]);
    }
}

// ---------- edge cases of both ----------

#[test]
fn two_rows_only_have_one_day_to_pick() {
    let series = HashMap::from([("AAA".to_string(), ohlc(&[1.0, 2.0]))]);
    for kind in KINDS {
        let sampling = Sampling {
            kind,
            ..Default::default()
        };
        assert_eq!(sample_days(&series, &sampling, 2, 3), vec![vec![1, 1, 1]; 2]);
    }
}

#[test]
fn no_paths_or_no_steps_is_fine() {
    let series = HashMap::from([("AAA".to_string(), ohlc(&[1.0, 2.0, 3.0]))]);
    for kind in KINDS {
        let sampling = Sampling {
            kind,
            ..Default::default()
        };
        assert!(sample_days(&series, &sampling, 0, 10).is_empty());
        assert_eq!(sample_days(&series, &sampling, 2, 0), vec![Vec::<usize>::new(); 2]);
    }
}

#[test]
fn days_stay_inside_the_shortest_ticker() {
    let series = HashMap::from([
        ("LONG".to_string(), ohlc(&[1.0; 50])),
        ("SHORT".to_string(), ohlc(&[1.0; 3])),
    ]);
    for kind in KINDS {
        let sampling = Sampling {
            kind,
            ..Default::default()
        };
        let paths = sample_days(&series, &sampling, 5, 100);
        assert!(paths.iter().flatten().all(|&day| day < 3));
    }
}
