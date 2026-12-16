use super::*;
use crate::tests_common::{ohlc, points};

// (fit start, test start, test end) of every window
fn splits(rows: usize, percent: f64) -> Vec<(usize, usize, usize)> {
    let mut splits = Vec::new();
    for (fit, test) in split_windows(rows, percent) {
        assert_eq!(fit.end, test.start); // test is right after the fit
        splits.push((fit.start, test.start, test.end));
    }
    splits
}

#[test]
fn windows_slide_forward_by_their_size() {
    assert_eq!(
        splits(100, 25.0),
        vec![(0, 25, 50), (25, 50, 75), (50, 75, 100)]
    );
}

#[test]
fn the_last_test_gets_the_leftover_rows() {
    assert_eq!(splits(100, 30.0), vec![(0, 30, 60), (30, 60, 100)]);
    assert_eq!(splits(105, 50.0), vec![(0, 52, 105)]);
}

#[test]
fn a_big_window_does_not_slide() {
    assert_eq!(splits(100, 50.0), vec![(0, 50, 100)]);
    assert_eq!(splits(100, 80.0), vec![(0, 80, 100)]);
}

#[test]
fn window_sizes_have_no_float_errors() {
    assert_eq!(splits(1000, 32.3)[0].1, 323);
    assert_eq!(splits(1000, 0.7)[0].1, 7);
}

#[test]
fn every_row_after_the_first_window_is_tested_once() {
    for rows in 4..200 {
        for percent in 1..100 {
            let size = rows * percent / 100;
            if size < 2 || rows - size < 2 {
                continue; // blocked by the ui
            }

            let mut next = size;
            for (fit, test) in split_windows(rows, percent as f64) {
                assert_eq!(fit.len(), size);
                assert_eq!(test.start, next);
                assert!(test.len() >= 2);
                next = test.end;
            }
            assert_eq!(next, rows, "{rows} rows at {percent}%");
        }
    }
}

#[test]
fn every_ticker_is_cut_to_the_same_rows() {
    let series = HashMap::from([
        ("AAA".to_string(), ohlc(&[1.0, 2.0, 3.0, 4.0])),
        (
            "BBB".to_string(),
            Series::Value(points(&[5.0, 6.0, 7.0, 8.0])),
        ),
    ]);

    let cut = slice_series(&series, &(1..3));

    assert_eq!((cut["AAA"].level(0), cut["AAA"].level(1)), (2.0, 3.0));
    assert_eq!((cut["BBB"].level(0), cut["BBB"].level(1)), (6.0, 7.0));
    assert!(cut.values().all(|s| s.len() == 2));
}

#[test]
fn times_are_the_first_and_last_row() {
    let series = HashMap::from([("AAA".to_string(), Series::Value(points(&[1.0, 2.0, 3.0])))]);
    assert_eq!(
        times(&slice_series(&series, &(1..3))),
        vec![Some("t1"), Some("t2")]
    );
}
