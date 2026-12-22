// works out the results of a run from the fills and closes
use crate::models::{Fill, PathStats, TradeTotals};

// equity quantiles sent to the ui
pub const QUANTILES: [f64; 5] = [0.05, 0.25, 0.5, 0.75, 0.95];

const FLAT: f64 = 1e-9; // tiny leftovers count as flat

// quantile of a sorted list
pub fn quantile(sorted: &[f64], q: f64) -> f64 {
    let n = sorted.len();
    if n == 0 {
        return f64::NAN;
    }
    let pos = (n - 1) as f64 * q;
    let lo = pos.floor() as usize;
    let hi = (lo + 1).min(n - 1);
    sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo as f64)
}

impl TradeTotals {
    fn add(&mut self, profit: f64) {
        self.count += 1;
        if profit > 0.0 {
            self.wins += 1;
            self.gross_win += profit;
        } else {
            self.gross_loss -= profit;
        }
    }
}

// cash, position and cash of the open trade of each ticker
struct Book<'a> {
    cash: f64,
    positions: Vec<f64>,
    trade_cash: Vec<f64>,
    trades: &'a mut TradeTotals,
}

impl Book<'_> {
    // fills happen at the open
    fn fill(&mut self, f: &Fill) {
        let k = f.ticker;
        let flow = -f.quantity * f.price - f.commission;
        self.cash += flow;

        let before = self.positions[k];
        let after = before + f.quantity;
        if before.abs() < FLAT {
            self.trade_cash[k] = flow; // new trade
        } else if after.abs() < FLAT || after.signum() == before.signum() {
            self.trade_cash[k] += flow;
            if after.abs() < FLAT {
                self.trades.add(self.trade_cash[k]); // closed
            }
        } else {
            // long to short or back, split the fill
            let closing = before.abs() / f.quantity.abs();
            self.trades.add(self.trade_cash[k] + flow * closing);
            self.trade_cash[k] = flow * (1.0 - closing);
        }
        self.positions[k] = if after.abs() < FLAT { 0.0 } else { after };
    }
}

// equity of every bar and the share of bars with a position
pub fn replay_path(
    fills: &[Fill],
    closes: &[Vec<f64>], // closes[ticker][t]
    start: f64,
    trades: &mut TradeTotals,
) -> (Vec<f64>, f64) {
    let tickers = closes.len();
    let steps = closes.first().map_or(0, Vec::len);
    let mut book = Book {
        cash: start,
        positions: vec![0.0; tickers],
        trade_cash: vec![0.0; tickers],
        trades,
    };
    let mut equity = Vec::with_capacity(steps);
    let mut exposed = 0;
    let mut next = 0; // next fill

    for t in 0..steps {
        while next < fills.len() && fills[next].t == t {
            book.fill(&fills[next]);
            next += 1;
        }
        let held: Vec<usize> = (0..tickers).filter(|&k| book.positions[k] != 0.0).collect();
        equity.push(book.cash + held.iter().map(|&k| book.positions[k] * closes[k][t]).sum::<f64>());
        exposed += usize::from(!held.is_empty());
    }

    // close open trades at the last close
    for k in 0..tickers {
        if book.positions[k] != 0.0 {
            book.trades.add(book.trade_cash[k] + book.positions[k] * closes[k][steps - 1]);
        }
    }
    let exposure = if steps > 0 { exposed as f64 / steps as f64 } else { 0.0 };
    (equity, exposure)
}

// return, drawdown, volatility and sharpe of one equity curve
pub fn path_stats(equity: &[f64], start: f64, fills: usize, exposure: f64) -> PathStats {
    let mut peak = f64::NEG_INFINITY;
    let mut max_drawdown: f64 = 0.0;
    let mut returns = Vec::new();
    for (t, &v) in equity.iter().enumerate() {
        peak = peak.max(v);
        if peak > 0.0 {
            max_drawdown = max_drawdown.max((peak - v) / peak);
        }
        if t > 0 && equity[t - 1] > 0.0 {
            returns.push(v / equity[t - 1] - 1.0);
        }
    }

    let (mut volatility, mut sharpe) = (None, None);
    if returns.len() > 1 {
        let n = returns.len() as f64;
        let mean = returns.iter().sum::<f64>() / n;
        let sd = (returns.iter().map(|r| (r - mean).powi(2)).sum::<f64>() / (n - 1.0)).sqrt();
        volatility = Some(sd);
        sharpe = (sd > 0.0).then(|| mean / sd);
    }

    PathStats {
        total_return: equity.last().map_or(0.0, |v| v / start - 1.0),
        max_drawdown,
        volatility,
        sharpe,
        fills,
        exposure,
    }
}

// bands[quantile][t] over every path
pub fn equity_bands(equity: &[Vec<f64>]) -> Vec<Vec<f64>> {
    let steps = equity.first().map_or(0, Vec::len);
    let mut bands = vec![Vec::with_capacity(steps); QUANTILES.len()];
    let mut column = Vec::with_capacity(equity.len());
    for t in 0..steps {
        column.clear();
        column.extend(equity.iter().map(|path| path[t]));
        column.sort_by(f64::total_cmp);
        for (band, q) in bands.iter_mut().zip(QUANTILES) {
            band.push(quantile(&column, q));
        }
    }
    bands
}

#[cfg(test)]
#[path = "tests/results.rs"]
mod tests;
