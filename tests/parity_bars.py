"""Keep parity tests runnable offline. Never mix real and synthetic histories."""

from functools import lru_cache
from pathlib import Path

import numpy as np
import pandas as pd

from quant import data

TICKERS = ("AAPL", "JPM", "XOM", "KO", "NVDA")
CACHE = Path(__file__).resolve().parents[1] / ".sp500_cache"


@lru_cache(maxsize=1)
def histories() -> dict[str, pd.DataFrame]:
    market = {symbol: data.load_market(symbol) for symbol in ("QQQ", "_VIX")}
    if all(frame is not None for frame in market.values()) and all(
        (CACHE / f"{ticker}.pkl").exists() for ticker in TICKERS
    ):
        return {**market, **{t: pd.read_pickle(CACHE / f"{t}.pkl") for t in TICKERS}}

    # Seeded price paths exercise both market regimes and both entry branches.
    # No synthetic prices are written to the real backtest caches.
    rng = np.random.default_rng(42)
    dates = pd.bdate_range("2000-01-03", periods=6000)
    bars = {}
    for symbol in ("QQQ", "_VIX", *TICKERS):
        if symbol == "_VIX":
            close = rng.uniform(15, 35, len(dates))
        else:
            close = 100 * np.exp(rng.normal(0.0003, 0.018, len(dates)).cumsum())
        bars[symbol] = pd.DataFrame({
            "Open": close, "High": close * 1.015, "Low": close * 0.985,
            "Close": close, "Volume": rng.integers(10000, 1000000, len(dates)),
        }, index=dates)
    return bars
