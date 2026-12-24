# zips a strategy folder and checks it with the real stratbench engine
# usage: python verify.py <folder or zip> [--csv A.csv B.csv] [--value TEMP] [--fills] [--exe path]
# exit code: 0 passed, 1 failed, 2 couldn't be verified
import argparse
import ast
import csv
import json
import math
import os
import random
import struct
import subprocess
import sys
import tempfile
import tomllib
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

TIMEOUT = 60  # seconds per engine run
OHLC = ("open", "high", "low", "close")

# added to a copy of the strategy to log the longest history() it asks for
LOOKBACK_PROBE = '''

_probe_evaluate = evaluate
_probe_longest = 0


class _ProbeContext:
    def __init__(self, ctx):
        self._ctx = ctx

    def __getattr__(self, name):
        return getattr(self._ctx, name)

    def history(self, ticker, n):
        global _probe_longest
        if n > _probe_longest:
            _probe_longest = n
            with open(PROBE_FILE, "w") as f:
                f.write(str(n))
        return self._ctx.history(ticker, n)


def evaluate(ctx):
    return _probe_evaluate(_ProbeContext(ctx))
'''


class Failed(Exception):
    pass


class CannotVerify(Exception):
    pass


# ---------- messagepack, the format of the engine ----------

def pack(x):
    if isinstance(x, bool):
        return b"\xc3" if x else b"\xc2"
    if isinstance(x, float):
        return b"\xcb" + struct.pack(">d", x)
    if isinstance(x, int):
        return b"\xd3" + struct.pack(">q", x)
    if isinstance(x, str):
        raw = x.encode()
        return b"\xdb" + struct.pack(">I", len(raw)) + raw
    if isinstance(x, list):
        return b"\xdd" + struct.pack(">I", len(x)) + b"".join(map(pack, x))
    items = b"".join(pack(k) + pack(v) for k, v in x.items())
    return b"\xdf" + struct.pack(">I", len(x)) + items


def unpack(data):
    pos = 0

    def take(n):
        nonlocal pos
        pos += n
        return data[pos - n:pos]

    def number(fmt):
        return struct.unpack(">" + fmt, take(struct.calcsize(fmt)))[0]

    def read():
        tag = take(1)[0]
        if tag < 0x80:
            return tag
        if tag >= 0xE0:
            return tag - 256
        if tag < 0x90:
            return {read(): read() for _ in range(tag & 15)}
        if tag < 0xA0:
            return [read() for _ in range(tag & 15)]
        if tag < 0xC0:
            return take(tag & 31).decode()
        if tag in (0xC0, 0xC2, 0xC3):
            return {0xC0: None, 0xC2: False, 0xC3: True}[tag]
        if tag in range(0xCA, 0xD4):
            return number("fdBHIQbhiq"[tag - 0xCA])
        if tag in (0xD9, 0xDA, 0xDB):
            return take(number("BHI"[tag - 0xD9])).decode()
        if tag in (0xDC, 0xDD):
            return [read() for _ in range(number("HI"[tag - 0xDC]))]
        if tag in (0xDE, 0xDF):
            return {read(): read() for _ in range(number("HI"[tag - 0xDE]))}
        raise CannotVerify(f"unexpected byte {tag:#x} in the engine's results")

    return read()


# ---------- the zip ----------

# only the files stratbench reads, at the top level
def zip_folder(folder):
    out = folder.with_name(folder.name + ".zip")
    files = [folder / "manifest.toml", folder / "strategy.py"]
    files += sorted(f for f in (folder / "resources").rglob("*") if f.is_file())
    for file in files[:2]:
        if not file.is_file():
            raise Failed(f"{file} is missing")

    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for file in files:
            archive.write(file, file.relative_to(folder).as_posix())
    return out


# same rules as the import in the app
def read_zip(path):
    try:
        with zipfile.ZipFile(path) as archive:
            names = archive.namelist()
            for name in ("strategy.py", "manifest.toml"):
                if name not in names:
                    raise Failed(f"zip needs {name} at the top level, it has: {', '.join(names)}")
            code = archive.read("strategy.py").decode("utf-8")
            manifest_text = archive.read("manifest.toml").decode("utf-8")
    except (OSError, zipfile.BadZipFile, UnicodeDecodeError) as e:
        raise Failed(f"can't read the zip: {e}")

    if code.startswith("\ufeff") or manifest_text.startswith("\ufeff"):
        raise Failed("save the files as utf-8 without a BOM")
    try:
        return code, tomllib.loads(manifest_text)
    except tomllib.TOMLDecodeError as e:
        raise Failed(f"manifest.toml: {e}")


def check_manifest(m):
    missing = [k for k in ("name", "description", "version", "author", "data", "capital", "params") if k not in m]
    if missing:
        raise Failed(f"manifest.toml is missing: {', '.join(missing)}")
    if not str(m["name"]).strip():
        raise Failed("manifest.toml: name is empty")
    if not m["data"].get("tickers"):
        raise Failed("manifest.toml: data.tickers must list at least one ticker")
    if not m["capital"].get("starting_capital", 0) > 0:
        raise Failed("manifest.toml: capital.starting_capital must be greater than 0")


def check_code(code, manifest):
    if not any(line.startswith("def evaluate(") for line in code.splitlines()):
        raise Failed("strategy.py must define a top-level evaluate(ctx) function")
    try:
        tree = ast.parse(code, "strategy.py")
    except SyntaxError as e:
        raise Failed(f"strategy.py line {e.lineno}: {e.msg}")

    # the app only ships the standard library
    imported, words = set(), set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported |= {a.name.split(".")[0] for a in node.names}
        elif isinstance(node, ast.ImportFrom):
            imported.add((node.module or ".").split(".")[0])
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            words.add(node.value)
    extra = sorted(imported - set(sys.stdlib_module_names))
    if extra:
        raise Failed(f"StratBench only comes with the standard library, don't import: {', '.join(extra)}")

    # a param that does nothing would fool the optimiser
    unused = [p for p in manifest["params"] if p not in words]
    if unused:
        raise Failed(f"params never used in strategy.py: {', '.join(unused)}")


# ---------- price data ----------

def bars_from_closes(closes, rng, volume=True):
    rows, last = [], closes[0]
    for close in closes:
        gap = last * (1 + rng.gauss(0, 0.001)) if close != last else last
        wick = abs(rng.gauss(0, 0.002)) if close != last else 0.0
        rows.append({
            "open": gap, "high": max(gap, close) * (1 + wick), "low": min(gap, close) * (1 - wick),
            "close": close, "volume": float(rng.randint(500, 5000)) if volume else 0.0,
        })
        last = close
    return rows


# market types that tend to break strategies
def made_up_paths(tickers, value_tickers, length):
    kinds = {  # drift per bar, noise, bars, has volume
        "choppy": (0.0, 0.012, length, True),
        "rising": (0.002, 0.012, length, True),
        "falling": (-0.002, 0.012, length, True),
        "exploding": (0.02, 0.03, length, True),
        "no volume": (0.0, 0.012, length, False),
        "flat": (0.0, 0.0, length, False),
        "3 bars": (0.0, 0.012, 3, True),
    }
    paths = {}
    for kind, (drift, noise, bars, volume) in kinds.items():
        rng = random.Random(kind)
        shared = [rng.gauss(drift, noise) for _ in range(bars)]  # tickers move together a bit
        path = {}
        for n, ticker in enumerate(tickers):
            level, levels = 0.0, []
            swing = 0.06 if kind == "choppy" else 0.0
            for i in range(bars):
                level += 0.6 * shared[i] + 0.4 * drift + rng.gauss(0, noise * 0.6)
                levels.append(level + swing * math.sin(i / 9 + n))
            if ticker in value_tickers:
                path[ticker] = {"kind": "value", "rows": [50 * x for x in levels]}  # crosses zero
            else:
                closes = [(60 + 25 * n) * math.exp(min(x, 12)) for x in levels]
                path[ticker] = {"kind": "ohlc", "rows": bars_from_closes(closes, rng, volume)}
        paths[kind] = path
    return paths


# the user's csvs as one path
def real_path(files):
    path = {}
    for file in map(Path, files):
        try:
            with open(file, newline="", encoding="utf-8-sig") as f:
                rows = [{(k or "").strip().lower(): (v or "").strip() for k, v in r.items()}
                        for r in csv.DictReader(f)]
            if rows and all(c in rows[0] for c in OHLC):
                bars = [{**{c: float(r[c]) for c in OHLC}, "volume": float(r.get("volume") or 0)} for r in rows]
                path[file.stem] = {"kind": "ohlc", "rows": bars}
            elif rows and "value" in rows[0]:
                path[file.stem] = {"kind": "value", "rows": [float(r["value"]) for r in rows]}
            else:
                raise CannotVerify(f"{file} needs time, open, high, low, close or time, value columns")
        except (OSError, ValueError) as e:
            raise CannotVerify(f"{file}: {e}")
    lengths = {t: len(s["rows"]) for t, s in path.items()}
    if len(set(lengths.values())) > 1:
        raise CannotVerify(f"the csvs need the same number of rows: {lengths}")
    return path


# ---------- the engine ----------

def find_engine(given):
    given = given or os.environ.get("STRATBENCH_EXE")
    if given:
        if Path(given).is_file():
            return Path(given).resolve()
        raise CannotVerify(f"no engine at {given}")

    suffix = ".exe" if os.name == "nt" else ""
    here = [Path.cwd(), *Path.cwd().parents, *Path(__file__).resolve().parents]
    for folder in here:
        for repo in (folder, folder / "strat_bench"):
            for build in ("release", "debug"):
                exe = repo / "src-tauri" / "target" / build / f"stratbench{suffix}"
                if exe.is_file():
                    return exe
        if (folder / "StratBench.exe").is_file():
            return folder / "StratBench.exe"
    raise CannotVerify("can't find StratBench. Pass --exe <StratBench.exe>, or build it with "
                       "`npx tauri build --no-bundle` in the repo")


def to_toml(manifest):
    def value(v):
        if isinstance(v, (bool, int, str)):
            return json.dumps(v)
        if isinstance(v, float):
            return repr(v)
        if isinstance(v, list):
            return "[" + ", ".join(map(value, v)) + "]"
        if isinstance(v, dict):
            return "{" + ", ".join(f"{json.dumps(k)} = {value(x)}" for k, x in v.items()) + "}"
        return str(v)  # dates

    lines = [f"{k} = {value(v)}" for k, v in manifest.items() if not isinstance(v, dict)]
    for name, table in manifest.items():
        if isinstance(table, dict):
            lines += [f"[{name}]"] + [f"{json.dumps(k)} = {value(v)}" for k, v in table.items()]
    return "\n".join(lines)


# run one worker in a temp folder, returns the fills of every path
def run_engine(exe, code, manifest, paths):
    with tempfile.TemporaryDirectory(prefix="createstrategy_") as folder:
        run = Path(folder)
        (run / "strategy.py").write_text(code, encoding="utf-8", newline="\n")
        (run / "manifest.toml").write_text(to_toml(manifest), encoding="utf-8", newline="\n")
        (run / "tickers.msgpack").write_bytes(pack(sorted(paths[0])))
        (run / "chunk_0.msgpack").write_bytes(pack(paths))

        # the exe needs python312.dll
        env = {**os.environ, "PATH": sys.base_prefix + os.pathsep + os.environ.get("PATH", "")}
        try:
            done = subprocess.run([str(exe), "--worker", str(run), "0"], env=env, timeout=TIMEOUT,
                                  stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        except subprocess.TimeoutExpired:
            raise Failed(f"took over {TIMEOUT} s on {len(paths)} short paths, it's too slow or never ends")
        error = done.stderr.decode("utf-8", "replace").strip()
        if done.returncode != 0 and not error:
            raise CannotVerify(f"the engine didn't start (code {done.returncode:#x}). A build from source needs "
                               "Python 3.12, so run this script with it")
        if done.returncode != 0:
            raise Failed(error)
        return unpack((run / "results_0.msgpack").read_bytes())["sims"]


# ---------- checks ----------

# every param at the ends the optimiser can reach
def param_variants(params):
    variants = []

    def add(label, **changes):
        variants.append((label, {**params, **changes}))

    lows, highs = {}, {}
    for name, v in params.items():
        if isinstance(v, bool):
            add(f"{name} = {not v}", **{name: not v})
        elif isinstance(v, int):
            lows[name], highs[name] = (-2, 2) if v == 0 else (v // abs(v), v * 3)
        elif isinstance(v, float):
            lows[name], highs[name] = (-0.2, 0.2) if v == 0 else (v / 32, v * 3)
    for ends in (lows, highs):
        for name, v in ends.items():
            add(f"{name} = {v:g}", **{name: v})
    if len(lows) > 1:
        add("every number low", **lows)
        add("every number high", **highs)
    return variants


# replay the fills of one path
def replay(path, fills, start):
    tickers = sorted(path)
    closes = [[r["close"] if isinstance(r, dict) else r for r in path[t]["rows"]] for t in tickers]
    held, cash, i = [0.0] * len(tickers), start, 0
    out = {"equity": start, "leverage": 0.0, "long": False, "short": False}
    for t in range(len(closes[0])):
        while i < len(fills) and fills[i]["t"] == t:
            f = fills[i]
            cash -= f["quantity"] * f["price"] + f["commission"]
            held[f["ticker"]] += f["quantity"]
            i += 1
        out["equity"] = cash + sum(h * c[t] for h, c in zip(held, closes))
        gross = sum(abs(h * c[t]) for h, c in zip(held, closes))
        if out["equity"] > 0:
            out["leverage"] = max(out["leverage"], gross / out["equity"])
        out["long"] |= any(h > 0 for h in held)
        out["short"] |= any(h < 0 for h in held)
    return out


def print_fills(path, fills, limit):
    tickers, held = sorted(path), {}
    for f in fills[:limit]:
        name = tickers[f["ticker"]]
        held[name] = held.get(name, 0) + f["quantity"]
        side = "buy " if f["quantity"] > 0 else "sell"
        print(f"    decided at close of bar {f['t'] - 1}, filled at open of bar {f['t']}: "
              f"{side} {abs(f['quantity']):g} {name} @ {f['price']:.4f}, now {held[name]:g}")
    if len(fills) > limit:
        print(f"    ... {len(fills) - limit} more, use --fills to see all")


def measure_lookback(exe, code, manifest, paths):
    with tempfile.TemporaryDirectory(prefix="createstrategy_") as folder:
        log = Path(folder) / "lookback.txt"
        run_engine(exe, f"{code}{LOOKBACK_PROBE}\nPROBE_FILE = {str(log)!r}\n", manifest, paths)
        return int(log.read_text()) if log.is_file() else 0


# cut the paths short in a mixed order, the trades up to the cut must stay the same
# many cuts end with an open position, that's when globals leak into the next path
def check_leaks(exe, code, manifest, paths, sims):
    rng = random.Random(1)
    cuts = []
    for i, path in enumerate(paths):
        longest = min(len(next(iter(path.values()))["rows"]), 1000)
        cuts += [(i, rng.randint(2, longest)) for _ in range(12)]
    rng.shuffle(cuts)

    short = [{t: {**s, "rows": s["rows"][:n]} for t, s in paths[i].items()} for i, n in cuts]
    for (i, n), fills in zip(cuts, run_engine(exe, code, manifest, short)):
        if fills != [f for f in sims[i] if f["t"] < n]:
            raise Failed("the same path gives different trades after other paths. "
                         "Reset globals when ctx.t == 0 and don't use random")


def check_variants(exe, code, manifest, paths):
    def crash(variant):
        label, params = variant
        try:
            run_engine(exe, code, {**manifest, "params": params}, paths)
        except Failed as e:
            return f"{label}: {e}"

    variants = param_variants(manifest["params"])
    with ThreadPoolExecutor(4) as pool:
        crashes = [c for c in pool.map(crash, variants) if c]
    if crashes:
        raise Failed("crashes with params the optimiser can try:\n  " + "\n  ".join(crashes))
    return len(variants)


def print_paths(named, sims, start, show_all):
    warnings = []
    for (name, path), fills in zip(named.items(), sims):
        r = replay(path, fills, start)
        sides = "+".join(s for s in ("long", "short") if r[s]) or "no position"
        print(f"  {name}: {len(fills)} fills, {sides}, return {r['equity'] / start - 1:+.1%}, "
              f"largest position {r['leverage']:.2f}x equity")
        if r["leverage"] > 1.1 and name != "exploding":
            warnings.append(f"{name}: positions reached {r['leverage']:.2f}x equity, the engine lets cash go negative")
    first = next(iter(named))
    print(f"  fills on {first}:")
    print_fills(named[first], sims[0], len(sims[0]) if show_all else 12)
    return warnings


def verify(args):
    source = Path(args.strategy).resolve()
    if source.is_dir():
        source = zip_folder(source)
    code, manifest = read_zip(source)
    check_manifest(manifest)
    check_code(code, manifest)
    print("ok    zip, manifest and code")

    # real data first, then the made up markets
    tickers, lookback = manifest["data"]["tickers"], manifest["data"].get("max_lookback", 0)
    named = {}
    if args.csv:
        real = real_path(args.csv)
        missing = sorted(set(tickers) - set(real))
        if missing:
            raise Failed(f"no csv for {', '.join(missing)}, the csvs are {', '.join(sorted(real))}")
        named["your data"] = real
        args.value = [t for t, s in real.items() if s["kind"] == "value"]
    named |= made_up_paths(sorted(tickers), args.value, max(400, lookback * 4))

    exe = find_engine(args.exe)
    paths = list(named.values())
    sims = run_engine(exe, code, manifest, paths)
    print(f"ok    runs in the engine ({exe})")
    warnings = print_paths(named, sims, manifest["capital"]["starting_capital"], args.fills)
    if not any(sims):
        raise Failed("never trades on any path, check the entry rule")
    if args.csv and not sims[0]:
        warnings.append("never trades on your data")

    check_leaks(exe, code, manifest, paths, sims)
    print("ok    same trades every run, nothing leaks between paths")

    longest = measure_lookback(exe, code, manifest, paths)
    if longest > lookback:
        raise Failed(f"max_lookback is {lookback} but it asks history() for {longest} bars")
    if longest < lookback:
        warnings.append(f"max_lookback is {lookback} but it only asked for {longest} bars")
    print(f"ok    longest history() is {longest} bars")

    small = [p for n, p in named.items() if n in ("choppy", "exploding", "flat", "3 bars")]
    print(f"ok    {check_variants(exe, code, manifest, small)} param changes without a crash")
    for warning in warnings:
        print(f"warn  {warning}")
    print(f"PASSED {source}")


def main():
    parser = argparse.ArgumentParser(description="zip a strategy folder and check it with the stratbench engine")
    parser.add_argument("strategy", help="strategy folder (gets zipped) or zip")
    parser.add_argument("--csv", nargs="+", default=[], help="csvs to run on, one per ticker")
    parser.add_argument("--value", nargs="+", default=[], help="tickers that are single values, without --csv")
    parser.add_argument("--fills", action="store_true", help="print every fill of the first path")
    parser.add_argument("--exe", help="stratbench executable")
    args = parser.parse_args()
    try:
        verify(args)
    except Failed as e:
        print(f"FAILED {e}")
        return 1
    except CannotVerify as e:
        print(f"NOT VERIFIED {e}")
        return 2
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
