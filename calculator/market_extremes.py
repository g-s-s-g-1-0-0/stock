"""Closing-price market signals, independent of strategy and account state."""
from math import isfinite


def wilder_rsi(closes):
    up = down = 0
    for a, b in zip(closes, closes[1:]):
        up = up * 13 / 14 + max(b - a, 0)
        down = down * 13 / 14 + max(a - b, 0)
        yield 100 * up / (up + down) if up + down else 50


def scores(qqq, spy, cnn, vix, rsi, *, low_window=200, low_vix=15):
    if min(len(qqq), len(spy)) < max(200, low_window):
        raise ValueError("Insufficient price history")
    q, s = qqq[-1], spy[-1]
    ma = sum(qqq[-200:]) / 200
    qh, sh = max(qqq), max(spy)
    ql, sl = min(qqq[-low_window:]), min(spy[-low_window:])
    fear = (cnn < 20, vix >= 30, rsi <= 30, q < ma, q <= .8*qh or s <= .86*sh)
    greed = (cnn > 80, vix <= low_vix, rsi >= 70, q > ma, q >= 1.2*ql or s >= 1.14*sl)
    common = [f"CNN 공포·탐욕 {cnn:.2f}" if isfinite(cnn) else "CNN 미수집",
              f"VIX {vix:.2f}", f"QQQ RSI {rsi:.2f}", f"QQQ {q:.2f} · 200일선 {ma:.2f}"]
    return {
        "fear": (fear, common + [f"2010년 이후 고점 대비 QQQ {q/qh-1:+.2%} · SPY {s/sh-1:+.2%}"]),
        "greed": (greed, common + [f"{low_window}거래일 저점 대비 QQQ {q/ql-1:+.2%} · SPY {s/sl-1:+.2%}"]),
    }
