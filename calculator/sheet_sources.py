"""Data fetchers and calculations ported from the Apps Script files.

This intentionally mirrors the GAS sources:
- KR prices: Naver fchart XML API
- US prices: Yahoo Finance chart API
- KR valuation: Naver mobile stock API
- US valuation: Finviz page parsing
"""

from __future__ import annotations

import json
import math
import re
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from html import unescape
from typing import Any
from zoneinfo import ZoneInfo

from .trend_strategies import build_trend_signal

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
KST = ZoneInfo("Asia/Seoul")


def fetch_text(url: str, *, encoding: str = "utf-8", timeout: float = 20) -> str:
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
            "Cache-Control": "no-cache",
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read().decode(encoding, errors="ignore")


def resolve_market(ticker: str) -> str:
    return "KR" if re.fullmatch(r"[0-9][0-9A-Z]{5}", ticker.upper()) else "US"


def fetch_kr_ohlcv(code: str, count: int = 320) -> list[dict[str, float]]:
    url = f"https://fchart.stock.naver.com/sise.nhn?symbol={code}&timeframe=day&count={count}&requestType=0"
    xml = fetch_text(url, encoding="euc-kr")
    rows = []
    for match in re.finditer(r'item data="([^"]+)"', xml):
        parts = match.group(1).split("|")
        if len(parts) < 6:
            continue
        try:
            rows.append({
                "date": parts[0],
                "open": float(parts[1]),
                "high": float(parts[2]),
                "low": float(parts[3]),
                "close": float(parts[4]),
                "volume": float(parts[5]),
            })
        except ValueError:
            continue
    return rows


def fetch_us_ohlcv(symbol: str, range_value: str = "1y") -> list[dict[str, float]]:
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}?range={range_value}&interval=1d"
    data = json.loads(fetch_text(url))
    result = data.get("chart", {}).get("result", [{}])[0]
    timestamps = result.get("timestamp") or []
    quote = result.get("indicators", {}).get("quote", [{}])[0]
    rows = []
    for index, close in enumerate(quote.get("close") or []):
        high = (quote.get("high") or [None])[index]
        low = (quote.get("low") or [None])[index]
        open_ = (quote.get("open") or [None])[index]
        volume = (quote.get("volume") or [None])[index]
        if close is None or high is None or low is None or open_ is None:
            continue
        rows.append({
            "date": str(timestamps[index]) if index < len(timestamps) else "",
            "open": float(open_),
            "high": float(high),
            "low": float(low),
            "close": float(close),
            "volume": float(volume or 0),
        })
    return rows


def fetch_us_extended_price(symbol: str) -> float | None:
    """Return the latest US pre/regular/post-market trade price when Yahoo has it."""

    url = (
        "https://query1.finance.yahoo.com/v8/finance/chart/"
        f"{urllib.parse.quote(symbol)}?range=1d&interval=1m&includePrePost=true"
    )
    data = json.loads(fetch_text(url))
    result = data.get("chart", {}).get("result", [{}])[0]
    quote = result.get("indicators", {}).get("quote", [{}])[0]
    closes = quote.get("close") or []
    for value in reversed(closes):
        if value is None:
            continue
        try:
            price = float(value)
        except (TypeError, ValueError):
            continue
        if price > 0:
            return price

    meta = result.get("meta", {})
    for key in ("postMarketPrice", "preMarketPrice", "regularMarketPrice"):
        try:
            price = float(meta.get(key))
        except (TypeError, ValueError):
            continue
        if price > 0:
            return price
    return None


def fetch_ohlcv(ticker: str, count: int = 320) -> list[dict[str, float]]:
    if resolve_market(ticker) == "KR":
        return fetch_kr_ohlcv(ticker, count=count)
    # GAS files request 200d/1y depending on the indicator. 1y covers the table.
    return fetch_us_ohlcv(ticker, range_value="1y")


def ema_latest(values: list[float], period: int) -> float:
    if len(values) < period:
        return 0
    multiplier = 2 / (period + 1)
    ema = sum(values[:period]) / period
    for value in values[period:]:
        ema = (value - ema) * multiplier + ema
    return ema


def historical_ema(values: list[float], period: int) -> list[float | None]:
    if len(values) < period:
        return []
    result: list[float | None] = [None] * (period - 1)
    current = sum(values[:period]) / period
    result.append(current)
    multiplier = 2 / (period + 1)
    for value in values[period:]:
        current = (value - current) * multiplier + current
        result.append(current)
    return result


def calc_rsi(closes: list[float], period: int = 14) -> list[float]:
    values = []
    for i in range(period, len(closes)):
        gains = 0.0
        losses = 0.0
        for j in range(i - period + 1, i + 1):
            change = closes[j] - closes[j - 1]
            if change > 0:
                gains += change
            if change < 0:
                losses -= change
        avg_gain = gains / period
        avg_loss = losses / period
        if avg_loss == 0:
            values.append(100.0)
        else:
            rs = avg_gain / avg_loss
            values.append(100 - (100 / (1 + rs)))
    return values


def calc_cci(rows: list[dict[str, float]], period: int = 20) -> list[float]:
    typical = [(row["high"] + row["low"] + row["close"]) / 3 for row in rows]
    values = []
    for i in range(period - 1, len(typical)):
        window = typical[i - period + 1 : i + 1]
        sma = sum(window) / period
        mean_deviation = sum(abs(value - sma) for value in window) / period
        values.append(0.0 if mean_deviation == 0 else (typical[i] - sma) / (0.015 * mean_deviation))
    return values


def calc_macd(closes: list[float]) -> dict[str, float]:
    short_emas = historical_ema(closes, 12)
    long_emas = historical_ema(closes, 26)
    macd_values = []
    for i in range(max(12, 26) - 1, len(closes)):
        short = short_emas[i] if i < len(short_emas) else None
        long = long_emas[i] if i < len(long_emas) else None
        if short is not None and long is not None:
            macd_values.append(short - long)
    macd_line = ema_latest(closes, 12) - ema_latest(closes, 26)
    signal = ema_latest(macd_values, 9)
    hist = macd_line - signal
    prev_signal_1 = ema_latest(macd_values[:-1], 9)
    prev_signal_2 = ema_latest(macd_values[:-2], 9)
    return {
        "macd": round(macd_line, 2),
        "macdD1": round(ema_latest(closes[:-1], 12) - ema_latest(closes[:-1], 26), 2),
        "macdSignal": round(signal, 2),
        "macdHist": round(hist, 2),
        "macdHistD1": round(macd_values[-2] - prev_signal_1, 2) if len(macd_values) >= 2 else math.nan,
        "macdHistD2": round(macd_values[-3] - prev_signal_2, 2) if len(macd_values) >= 3 else math.nan,
    }


def calc_bollinger(rows: list[dict[str, float]]) -> dict[str, float]:
    period = 20
    widths = []

    def band(slice_rows: list[dict[str, float]]) -> tuple[float, float, float]:
        closes = [row["close"] for row in slice_rows]
        sma = sum(closes) / period
        std = math.sqrt(sum((price - sma) ** 2 for price in closes) / period)
        return sma, sma + 2 * std, sma - 2 * std

    def pct_b(price: float, lower: float, upper: float) -> float:
        if upper - lower == 0:
            return 100 if price > upper else 0 if price < lower else 50
        return (price - lower) / (upper - lower) * 100

    latest = rows[-1]
    middle, upper, lower = band(rows[-period:])
    prev = rows[-2]
    _, prev_upper, prev_lower = band(rows[-period - 1 : -1])
    for i in range(len(rows) - 60, len(rows)):
        if i - (period - 1) >= 0:
            sma, upper_i, lower_i = band(rows[i - (period - 1) : i + 1])
            widths.append((upper_i - lower_i) / sma * 100 if sma else math.nan)
    width = (upper - lower) / (sum(row["close"] for row in rows[-period:]) / period) * 100
    prev_width = (prev_upper - prev_lower) / (sum(row["close"] for row in rows[-period - 1 : -1]) / period) * 100
    return {
        "bbMiddle": middle,
        "bbLower": lower,
        "pctB": round(pct_b(latest["close"], lower, upper), 2),
        "pctBLow": round(pct_b(latest["low"], lower, upper), 2),
        "pctBPeak": round(pct_b(latest["high"], lower, upper), 2),
        "pctBPeakD1": round(pct_b(prev["high"], prev_lower, prev_upper), 2),
        "bbWidth": round(width, 2),
        "bbWidthD1": round(prev_width, 2),
        "bbWidthAvg60": round(sum(widths) / len(widths), 2) if widths else math.nan,
    }


def calc_adx(rows: list[dict[str, float]], period: int = 14) -> dict[str, float]:
    tr_values = []
    plus_dm_values = []
    minus_dm_values = []
    for i in range(1, len(rows)):
        current = rows[i]
        prev = rows[i - 1]
        tr_values.append(max(
            current["high"] - current["low"],
            abs(current["high"] - prev["close"]),
            abs(current["low"] - prev["close"]),
        ))
        plus_raw = current["high"] - prev["high"]
        minus_raw = prev["low"] - current["low"]
        plus_dm_values.append(plus_raw if plus_raw > minus_raw and plus_raw > 0 else 0)
        minus_dm_values.append(minus_raw if minus_raw > plus_raw and minus_raw > 0 else 0)
    smoothed_tr = historical_ema(tr_values, period)
    smoothed_plus = historical_ema(plus_dm_values, period)
    smoothed_minus = historical_ema(minus_dm_values, period)
    plus_di = []
    minus_di = []
    dx = []
    for i in range(period - 1, len(smoothed_tr)):
        tr = smoothed_tr[i]
        plus = smoothed_plus[i]
        minus = smoothed_minus[i]
        if tr is None or plus is None or minus is None:
            continue
        pdi = plus / tr * 100 if tr > 0 else 0
        mdi = minus / tr * 100 if tr > 0 else 0
        plus_di.append(pdi)
        minus_di.append(mdi)
        dx.append(abs(pdi - mdi) / (pdi + mdi) * 100 if pdi + mdi > 0 else 0)
    adx_values = [v for v in historical_ema(dx, period) if v is not None]
    return {
        "plusDI": round(plus_di[-1], 2),
        "minusDI": round(minus_di[-1], 2),
        "adx": round(adx_values[-1], 2),
        "adxD1": round(adx_values[-2], 2),
        "adxD2": round(adx_values[-3], 2),
        "adxSlope": round(adx_values[-1] - adx_values[-2], 2),
    }


def calc_atr_pct(rows: list[dict[str, float]], period: int = 14) -> float:
    trs = []
    for i in range(1, len(rows)):
        current = rows[i]
        prev = rows[i - 1]
        trs.append(max(
            current["high"] - current["low"],
            abs(current["high"] - prev["close"]),
            abs(current["low"] - prev["close"]),
        ))
    if len(trs) < period:
        return math.nan
    atr = ema_latest(trs, period)
    close = rows[-1]["close"]
    return atr / close * 100 if close else math.nan


def calc_high52(rows: list[dict[str, float]]) -> dict[str, float]:
    window = rows[-252:]
    highs = [row["high"] for row in window]
    if not highs:
        return {"dist52wHigh": math.nan, "daysSince52wHigh": math.nan}
    peak = max(highs)
    # 같은 고가가 여러 번이면 가장 최근 발생일 기준
    peak_index = len(highs) - 1 - highs[::-1].index(peak)
    close = rows[-1]["close"]
    return {
        "dist52wHigh": round((close / peak - 1) * 100, 2) if peak else math.nan,
        "daysSince52wHigh": len(highs) - 1 - peak_index,
    }


def calc_williams_r(rows: list[dict[str, float]], period: int = 14) -> float:
    window = rows[-period:]
    if len(window) < period:
        return math.nan
    highest = max(row["high"] for row in window)
    lowest = min(row["low"] for row in window)
    close = rows[-1]["close"]
    if highest - lowest == 0:
        return 0.0
    return (highest - close) / (highest - lowest) * -100


def calc_obv20(rows: list[dict[str, float]], period: int = 20) -> float:
    """최근 20일 순매집 강도. 부호 있는 거래량 합을 20일 평균 거래량으로 나눠
    '평균 거래량 며칠치가 순유입/순유출됐는지'로 읽는다."""
    if len(rows) < period + 1:
        return math.nan
    avg_volume = sum(row["volume"] for row in rows[-period:]) / period
    if avg_volume <= 0:
        return math.nan
    signed = 0.0
    for i in range(len(rows) - period, len(rows)):
        change = rows[i]["close"] - rows[i - 1]["close"]
        if change > 0:
            signed += rows[i]["volume"]
        elif change < 0:
            signed -= rows[i]["volume"]
    return signed / avg_volume


_QQQ_RETURN_CACHE: dict[int, float] = {}


def qqq_return_pct(period: int = 20) -> float:
    """QQQ 최근 period 거래일 수익률(%). 실행당 1회만 조회."""
    if period not in _QQQ_RETURN_CACHE:
        try:
            closes = [row["close"] for row in fetch_ohlcv("QQQ")]
            _QQQ_RETURN_CACHE[period] = (
                (closes[-1] / closes[-1 - period] - 1) * 100 if len(closes) > period else math.nan
            )
        except Exception:  # noqa: BLE001 - RS는 best-effort 부가 지표
            _QQQ_RETURN_CACHE[period] = math.nan
    return _QQQ_RETURN_CACHE[period]


def calc_lr(rows: list[dict[str, float]], period: int = 120) -> dict[str, float | None]:
    if len(rows) < period:
        return {"lrTrendline": None, "lrSlope": None}
    y = [row["low"] for row in rows[-period:]]
    x_mean = (period - 1) / 2
    y_mean = sum(y) / period
    den = sum((x - x_mean) ** 2 for x in range(period))
    slope = sum((x - x_mean) * (value - y_mean) for x, value in enumerate(y)) / den
    intercept = y_mean - slope * x_mean
    value = intercept + slope * (period - 1)
    return {"lrTrendline": round(value, 2), "lrSlope": round(slope, 6)}


def calc_technical_row(ticker: str) -> dict[str, Any]:
    rows = fetch_ohlcv(ticker)
    # Slow EMA (26), signal warm-up (8) and two previous histograms.
    if len(rows) < 36:
        raise ValueError(f"{ticker}: insufficient daily candles for MACD history ({len(rows)}/36)")
    closes = [row["close"] for row in rows]
    rsi_values = calc_rsi(closes)
    cci_values = calc_cci(rows, period=14)
    macd = calc_macd(closes)
    bb = calc_bollinger(rows)
    adx = calc_adx(rows)
    lr = calc_lr(rows)
    latest = rows[-1]
    prev = rows[-2]
    open_ = latest["open"]
    high = latest["high"]
    low = latest["low"]
    close = latest["close"]
    avg_volume_5 = sum(row["volume"] for row in rows[-5:]) / 5
    prev_avg_volume_5 = sum(row["volume"] for row in rows[-6:-1]) / 5
    avg_volume_20 = sum(row["volume"] for row in rows[-20:]) / 20
    ma20 = sum(closes[-20:]) / 20
    ma20_d1 = sum(closes[-21:-1]) / 20
    ma20_prev5 = sum(closes[-25:-5]) / 20
    high52 = calc_high52(rows)
    ret20 = (closes[-1] / closes[-21] - 1) * 100 if len(closes) > 20 else math.nan
    qqq_ret20 = qqq_return_pct(20)
    rs20 = ret20 - qqq_ret20 if ret20 == ret20 and qqq_ret20 == qqq_ret20 else math.nan
    return {
        "date": latest.get("date", ""),
        "open": open_,
        "high": high,
        "low": low,
        "close": close,
        "volume": latest["volume"],
        "prevVolume": prev["volume"],
        "ma5": sum(closes[-5:]) / 5,
        "ma20": ma20,
        "ma20D1": ma20_d1,
        "ma20Prev5": ma20_prev5,
        "ma50": sum(closes[-50:]) / 50 if len(closes) >= 50 else None,
        "trendSignal": build_trend_signal(rows),
        "tradingDates": [row.get("date") for row in rows],
        "ma60": sum(closes[-60:]) / 60 if len(closes) >= 60 else None,
        "ma120": sum(closes[-120:]) / 120 if len(closes) >= 120 else None,
        "ma144": sum(closes[-144:]) / 144 if len(closes) >= 144 else None,
        "ma200": sum(closes[-200:]) / 200 if len(closes) >= 200 else None,
        "closeD1": prev["close"],
        "lowerTail": min(open_, close) - low,
        "upperTail": high - max(open_, close),
        "bodyLength": abs(close - open_),
        "volRatio20": round(latest["volume"] / avg_volume_20, 2),
        "prevVolRatio": round(prev["volume"] / prev_avg_volume_5, 2),
        "rsi": round(rsi_values[-1], 2),
        "rsiD1": round(rsi_values[-2], 2),
        "rsiSignal": round(ema_latest(rsi_values, 9), 2),
        "rsiSlope": round(rsi_values[-1] - rsi_values[-2], 2),
        "cci": round(cci_values[-1], 2),
        "cciD1": round(cci_values[-2], 2),
        "cciSignal": round(ema_latest(cci_values, 9), 2),
        "cciSlope": round(cci_values[-1] - cci_values[-2], 2),
        "macdSlope": round(macd["macd"] - macd["macdD1"], 2),
        "volRatio": round(latest["volume"] / avg_volume_5, 2),
        "atrPct": round(calc_atr_pct(rows), 2),
        "dist52wHigh": high52["dist52wHigh"],
        "daysSince52wHigh": high52["daysSince52wHigh"],
        "rs20": round(rs20, 2) if rs20 == rs20 else math.nan,
        "obv20": round(calc_obv20(rows), 2),
        "williamsR": round(calc_williams_r(rows), 2),
        **macd,
        **bb,
        **adx,
        **lr,
    }


def clean_html(value: str) -> str:
    return unescape(re.sub(r"<[^>]+>", "", value)).strip().replace(",", "")


def snapshot_value(html: str, label: str) -> str:
    pattern = (
        r'<td[^>]*>\s*<div class="snapshot-td-label">(?:<a[^>]*>)?'
        + re.escape(label)
        + r"(?:</a>)?</div>\s*</td>\s*<td[^>]*>([\s\S]*?)</td>"
    )
    match = re.search(pattern, html)
    if not match:
        return "-"
    value_match = re.search(r"<b>([\s\S]*?)</b>", match.group(1))
    return re.sub(r"<.*?>", "", value_match.group(1)).strip() if value_match else "-"


def parse_us_earnings_date_from_html(html: str) -> str:
    if not html:
        return "-"

    earnings_index = html.find("Earnings")
    if earnings_index > -1:
        section = html[earnings_index : earnings_index + 600]
        match = re.search(r"[A-Z][a-z]{2} \d{1,2} (?:BMO|AMC)", section)
        if match:
            return match.group(0)

    match = re.search(r"[A-Z][a-z]{2} \d{1,2} (?:BMO|AMC)", html)
    return match.group(0) if match else "-"


def format_d_day(target: datetime, today: datetime) -> str:
    diff_days = round((target.date() - today.date()).total_seconds() / (24 * 60 * 60))
    if diff_days == 0:
        return "D-0"
    return f"D{'+' if diff_days < 0 else '-'}{abs(diff_days)}"


def refresh_earnings_date_label(value: str, today: datetime | None = None) -> str:
    """Recompute D-day from a cached YYYY-MM-DD earnings date string.

    Fetch failures can preserve a stale label like ``2026-08-13 (D-1)`` into the
    next KST day. Refreshing from the calendar date keeps UI and D-1 alerts honest.
    """

    text = str(value or "").strip()
    if not text or text == "-":
        return text or "-"
    match = re.match(r"^(\d{4}-\d{2}-\d{2})(?:\s+\(.*\))?$", text)
    if not match:
        return text
    try:
        parsed = datetime.strptime(match.group(1), "%Y-%m-%d")
    except ValueError:
        return text
    current = today or kst_now()
    return f"{parsed:%Y-%m-%d} ({format_d_day(parsed, current)})"


def kst_now() -> datetime:
    return datetime.now(KST)


def process_us_earnings_date(raw: str) -> str:
    value = re.sub(r"\s+", " ", raw or "").strip()
    match = re.search(r"\b([A-Z][a-z]{2})\s+(\d{1,2})(?:\s+(BMO|AMC))?\b", value)
    if not match:
        return "-"

    month_name, day, session = match.groups()
    today = kst_now()
    try:
        parsed = datetime.strptime(f"{today.year} {month_name} {day}", "%Y %b %d")
    except ValueError:
        return "-"

    if session == "AMC":
        # After-market US earnings are the following date in Korea.
        parsed = parsed + timedelta(days=1)

    diff_days = round((parsed.date() - today.date()).total_seconds() / (24 * 60 * 60))
    if diff_days > 120:
        parsed = parsed.replace(year=today.year - 1)
    elif diff_days < -240:
        parsed = parsed.replace(year=today.year + 1)

    return f"{parsed:%Y-%m-%d} ({format_d_day(parsed, today)})"


def fetch_korean_earnings_date(code: str) -> str:
    url = f"https://comp.fnguide.com/SVO2/ASP/SVD_Main.asp?pGB=1&gicode=A{code}&cID=&MenuYn=Y&ReportGB=D&NewMenuID=Y&stkGb=701"
    html = fetch_text(url, encoding="utf-8")
    keywords = ["잠정실적발표예정일", "잠정실적발표일", "실적발표예정일", "실적발표일"]
    for keyword in keywords:
        index = html.find(keyword)
        if index < 0:
            continue
        section = html[index : index + 600]
        cell_match = re.search(r'<td[^>]*class="[^"]*clf[^"]*"[^>]*>\s*([\d\/\.\-]+|미정)\s*</td>', section)
        if cell_match:
            raw = cell_match.group(1).strip()
            if raw == "미정":
                return "-"
            date_match = re.search(r"(\d{4})[\/\.\-](\d{2})[\/\.\-](\d{2})", raw)
            if date_match:
                return process_korean_earnings_date(f"{date_match.group(1)}/{date_match.group(2)}/{date_match.group(3)}")
        any_date = re.search(r"(\d{4})[\/\.\-](\d{2})[\/\.\-](\d{2})", section)
        if any_date:
            return process_korean_earnings_date(f"{any_date.group(1)}/{any_date.group(2)}/{any_date.group(3)}")
    return "-"


def process_korean_earnings_date(raw: str) -> str:
    try:
        year, month, day = [int(part) for part in re.sub(r"[\.\-]", "/", raw).split("/")[:3]]
        parsed = datetime(year, month, day)
    except (TypeError, ValueError):
        return "-"
    return f"{parsed:%Y-%m-%d} ({format_d_day(parsed, kst_now())})"


def extract_row_values(table_html: str, row_label: str) -> list[float | None]:
    match = re.search(
        rf"<th[^>]*>(?:(?!</th>)[\s\S])*?{row_label}(?:(?!</th>)[\s\S])*?</th>([\s\S]*?)(?=<th|</tbody)",
        table_html,
    )
    if not match:
        return []
    values = []
    for td in re.finditer(r"<td[^>]*>([\s\S]*?)</td>", match.group(1)):
        clean = clean_html(td.group(1))
        values.append(float(clean) if re.fullmatch(r"-?\d+\.?\d*", clean) else None)
    return values


def pct_no_plus(curr: float, prev: float) -> str:
    return f"{((curr - prev) / abs(prev) * 100):.2f}%"


def format_billion_won(value: float | None) -> str:
    if value is None or math.isnan(value):
        return "-"
    rounded = round(value)
    if rounded >= 10000:
        jo = rounded // 10000
        eok = rounded % 10000
        return f"{jo:,}조 {eok:,}억" if eok else f"{jo:,}조"
    return f"{rounded:,}억"


def format_currency_values(values: list[str], currency: str) -> list[str]:
    for index in (0, 1, 16, 17):
        if values[index] != "-" and not values[index].startswith(currency):
            values[index] = f"{currency} {values[index]}"
    return values


def _korean_api_number(value: Any, *, minus: bool = False) -> float | None:
    if value is None:
        return None
    raw = str(value).strip().replace(",", "").replace("%", "").replace("배", "").replace("원", "")
    if raw in {"", "-", "N/A"}:
        return None
    try:
        number = float(raw)
    except ValueError:
        return None
    return -abs(number) if minus else number


def _korean_finance_rows(payload: dict[str, Any]) -> tuple[list[str], dict[str, list[float | None]]]:
    info = payload.get("financeInfo") or {}
    titles = [item for item in info.get("trTitleList", []) if item.get("isConsensus") != "Y"]
    periods = [str(item.get("key")) for item in titles if item.get("key")]
    rows: dict[str, list[float | None]] = {}
    for row in info.get("rowList", []):
        values = row.get("columns") or {}
        rows[str(row.get("title", ""))] = [
            _korean_api_number((values.get(period) or {}).get("value"), minus=(values.get(period) or {}).get("cx") == "minus")
            for period in periods
        ]
    return periods, rows


def _korean_total_info(payload: dict[str, Any], key: str) -> str | None:
    for item in payload.get("totalInfos", []):
        if item.get("code") == key or item.get("key") == key:
            return item.get("value")
    return None


def _korean_market_cap_billion(raw: str | None) -> float:
    if not raw:
        return 0.0
    compact = raw.replace(",", "").replace(" ", "")
    jo = re.search(r"([\d.]+)조", compact)
    eok = re.search(r"([\d.]+)억", compact)
    return (float(jo.group(1)) * 10000 if jo else 0.0) + (float(eok.group(1)) if eok else 0.0)


def fetch_korean_valuation(code: str) -> list[str]:
    annual = json.loads(fetch_text(f"https://m.stock.naver.com/api/stock/{code}/finance/annual"))
    quarter = json.loads(fetch_text(f"https://m.stock.naver.com/api/stock/{code}/finance/quarter"))
    integration = json.loads(fetch_text(f"https://m.stock.naver.com/api/stock/{code}/integration"))
    basic = json.loads(fetch_text(f"https://m.stock.naver.com/api/stock/{code}/basic"))
    _, ann_rows = _korean_finance_rows(annual)
    _, qt_rows = _korean_finance_rows(quarter)
    if not ann_rows and not qt_rows:
        raise RuntimeError("네이버 재무 API 데이터 없음")

    nums = lambda values: [v for v in values if isinstance(v, (int, float))]
    qt_sales = qt_rows.get("매출액", [])
    ann_sales = nums(ann_rows.get("매출액", []))
    qt_oper = qt_rows.get("영업이익", [])
    qt_eps = qt_rows.get("EPS", [])
    qt_roe = qt_rows.get("ROE", [])[-1:]
    ann_roe = nums(ann_rows.get("ROE", []))
    qt_debt = nums(qt_rows.get("부채비율", [])[-1:])
    qt_quick = nums(qt_rows.get("당좌비율", []))
    annual_info = annual.get("financeInfo") or {}
    consensus_period = next(
        (str(item.get("key")) for item in annual_info.get("trTitleList", []) if item.get("isConsensus") == "Y" and item.get("key")),
        None,
    )
    eps_row = next((row for row in annual_info.get("rowList", []) if row.get("title") == "EPS"), {})
    eps_cell = (eps_row.get("columns") or {}).get(consensus_period or "", {})
    eps_next_raw = _korean_api_number(eps_cell.get("value"), minus=eps_cell.get("cx") == "minus")

    per_val = _korean_api_number(_korean_total_info(integration, "per"))
    pbr_val = _korean_api_number(_korean_total_info(integration, "pbr"))
    per = "-" if per_val is None or per_val < 0 else f"{per_val:.2f}"
    pbr = "-" if pbr_val is None or pbr_val < 0 else f"{pbr_val:.2f}"
    mc_billion = _korean_market_cap_billion(_korean_total_info(integration, "marketValue"))
    market_cap = format_billion_won(mc_billion)
    close = _korean_api_number(basic.get("closePrice"))
    shares = f"{round(mc_billion * 100_000_000 / close):,}" if mc_billion > 0 and close else "-"
    sales_ttm_billion = sum(qt_sales[-4:]) if len(nums(qt_sales[-4:])) == 4 else 0
    sales_ttm = format_billion_won(sales_ttm_billion) if sales_ttm_billion else "-"
    sales_qq = pct_no_plus(qt_sales[-1], qt_sales[-2]) if len(qt_sales) >= 2 and qt_sales[-1] is not None and qt_sales[-2] else "-"
    sales_yy = pct_no_plus(qt_sales[-1], qt_sales[-5]) if len(qt_sales) >= 5 and qt_sales[-1] is not None and qt_sales[-5] else "-"
    sales_past = pct_no_plus(ann_sales[-1], ann_sales[-2]) + " / -" if len(ann_sales) >= 2 and ann_sales[-2] else "-"
    current_ratio = f"{qt_quick[-1]:.2f}%" if qt_quick else "-"
    de = f"{qt_debt[-1]:.2f}%" if qt_debt else "-"
    ps = f"{mc_billion / sales_ttm_billion:.2f}" if mc_billion > 0 and sales_ttm_billion > 0 else "-"
    latest_roe = (qt_roe or ann_roe or [None])[-1]
    roe = f"{latest_roe:.2f}%" if latest_roe is not None else "-"
    # A missing quarter must not pull the fifth-oldest result into trailing EPS.
    eps_ttm_value = sum(qt_eps[-4:]) if len(nums(qt_eps[-4:])) == 4 else None
    eps_ttm = f"₩{round(eps_ttm_value):,}" if eps_ttm_value is not None else "-"
    eps_next = f"₩{round(eps_next_raw):,}" if eps_next_raw is not None else "-"
    eps_qq = pct_no_plus(qt_eps[-1], qt_eps[-2]) if len(qt_eps) >= 2 and qt_eps[-1] is not None and qt_eps[-2] else "-"
    peg = "-"
    if per != "-" and len(qt_eps) >= 5 and qt_eps[-1] is not None and qt_eps[-5]:
        eps_yoy = (qt_eps[-1] - qt_eps[-5]) / abs(qt_eps[-5]) * 100
        if eps_yoy > 0:
            peg = f"{float(per) / eps_yoy:.2f}"
    oper_margin = f"{(sum(qt_oper[-4:]) / sales_ttm_billion * 100):.2f}%" if len(nums(qt_oper[-4:])) == 4 and sales_ttm_billion > 0 else "-"
    try:
        earnings_date = fetch_korean_earnings_date(code)
    except Exception:
        earnings_date = "-"
    return format_currency_values([market_cap, sales_ttm, sales_qq, sales_yy, sales_past, current_ratio, de, "-", ps, per, pbr, roe, peg, shares, "-", oper_margin, eps_ttm, eps_next, eps_qq, earnings_date, "-"], "₩")


def stockanalysis_financials(html: str, symbol: str) -> dict[int, str]:
    heading = re.search(r'<h1\b[^>]*>(.*?)</h1>', html, re.S)
    # The quote heading must match the requested security; never accept a redirect's data.
    if not re.search(r'"tickerSymbol"\s*:\s*"' + re.escape(symbol.upper()) + r'"', html):
        raise ValueError("financial fallback ticker mismatch")
    if not heading or "Financials" not in re.sub(r'<[^>]+>', '', heading.group(1)):
        raise ValueError("financial fallback table missing")
    if not re.search(r'(?:millions USD|Millions USD)', html):
        raise ValueError("financial fallback currency/unit missing")
    result = {}
    fields = {"revenue": 1, "revenueGrowth": 3, "grossMargin": 14, "operatingMargin": 15, "epsdil": 16}
    ttm_column = None
    for row in re.findall(r'<tr\b[^>]*>(.*?)</tr>', html, re.S):
        cells = re.findall(r'<t[dh]\b[^>]*>(.*?)</t[dh]>', row, re.S)
        texts = [unescape(re.sub(r'<[^>]+>', '', cell)).strip() for cell in cells]
        if texts and texts[0] == "Fiscal Year":
            ttm_column = texts.index("TTM") if "TTM" in texts else None
        if ttm_column is None or len(cells) <= ttm_column:
            continue
        for field, index in fields.items():
            if not re.search(r'\bid="' + field + r'"', cells[0]):
                continue
            value = texts[ttm_column].replace(',', '').replace('−', '-')
            if re.fullmatch(r'-?\d+(?:\.\d+)?%?', value):
                result[index] = f"{float(value) / 1000:g}B" if index == 1 else value
    return result


def fetch_us_valuation(symbol: str) -> list[str]:
    html = fetch_text(f"https://finviz.com/quote.ashx?t={urllib.parse.quote(symbol)}&p=d")
    labels = [
        "Market Cap", "Sales", "Sales Q/Q", "Sales Y/Y TTM", "Sales past 3/5Y",
        "Current Ratio", "Debt/Eq", "P/FCF", "P/S", "P/E", "P/B", "ROE", "PEG",
        "Shs Outstand", "Gross Margin", "Oper. Margin", "EPS (ttm)", "EPS next Y", "EPS Q/Q",
    ]
    values = []
    for label in labels:
        values.append(snapshot_value(html, label))
    values.append(process_us_earnings_date(parse_us_earnings_date_from_html(html)))
    sector_match = re.search(r'href="screener\?v=111&f=sec_[^"]+"[^>]*>([\s\S]*?)</a>', html)
    industry_match = re.search(r'href="screener\?v=111&f=ind_[^"]+"[^>]*>([\s\S]*?)</a>', html)
    sector = re.sub(r"<.*?>", "", sector_match.group(1)).strip() if sector_match else "-"
    industry = re.sub(r"<.*?>", "", industry_match.group(1)).strip() if industry_match else "-"
    values.append(" | ".join(value for value in (sector, industry) if value != "-") or "-")
    financial_fields = (1, 3, 14, 15, 16)
    is_fund = "Exchange Traded Fund" in industry
    if not is_fund and any(values[index] == "-" for index in financial_fields):
        try:
            fallback_html = fetch_text(f"https://stockanalysis.com/stocks/{urllib.parse.quote(symbol.lower())}/financials/")
            fallback = stockanalysis_financials(fallback_html, symbol)
        except Exception:
            fallback = {}
        for index, value in fallback.items():
            if values[index] == "-":
                values[index] = value
    return format_currency_values(values, "$")


def fetch_valuation(ticker: str) -> list[str]:
    return fetch_korean_valuation(ticker) if resolve_market(ticker) == "KR" else fetch_us_valuation(ticker)
