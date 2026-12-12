import math


# average of a list
def sma(values):
    return sum(values) / len(values)


# called at the close of every bar, orders fill at the next open
def evaluate(ctx):
    # load the params from manifest.toml
    fast = ctx.params["fast_period"]
    slow = ctx.params["slow_period"]
    size = ctx.params["position_size"]
    allow_short = ctx.params["allow_short"]

    orders = []

    # for every ticker we trade
    for ticker in ctx.params["trade"]:
        # grab the last bars
        bars = ctx.history(ticker, slow)
        if len(bars) < slow:
            continue  # not enough bars yet

        # pick a side, 1 = long, -1 = short, 0 = flat
        closes = [bar.close for bar in bars]
        if sma(closes[-fast:]) > sma(closes):
            side = 1
        else:
            side = -1 if allow_short else 0

        # skip if we already hold it
        held = ctx.position(ticker)
        if held * side > 0 or (held == 0 and side == 0):
            continue

        # close the old position
        if held != 0:
            orders.append({"ticker": ticker, "side": "sell" if held > 0 else "buy", "quantity": abs(held)})

        # open the new one
        quantity = math.floor(size * ctx.equity / closes[-1])
        if side != 0 and quantity > 0:
            orders.append({"ticker": ticker, "side": "buy" if side > 0 else "sell", "quantity": quantity})

    return orders
