"""Lead-lag test strategy: trades TEST on what PEER and the temperature just did.

Built for the data in examples/data (see examples/generate_data.py): there, TEST's next bar
moves with PEER's last return and with the last temperature change. So at each close:

    signal = PEER's last return + temp_weight x last temperature change

    signal >  threshold  -> hold a long  TEST position worth position_size of equity
    signal < -threshold  -> hold a short TEST position (if allow_short)
    otherwise            -> flat

Switching sides is two orders on the same bar: first close the whole position (exit),
then open the new one, so a long is always exited before a short is opened.

Orders fill at the next bar's open, which is when the predicted move starts.

Uses:
  ctx.params            values from manifest.toml [params]
  ctx.history(t, n)     the last n bars for ticker t (oldest first), each with .close
  ctx.position(t)       units of ticker t held (negative = short)
  ctx.equity            cash + positions valued at the last close

Returns a list of orders: {"ticker", "side": "buy" | "sell", "quantity": units > 0}.
"""

import math


def evaluate(ctx):
    trade = ctx.params["trade"]          # the ticker to trade
    leader = ctx.params["leader"]        # the ticker that moves first
    weather = ctx.params["weather"]      # the temperature series
    threshold = float(ctx.params["threshold"])
    temp_weight = float(ctx.params["temp_weight"])
    size = float(ctx.params["position_size"])
    allow_short = bool(ctx.params["allow_short"])

    lead = ctx.history(leader, 2)
    temp = ctx.history(weather, 2)
    price = ctx.history(trade, 1)
    if len(lead) < 2 or len(temp) < 2 or not price or price[-1].close <= 0:
        return []

    signal = math.log(lead[-1].close / lead[-2].close) + temp_weight * (temp[-1].close - temp[-2].close)

    # where we want to be: +1 long, -1 short, 0 flat
    if signal > threshold:
        direction = 1
    elif signal < -threshold and allow_short:
        direction = -1
    else:
        direction = 0

    held = ctx.position(trade)
    if (held > 0 and direction == 1) or (held < 0 and direction == -1):
        return []  # already on the right side: keep the position

    orders = []

    # exit: close the whole position we hold (it's on the wrong side, or we want to be flat)
    if held != 0:
        orders.append({"ticker": trade, "side": "sell" if held > 0 else "buy", "quantity": abs(held)})

    # entry: a new position worth `size` of equity at the last close
    units = math.floor(size * ctx.equity / price[-1].close)
    if direction != 0 and units > 0:
        orders.append({"ticker": trade, "side": "buy" if direction > 0 else "sell", "quantity": units})

    return orders
