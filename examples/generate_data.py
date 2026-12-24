"""Builds the example data set and the importable strategy zips in this folder.

    python examples/generate_data.py

Writes (all reproducible: same seed, same files):
    examples/data/TEST.csv   hourly OHLCV stock, the one the lead-lag strategy trades
    examples/data/PEER.csv   hourly OHLCV stock that moves first
    examples/data/TEMP.csv   hourly temperature (a single-value series)
    examples/strategies/<name>.zip for every folder in examples/strategies/

Relationships built into the data (and what examples/strategies/lead_lag exploits):
  1. PEER leads TEST by one bar: TEST's move during bar t (open -> close) includes
     LEAD_BETA x PEER's return over bar t-1. Known at the close of t-1, tradable at the open of t.
  2. Rising temperature lifts TEST on the next bar: TEST's move during bar t also includes
     TEMP_BETA x the temperature change over bar t-1.
  3. TEST and PEER also move together within the same bar (SAME_BAR_BETA); that part is
     correlation only, not predictable, so it's not an edge.
The overnight-style gap (previous close -> open) is pure noise, so a strategy that decides
at a close and fills at the next open still catches the predictable part.

Pure standard library: no numpy needed.
"""

import csv
import math
import random
import zipfile
from datetime import datetime, timedelta
from pathlib import Path

SEED = 42
BARS = 2048
START = datetime(2026, 1, 1)
STEP = timedelta(hours=1)

# how the series are tied together (see the module docstring)
LEAD_BETA = 0.12       # TEST's next-bar move per unit of PEER's return
TEMP_BETA = 0.0002     # TEST's next-bar move per degree of temperature change
SAME_BAR_BETA = 0.30   # TEST's same-bar move per unit of PEER's return

PEER_VOL = 0.006       # PEER's return per bar (std dev)
TEST_NOISE = 0.004     # TEST's own noise per bar (std dev)
GAP_VOL = 0.0008       # previous close -> open noise (std dev), both stocks

HERE = Path(__file__).resolve().parent
DATA = HERE / "data"
STRATEGIES = HERE / "strategies"


def ohlc_bar(rng: random.Random, prev_close: float, gap: float, move: float, volume_scale: float):
    """One bar from the previous close, a gap (prev close -> open) and a move (open -> close)."""
    open_ = prev_close * math.exp(gap)
    close = open_ * math.exp(move)
    # wicks reach a little past the body
    high = max(open_, close) * math.exp(abs(rng.gauss(0, 0.0015)))
    low = min(open_, close) * math.exp(-abs(rng.gauss(0, 0.0015)))
    volume = volume_scale * math.exp(rng.gauss(0, 0.5))
    return open_, high, low, close, volume


def main():
    rng = random.Random(SEED)
    times = [START + i * STEP for i in range(BARS)]

    # temperature: a daily cycle (coldest ~3am, warmest ~3pm), a slow drift and noise
    temp = []
    drift = 0.0
    for t in times:
        drift = 0.995 * drift + rng.gauss(0, 0.15)
        daily = 6.0 * math.sin(2 * math.pi * (t.hour - 9) / 24)
        temp.append(round(4.0 + daily + drift + rng.gauss(0, 0.4), 2))

    peer_rows, test_rows = [], []
    peer_close, test_close = 50.0, 100.0
    prev_peer_return = 0.0
    prev_temp_change = 0.0

    for i, t in enumerate(times):
        # PEER: its own random walk
        peer_return = rng.gauss(0.00005, PEER_VOL)
        peer_gap = rng.gauss(0, GAP_VOL)
        p = ohlc_bar(rng, peer_close, peer_gap, peer_return - peer_gap, 3000)
        peer_close = p[3]

        # TEST: led by PEER's last bar and the last temperature change, plus same-bar co-movement
        test_gap = rng.gauss(0, GAP_VOL)
        test_move = (
            LEAD_BETA * prev_peer_return
            + TEMP_BETA * prev_temp_change
            + SAME_BAR_BETA * peer_return
            + rng.gauss(0.00002, TEST_NOISE)
        )
        q = ohlc_bar(rng, test_close, test_gap, test_move, 4000)
        test_close = q[3]

        stamp = t.strftime("%Y-%m-%dT%H:%M:%S")
        peer_rows.append([stamp, *(f"{v:.3f}" for v in p)])
        test_rows.append([stamp, *(f"{v:.3f}" for v in q)])

        # known at this bar's close, used by the next bar.
        # PEER's log return over the bar is gap + move = peer_return
        prev_peer_return = peer_return
        prev_temp_change = temp[i] - temp[i - 1] if i > 0 else 0.0

    DATA.mkdir(parents=True, exist_ok=True)
    header = ["time", "open", "high", "low", "close", "volume"]
    for name, rows in (("PEER", peer_rows), ("TEST", test_rows)):
        with open(DATA / f"{name}.csv", "w", newline="") as f:
            w = csv.writer(f)
            w.writerow(header)
            w.writerows(rows)
    with open(DATA / "TEMP.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["time", "value"])
        w.writerows([t.strftime("%Y-%m-%dT%H:%M:%S"), f"{v:.2f}"] for t, v in zip(times, temp))

    # one importable zip per strategy folder (manifest.toml + strategy.py at the root)
    for folder in sorted(p for p in STRATEGIES.iterdir() if p.is_dir()):
        with zipfile.ZipFile(STRATEGIES / f"{folder.name}.zip", "w", zipfile.ZIP_DEFLATED) as z:
            for file in sorted(folder.rglob("*")):
                if file.is_file() and "__pycache__" not in file.parts:
                    z.write(file, file.relative_to(folder).as_posix())

    print(f"wrote {BARS} bars to {DATA} and zipped {len(list(STRATEGIES.glob('*.zip')))} strategies")


if __name__ == "__main__":
    main()
