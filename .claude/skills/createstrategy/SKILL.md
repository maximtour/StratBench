---
name: createstrategy
description: Creates a Python trading strategy zip for StratBench from a plain-language description and verifies it in the real StratBench engine. Use when the user types /createstrategy, or asks to write, build, fix or convert a trading strategy, trading idea, indicator rule (RSI, moving average, breakout, pairs) or Pine Script for StratBench, even if they only describe when to buy and sell.
compatibility: Needs Python 3.12 and StratBench, either built from source or the released StratBench.exe.
---

# Create a StratBench strategy

What the user asked for: $ARGUMENTS

(If that's empty, use their last message.)

Turn it into `<name>.zip`, ready to drop on StratBench. You're only done when `verify.py` prints `PASSED` and you've checked that the trades are the ones the user described.

## 1. Pin down the request

Work out from the user's words: tickers, entry rule, exit rule, long or short, position size, starting capital, fees, bar size.

- **Ask** only if there's no usable entry rule, or it can be read in ways that trade differently. Put every question in one message.
- **Otherwise pick a default** and list it in your final answer: tickers from the user's CSV file names (else `AAPL`), the opposite signal as the exit, long only, 10% of equity per position, 100000 USD, no fees, `1d`.
- **Never change the user's rule** to make it trade more or earn more.
- **If StratBench can't do it** (see the limits below), say so before writing anything and offer the closest version that works. Don't quietly swap it in.

## 2. Know the engine

`evaluate(ctx)` runs at the close of every bar. Its orders fill in full at the next bar's open.

| `ctx` | Returns |
|---|---|
| `history(ticker, n)` | Last `n` bars, oldest first, including the current one. Fewer near the start of a path. `n` must be an int |
| `position(ticker)` | Units held, negative if short |
| `params` | `[params]` from the manifest |
| `tickers` | Every imported ticker, also ones the strategy didn't ask for |
| `t` | Bar number, 0 at the start of each path |
| `cash`, `equity` | Account values at the last close |

A bar has `open`, `high`, `low`, `close`, `volume`. A single-value series (like a temperature) has the value in all four prices and volume 0, and can be zero or negative.

It returns a list of `{"ticker": str, "side": "buy" or "sell", "quantity": number above 0}`. Return `[]` to do nothing, never `None`.

**Limits:**

- **No dates or times.** Rules like "every Monday" or "at 9:30" aren't possible. Counting bars with `ctx.t` is.
- **No limit or stop orders.** A stop loss is checked at the close and fills at the next open, so it can lose more than its level.
- **Standard library only.** No numpy or pandas. No files, network or `print`, and `resources/` can't be read.
- **No margin check.** Cash can go negative without an error, so the strategy has to limit its own size.
- **Whole units** unless `allow_fractional = true`, quantities are rounded down.

**Traps:**

- **Globals survive between paths.** One process runs many paths. Anything you remember has to be reset when `ctx.t == 0`.
- **There's no entry price in `ctx`.** To use one, remember it: on the bar after your order, `ctx.history(ticker, 1)[-1].open` is the fill price before slippage.
- **Orders on the same bar don't see each other.** `ctx.cash` and `ctx.position` only update on the next bar, so several entries at once must share the money.
- **The optimiser changes the params.** Whole numbers go down to 1, decimals close to 0, a param that starts at 0 can go negative, and `fast` can end up above `slow`. Any error stops the whole search, so return `[]` when the values make no sense.
- **Dividing by zero.** Flat prices give no deviation and no losses (z-score, RSI), and volume can be 0.
- **Equity can go below 0** when shorting. Only order if the quantity is above 0.

## 3. Write it

Make a new folder `<name>/` in the working directory, with a short snake_case name. Everything for the strategy goes in it, the zip too. If it exists, pick another name unless the user asked to change that one.

The working directory is usually just a folder of the user's, StratBench doesn't have to be in it. If it's the StratBench repo itself, ask where to put the strategy instead.

Copy `manifest.toml` and `strategy.py` from the template in `${CLAUDE_SKILL_DIR}/assets`. Read both first, the comments explain every field. Then change them to the user's rule and keep their layout and style. If they disagree with this file, they win.

- **Every number in the user's rule is a param**, so they can edit and optimise it. Write `2.0` for decimals and `2` for whole numbers, the type decides how the app treats it.
- **Every param is used** in the code. Tickers go in params too, not in the code.
- **`def evaluate(ctx):` starts at the beginning of its line.**
- **`tickers` matches the CSV file names**, and `max_lookback` is the most bars it asks `history()` for.
- **Short lowercase comments**, like the template.

## 4. Verify it

Needs Python 3.12 and StratBench itself. This makes `<name>/<name>.zip` and runs the zip in the real engine, in a temporary folder, so the user's saved runs aren't touched:

```
python "${CLAUDE_SKILL_DIR}/scripts/verify.py" <name>
```

If `${CLAUDE_SKILL_DIR}` isn't filled in, use the folder of this file.

- `--csv A.csv B.csv`: also run on the user's real data. Always do this if they have CSVs for these tickers.
- `--value TEMP`: tickers that are single values, when there's no `--csv`.
- `--fills`: print every trade on the first path.
- `--exe <path>`: where `StratBench.exe` is. Needed when it isn't found by itself. Ask the user for the path, don't search their whole computer. They can set `STRATBENCH_EXE` to that path so nobody has to ask again.

It checks the zip, manifest, imports and unused params, then runs rising, falling, choppy, exploding, flat, no-volume and 3-bar markets. It also checks that nothing leaks between paths, that `max_lookback` is right and that extreme params don't crash it.

| Result | What to do |
|---|---|
| `PASSED` | Read the `warn` lines, fix them or explain them to the user. Then do part 5 |
| `FAILED` | Fix the strategy and run it again. Don't edit `verify.py` or hide the error in a `try` |
| `NOT VERIFIED` | StratBench or the data wasn't found. Fix that. If you can't, tell the user it's not verified |

## 5. Check it does what the user asked

`PASSED` means it runs, not that the rule is right. Test the rule:

1. Write a small CSV per ticker in a temporary folder (`time,open,high,low,close`), with prices you pick so the rule must enter and exit on bars you know. Include a stretch where it must not trade, and a case for every rule: stop, target, short, time limit.
2. **Before running it**, write down the bars and sides you expect, worked out by hand from the user's words, not from the code.
3. Run `verify.py <name> --fills --csv <those files>` and compare. Bar numbers start at 0, and an order decided at bar 7 fills at bar 8.
4. If they differ, fix the strategy, not the expectation, unless your sum was wrong. Then run part 4 again.

## 6. Tell the user

- The path of the zip, `<name>/<name>.zip`.
- The rule in one or two plain sentences, including when it fills.
- The defaults you picked, and anything StratBench couldn't do.
- What you verified: the engine check and the expected trades that matched. If something wasn't checked, say so.
- How to use it: drop their CSVs (named like the tickers) and the zip on StratBench, then **Test real history** in Backtest.

Don't present returns on made-up data as a sign that the strategy is good, and don't promise profits.

## Example

**Request:** `/createstrategy buy TEST when 3-bar RSI is under 20, sell above 60 or 5% below my entry`

**Params:** `trade`, `rsi_period = 3`, `buy_below = 20.0`, `sell_above = 60.0`, `stop_loss = 0.05`, `position_size = 0.1`. The entry price is a global, cleared when `ctx.t == 0`.

**Test prices:** closes `100 101 102 101 100 99 98 99 101 101 100 99 98 92 95 96 97`. Each bar opens at the last close, except bars 6 and 12, which open at 98.

| Expected, worked out by hand | Why |
|---|---|
| Buy at bar 6 | Three falls in a row by bar 5, RSI 0 |
| Sell at bar 9 | RSI 75 at bar 8 |
| Buy at bar 12 | Three moves without a rise by bar 11, RSI 0 |
| Sell at bar 14 | 92 at bar 13 is below the stop, 98 less 5% = 93.1 |

**Answer:**

> Your strategy is in `rsi_dip/rsi_dip.zip`. It buys TEST when the 3-bar RSI closes under 20. It sells when RSI closes above 60, or when the price closes 5% or more below the entry. Every order fills at the next bar's open.
>
> You didn't say, so I used: 10% of equity per trade, long only, 100,000 USD, no fees. The stop is only checked at the close, so a gap can lose more than 5%.
>
> I ran it in the StratBench engine and it passed. On a small test file it made the four trades I worked out by hand, including the stop loss. That shows it follows your rule, not that it makes money.
>
> To try it, drop `TEST.csv` and the zip on StratBench and press **Test real history** in the Backtest tab.
