# StratBench

A desktop app for testing Python trading strategies on Monte Carlo simulations of your own data. Built with Tauri, Rust and TypeScript.

![Results of a strategy across 200 simulated paths](screenshots/results.png)

## Features

- **Your own data:** import OHLC or single-value CSVs, one per ticker, and view them as lines or candles.
- **Monte Carlo simulations:** build new price paths from your real bars. Every ticker uses the same sampled bars, so they keep moving together.
- **Two sampling techniques:** Polis-White keeps runs of consecutive bars and picks their length from the data. Random Historic picks single bars or windows.
- **Python strategies:** go long or short on any number of tickers.
- **Trading costs:** set commission and slippage per strategy.
- **Parallel runs:** strategies run across multiple processes.
- **Trades:** see every order on the chart of a simulated path.
- **Results:** equity spread, final returns, max drawdowns and trade stats across all paths.
- **Optimisation:** test every combination of parameter values, or search faster with gradient descent, then compare them on a heatmap and ranked list.

## Screenshots

All taken with the [example data and `lead_lag` strategy](#examples).

**Simulated price:** one of the generated paths.

![Candle chart of a simulated path](screenshots/simulation.png)

**Trades:** every order the strategy made on a path.

![Candle chart with trades marked and the order history](screenshots/trades.png)

**Optimisation:** 80 parameter combinations, each tested on 200 paths.

![Heatmap and ranking of parameter combinations](screenshots/optimisation.png)

## Download

Get the Windows zip from the [latest release](https://github.com/maximtour/StratBench/releases/latest), extract it and run `StratBench.exe`. Python is included.

## Running from source

You need [Node.js](https://nodejs.org), [Rust](https://rustup.rs), Python 3 and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```
npm install
npm run tauri dev
```

To build an installer, run `npm run tauri build`.

## Running the tests

Run `npm install` first. From the project folder, test the user interface:

```
npm test
```

From `src-tauri`, test the simulation engine (needs Python 3):

```
cargo test
```

The tests use temporary folders and never touch your saved runs.

## Usage

1. **Data:** drop one CSV per ticker. The file name is the ticker, and all files need the same number of rows.
2. **Simulations:** pick a sampling technique and press **Generate**.
3. **Strategy:** drop a strategy `.zip`.
4. **Run strategy:** see how it did in the Trades and Results tabs.

| CSV type | Columns |
|---|---|
| OHLC | `time, open, high, low, close`, optional `volume` |
| Single value | `time, value` |

See [data_template](data_template) for an example of each.

## Examples

Drop all three CSVs from [tests/data](tests/data) on the app, then one of the strategy zips from [tests/strategies](tests/strategies).

**Data:** 2,048 generated hourly bars per file.

| File | Type | What it is |
|---|---|---|
| `PEER.csv` | OHLC | A stock that moves first |
| `TEST.csv` | OHLC | A stock that follows PEER and the temperature, one bar later |
| `TEMP.csv` | Single value | Temperature with a daily cycle |

**Strategies:**

| File | What it does | What to expect |
|---|---|---|
| `lead_lag.zip` | Trades TEST, long or short, using the last moves in PEER and TEMP | Has an edge, because the data was built with this link |
| `sma_crossover.zip` | Buys TEST or PEER when the fast moving average crosses above the slow one, and exits when it crosses below | No edge, a baseline to compare against |

More detail is in [tests/README.md](tests/README.md).

## Writing a strategy

Copy [strategy_template](strategy_template), set your tickers in `manifest.toml` (`tickers` and `trade`), edit `strategy.py` and zip the files.

A strategy is a `.zip` with these files at the top level:

| File | Purpose |
|---|---|
| `manifest.toml` | Tickers, capital, fees and parameters |
| `strategy.py` | The strategy code |
| `resources/` | Extra files (optional, strategies can't read them yet) |

`strategy.py` defines `evaluate(ctx)`, which is called at the close of every bar. The orders it returns fill at the next bar's open. Every `quantity` must be a number above 0, anything else (like `nan`) stops the run.

```python
def evaluate(ctx):
    if ctx.position("AAPL") != 0:
        return []

    bar = ctx.history("AAPL", 1)[-1]
    quantity = int(0.1 * ctx.equity / bar.close)
    if quantity <= 0:
        return []  # too expensive
    return [{"ticker": "AAPL", "side": "buy", "quantity": quantity}]
```

| `ctx` | Returns |
|---|---|
| `history(ticker, n)` | Last `n` bars, oldest first |
| `position(ticker)` | Units held, negative if short |
| `params` | `[params]` from the manifest |
| `tickers` | Every ticker |
| `t` | Current bar number |
| `cash`, `equity` | Account values |

## Project structure

```
src/                 user interface (TypeScript)
src-tauri/           simulation engine (Rust)
strategy_template/   starting point for a strategy
data_template/       example of each CSV type
src-tauri/src/tests/ engine tests (Rust)
tests/               example data and strategies
tests/ui/            user interface tests (TypeScript)
screenshots/         images for this README
```

## Credits

Icons adapted from [Minimal UI Icons](https://www.figma.com/community/file/1510938712259463690/minimal-ui-icons) by Rameena J., licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Recoloured, and the tick and cross are cut out of larger icons.

## License

[GPL-3.0](LICENSE). The icons are under CC BY 4.0, see Credits.
