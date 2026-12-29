<div align="center">

# StratBench

**Test Python trading strategies on Monte Carlo simulations of your own data.**

[![Latest release](https://img.shields.io/github/v/release/maximtour/StratBench?color=2563eb)](https://github.com/maximtour/StratBench/releases/latest)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-2ebd85)](LICENSE)

[Download](#download) · [Screens](#screens) · [Usage](#usage) · [Examples](#examples) · [Writing a strategy](#writing-a-strategy) · [Running from source](#running-from-source)

![Results of a strategy across 200 simulated paths](docs/screenshots/results.png)

</div>

A single backtest only shows how a strategy did on one history. StratBench builds hundreds of new price paths from your real bars and runs your strategy on all of them, so you can see the spread of outcomes. It's a desktop app built with Tauri, Rust and TypeScript.

## Download

Get the Windows zip from the [latest release](https://github.com/maximtour/StratBench/releases/latest), extract it and run `StratBench.exe`. Python 3.12 is included, you don't need to install it.

## Features

| | |
|---|---|
| **Your own data** | Import OHLC or single-value CSVs, one per ticker, and view them as candles or lines. |
| **Monte Carlo simulations** | Build new price paths from your real bars. Every ticker uses the same sampled bars, so they keep moving together. |
| **Two sampling techniques** | Polis-White keeps runs of consecutive bars and picks their length from the data. Random Historic picks single bars or windows. Both can keep bars of the same date together. |
| **Python strategies** | Go long or short on any number of tickers. |
| **Trading costs** | Set commission and slippage per strategy. |
| **Trades** | See every order on the chart of a simulated path. |
| **Results** | Equity spread, final returns, max drawdowns and trade stats across all paths. |
| **Walk forward optimisation** | Find the best parameters on one window of your data, test them on the next, then slide forward. Test every combination in your ranges, or let gradient descent start from your current settings and find better ones, then compare them on a heatmap and ranked list. |
| **Real history** | Run the strategy on your data exactly as it happened. |
| **Luck test** | Compare the real result with the same bars in random orders, to see if it could be luck. |
| **Parallel runs** | Strategies and searches run across multiple processes. |

## Screens

All taken with the [example data and `lead_lag` strategy](#examples). The data is generated with an edge built in, so the results look better than real markets would. Click a screenshot to enlarge it.

### Data

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/data.png"><img src="docs/screenshots/data.png" alt="Candles"></a>
      <p><b>Candles</b><br>OHLC tickers, with zoom and pan. The strategy's settings are on the right.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/data-value.png"><img src="docs/screenshots/data-value.png" alt="Single values"></a>
      <p><b>Single values</b><br>Any other series your strategy reads, like a temperature.</p>
    </td>
  </tr>
</table>

### Backtest

The strategy on the real bars, compared with the same bars in 200 random orders. The p-value is green at 5% or less and red above it.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/backtest.png"><img src="docs/screenshots/backtest.png" alt="Real history"></a>
      <p><b>Real history</b><br>The line is your real result, the bands are the shuffles.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/luck-test.png"><img src="docs/screenshots/luck-test.png" alt="Luck test"></a>
      <p><b>Luck test</b><br>Where the real return lands among the shuffled ones.</p>
    </td>
  </tr>
</table>

### Paths

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/simulation.png"><img src="docs/screenshots/simulation.png" alt="Candles"></a>
      <p><b>Candles</b><br>One of 200 paths built from the real bars.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/simulation-line.png"><img src="docs/screenshots/simulation-line.png" alt="Line"></a>
      <p><b>Line</b><br>The same path with its total change.</p>
    </td>
  </tr>
</table>

### Trades

Every buy, sell and exit on a path, with the long and short periods shaded and the full order history.

![Candle chart with trades marked and the order history](docs/screenshots/trades.png)

### Results

The [first screenshot](#stratbench) shows the summary and equity spread. Further down are the distributions and trade stats.

![Distributions of returns and drawdowns, with a table of stats per path](docs/screenshots/results-detail.png)

### Optimise

Hover over a variant to see all its results, or click it to use its parameters.

![Heatmap and ranking of 80 parameter combinations](docs/screenshots/optimisation.png)

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/optimisation-setup.png"><img src="docs/screenshots/optimisation-setup.png" alt="Brute force"></a>
      <p><b>Brute force</b><br>Tests every combination of the ranges you pick.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/gradient-setup.png"><img src="docs/screenshots/gradient-setup.png" alt="Gradient descent"></a>
      <p><b>Gradient descent</b><br>Starts at your Properties values and finds its own direction and step size, no ranges needed.</p>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/gradient.png"><img src="docs/screenshots/gradient.png" alt="Gradient descent results"></a>
      <p><b>Gradient descent results</b><br>Only the values it moved through were tested, so the heatmap has gaps.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/progress.png"><img src="docs/screenshots/progress.png" alt="Progress"></a>
      <p><b>Progress</b><br>Live progress and time left, and you can cancel.</p>
    </td>
  </tr>
</table>

### Getting started

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/screenshots/start.png"><img src="docs/screenshots/start.png" alt="First launch"></a>
      <p><b>First launch</b><br>The steps on the left show what to add next.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/screenshots/sampling.png"><img src="docs/screenshots/sampling.png" alt="Sampling settings"></a>
      <p><b>Sampling settings</b><br>Each technique explains what it does and when to use it.</p>
    </td>
  </tr>
</table>

## Usage

1. **Data:** drop one CSV per ticker. The file name is the ticker, and all files need the same number of rows.
2. **Simulations:** pick a sampling technique and press **Generate**.
3. **Strategy:** drop a strategy `.zip`.
4. **Run strategy:** see how it did in the Trades and Results tabs.
5. **Optimise:** tick the parameters to search, set their ranges (brute force only, gradient descent starts from the Properties values), pick a window size (% of your data) and press **Run optimisation**. Each window's best parameters are tested on simulated paths of the next window.
6. **Backtest:** test the strategy on your real history. Pick how many shuffles to compare with and press **Test real history**. It only needs data and a strategy, not simulations. A low p-value means few shuffles did as well as the real order.

| CSV type | Columns |
|---|---|
| OHLC | `time, open, high, low, close`, optional `volume` |
| Single value | `time, value` |

See [data_template](data_template) for an example of each.

| Shortcut | Action |
|---|---|
| <kbd>Ctrl</kbd> + <kbd>1</kbd> to <kbd>6</kbd> | Switch tabs |
| <kbd>Ctrl</kbd> + <kbd>G</kbd> | Generate simulations |
| <kbd>Ctrl</kbd> + <kbd>Enter</kbd> | Run the strategy |

## Examples

Drop all three CSVs from [examples/data](examples/data) on the app, then one of the strategy zips from [examples/strategies](examples/strategies).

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

More detail is in [examples/README.md](examples/README.md).

## Writing a strategy

Copy [strategy_template](strategy_template), set your tickers in `manifest.toml` (`tickers` and `trade`), edit `strategy.py` and zip the files. Strategies run on Python 3.12. You can also [let Claude write it](#creating-a-strategy-with-claude).

| Folder | What's in it |
|---|---|
| [strategy_template](strategy_template) | Starting point, every setting is explained |
| [examples/strategies](examples/strategies) | Two finished strategies, as folders and as zips |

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

## Creating a strategy with Claude

This repo comes with a [Claude Code](https://claude.com/claude-code) skill that turns a description into a strategy zip and checks it in the real engine. You can use it in any folder, it doesn't need the rest of the repo.

1. Copy [.claude/skills/createstrategy](.claude/skills/createstrategy) to `.claude/skills/` in your home folder.
2. Install Python 3.12, and [download](#download) or [build](#running-from-source) StratBench.
3. Tell the skill where StratBench is (once), then restart Claude Code:

```
setx STRATBENCH_EXE "C:\path\to\StratBench.exe"
```

4. Open Claude Code in the folder where you keep your strategies, type `/createstrategy` and describe one:

```
/createstrategy buy AAPL when the 14-bar RSI is under 30, sell above 60, 5% stop loss
```

It makes a new folder there with the code and `<name>.zip`. Drop the zip on the app.

The clearer the rule, the better: tickers, when to buy, when to sell and how much. Claude picks the rest and tells you what it picked. It also works out by hand which trades to expect on a small test file and compares them. That shows the strategy follows your rule, not that it makes money.

The instructions are in [SKILL.md](.claude/skills/createstrategy/SKILL.md). To check a strategy you wrote yourself:

```
python .claude/skills/createstrategy/scripts/verify.py path/to/strategy
```

## Running from source

You need [Node.js](https://nodejs.org), [Rust](https://rustup.rs), [Python 3.12](https://www.python.org/downloads/) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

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

From `src-tauri`, test the simulation engine (needs Python 3.12):

```
cargo test
```

The tests use temporary folders and never touch your saved runs.

## Project structure

```
src/                 user interface (TypeScript)
src-tauri/           simulation engine (Rust)
strategy_template/   starting point for a strategy
.claude/skills/      Claude skill that creates strategies
data_template/       example of each CSV type
src-tauri/src/tests/ engine tests (Rust)
examples/            example data and strategies
tests/ui/            user interface tests (TypeScript)
docs/                quantitative analysis and images for this README
```

## Credits

Icons adapted from [Minimal UI Icons](https://www.figma.com/community/file/1510938712259463690/minimal-ui-icons) by Rameena J., licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Recoloured, and the tick and cross are cut out of larger icons.

## License

[GPL-3.0](LICENSE). The icons are under CC BY 4.0, see Credits.
