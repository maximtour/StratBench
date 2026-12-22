use super::*;
use crate::tests_common::assert_close;

fn fill(t: usize, quantity: f64, price: f64, commission: f64, ticker: usize) -> Fill {
    Fill {
        t,
        ticker,
        quantity,
        price,
        commission,
    }
}

// one ticker, 1000 to start
fn replay(closes: &[f64], fills: &[Fill]) -> (TradeTotals, PathStats) {
    let mut trades = TradeTotals::default();
    let (equity, exposure) = replay_path(fills, &[closes.to_vec()], 1000.0, &mut trades);
    (trades, path_stats(&equity, 1000.0, fills.len(), exposure))
}

// profit of every trade as one number
fn net(trades: &TradeTotals) -> f64 {
    trades.gross_win - trades.gross_loss
}

#[test]
fn counts_a_long_from_its_fills_and_fees() {
    // buy 10 at 10, sell at 12, fee of 1 each way
    let (trades, stats) = replay(&[10.0, 10.0, 12.0], &[fill(1, 10.0, 10.0, 1.0, 0), fill(2, -10.0, 12.0, 1.0, 0)]);
    assert_eq!((trades.count, trades.wins), (1, 1));
    assert_close(net(&trades), 18.0);
    assert_close(stats.total_return, 0.018);
}

#[test]
fn counts_a_short_that_falls_as_a_win() {
    let (trades, _) = replay(&[10.0, 10.0, 8.0], &[fill(1, -10.0, 10.0, 0.0, 0), fill(2, 10.0, 8.0, 0.0, 0)]);
    assert_eq!(trades.wins, 1);
    assert_close(trades.gross_win, 20.0);
}

#[test]
fn closes_an_open_trade_at_the_last_close() {
    let (trades, _) = replay(&[10.0, 10.0, 15.0], &[fill(1, 10.0, 10.0, 0.0, 0)]);
    assert_eq!(trades.count, 1);
    assert_close(net(&trades), 50.0);
}

#[test]
fn keeps_adding_and_reducing_in_one_trade() {
    let fills = [
        fill(1, 10.0, 10.0, 0.0, 0),
        fill(2, 10.0, 12.0, 0.0, 0),
        fill(3, -5.0, 14.0, 0.0, 0),
        fill(4, -15.0, 14.0, 0.0, 0),
    ];
    let (trades, _) = replay(&[10.0, 10.0, 12.0, 14.0, 14.0], &fills);
    assert_eq!(trades.count, 1);
    assert_close(net(&trades), 60.0); // 10 * 4 + 10 * 2
}

#[test]
fn splits_a_fill_that_flips_long_to_short() {
    // long 10 makes 20, then short 5 loses 10
    let fills = [fill(1, 10.0, 10.0, 0.0, 0), fill(2, -15.0, 12.0, 0.0, 0), fill(3, 5.0, 14.0, 0.0, 0)];
    let (trades, _) = replay(&[10.0, 10.0, 12.0, 14.0], &fills);
    assert_eq!((trades.count, trades.wins), (2, 1));
    assert_close(trades.gross_win, 20.0);
    assert_close(trades.gross_loss, 10.0);
}

#[test]
fn shares_the_fee_of_a_flip_between_both_trades() {
    // 3 of fees, 2 for closing 10 and 1 for opening 5
    let fills = [fill(1, 10.0, 10.0, 0.0, 0), fill(2, -15.0, 10.0, 3.0, 0), fill(3, 5.0, 10.0, 0.0, 0)];
    let (trades, _) = replay(&[10.0; 4], &fills);
    assert_close(trades.gross_loss, 3.0);
    assert_close(trades.gross_loss / trades.count as f64, 1.5);
}

#[test]
fn treats_tiny_leftovers_as_flat() {
    // 0.1 + 0.2 - 0.3 isn't exactly 0
    let fills = [fill(1, 0.1, 10.0, 0.0, 0), fill(1, 0.2, 10.0, 0.0, 0), fill(2, -0.3, 10.0, 0.0, 0)];
    let (trades, stats) = replay(&[10.0, 10.0, 10.0, 99.0], &fills);
    assert_eq!(trades.count, 1);
    assert_close(stats.exposure, 0.25);
}

#[test]
fn keeps_the_tickers_apart() {
    let closes = [vec![10.0, 10.0, 15.0], vec![50.0, 50.0, 40.0]];
    let fills = [fill(1, 1.0, 10.0, 0.0, 0), fill(1, -1.0, 50.0, 0.0, 1)];
    let mut trades = TradeTotals::default();
    let (equity, _) = replay_path(&fills, &closes, 1000.0, &mut trades);
    assert_eq!(trades.count, 2);
    assert_close(net(&trades), 15.0); // 5 and 10
    assert_close(equity[2], 1015.0);
}

#[test]
fn has_no_sharpe_when_nothing_was_traded() {
    let (trades, stats) = replay(&[10.0, 11.0, 12.0], &[]);
    assert_eq!(trades.count, 0);
    assert_close(stats.total_return, 0.0);
    assert_eq!(stats.volatility, Some(0.0));
    assert_eq!(stats.sharpe, None);
}

#[test]
fn has_no_volatility_under_two_returns() {
    let (_, stats) = replay(&[10.0, 10.0], &[]);
    assert_eq!((stats.volatility, stats.sharpe), (None, None));
}

#[test]
fn finds_the_worst_fall_from_a_peak() {
    // 100 units, equity 1000, 2000, 1500, 3000
    let (_, stats) = replay(&[10.0, 10.0, 20.0, 15.0, 30.0], &[fill(1, 100.0, 10.0, 0.0, 0)]);
    assert_close(stats.max_drawdown, 0.25);
}

#[test]
fn works_out_sharpe_and_volatility_from_the_returns() {
    // returns of 0%, 10% and -10%
    let (_, stats) = replay(&[10.0, 10.0, 11.0, 9.9], &[fill(1, 100.0, 10.0, 0.0, 0)]);
    assert_close(stats.volatility.unwrap(), 0.1);
    assert_close(stats.sharpe.unwrap(), 0.0);
}

#[test]
fn handles_an_account_that_went_below_zero() {
    // 200 units at 10 is 1000 of debt
    let (_, stats) = replay(&[10.0, 10.0, 4.0, 4.0], &[fill(1, 200.0, 10.0, 0.0, 0)]);
    assert_close(stats.total_return, -1.2);
    assert_close(stats.max_drawdown, 1.2);
}

#[test]
fn takes_the_bands_over_all_the_paths() {
    let equity = [vec![1.0, 30.0], vec![1.0, 10.0], vec![1.0, 20.0]];
    let bands = equity_bands(&equity);
    assert_eq!(bands.len(), 5);
    assert_eq!(bands[2], vec![1.0, 20.0]); // median
    assert_close(bands[0][1], 11.0); // 5th
    assert_close(bands[4][1], 29.0); // 95th
}

#[test]
fn has_no_bands_without_paths() {
    assert_eq!(equity_bands(&[]), vec![Vec::<f64>::new(); 5]);
}

#[test]
fn quantile_of_nothing_is_nan() {
    assert!(quantile(&[], 0.5).is_nan());
}
