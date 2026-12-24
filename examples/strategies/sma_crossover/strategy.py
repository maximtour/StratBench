"""Test strategy: SMA crossover on every ticker in params.trade.

Called once per bar by the engine. Uses only:
  ctx.params            values from manifest.toml [params]
  ctx.history(t, n)     the last n bars for ticker t (oldest first), each with .close
  ctx.position(t)       current position size for ticker t (0 when flat)
  ctx.cash              cash on hand
  ctx.equity            cash + positions valued at the last close

Every entry uses position_size of the cash on hand (1.0 = all of it), so with several
tickers the first one to cross takes the whole account and the others wait for it to exit.
A position is always closed in full (exit) before one on the other side is opened.

Returns a list of orders (dicts). An empty list means "do nothing".
Each order is {"ticker", "side": "buy" | "sell", "quantity": units > 0}.
"""


def sma(values):
    return sum(values) / len(values)


def evaluate(ctx):
    fast_n = int(ctx.params["fast_period"])
    slow_n = int(ctx.params["slow_period"])
    size = float(ctx.params["position_size"])
    allow_short = bool(ctx.params["allow_short"])

    orders = []
    for ticker in ctx.params["trade"]:
        # one extra bar so we can compare this bar's averages to the previous bar's
        bars = ctx.history(ticker, slow_n + 1)
        if len(bars) < slow_n + 1:
            continue

        closes = [b.close for b in bars]
        fast_now, slow_now = sma(closes[-fast_n:]), sma(closes[-slow_n:])
        fast_prev, slow_prev = sma(closes[-fast_n - 1:-1]), sma(closes[-slow_n - 1:-1])

        crossed_up = fast_prev <= slow_prev and fast_now > slow_now
        crossed_down = fast_prev >= slow_prev and fast_now < slow_now
        position = ctx.position(ticker)

        # cash this entry can use, including what an exit on this bar frees up
        cash = ctx.cash
        if (crossed_up and position < 0) or (crossed_down and position > 0):
            # exit: close the whole position on the wrong side first
            orders.append({"ticker": ticker, "side": "buy" if position < 0 else "sell", "quantity": abs(position)})
            cash += position * closes[-1]
            position = 0

        # units worth `size` of the cash at the last close (the fill is at the next open)
        entry_qty = size * cash / closes[-1] if closes[-1] > 0 and cash > 0 else 0

        if crossed_up and position == 0 and entry_qty > 0:
            orders.append({"ticker": ticker, "side": "buy", "quantity": entry_qty})
        elif crossed_down and position == 0 and allow_short and entry_qty > 0:
            orders.append({"ticker": ticker, "side": "sell", "quantity": entry_qty})

    return orders
