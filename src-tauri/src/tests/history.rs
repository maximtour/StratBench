use super::*;
use crate::models::{Fill, SimBar};
use crate::tests_common::{assert_close, bar, points};

// an ohlc and a value ticker that move together
fn series() -> HashMap<String, Series> {
    let closes = [100.0, 110.0, 99.0, 120.0, 90.0, 95.0];
    let bars = closes.iter().map(|&c| bar(c - 1.0, c + 2.0, c - 3.0, c)).collect();
    HashMap::from([
        ("AAA".to_string(), Series::Ohlc(bars)),
        ("TMP".to_string(), Series::Value(points(&[0.1, 0.3, -0.2, 0.7, 0.4, 1.1]))),
    ])
}

fn bars(path: &HashMap<String, SimSeries>) -> &[SimBar] {
    match &path["AAA"] {
        SimSeries::Ohlc(bars) => bars,
        SimSeries::Value(_) => panic!("AAA is ohlc"),
    }
}

fn stats(total_return: f64) -> PathStats {
    PathStats {
        total_return,
        max_drawdown: 0.0,
        volatility: None,
        sharpe: None,
        fills: 0,
        exposure: 0.0,
    }
}

// moves between the levels, sorted
fn sorted_moves(levels: &[f64], ratio: bool) -> Vec<f64> {
    let mut moves: Vec<f64> = levels
        .windows(2)
        .map(|w| if ratio { w[1] / w[0] } else { w[1] - w[0] })
        .collect();
    moves.sort_by(f64::total_cmp);
    moves
}

#[test]
fn real_history_is_exactly_the_data() {
    let path = real_history(&series());
    let first = bars(&path)[0];

    assert_eq!((first.open, first.high, first.low, first.close), (99.0, 102.0, 97.0, 100.0));
    assert_eq!(path["AAA"].levels(), vec![100.0, 110.0, 99.0, 120.0, 90.0, 95.0]);
    assert_eq!(path["TMP"].levels(), vec![0.1, 0.3, -0.2, 0.7, 0.4, 1.1]);
}

#[test]
fn a_shuffle_uses_every_move_once() {
    let real = real_history(&series());
    let shuffled = shuffled_history(&series(), 6);

    for (ticker, ratio) in [("AAA", true), ("TMP", false)] {
        let (a, b) = (real[ticker].levels(), shuffled[ticker].levels());
        assert_eq!(a.len(), b.len());
        for (x, y) in sorted_moves(&a, ratio).iter().zip(sorted_moves(&b, ratio)) {
            assert_close(y, *x);
        }

        // same start and same end
        assert_eq!(b[0], a[0]);
        assert_close(b[5], a[5]);
    }
}

#[test]
fn a_shuffle_changes_the_order() {
    let real = real_history(&series())["AAA"].levels();
    let changed = (0..50).any(|_| {
        let levels = shuffled_history(&series(), 6)["AAA"].levels();
        levels.iter().zip(&real).any(|(a, b)| (a - b).abs() > 1e-6)
    });
    assert!(changed);
}

#[test]
fn tickers_share_the_shuffled_order() {
    let s = series();
    let real = real_history(&s);
    let shuffled = shuffled_history(&s, 6);
    let (aaa, tmp) = (real["AAA"].levels(), real["TMP"].levels());
    let (new_aaa, new_tmp) = (shuffled["AAA"].levels(), shuffled["TMP"].levels());

    // every pair of moves was on the same real day
    for t in 1..6 {
        let ratio = new_aaa[t] / new_aaa[t - 1];
        let day = (1..6).find(|&d| (aaa[d] / aaa[d - 1] - ratio).abs() < 1e-9).unwrap();
        assert_close(new_tmp[t] - new_tmp[t - 1], tmp[day] - tmp[day - 1]);
    }
}

#[test]
fn p_value_counts_the_shuffles_that_did_as_well() {
    let shuffled = [stats(0.3), stats(0.2), stats(0.1), stats(-0.1)];
    let (as_good, p_value) = luck_test(&stats(0.2), &shuffled);
    assert_eq!(as_good, 2); // a tie counts
    assert_close(p_value, 3.0 / 5.0);
}

#[test]
fn p_value_is_never_zero() {
    let (as_good, p_value) = luck_test(&stats(1.0), &vec![stats(0.0); 99]);
    assert_eq!(as_good, 0);
    assert_close(p_value, 0.01);
}

#[test]
fn never_trading_proves_nothing() {
    assert_close(luck_test(&stats(0.0), &vec![stats(0.0); 9]).1, 1.0);
}

#[test]
fn the_real_run_is_kept_apart_from_the_shuffles() {
    let fill = |quantity| Fill { t: 1, ticker: 0, quantity, price: 10.0, commission: 0.0 };
    let path = |last| HashMap::from([("AAA".to_string(), SimSeries::Value(vec![10.0, 10.0, last]))]);
    let results = RunResults {
        map: vec!["AAA".into()],
        starting_capital: 1000.0,
        sims: vec![vec![fill(10.0)], vec![fill(10.0)], vec![]],
        ..Default::default()
    };

    let run = summarise_history(results, &[path(12.0), path(9.0), path(12.0)], "runs/1".into());

    assert_eq!((run.real.paths, run.shuffled.paths), (1, 2));
    assert_close(run.real.stats[0].total_return, 0.02);
    assert_close(run.shuffled.stats[0].total_return, -0.01);
    assert_eq!((run.real.trades.count, run.shuffled.trades.count), (1, 1));
    assert_eq!(run.as_good, 0);
    assert_close(run.p_value, 1.0 / 3.0);
}
