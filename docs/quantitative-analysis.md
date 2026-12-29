# StratBench: quantitative analysis

Everything StratBench does to analyse a strategy.

## 1. Simulated price paths (Monte Carlo)

- **Path building:** builds any number of new price paths, of any length, by resampling your real bars.
  - OHLC bars are rescaled to the current price, so returns are kept.
  - Single-value series add up the real changes.
- **Politis-White sampling:** a stationary bootstrap that keeps runs of consecutive bars. The average run length comes from each series' autocorrelation, and the longest across tickers is used.
- **Random Historic sampling:** picks single bars, or windows of a random size within your min and max, at a probability you set.
- **Keep same dates together:** splits every date into groups of N consecutive bars, the last group gets the rest (N is at most the most bars seen in one date), and samples whole groups with either technique. With it on, window sizes count groups and Politis-White measures the run length on groups. The first group is never picked, because there is no bar before it.
- **Cross-ticker links:** every ticker uses the same sampled bars, so same-bar relationships between them are kept.

## 2. Backtest on every path

- **Timing:** the strategy decides at a bar's close and fills at the next bar's open. `history()` can't see future bars.
- **Positions:** long and short, on multiple tickers, in whole or fractional units.
- **Costs:** flat commission per order, commission in basis points and slippage in basis points.
- **Records:** every fill, plus equity marked to market at each close.

## 3. Metrics for each path

- Total return
- Maximum drawdown
- Volatility (standard deviation of bar returns)
- Sharpe ratio, with no risk-free rate subtracted
- Number of fills
- Time in market

Volatility and Sharpe are annualised from your data's dates, or shown per bar if the dates can't be read.

## 4. Distribution across paths

- **Metrics table:** 5th percentile, median, mean and 95th percentile of each metric above.
- **Equity fan chart:** 5th, 25th, 50th, 75th and 95th percentiles at every bar.
- **Density curves:** final returns and max drawdowns. Hovering shows the share of paths above or below a value.
- **Chance of a loss:** share of paths that end below starting capital.

## 5. Trade statistics (all paths pooled)

- Round trips, in total and per path
- Win rate
- Average trade, average win and average loss
- Profit factor (gross wins / gross losses)

Trade profits include costs. Positions still open at the end are valued at the last close, and reversals are split into two trades.

## 6. Parameter optimisation

- **Brute force:** tests every combination in your ranges.
- **Gradient descent:** starts from your current settings plus random points around them. Step sizes double while moves help and halve when they don't.
- **Fair comparison:** within a window, every variant runs on the same simulated paths.
- **Comparison views:** a parameter heatmap and a ranked list, by any of the metrics below.

| Metric per variant | Can be the target |
|---|---|
| Median Sharpe | Yes |
| Median final equity | Yes |
| 5th percentile final equity | Yes |
| Median max drawdown | Yes |
| 95th percentile max drawdown | Yes |
| Share of paths that lost money | Yes |
| Share of paths ruined (equity reached zero) | Yes |
| Median trades | No |

## 7. Walk-forward validation

- Splits the data into windows, fits on one, tests the best parameters on the next, then slides forward.
- Reports fit and test results per window, so you can see how much performance drops out of sample.
- Shows the median fit and test result across windows, and each variant's median fit result across the windows that tested it.

The test step runs on paths simulated from the next window, not on that window's actual price history.

## 8. Real history

- Runs the strategy once on your data exactly as imported, with the same fills and costs as every other backtest.
- Reports return, max drawdown, Sharpe, trade statistics and the equity curve.

## 9. Luck test

- **Method:** a permutation test. The strategy also runs on copies of your data with the bars in a random order.
- **What a shuffle keeps:** every bar is used once, so the returns, the start and the end price stay the same. All tickers share the order, so same-bar relationships are kept.
- **What it removes:** any pattern over time, such as trends or one ticker leading another.
- **p-value:** (shuffles with at least the real return + 1) / (shuffles + 1). Low means luck is an unlikely explanation, and 5% is the cut-off used in the app.
- **Comparison:** the real equity curve over the 5-95% and 25-75% bands of the shuffles, the real return on the distribution of shuffled returns, and the shuffled medians of return, drawdown and Sharpe.

If the parameters were optimised on the same data, the real result is flattered and the p-value is too low.
