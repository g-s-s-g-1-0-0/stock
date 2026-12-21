"""Record stock-level web refresh logs in Supabase api_logs."""

from __future__ import annotations

import copy
import json
import os
import re
import sys
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
from urllib.error import HTTPError, URLError
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from calculator.opinion_reasons import (
    build_held_watch_opinion_reason,
    build_post_sell_watch_reason,
    format_sell_opinion_reason,
    is_sparse_watch_reason,
    strategy_code_from_trade,
)
from calculator.pipeline import load_strategy_season_state, save_strategy_season_state
from calculator.portfolio_risk import swing_entry_decision
from calculator.account_allocation import reconcile_account_trades, load_allocation_accounts
from calculator.rules import (
    ACTIVE_STRATEGY_CODES,
    STRATEGY_RULES,
    IndicatorRow,
    evaluate_exit_condition,
    normalize_strategy_code,
    strategy_display_name,
)

from scripts.record_signal_snapshots import record_daily_signal_snapshots

API_DIR = ROOT_DIR / "web" / "public" / "api"
PREVIOUS_STOCKS_PATH = Path(
    os.environ.get("PREVIOUS_STOCKS_PATH", str(ROOT_DIR / "data" / "cache" / "stocks.before-refresh.json"))
)
PREVIOUS_TECHNICAL_PATH = Path(
    os.environ.get("PREVIOUS_TECHNICAL_PATH", str(ROOT_DIR / "data" / "cache" / "technical.before-refresh.json"))
)
STOCK_CACHE_PATH = ROOT_DIR / "data" / "cache" / "stocks.json"
STOCK_PUBLIC_PATH = API_DIR / "stocks.json"
TECHNICAL_CACHE_PATH = ROOT_DIR / "data" / "cache" / "technical.json"
TECHNICAL_PUBLIC_PATH = API_DIR / "technical.json"
TRADE_LOG_CACHE_PATH = ROOT_DIR / "data" / "cache" / "trade-logs.json"
TRADE_LOG_PUBLIC_PATH = API_DIR / "trade-logs.json"
# 개인 로그에서 이번 실행에 자동 청산된 거래. 알림 스크립트가 읽어 개인 청산 메일을 보낸 뒤 비운다.
PERSONAL_TRADE_EXITS_PATH = ROOT_DIR / "data" / "cache" / "personal-trade-exits.json"
RUNTIME_STATE_PATH = ROOT_DIR / "data" / "cache" / "web-notification-state.json"
MAX_LOG_ROWS = 80
OPERATION_LOG_RETENTION_DAYS = int(os.environ.get("OPERATION_LOG_RETENTION_DAYS", "7"))
VALID_TASKS = {"value-analysis", "technical-analysis", "market-trends"}
KST = ZoneInfo("Asia/Seoul")
ET = ZoneInfo("America/New_York")
SELL_HOLD_DAYS = 2
REENTRY_DAYS = 10
REENTRY_DROP = 0.03
HOLD_RESTORE_DROP = 0.10
HOLD_RESTORE_MIN_TRADING_DAYS = 10
HOLD_RESTORE_SIGNAL_CONFIRMATIONS = 2
MAX_OPEN_PER_STRATEGY = 2
OPEN_POSITION_STATUS = "보유 중"
DEFERRED_BUY_STATUS = "매수 보류"
TRACKED_TRADE_STATUSES = {OPEN_POSITION_STATUS, DEFERRED_BUY_STATUS}
RESTORE_FAMILY_STRATEGIES: set[str] = set()
ACTIVE_STRATEGIES = set(ACTIVE_STRATEGY_CODES)
REMOVED_STRATEGIES = {"A", "C", "D", "E", "F", "G", "H"}
SWING_ONLY_STRATEGIES = {"3", "4", "5", "6", "7"}
INVESTMENT_TYPES = ("long_term", "swing")
VALUATION_LOG_FIELDS = [
    ("marketCap", "시가총액"),
    ("sales", "매출"),
    ("salesQoq", "매출 Q/Q"),
    ("salesYoyTtm", "매출 Y/Y(TTM)"),
    ("salesPastYears", "매출 3/5년"),
    ("currentRatio", "유동비율"),
    ("debtToEquity", "부채비율"),
    ("priceToFreeCashFlow", "P/FCF"),
    ("priceToSales", "P/S"),
    ("per", "PER"),
    ("pbr", "PBR"),
    ("roe", "ROE"),
    ("peg", "PEG"),
    ("sharesOutstanding", "상장주식수"),
    ("grossMargin", "매출총이익률"),
    ("operatingMargin", "영업이익률"),
    ("epsTtm", "EPS(TTM)"),
    ("epsNextYear", "EPS Next Y"),
    ("epsQoq", "EPS Q/Q"),
    ("ruleOf40", "Rule of 40"),
    ("earningsDate", "실적발표일"),
    ("valuationIndustry", "가치분석 산업"),
]


def load_json(path: Path, default: Any) -> Any:
    try:
        with path.open(encoding="utf-8") as file:
            return json.load(file)
    except FileNotFoundError:
        return default


def supabase_url() -> str:
    return os.environ.get("SUPABASE_URL", "").rstrip("/")


def service_key() -> str:
    return os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")


def publish_iso(default: str | None = None) -> str:
    raw_publish_at = os.environ.get("WEB_REFRESH_PUBLISH_AT", "").strip()
    if not raw_publish_at:
        return default or datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    try:
        publish_at = datetime.fromisoformat(raw_publish_at.replace("Z", "+00:00"))
    except ValueError:
        return default or datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    return publish_at.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def supabase_request(path: str, method: str = "GET", payload: Any | None = None) -> Any | None:
    url = supabase_url()
    key = service_key()
    if not url or not key:
        print("[api_logs] SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing; skipped.")
        return None

    body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(
        url + path,
        data=body,
        method=method,
        headers={
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Prefer": "return=minimal",
        },
    )
    for attempt in range(1, 4):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                raw = response.read()
            break
        except (TimeoutError, ConnectionError, URLError) as error:
            if method != "GET" or attempt == 3:
                raise
            if isinstance(error, HTTPError):
                if error.code not in (502, 503, 504):
                    raise
                error.close()
            elif isinstance(error, URLError) and not isinstance(error.reason, (TimeoutError, ConnectionError)):
                raise
            print(f"[api_logs] Supabase GET failed ({type(error).__name__}), retrying after {attempt * 2}s")
            time.sleep(attempt * 2)
    if method == "GET" and raw:
        return json.loads(raw.decode("utf-8"))
    return None


def clean_old_logs() -> None:
    cutoff = (datetime.now(timezone.utc) - timedelta(days=OPERATION_LOG_RETENTION_DAYS)).isoformat().replace("+00:00", "Z")
    try:
        supabase_request(f"/rest/v1/api_logs?created_at=lt.{cutoff}", method="DELETE")
    except (HTTPError, URLError, TimeoutError) as error:
        # Cleanup should never block recording the current refresh result.
        print(f"[api_logs] old-log cleanup failed; continuing: {error}")


def runtime_reset_requested() -> bool:
    state = load_json(RUNTIME_STATE_PATH, {})
    reset = state.get("runtimeReset") if isinstance(state, dict) else None
    return isinstance(reset, dict) and reset.get("seedNextRefresh") is True


def reset_api_logs() -> None:
    try:
        supabase_request("/rest/v1/api_logs?created_at=not.is.null", method="DELETE")
        print("[api_logs] runtime reset cleared existing operation logs.")
    except (HTTPError, URLError, TimeoutError) as error:
        print(f"[api_logs] runtime reset cleanup failed; continuing: {error}")


def append_unique_ticker(tickers: list[str], value: Any) -> None:
    ticker = str(value or "").strip().upper()
    if ticker and ticker not in tickers:
        tickers.append(ticker)


def append_watchlist_values(tickers: list[str], values: Any) -> None:
    if not isinstance(values, list):
        return
    for value in values:
        append_unique_ticker(tickers, value)


def load_watchlist_tickers_by_type(stocks: list[dict[str, Any]]) -> dict[str, list[str]]:
    rows = supabase_request("/rest/v1/watchlists?select=tickers,tickers_by_type&scope=eq.operator&owner_id=is.null")
    tickers_by_type: dict[str, list[str]] = {investment_type: [] for investment_type in INVESTMENT_TYPES}
    flat_tickers: list[str] = []
    if isinstance(rows, list):
        for row in rows:
            if not isinstance(row, dict):
                continue
            append_watchlist_values(flat_tickers, row.get("tickers"))
            by_type = row.get("tickers_by_type")
            if isinstance(by_type, dict):
                for investment_type in INVESTMENT_TYPES:
                    append_watchlist_values(tickers_by_type[investment_type], by_type.get(investment_type))

    if any(tickers_by_type.values()):
        return tickers_by_type
    if flat_tickers:
        return {investment_type: flat_tickers[:] for investment_type in INVESTMENT_TYPES}
    if os.environ.get("SUPABASE_URL", "").strip() and os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip():
        return tickers_by_type

    fallback: list[str] = []
    for stock in stocks:
        append_unique_ticker(fallback, stock.get("ticker"))
    return {"long_term": [], "swing": fallback}


def load_watchlist_tickers(stocks: list[dict[str, Any]]) -> list[str]:
    tickers: list[str] = []
    for values in load_watchlist_tickers_by_type(stocks).values():
        append_watchlist_values(tickers, values)
    return tickers[:MAX_LOG_ROWS]


def stocks_by_ticker(stocks: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {
        str(stock.get("ticker", "")).strip().upper(): stock
        for stock in stocks
        if str(stock.get("ticker", "")).strip()
    }


def kst_trade_date() -> str:
    return datetime.now(timezone.utc).astimezone(KST).strftime("%Y.%m.%d")


def defer_closed_market_signals_enabled() -> bool:
    raw = os.environ.get("DEFER_CLOSED_MARKET_SIGNALS")
    if raw is not None:
        return raw.strip().lower() in {"1", "true", "yes", "on"}
    return os.environ.get("GITHUB_WORKFLOW") == "Web data refresh"


def minutes_since_midnight(value: datetime) -> int:
    return value.hour * 60 + value.minute


def is_kr_market_open(now: datetime) -> bool:
    kst_now = now.astimezone(KST)
    minutes = minutes_since_midnight(kst_now)
    return kst_now.weekday() < 5 and (8 * 60 + 30) <= minutes < (18 * 60)


def is_us_market_open(now: datetime) -> bool:
    et_now = now.astimezone(ET)
    minutes = minutes_since_midnight(et_now)
    return et_now.weekday() < 5 and (4 * 60) <= minutes < (20 * 60)


def normalize_market(value: Any, ticker: str = "") -> str:
    market = str(value or "").strip().upper()
    if market in {"KR", "KOSPI", "KOSDAQ"}:
        return "KR"
    if market in {"US", "NASDAQ", "NYSE", "AMEX"}:
        return "US"
    return "KR" if ticker.isdigit() else "US"


def is_stock_market_open(market: Any, now: datetime) -> bool:
    normalized = normalize_market(market)
    if normalized == "KR":
        return is_kr_market_open(now)
    return is_us_market_open(now)


def should_defer_market_signal(market: Any, now: datetime) -> bool:
    return defer_closed_market_signals_enabled() and not is_stock_market_open(market, now)


def restore_signal_field(target: dict[str, Any], source: dict[str, Any], key: str, default: Any = None) -> bool:
    if key in source:
        value = source[key]
        if target.get(key) != value:
            target[key] = value
            return True
        return False
    if default is not None:
        if target.get(key) != default:
            target[key] = default
            return True
        return False
    if key in target:
        target.pop(key, None)
        return True
    return False


def restore_previous_signal_state(
    stock: dict[str, Any],
    technical_row: dict[str, Any],
    previous_stock: dict[str, Any] | None,
    previous_technical_row: dict[str, Any] | None,
) -> bool:
    changed = False
    previous_stock = previous_stock or {}
    previous_technical_row = previous_technical_row or {}

    changed = restore_signal_field(stock, previous_stock, "opinion", "관망") or changed
    changed = restore_signal_field(stock, previous_stock, "opinionReason") or changed
    changed = restore_signal_field(stock, previous_stock, "strategies", []) or changed

    for key, default in (
        ("opinion", "관망"),
        ("opinionReason", None),
        ("exitReason", None),
        ("entryStrategy", "-"),
        ("entrySignalCodes", ""),
        ("freshEntrySignalCodes", None),
        ("entrySignals", ""),
    ):
        changed = restore_signal_field(technical_row, previous_technical_row, key, default) or changed
    return changed


def account_id(trade: dict[str, Any]) -> str:
    return str(trade.get("investmentAccountId") or "default")


def trade_key(trade: dict[str, Any]) -> tuple[str, str, str, str, str]:
    return (
        account_id(trade),
        str(trade.get("ticker") or "").strip().upper(),
        trade_investment_type(trade),
        str(trade.get("slotId") or trade.get("buyDate") or "").strip(),
        strategy_code(trade.get("strategy")),
    )


def trade_status(trade: dict[str, Any]) -> str:
    return str(trade.get("status") or "").strip()


def is_tracked_trade(trade: dict[str, Any]) -> bool:
    return trade_status(trade) in TRACKED_TRADE_STATUSES


def has_deferred_buy_log(
    trades: list[dict[str, Any]],
    ticker: str,
    code: str,
    investment_type: str,
) -> bool:
    ticker = ticker.upper()
    for trade in trades:
        if trade_status(trade) != DEFERRED_BUY_STATUS:
            continue
        if str(trade.get("ticker") or "").strip().upper() != ticker:
            continue
        if trade_investment_type(trade) != investment_type:
            continue
        if strategy_code(trade.get("strategy")) != code:
            continue
        return True
    return False


def public_trade_identity(trade: dict[str, Any]) -> tuple[str, str, str, str, str] | None:
    """Identify one closed automatic entry, independently of its generated slot ID."""
    if is_tracked_trade(trade):
        return None
    ticker = str(trade.get("ticker") or "").strip().upper()
    strategy = strategy_code(trade.get("strategy"))
    buy_date = parse_trade_date(trade.get("buyDate"))
    if not ticker or not strategy or buy_date is None:
        return None
    return (account_id(trade), trade_investment_type(trade), ticker, strategy, buy_date.isoformat())


def dedupe_public_trades(trades: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep the first recorded automatic trade for a ticker/strategy/day."""
    seen: set[tuple[str, str, str, str, str]] = set()
    deduped: list[dict[str, Any]] = []
    for trade in trades:
        identity = public_trade_identity(trade)
        if identity is not None and identity in seen:
            continue
        if identity is not None:
            seen.add(identity)
        deduped.append(trade)
    return deduped


def trade_investment_type(trade: dict[str, Any]) -> str:
    value = str(trade.get("investmentType") or "").strip()
    if value in INVESTMENT_TYPES:
        return value
    return "long_term" if trade.get("manualExit") is True else "swing"


def is_strategy_free_trade(trade: dict[str, Any]) -> bool:
    """웹 '직접 추가'에서 전략과 무관으로 기입한 보유 항목 여부. 자동 청산 대상에서 제외한다."""
    return str(trade.get("strategy") or "").strip().startswith("직접 기입")


def open_trade_slots(trades: list[dict[str, Any]]) -> set[tuple[str, str, str]]:
    return {
        (
            trade_investment_type(trade),
            str(trade.get("ticker") or "").strip().upper(),
            strategy_code(trade.get("strategy")),
        )
        for trade in trades
        if str(trade.get("status") or "") == "보유 중"
    }


def open_trade_counts(trades: list[dict[str, Any]]) -> dict[tuple[str, str, str], int]:
    counts: dict[tuple[str, str, str], int] = {}
    for trade in trades:
        if str(trade.get("status") or "") != "보유 중":
            continue
        key = (
            trade_investment_type(trade),
            str(trade.get("ticker") or "").strip().upper(),
            strategy_code(trade.get("strategy")),
        )
        if not key[1] or not key[2]:
            continue
        counts[key] = counts.get(key, 0) + 1
    return counts


def open_trades_by_slot(trades: list[dict[str, Any]]) -> dict[tuple[str, str, str], list[dict[str, Any]]]:
    grouped: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for trade in trades:
        if str(trade.get("status") or "") != "보유 중":
            continue
        key = (
            trade_investment_type(trade),
            str(trade.get("ticker") or "").strip().upper(),
            strategy_code(trade.get("strategy")),
        )
        if not key[1] or not key[2]:
            continue
        grouped.setdefault(key, []).append(trade)
    return grouped


def open_trades_by_ticker(trades: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    grouped: dict[str, list[dict[str, Any]]] = {}
    for trade in trades:
        if not is_tracked_trade(trade):
            continue
        ticker = str(trade.get("ticker") or "").strip().upper()
        if not ticker:
            continue
        grouped.setdefault(ticker, []).append(trade)
    return grouped


def parse_price(value: Any) -> float | None:
    cleaned = "".join(char for char in str(value or "") if char.isdigit() or char in ".-")
    try:
        return float(cleaned)
    except ValueError:
        return None


def strategy_3_support_stop(row: dict[str, Any], entry_price: float) -> tuple[str, float] | None:
    candidates = (
        ("BB하단", "볼린저밴드 하단"),
        ("BB중단", "볼린저밴드 중단"),
        ("MA5", "5일 이동평균선"),
        ("MA20", "20일 이동평균선"),
        ("MA60", "60일 이동평균선"),
        ("MA120", "120일 이동평균선"),
        ("MA144", "144일 이동평균선"),
        ("MA200", "200일 이동평균선"),
    )
    supports = [(name, parse_price(row.get(key))) for name, key in candidates]
    supports = [(name, value) for name, value in supports if value is not None and value < entry_price]
    if not supports:
        return None
    name, support = max(supports, key=lambda item: item[1])
    atr_pct = parse_price(row.get("ATR (14, %)")) or 0.0
    buffer = max(entry_price * atr_pct / 100 * 0.5, entry_price * 0.0075)
    return name, round(support - buffer, 2)


def confirm_strategy_3_market_exit(
    trade: dict[str, Any], qqq_premium: float | None, held_days: int, today: str,
    previous_session: str | None = None,
) -> bool:
    if not today:
        return False
    if held_days < 3 or qqq_premium is None or qqq_premium < 10.5:
        if qqq_premium is not None and qqq_premium < 10.5:
            trade.pop("s3HighRegimeDays", None)
            trade.pop("s3HighRegimeDate", None)
        return False
    if trade.get("s3HighRegimeDate") != today:
        if previous_session and trade.get("s3HighRegimeDate") != previous_session:
            trade["s3HighRegimeDays"] = 0
        trade["s3HighRegimeDate"] = today
        trade["s3HighRegimeDays"] = int(trade.get("s3HighRegimeDays") or 0) + 1
    return int(trade.get("s3HighRegimeDays") or 0) >= 2


def return_pct(buy_price: Any, sell_price: Any) -> float:
    buy = parse_price(buy_price)
    sell = parse_price(sell_price)
    if not buy or sell is None:
        return 0.0
    return round(((sell - buy) / buy) * 100, 2)


def target_return_pct(strategy: str) -> float:
    code = strategy_code(strategy)
    raw = STRATEGY_RULES.get(f"TARGET_PCT_{code}")
    if raw is None:
        return 0.0
    return float(raw) * 100


def trade_status_for_exit(trade: dict[str, Any], result: float) -> str:
    # Strategy 1/2/4/5/7: + = 성공(익절), - = 실패(손절). Their fixed targets
    # are extra exits, not a band that relabels a profitable market exit.
    if result <= 0:
        return "손절"
    if strategy_code(str(trade.get("strategy") or "")) in {"4", "5", "7"}:
        return "익절"
    target = target_return_pct(str(trade.get("strategy") or ""))
    if target <= 0:
        return "익절"
    return "익절" if result >= target else "실패 익절"


def normalize_closed_trade_status(trade: dict[str, Any]) -> bool:
    if is_tracked_trade(trade):
        return False
    try:
        result = float(trade.get("returnPct"))
    except (TypeError, ValueError):
        return False
    status = trade_status_for_exit(trade, result)
    if trade.get("status") == status:
        return False
    trade["status"] = status
    return True


def strategy_code(value: Any) -> str:
    return normalize_strategy_code(value) or ""


def entry_signal_codes(row: dict[str, Any]) -> list[str]:
    raw = row.get("entrySignalCodes")
    if isinstance(raw, list):
        values = raw
    else:
        values = str(raw or row.get("entryStrategy") or "").replace("/", ",").split(",")
    codes: list[str] = []
    for value in values:
        code = strategy_code(value)
        if code and code not in codes:
            codes.append(code)
    if any(code in {"5", "6"} for code in codes):
        return sorted(codes, key=int)[:1]
    return codes


def apply_allocation_guidance(
    stock: dict[str, Any],
    technical_row: dict[str, Any],
    decision: dict[str, Any],
) -> bool:
    """Attach portfolio guidance without changing the underlying strategy signal."""
    changed = False
    keys = (
        "allocationStatus",
        "allocationReason",
        "recommendedAllocationPercent",
        "riskGroup",
        "currentRiskGroupPercent",
        "postRiskGroupPercent",
        "openPositionCount",
        "maxPositionCount",
    )
    for target in (stock, technical_row):
        if not isinstance(target, dict):
            continue
        for key in keys:
            value = decision.get(key)
            if target.get(key) != value:
                target[key] = value
                changed = True
    return changed


def parse_trade_date(value: Any) -> date | None:
    text = str(value or "").strip()
    for fmt in ("%Y.%m.%d", "%Y-%m-%d"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    return None


def parse_trade_datetime(value: Any) -> datetime | None:
    text = str(value or "").strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=KST)
    except ValueError:
        parsed_date = parse_trade_date(text)
        if parsed_date is None:
            return None
        return datetime.combine(parsed_date, datetime.min.time(), tzinfo=KST)


def trading_days_since(start: Any, end: date) -> int:
    start_date = parse_trade_date(start)
    if start_date is None or start_date >= end:
        return 0
    days = 0
    current = start_date + timedelta(days=1)
    while current <= end:
        if current.weekday() < 5:
            days += 1
        current += timedelta(days=1)
    return days


def latest_closed_trade(
    trades: list[dict[str, Any]],
    ticker: str,
    strategy: str,
    investment_type: str | None = None,
) -> dict[str, Any] | None:
    matches = [
        trade
        for trade in trades
        if str(trade.get("status") or "") != "보유 중"
        and str(trade.get("ticker") or "").strip().upper() == ticker
        and strategy_code(trade.get("strategy")) == strategy
        and (investment_type is None or trade_investment_type(trade) == investment_type)
        and parse_trade_date(trade.get("sellDate")) is not None
    ]
    if not matches:
        return None
    return max(matches, key=lambda trade: parse_trade_date(trade.get("sellDate")) or date.min)


def latest_closed_trade_for_ticker(trades: list[dict[str, Any]], ticker: str) -> dict[str, Any] | None:
    matches = [
        trade
        for trade in trades
        if str(trade.get("status") or "") != "보유 중"
        and str(trade.get("ticker") or "").strip().upper() == ticker
        and parse_trade_date(trade.get("sellDate")) is not None
    ]
    if not matches:
        return None
    return max(matches, key=lambda trade: parse_trade_datetime(trade.get("sellTimestamp")) or parse_trade_datetime(trade.get("sellDate")) or datetime.min.replace(tzinfo=KST))


def sell_reentry_allowed(closed_trade: dict[str, Any] | None, current_price: float | None, today_date: date) -> bool:
    if not closed_trade:
        return True
    sell_date = parse_trade_date(closed_trade.get("sellDate"))
    if sell_date is None:
        return True
    sell_time = parse_trade_datetime(closed_trade.get("sellTimestamp")) or parse_trade_datetime(closed_trade.get("sellDate"))
    now = datetime.now(timezone.utc).astimezone(KST)
    if sell_time and (now - sell_time.astimezone(KST)).total_seconds() < SELL_HOLD_DAYS * 24 * 60 * 60:
        return False
    sell_price = parse_price(closed_trade.get("sellPrice"))
    if trading_days_since(closed_trade.get("sellDate"), today_date) <= REENTRY_DAYS:
        return bool(sell_price and current_price is not None and current_price <= sell_price * (1 - REENTRY_DROP))
    return True


def within_sell_hold(closed_trade: dict[str, Any] | None) -> bool:
    """Return True while a closed trade is inside the fixed post-sale hold window.

    The 매도 opinion is displayed only during this time-based window so the opinion
    stays monotonic (매도 → 관망) instead of flapping with the live price. Price-based
    reentry blocking still applies separately in the buy loop via sell_reentry_allowed.
    """
    if not closed_trade:
        return False
    sell_time = parse_trade_datetime(closed_trade.get("sellTimestamp")) or parse_trade_datetime(closed_trade.get("sellDate"))
    if sell_time is None:
        return False
    now = datetime.now(timezone.utc).astimezone(KST)
    return (now - sell_time.astimezone(KST)).total_seconds() < SELL_HOLD_DAYS * 24 * 60 * 60


def preserve_recent_sell_opinion(
    stock: dict[str, Any],
    technical_row: dict[str, Any],
    closed_trade: dict[str, Any] | None,
) -> bool:
    if not within_sell_hold(closed_trade):
        return False
    reason = str(closed_trade.get("exitReason") or closed_trade.get("status") or "매도 후 재진입 대기").strip()
    reason = format_sell_opinion_reason(
        reason,
        strategy_code_from_trade(closed_trade),
        closed_trade.get("returnPct"),
        trade=closed_trade,
    )
    return mark_exit_opinion(stock, technical_row, reason, closed_trade)


def mark_restore_watch(trade: dict[str, Any], today: str) -> None:
    trade.setdefault("restoreWatchDate", today)


def hold_restore_allowed(trade: dict[str, Any], current_price: float | None, today_date: date) -> bool:
    watch_date = parse_trade_date(trade.get("restoreWatchDate"))
    entry_price = parse_price(trade.get("buyPrice"))
    drop_ok = bool(entry_price and current_price is not None and current_price <= entry_price * (1 - HOLD_RESTORE_DROP))
    days_ok = bool(
        watch_date
        and trading_days_since(trade.get("restoreWatchDate"), today_date) >= HOLD_RESTORE_MIN_TRADING_DAYS
    )
    return drop_ok and days_ok


def restore_signal_counts(trade: dict[str, Any]) -> dict[str, int]:
    raw_counts = trade.get("restoreSignalCounts")
    if not isinstance(raw_counts, dict):
        return {}
    counts: dict[str, int] = {}
    for raw_strategy, raw_count in raw_counts.items():
        strategy = strategy_code(raw_strategy)
        if not strategy:
            continue
        try:
            counts[strategy] = int(raw_count)
        except (TypeError, ValueError):
            continue
    return counts


def set_restore_signal_count(trade: dict[str, Any], strategy: str, count: int) -> None:
    counts = restore_signal_counts(trade)
    strategy = strategy_code(strategy)
    if not strategy:
        return
    if count <= 0:
        counts.pop(strategy, None)
    else:
        counts[strategy] = count
    if counts:
        trade["restoreSignalCounts"] = counts
    else:
        trade.pop("restoreSignalCounts", None)


def confirm_restore_signal(trade: dict[str, Any], strategy: str) -> bool:
    strategy = strategy_code(strategy)
    if not strategy:
        return False
    count = restore_signal_counts(trade).get(strategy, 0) + 1
    set_restore_signal_count(trade, strategy, count)
    return count >= HOLD_RESTORE_SIGNAL_CONFIRMATIONS


def clear_stale_restore_signal_counts(trade: dict[str, Any], active_codes: set[str]) -> None:
    counts = restore_signal_counts(trade)
    if not counts:
        return
    next_counts = {strategy: count for strategy, count in counts.items() if strategy in active_codes}
    if next_counts:
        trade["restoreSignalCounts"] = next_counts
    else:
        trade.pop("restoreSignalCounts", None)


def restore_family_open_trades(
    current_open_trades: dict[tuple[str, str], list[dict[str, Any]]],
    ticker: str,
    strategy: str,
) -> list[dict[str, Any]]:
    if strategy not in RESTORE_FAMILY_STRATEGIES:
        return []
    trades: list[dict[str, Any]] = []
    for family_strategy in RESTORE_FAMILY_STRATEGIES:
        if family_strategy == strategy:
            continue
        trades.extend(current_open_trades.get((ticker, family_strategy), []))
    return trades


def next_slot_id(ticker: str, strategy: str, trades: list[dict[str, Any]], today: str, investment_type: str = "swing") -> str:
    prefix = f"{ticker}_{investment_type}_{strategy}_{today.replace('.', '')}_"
    count = sum(1 for trade in trades if str(trade.get("slotId") or "").startswith(prefix))
    return f"{prefix}{count + 1}"


def indicator_from_trade(row: dict[str, Any], trade: dict[str, Any], current_price: Any) -> IndicatorRow | None:
    price = parse_price(current_price) or parse_price(row.get("현재가")) or parse_price(row.get("C - Close"))
    entry_price = parse_price(trade.get("buyPrice"))
    if price is None or entry_price is None:
        return None
    return IndicatorRow(
        stock_name=str(trade.get("ticker") or row.get("ticker") or ""),
        current_price=price,
        ma200=parse_price(row.get("200일 이동평균선")),
        ma20=parse_price(row.get("20일 이동평균선")),
        rsi=parse_price(row.get("RSI (D)")),
        cci=parse_price(row.get("CCI (D)")),
        macd_hist=parse_price(row.get("MACD Histogram (D)")),
        macd_hist_d1=parse_price(row.get("M - H (D-1)")),
        macd_hist_d2=parse_price(row.get("M - H (D-2)")),
        pct_b=parse_price(row.get("볼린저밴드 %B (종가)")),
        pct_b_low=parse_price(row.get("볼린저밴드 %B (저가)")),
        bb_width=parse_price(row.get("볼린저밴드 폭 (D)")),
        bb_width_d1=parse_price(row.get("볼린저밴드 폭 (D-1)")),
        bb_width_avg60=parse_price(row.get("지난 60일 볼린저밴드 폭 평균")),
        plus_di=parse_price(row.get("+DI (DMI, 14)")),
        minus_di=parse_price(row.get("-DI (DMI, 14)")),
        adx=parse_price(row.get("ADX (14, D)")),
        adx_d1=parse_price(row.get("ADX (14, D-1)")),
        entry_price=entry_price,
        support_stop_price=parse_price(trade.get("supportStopPrice")),
    )


def trend_held_sessions(trade: dict[str, Any], row: dict[str, Any]) -> int:
    entry = parse_trade_date(trade.get("entrySessionDate") or trade.get("buyDate"))
    dates = {parse_trade_date(value) for value in row.get("tradingDates", [])}
    observed = sum(1 for value in dates if value is not None and entry is not None and value > entry)
    count = max(int(trade.get("heldTradingSessions") or 0), observed)
    trade["heldTradingSessions"] = count
    return count


def trend_entry_levels(code: str, row: dict[str, Any], price: float | None) -> dict[str, Any] | None:
    signal = row.get("trendSignal")
    if not isinstance(signal, dict) or not price or price <= 0:
        return None
    close = parse_price(signal.get("signalClose"))
    if close is None or price > close * 1.03:
        return None
    stop = price * .92 if code == "5" else parse_price(signal.get("stopPrice"))
    if stop is None or not 0 < stop < price or (price - stop) / price > .08 + 1e-12:
        return None
    return {
        "supportStopPrice": stop,
        "supportLevel": "매수가 -8%" if code == "5" else "신호 당시 20거래일 최저가 -3%",
        "trendSignalDate": str(signal.get("signalDate") or ""),
        "trendSignalClose": close,
        "breakoutLevel": signal.get("resistance"),
        "entrySessionDate": row.get("dailyPriceDate"),
        "heldTradingSessions": 0,
    }


def daily_price_date(row: dict[str, Any]) -> date | None:
    raw_date = str(row.get("dailyPriceDate") or "").strip()
    if not raw_date:
        return None
    try:
        return datetime.fromisoformat(raw_date).date()
    except ValueError:
        return None


def completed_support_close(row: dict[str, Any], trade: dict[str, Any], now: datetime) -> tuple[str, float] | None:
    """Use completed regular-session candles, never an evolving daily close."""
    market = normalize_market(trade.get("market"), str(trade.get("ticker") or ""))
    zone = ET if market == "US" else KST
    close_hour, close_minute = (16, 0) if market == "US" else (15, 30)
    try:
        chart = row.get("추세 차트 데이터") or {}
        if isinstance(chart, str):
            chart = json.loads(chart)
        candles = chart.get("candles", [])
        captured = parse_trade_datetime(row.get("updatedAt"))
        bought = parse_trade_date(trade.get("buyDate"))
        bought_at = parse_trade_datetime(trade.get("buyTimestamp"))
        completed = []
        for candle in candles:
            day = datetime.fromtimestamp(float(candle["date"]), zone).date()
            closed_at = datetime(day.year, day.month, day.day, close_hour, close_minute, tzinfo=zone)
            price = parse_price(candle.get("close"))
            if (price is not None and price > 0 and captured is not None
                    and captured >= closed_at and now >= closed_at
                    and bought is not None
                    and (closed_at >= bought_at if bought_at is not None
                         else closed_at.astimezone(KST).date() > bought)):
                completed.append((day.isoformat(), price))
        return max(completed, default=None)
    except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
        return None


def has_new_daily_price(row: dict[str, Any], previous_row: dict[str, Any] | None) -> bool:
    current_date = daily_price_date(row)
    previous_date = daily_price_date(previous_row or {})
    if current_date is None or previous_date is None:
        return True
    return current_date > previous_date


def close_trade(
    trade: dict[str, Any],
    *,
    sell_price: Any,
    today: str,
    reason: str,
) -> None:
    if trade_status(trade) == DEFERRED_BUY_STATUS:
        trade["allocationSignalStatus"] = DEFERRED_BUY_STATUS
    result = return_pct(trade.get("buyPrice"), sell_price)
    trade["sellDate"] = today
    trade["sellTimestamp"] = publish_iso()
    trade["sellPrice"] = sell_price or "-"
    trade["returnPct"] = result
    trade["holdingDays"] = "-"
    trade["status"] = trade_status_for_exit(trade, result)
    trade["exitReason"] = reason
    trade.pop("upperExitArmedDate", None)
    trade.pop("restoreWatchDate", None)


def write_trade_logs(payload: dict[str, Any]) -> None:
    for path in (TRADE_LOG_CACHE_PATH, TRADE_LOG_PUBLIC_PATH):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def write_stock_payload(payload: dict[str, Any]) -> None:
    for path in (STOCK_CACHE_PATH, STOCK_PUBLIC_PATH):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def write_technical_payload(payload: dict[str, Any]) -> None:
    for path in (TECHNICAL_CACHE_PATH, TECHNICAL_PUBLIC_PATH):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def suppress_offlist_buy_signal(stock: dict[str, Any], technical_row: dict[str, Any]) -> bool:
    """관심종목(watchlist)에 없는 종목의 매수 신호를 관망으로 되돌린다.

    보유 포지션 청산 추적을 위해 universe에 포함돼 가격은 갱신되지만, 관심종목이 아니므로
    매수/추가매수 시그널을 내보내면 안 된다. 진입 신호로 '매수'가 계산된 경우 관망으로 강제한다.
    """
    reason = "관심종목 제외 — 매수 신호 미발생 (보유 포지션은 청산 조건만 추적)"
    changed = False
    if stock.get("opinion") != "관망":
        stock["opinion"] = "관망"
        changed = True
    if stock.get("opinionReason") != reason:
        stock["opinionReason"] = reason
        changed = True
    if stock.get("strategies") != []:
        stock["strategies"] = []
        changed = True

    if isinstance(technical_row, dict):
        updates = {
            "opinion": "관망",
            "opinionReason": reason,
            "entryStrategy": "-",
            "entrySignalCodes": "",
            "entrySignals": "",
        }
        for key, value in updates.items():
            if technical_row.get(key) != value:
                technical_row[key] = value
                changed = True
    return changed


def is_event_watch_reason(reason: Any) -> bool:
    return str(reason or "").strip().startswith("이벤트 기간 관망")


def event_watch_label(reason: Any) -> str:
    text = str(reason or "").strip()
    prefix = "이벤트 기간 관망"
    if not text.startswith(prefix):
        return "이벤트"
    rest = text[len(prefix):].strip()
    if rest.startswith("(") and rest.endswith(")"):
        return rest[1:-1].strip() or "이벤트"
    return rest.strip("() ") or "이벤트"


def held_strategy_label(stock: dict[str, Any], technical_row: dict[str, Any]) -> str:
    if isinstance(stock.get("strategies"), list):
        for value in stock["strategies"]:
            text = str(value or "").strip()
            if text:
                return text
    if isinstance(technical_row, dict):
        for key in ("entryStrategy", "진입 전략"):
            text = str(technical_row.get(key) or "").strip()
            if text and text != "-":
                return text
        for raw in str(technical_row.get("entrySignalCodes") or "").split(","):
            code = normalize_strategy_code(raw)
            if code:
                return strategy_display_name(code)
    return "매수 조건"


def block_held_public_buy_signal(
    stock: dict[str, Any],
    technical_row: dict[str, Any],
    previous_opinion: str = "",
    previous_reason: str = "",
    open_trade: dict[str, Any] | None = None,
) -> bool:
    """추가 슬롯이 안 생겼을 때 공개 매수 신호를 정리한다.

    직전 의견이 매수면 아직 매수 창이 열린 상태다. 추가매수 조건만 미충족이므로
    의견은 매수로 두고 진입 코드만 비운다. 직전 의견이 관망이면 매수 타이밍을
    이미 놓친 상태다. 추가매수 조건이 슬롯을 만들기 전에는 관망을 유지한다.
    이벤트 기간 관망도 동일하게 추가 진입 조건을 적용한다.
    """
    changed = False
    if str(previous_opinion or "").strip() == "관망":
        reason = build_held_watch_opinion_reason(
            strategy_code_from_trade(open_trade),
            trade=open_trade,
            additional_buy_blocked=True,
        )
        if stock.get("opinion") != "관망":
            stock["opinion"] = "관망"
            changed = True
        if is_sparse_watch_reason(stock.get("opinionReason")) or stock.get("opinionReason") != reason:
            stock["opinionReason"] = reason
            changed = True
        if stock.get("strategies") != []:
            stock["strategies"] = []
            changed = True
        if isinstance(technical_row, dict):
            updates = {
                "opinion": "관망",
                "opinionReason": reason,
                "entryStrategy": "-",
                "entrySignalCodes": "",
                "entrySignals": "",
            }
            for key, value in updates.items():
                if technical_row.get(key) != value:
                    technical_row[key] = value
                    changed = True
        return changed

    reason = build_held_watch_opinion_reason(
        strategy_code_from_trade(open_trade),
        trade=open_trade,
        additional_buy_blocked=True,
    )
    if stock.get("strategies") != []:
        stock["strategies"] = []
        changed = True
    if stock.get("opinion") in {"매수", "관망"} and (
        is_sparse_watch_reason(stock.get("opinionReason")) or stock.get("opinionReason") != reason
    ):
        stock["opinionReason"] = reason
        changed = True

    if isinstance(technical_row, dict):
        technical_updates = {
            "entrySignalCodes": "",
            "entrySignals": "",
        }
        for key, value in technical_updates.items():
            if technical_row.get(key) != value:
                technical_row[key] = value
                changed = True
        if technical_row.get("opinion") in {"매수", "관망"} and (
            is_sparse_watch_reason(technical_row.get("opinionReason")) or technical_row.get("opinionReason") != reason
        ):
            technical_row["opinionReason"] = reason
            changed = True
    return changed


def mark_exit_opinion(
    stock: dict[str, Any],
    technical_row: dict[str, Any],
    reason: str,
    trade: dict[str, Any] | None = None,
) -> bool:
    enriched = format_sell_opinion_reason(
        reason,
        strategy_code_from_trade(trade),
        (trade or {}).get("returnPct"),
        trade=trade,
    )
    changed = False
    updates = {
        "opinion": "매도",
        "opinionReason": enriched,
        "strategies": [],
    }
    for key, value in updates.items():
        if stock.get(key) != value:
            stock[key] = value
            changed = True

    if isinstance(technical_row, dict):
        technical_updates = {
            "opinion": "매도",
            "opinionReason": enriched,
            "exitReason": enriched,
            "entryStrategy": "-",
            "entrySignalCodes": "",
            "entrySignals": "",
        }
        for key, value in technical_updates.items():
            if technical_row.get(key) != value:
                technical_row[key] = value
                changed = True
    return changed


def load_personal_watchlists() -> dict[str, dict[str, list[str]]]:
    """개인(owner_id 있는) 관심종목을 사용자별 투자유형 맵으로 읽어온다."""
    if not supabase_url() or not service_key():
        return {}
    try:
        rows = supabase_request(
            "/rest/v1/watchlists?select=owner_id,scope,tickers,tickers_by_type&owner_id=not.is.null"
        )
    except (HTTPError, URLError, TimeoutError) as error:
        print(f"[trade_logs] personal watchlist fetch failed; skipped: {error}")
        return {}

    result: dict[str, dict[str, list[str]]] = {}
    for row in rows or []:
        if not isinstance(row, dict) or row.get("scope") == "operator":
            continue
        owner_id = str(row.get("owner_id") or "").strip()
        if not owner_id:
            continue
        by_type = result.setdefault(owner_id, {investment_type: [] for investment_type in INVESTMENT_TYPES})
        raw_by_type = row.get("tickers_by_type")
        had_typed = False
        if isinstance(raw_by_type, dict):
            for investment_type in INVESTMENT_TYPES:
                values = raw_by_type.get(investment_type)
                if isinstance(values, list) and values:
                    had_typed = True
                append_watchlist_values(by_type[investment_type], values)
        if not had_typed:
            flat: list[str] = []
            append_watchlist_values(flat, row.get("tickers"))
            for investment_type in INVESTMENT_TYPES:
                append_watchlist_values(by_type[investment_type], flat)
    return result


def load_personal_trade_log_rows() -> dict[str, list[dict[str, Any]]]:
    rows = supabase_request("/rest/v1/user_settings?select=owner_id,personal_trade_logs")
    result: dict[str, list[dict[str, Any]]] = {}
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        owner_id = str(row.get("owner_id") or "").strip()
        if not owner_id:
            continue
        raw = row.get("personal_trade_logs")
        result[owner_id] = [trade for trade in raw if isinstance(trade, dict)] if isinstance(raw, list) else []
    return result


def serialize_trade(trade: dict[str, Any]) -> str:
    return json.dumps(trade, ensure_ascii=False, sort_keys=True)


def merge_personal_engine_result(
    owner_id: str,
    before_by_key: dict[tuple[str, str, str, str, str], str],
    engine_trades: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """엔진 결과를 저장 직전의 최신 원격 로그와 병합한다.

    엔진이 도는 동안 사용자가 화면에서 청산/삭제했다면 사용자의 마지막 액션을 우선한다:
    사용자가 건드린(변경·삭제된) 항목은 그대로 두고, 엔진이 새로 추가한 거래와
    사용자가 건드리지 않은 항목의 엔진 갱신분만 얹는다.
    """
    fresh_rows = supabase_request(
        f"/rest/v1/user_settings?select=personal_trade_logs&owner_id=eq.{owner_id}"
    )
    fresh_raw = fresh_rows[0].get("personal_trade_logs") if isinstance(fresh_rows, list) and fresh_rows else None
    fresh_trades = [trade for trade in fresh_raw if isinstance(trade, dict)] if isinstance(fresh_raw, list) else []
    fresh_by_key = {trade_key(trade): serialize_trade(trade) for trade in fresh_trades}
    if fresh_by_key == before_by_key:
        return engine_trades

    merged = list(fresh_trades)
    merged_keys = {trade_key(trade) for trade in merged}
    for trade in engine_trades:
        key = trade_key(trade)
        if key not in before_by_key:
            # 엔진이 이번 실행에서 새로 추가한 거래.
            if key not in merged_keys:
                merged.append(trade)
                merged_keys.add(key)
            continue
        if key in fresh_by_key and fresh_by_key[key] == before_by_key.get(key):
            # 사용자가 건드리지 않은 항목만 엔진 갱신분으로 교체한다.
            merged = [trade if trade_key(item) == key else item for item in merged]
    return merged


def write_personal_trade_exits(events: list[dict[str, Any]]) -> None:
    PERSONAL_TRADE_EXITS_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "meta": {
            "kind": "personal-trade-exits",
            "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        },
        "events": events,
    }
    PERSONAL_TRADE_EXITS_PATH.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


def process_personal_trade_logs(
    personal_watchlists: dict[str, dict[str, list[str]]],
    *,
    season: dict[str, Any],
    engine_kwargs: dict[str, Any],
    allocation_settings: dict[str, dict[str, Any]] | None = None,
) -> None:
    """모든 개인 계정의 관심종목에 운영자 로그와 동일한 진입/청산 엔진을 적용한다."""
    if not supabase_url() or not service_key():
        return
    try:
        logs_by_owner = load_personal_trade_log_rows()
    except (HTTPError, URLError, TimeoutError) as error:
        print(f"[trade_logs] personal trade log fetch failed; skipped: {error}")
        return

    owners = {owner_id for owner_id, by_type in personal_watchlists.items() if any(by_type.values())}
    for owner_id, trades in logs_by_owner.items():
        if any(is_tracked_trade(trade) for trade in trades):
            owners.add(owner_id)

    processed = 0
    updated = 0
    exit_events: list[dict[str, Any]] = []
    for owner_id in sorted(owners):
        if owner_id not in logs_by_owner:
            # user_settings 행이 아직 없는 계정은 다음 로그인 때 트리거로 생성된 뒤 처리한다.
            continue
        before_trades = logs_by_owner[owner_id]
        before_by_key = {trade_key(trade): serialize_trade(trade) for trade in before_trades}
        before_open_keys = {
            trade_key(trade) for trade in before_trades if is_tracked_trade(trade)
        }
        entry_tickers_by_type = personal_watchlists.get(owner_id) or {
            investment_type: [] for investment_type in INVESTMENT_TYPES
        }
        account_settings = (allocation_settings or {}).get(owner_id)
        engine_trades = copy.deepcopy(before_trades)
        if account_settings is not None:
            engine_trades = reconcile_account_trades(engine_trades, engine_kwargs['stocks'], account_settings, account_trend_rows())
        result = run_trade_engine(
            engine_trades,
            entry_tickers_by_type,
            season=copy.deepcopy(season),
            # 런타임 리셋 시드는 운영자 로그 복구용이라 개인 로그에는 적용하지 않는다.
            seed_after_reset=False,
            mutate_public_state=False,
            account_settings=account_settings,
            **engine_kwargs,
        )
        processed += 1
        next_trades = result["trades"]
        if account_settings is not None:
            next_trades = reconcile_account_trades(next_trades, engine_kwargs['stocks'], account_settings, account_trend_rows())
        next_by_key = {trade_key(trade): serialize_trade(trade) for trade in next_trades}
        if next_by_key == before_by_key:
            continue
        try:
            merged = merge_personal_engine_result(owner_id, before_by_key, next_trades)
            supabase_request(
                f"/rest/v1/user_settings?owner_id=eq.{owner_id}",
                method="PATCH",
                payload={"personal_trade_logs": merged, "portfolio_state_initialized": True},
            )
            updated += 1
        except (HTTPError, URLError, TimeoutError) as error:
            print(f"[trade_logs] personal trade log save failed for {owner_id}: {error}")
            continue
        # 이번 실행에서 엔진이 자동 청산한 포지션 → 개인 청산 메일 대상.
        closed_now = [
            trade
            for trade in merged
            if trade_key(trade) in before_open_keys
            and str(trade.get("status") or "") != "보유 중"
            and trade.get("manualExit") is not True
            and trade.get("status") != DEFERRED_BUY_STATUS
        ]
        if closed_now:
            exit_events.append({"ownerId": owner_id, "trades": closed_now})
    write_personal_trade_exits(exit_events)
    print(f"[trade_logs] personal logs processed={processed} updated={updated} exits={len(exit_events)}")


def account_trend_rows() -> list[dict[str, Any]]:
    data = load_json(API_DIR / 'market-trends.json', {})
    return data.get('rows', []) if isinstance(data, dict) else []


def sync_account_allocation_guidance(stocks, technical, trades) -> bool:
    latest = {str(t.get('ticker') or '').upper(): t for t in trades
              if is_tracked_trade(t) and trade_investment_type(t) == 'swing'
              and t.get('allocationSource') == 'account'}
    changed = False
    for stock in stocks:
        ticker = str(stock.get('ticker') or '').upper()
        if ticker in latest:
            changed = apply_allocation_guidance(stock, technical.get(ticker, {}), latest[ticker]) or changed
    return changed


def repair_unqualified_buy_opinions(stocks, technical, trades, today_date) -> bool:
    changed = False
    tracked = open_trades_by_ticker(trades)
    for stock in stocks:
        ticker = str(stock.get('ticker') or '').upper()
        watched = [t for t in tracked.get(ticker, []) if t.get('restoreWatchDate')]
        if stock.get('opinion') != '매수':
            continue
        current_price = parse_price(stock.get('currentPrice'))
        closed = latest_closed_trade_for_ticker(
            [t for t in trades if trade_investment_type(t) == 'swing'], ticker)
        if not tracked.get(ticker) and closed and not sell_reentry_allowed(closed, current_price, today_date):
            reason = '관망 — 재매수 조건 미충족'
            for target in (stock, technical.get(ticker, {})):
                target.update(opinion='관망', opinionReason=reason)
            stock['strategies'] = []
            technical.get(ticker, {}).update(entryStrategy='-', entrySignalCodes='', entrySignals='')
            changed = True
            continue
        if not watched:
            continue
        if any(hold_restore_allowed(t, current_price, today_date) for t in watched):
            continue
        changed = block_held_public_buy_signal(stock, technical.get(ticker, {}), '관망', '', watched[0]) or changed
    return changed


def confirm_recovery_end(season: dict[str, Any], market: dict[str, Any]) -> bool:
    """Count consecutive QQQ trading dates, not refreshes or Korean calendar dates."""
    session = parse_trade_date(market.get("dailyPriceDate"))
    if not session or market.get("premiumPercent") is None or "isRecoveryMarket" not in market:
        return False
    last = parse_trade_date(season.get("nonRecoverySession"))
    if last and session < last:
        return False
    if market["isRecoveryMarket"] or not season.get("sawRecovery"):
        if market["isRecoveryMarket"] and season.get("open"):
            season["sawRecovery"] = True
        season.update(nonRecoveryStreak=0, nonRecoverySession=None)
        return False
    if session != last:
        previous = parse_trade_date(market.get("previousDailyPriceDate"))
        streak = int(season.get("nonRecoveryStreak") or 0) if last and last == previous else 0
        season.update(nonRecoverySession=session.isoformat(), nonRecoveryStreak=streak + 1)
    return bool(season.get("open")) and season["nonRecoveryStreak"] >= STRATEGY_RULES["RECOVERY_EXIT_CONFIRM_DAYS"]


def sync_decision_logs(technical: dict[str, Any]) -> bool:
    """Keep the displayed verdict consistent after holding and market-hour overrides."""
    changed = False
    for ticker, row in technical.items():
        if not isinstance(row, dict) or not row.get("decisionLog"):
            continue
        lines = row["decisionLog"].splitlines()
        if len(lines) < 2 or not lines[0].startswith(f"{ticker} 최종 판단:"):
            continue
        lines[0] = f"{ticker} 최종 판단: {row['opinion']}"
        lines[1] = f"진입 전략: {row.get('entryStrategy') or '-'}"
        updated = "\n".join(lines)
        if updated != row["decisionLog"]:
            row["decisionLog"] = updated
            changed = True
    return changed


def update_trade_logs(
    stocks: list[dict[str, Any]],
    previous_stocks: dict[str, dict[str, Any]],
    technical: dict[str, Any],
    qqq_market_state: dict[str, Any] | None = None,
    previous_technical: dict[str, Any] | None = None,
) -> bool:
    previous_technical = previous_technical or {}
    existing = load_json(TRADE_LOG_PUBLIC_PATH, load_json(TRADE_LOG_CACHE_PATH, {"rows": []}))
    rows = existing.get("rows", []) if isinstance(existing, dict) else []
    collecting_trades = [row for row in rows if isinstance(row, dict) and row.get("collectingSystemEntry")]
    trades = [row for row in rows if isinstance(row, dict) and not row.get("collectingSystemEntry")]
    stocks_by_symbol = stocks_by_ticker(stocks)
    for trade in collecting_trades:
        if is_tracked_trade(trade):
            stock = stocks_by_symbol.get(str(trade.get("ticker") or "").upper(), {})
            if stock.get("currentPrice") not in (None, "", "-"):
                trade["currentPrice"] = stock["currentPrice"]
    entry_tickers_by_type = load_watchlist_tickers_by_type(stocks)
    today = kst_trade_date()
    today_date = parse_trade_date(today) or datetime.now(timezone.utc).astimezone(KST).date()
    nasdaq_peak_alert = bool((qqq_market_state or {}).get("peakTriggered"))
    regime_label = str((qqq_market_state or {}).get("regimeLabel") or "") or None
    market_premium = parse_price((qqq_market_state or {}).get("premiumPercent"))
    season = load_strategy_season_state()
    recovery_ended = confirm_recovery_end(season, qqq_market_state or {})
    seed_after_reset = runtime_reset_requested()
    now = datetime.now(timezone.utc)
    signal_state_changed = False
    deferred_tickers: set[str] = set()

    # 장 마감 시장의 신호 복원은 공용 상태 작업이라 모든 로그 처리 전에 한 번만 수행한다.
    for stock in stocks:
        ticker = str(stock.get("ticker") or "").strip().upper()
        if not ticker:
            continue
        market = normalize_market(stock.get("market"), ticker)
        if not should_defer_market_signal(market, now):
            continue
        row = technical.get(ticker, {}) if isinstance(technical, dict) else {}
        if not isinstance(row, dict):
            row = {}
        deferred_tickers.add(ticker)
        signal_state_changed = restore_previous_signal_state(
            stock,
            row,
            previous_stocks.get(ticker),
            previous_technical.get(ticker, {}) if isinstance(previous_technical, dict) else {},
        ) or signal_state_changed

    engine_kwargs: dict[str, Any] = {
        "stocks": stocks,
        "stocks_by_symbol": stocks_by_symbol,
        "previous_stocks": previous_stocks,
        "technical": technical,
        "previous_technical": previous_technical,
        "deferred_tickers": deferred_tickers,
        "nasdaq_peak_alert": nasdaq_peak_alert,
        "recovery_ended": recovery_ended,
        "regime_label": regime_label,
        "market_premium": market_premium,
        "qqq_market_state": qqq_market_state,
        "now": now,
        "today": today,
        "today_date": today_date,
    }

    # 개인 로그는 운영자 패스가 공개 신호 상태(관심종목 외 매수 억제 등)를 변형하기 전에 처리한다.
    personal_watchlists = load_personal_watchlists()
    settings_by_owner, operator_settings = (load_allocation_accounts(supabase_request)
        if supabase_url() and service_key() else ({}, None))
    if operator_settings is not None:
        trades = reconcile_account_trades(trades, stocks, operator_settings, account_trend_rows())
    process_personal_trade_logs(personal_watchlists, season=season, engine_kwargs=engine_kwargs,
                                allocation_settings=settings_by_owner)
    personal_signal_tickers = {
        ticker
        for by_type in personal_watchlists.values()
        for values in by_type.values()
        for ticker in values
    }

    result = run_trade_engine(
        trades,
        entry_tickers_by_type,
        season=season,
        seed_after_reset=seed_after_reset,
        mutate_public_state=True,
        signal_tickers=personal_signal_tickers,
        account_settings=operator_settings,
        **engine_kwargs,
    )
    if operator_settings is not None:
        result['trades'] = reconcile_account_trades(result['trades'], stocks, operator_settings, account_trend_rows())
    signal_state_changed = result["signal_state_changed"] or signal_state_changed
    signal_state_changed = sync_account_allocation_guidance(stocks, technical, result["trades"]) or signal_state_changed
    signal_state_changed = repair_unqualified_buy_opinions(stocks, technical, result['trades'], today_date) or signal_state_changed

    signal_state_changed = sync_decision_logs(technical) or signal_state_changed
    refreshed_at = publish_iso()
    payload = {
        "meta": {
            "kind": "trade-logs",
            "schedule": "auto",
            "updatedAt": refreshed_at,
            "lastSuccessfulRun": refreshed_at,
            "failedReason": None,
            "appendedOpenTrades": result["appended"],
            "closedTrades": result["closed"],
            "correctedClosedStatuses": result["corrected"],
            "nasdaqPeakLiquidation": nasdaq_peak_alert,
            "recoveryEndedLiquidation": recovery_ended,
            "strategySeasonOpen": bool(result["season"].get("open")),
        },
        "rows": result["trades"] + collecting_trades,
    }
    write_trade_logs(payload)
    return signal_state_changed


# Opened under the long market rule on 2026-10-15. Inverse strategy 7 needs
# QQQ distance at or above +9%; that day was +6.46% then +7.23%.
VOIDED_OPEN_SLOT_IDS = frozenset({"SOXS_swing_7_20261015_1"})


def drop_voided_open_trades(trades: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Drop an open row that was recorded before inverse market gates existed."""

    return [
        trade
        for trade in trades
        if not (
            str(trade.get("slotId") or "") in VOIDED_OPEN_SLOT_IDS
            and str(trade.get("status") or "").strip() in {"보유 중", "매수 보류"}
        )
    ]


def run_trade_engine(
    trades: list[dict[str, Any]],
    entry_tickers_by_type: dict[str, list[str]],
    *,
    stocks: list[dict[str, Any]],
    stocks_by_symbol: dict[str, dict[str, Any]],
    previous_stocks: dict[str, dict[str, Any]],
    technical: dict[str, Any],
    previous_technical: dict[str, Any],
    season: dict[str, Any],
    deferred_tickers: set[str],
    nasdaq_peak_alert: bool,
    recovery_ended: bool,
    seed_after_reset: bool,
    now: datetime,
    today: str,
    today_date: date,
    mutate_public_state: bool,
    signal_tickers: set[str] | None = None,
    regime_label: str | None = None,
    market_premium: float | None = None,
    qqq_market_state: dict[str, Any] | None = None,
    account_settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """매수 진입/청산 엔진. 운영자 공용 로그와 개인 로그에 같은 규칙을 적용한다.

    mutate_public_state=True(운영자 패스)일 때만 공개 캐시(stocks/technical)의 의견·신호와
    시장 시즌 상태 파일을 갱신한다. 개인 패스는 전달받은 trades만 다루고 공용 상태는 읽기 전용이다.
    signal_tickers는 운영자 관심종목이 아니어도 매수 신호 억제에서 제외할 종목(개인 관심종목 합집합)이다.
    """
    trades = drop_voided_open_trades(trades)
    entry_tickers = {ticker for values in entry_tickers_by_type.values() for ticker in values}
    signal_tickers = signal_tickers or set()
    deferred_tickers = set(deferred_tickers)
    # A failed candle refresh preserves the last display, never a new trade.
    deferred_tickers.update(k for k, row in technical.items()
                            if isinstance(row, dict) and row.get("dataStatus") == "stale")
    appended = 0
    closed = 0
    corrected_closed_statuses = 0
    signal_state_changed = False

    # Migrate legacy B holdings → strategy 1; close holdings from removed strategies.
    for trade in trades:
        if str(trade.get("status") or "") != "보유 중":
            continue
        raw_strategy = str(trade.get("strategy") or "")
        first = raw_strategy.split(".", 1)[0].strip().upper()
        if first == "B" or first == "1":
            trade["strategy"] = strategy_display_name("1")
            season["open"] = True
            continue
        if first == "2":
            season["open"] = True
            continue
        if first == "3":
            trade["strategy"] = strategy_display_name("3")
            continue
        if first == "4":
            trade["strategy"] = strategy_display_name("4")
            continue
        if first in REMOVED_STRATEGIES:
            sell_price = trade.get("currentPrice") or trade.get("buyPrice") or "-"
            close_trade(
                trade,
                sell_price=sell_price,
                today=today,
                reason="폐기 전략 초기화 청산",
            )
            closed += 1

    for trade in trades:
        if normalize_closed_trade_status(trade):
            corrected_closed_statuses += 1

    # 관심종목(watchlist)에서 제거된 종목이라도 이미 '보유 중'인 포지션은 청산(매도)될 때까지
    # 그대로 추적한다. 매수/추가매수 시그널만 차단되며(아래 진입 루프 참고), 청산 추적은 유지된다.
    for trade in trades:
        ticker = str(trade.get("ticker") or "").strip().upper()
        if not ticker:
            continue
        stock = stocks_by_symbol.get(ticker, {})
        if stock:
            trade["name"] = stock.get("name") or trade.get("name") or ticker
            trade["market"] = stock.get("market") or trade.get("market") or "-"
            trade["currentPrice"] = stock.get("currentPrice") or trade.get("currentPrice") or "-"
        if not is_tracked_trade(trade):
            continue
        if trade_investment_type(trade) == "long_term":
            continue
        if is_strategy_free_trade(trade):
            continue
        market = normalize_market(stock.get("market") or trade.get("market"), ticker)
        if ticker in deferred_tickers or should_defer_market_signal(market, now):
            deferred_tickers.add(ticker)
            continue
        if not mutate_public_state and (parse_price(stock.get("currentPrice")) or 0) <= 0:
            # Never book a personal exit against the last stored position price.
            deferred_tickers.add(ticker)
            continue
        sell_price = stock.get("currentPrice") or trade.get("currentPrice") or "-"
        row = technical.get(ticker, {}) if isinstance(technical, dict) else {}
        previous_row = previous_technical.get(ticker, {}) if isinstance(previous_technical, dict) else {}
        daily_sell_price = row.get("C - Close") or row.get("현재가") if isinstance(row, dict) else "-"
        daily_ind = indicator_from_trade(row, trade, daily_sell_price) if isinstance(row, dict) else None
        live_ind = indicator_from_trade(row if isinstance(row, dict) else {}, trade, sell_price)
        strategy = strategy_code(trade.get("strategy")) or "1"
        if daily_ind is None and live_ind is None and not nasdaq_peak_alert and not recovery_ended:
            continue
        entry_codes = set(entry_signal_codes(row)) if isinstance(row, dict) else set()
        exit_price = sell_price
        held_trading_days = trading_days_since(trade.get("buyDate"), today_date)
        if strategy == "3" and row.get("tradingDates"):
            held_trading_days = trend_held_sessions(trade, row)
        if strategy == "4" and live_ind is not None and live_ind.current_price <= live_ind.entry_price * (1 - STRATEGY_RULES["CIRCUIT_PCT_4"]):
            exit_result = evaluate_exit_condition(live_ind, strategy_type=strategy)
        elif strategy in {"5", "6"}:
            trend_ind = live_ind or daily_ind
            exit_result = evaluate_exit_condition(
                trend_ind or IndicatorRow(stock_name=ticker, current_price=parse_price(trade.get("buyPrice")) or 0,
                                          entry_price=parse_price(trade.get("buyPrice")),
                                          support_stop_price=parse_price(trade.get("supportStopPrice"))),
                strategy_type=strategy,
                nasdaq_peak_alert=nasdaq_peak_alert,
                recovery_ended=recovery_ended,
                trading_days=trend_held_sessions(trade, row),
            )
        elif (strategy == "3" and live_ind is not None
              and live_ind.current_price <= live_ind.entry_price * (1 - STRATEGY_RULES["S3_HARD_CIRCUIT_PCT"])):
            exit_result = evaluate_exit_condition(live_ind, strategy_type=strategy)
        elif (strategy == "3" and parse_price(trade.get("supportStopPrice")) is not None
              and (support_close := completed_support_close(row, trade, now)) is not None
              and support_close[1] <= parse_price(trade.get("supportStopPrice"))):
            exit_result = {"shouldExit": True, "reason": f"진입 지지선 이탈 청산 ({trade.get('supportLevel') or '지지선'} {float(trade['supportStopPrice']):.2f}; {support_close[0]} 종가 확인)"}
            trade["supportExitConfirmation"] = {"session": support_close[0], "close": support_close[1]}
        elif strategy == "3" and confirm_strategy_3_market_exit(
            trade, market_premium, held_trading_days,
            (qqq_market_state or {}).get("dailyPriceDate", ""),
            (qqq_market_state or {}).get("previousDailyPriceDate"),
        ):
            exit_result = {
                "shouldExit": True,
                "reason": f"횡보장 고점 확인 청산 (QQQ 이격도 {market_premium:+.2f}%, 수익률 {return_pct(trade.get('buyPrice'), sell_price):+.2f}%; 고정 익절 아님)",
            }
        elif recovery_ended:
            exit_result = evaluate_exit_condition(
                IndicatorRow(
                    stock_name=ticker,
                    current_price=parse_price(sell_price) or 0,
                    entry_price=parse_price(trade.get("buyPrice")),
                ),
                strategy_type=strategy,
                recovery_ended=True,
                trading_days=held_trading_days,
                regime_label=regime_label,
            )
        elif nasdaq_peak_alert:
            exit_result = evaluate_exit_condition(
                IndicatorRow(
                    stock_name=ticker,
                    current_price=parse_price(sell_price) or 0,
                    entry_price=parse_price(trade.get("buyPrice")),
                ),
                strategy_type=strategy,
                nasdaq_peak_alert=True,
                trading_days=held_trading_days,
                regime_label=regime_label,
            )
        elif daily_ind is not None and isinstance(row, dict) and has_new_daily_price(row, previous_row if isinstance(previous_row, dict) else None):
            exit_result = evaluate_exit_condition(
                daily_ind,
                strategy_type=strategy,
                nasdaq_peak_alert=False,
                trading_days=held_trading_days,
                regime_label=regime_label,
            )
            exit_price = daily_sell_price
        elif live_ind is not None:
            exit_result = evaluate_exit_condition(
                live_ind,
                strategy_type=strategy,
                nasdaq_peak_alert=False,
                trading_days=held_trading_days,
                regime_label=regime_label,
            )
        else:
            exit_result = {"shouldExit": False, "reason": None}
        if exit_result["shouldExit"]:
            exit_reason = str(exit_result.get("reason") or "시스템 매도")
            close_trade(trade, sell_price=exit_price, today=today, reason=exit_reason)
            if stock and mutate_public_state:
                signal_state_changed = mark_exit_opinion(stock, row, exit_reason, trade) or signal_state_changed
            closed += 1
            continue
        clear_stale_restore_signal_counts(trade, entry_codes)
        if strategy and strategy not in entry_codes:
            mark_restore_watch(trade, today)

    if recovery_ended:
        season = {
            "open": False,
            "sawRecovery": False,
            "nonRecoveryStreak": 0,
            "openedAt": None,
            "openedByTicker": None,
            "updatedAt": publish_iso(),
        }
    if mutate_public_state:
        save_strategy_season_state(season)

    # Watchlist entries belong to the default account. Exits above cover all accounts.
    entry_trades = [trade for trade in trades if account_id(trade) == "default"]
    current_open_counts = open_trade_counts(entry_trades)
    current_open_trades = open_trades_by_slot(entry_trades)
    current_open_by_ticker = open_trades_by_ticker(entry_trades)
    open_swing_trades = [
        trade
        for trade in entry_trades
        if str(trade.get("status") or "") == "보유 중"
        and trade_investment_type(trade) == "swing"
    ]

    if mutate_public_state:
        for stock in stocks:
            ticker = str(stock.get("ticker") or "").strip().upper()
            if not ticker:
                continue
            if ticker in deferred_tickers:
                continue
            row = technical.get(ticker, {}) if isinstance(technical, dict) else {}
            if not isinstance(row, dict):
                row = {}
            closed_trade = latest_closed_trade_for_ticker(entry_trades, ticker)
            preserved = preserve_recent_sell_opinion(stock, row, closed_trade)
            if within_sell_hold(closed_trade):
                signal_state_changed = preserved or signal_state_changed
            elif isinstance(row, dict) and row.get("exitReason"):
                row.pop("exitReason")
                row.pop("opinionReason", None)
                if row.get("opinion") == "매도":
                    row["opinion"] = "관망"
                if stock.get("opinion") == "매도":
                    stock["opinion"] = "관망"
                    reason = build_post_sell_watch_reason(qqq_market_state=qqq_market_state)
                    stock["opinionReason"] = reason
                    row["opinionReason"] = reason
                signal_state_changed = True

    for stock in stocks:
        ticker = str(stock.get("ticker") or "").strip().upper()
        if not ticker:
            continue
        if ticker in deferred_tickers:
            continue
        current_opinion = str(stock.get("opinion") or "").strip()
        row = technical.get(ticker, {}) if isinstance(technical, dict) else {}
        if not isinstance(row, dict):
            row = {}
        # 관심종목(watchlist)에 없는 종목은 보유 포지션 청산 추적을 위해 가격만 갱신할 뿐,
        # 매수/추가매수 시그널을 발생시키지 않는다. 진입 신호로 '매수'가 계산됐더라도 관망으로 되돌린다.
        # 단, 개인 관심종목(signal_tickers)에 담긴 종목은 개인 로그·알림이 신호를 써야 하므로 억제하지 않는다.
        if ticker not in entry_tickers:
            if current_opinion == "매수" and mutate_public_state and ticker not in signal_tickers:
                signal_state_changed = suppress_offlist_buy_signal(stock, row) or signal_state_changed
            continue
        current_price = parse_price(stock.get("currentPrice") or tech_value(row, "현재가"))
        if current_price is None or current_price <= 0:
            continue
        open_for_ticker_all = current_open_by_ticker.get(ticker, [])
        previous_stock = previous_stocks.get(ticker, {})
        previous_opinion = str(previous_stock.get("opinion") or "").strip()
        previous_reason = str(previous_stock.get("opinionReason") or "").strip()
        active_entry_codes = entry_signal_codes(row)
        # A shared holding can keep its buy opinion without a fresh entry opportunity.
        if not mutate_public_state and not open_for_ticker_all and "freshEntrySignalCodes" in row:
            active_entry_codes = row["freshEntrySignalCodes"]
            current_opinion = "매수" if active_entry_codes else "관망"
            previous = previous_technical.get(ticker) or {}
            if "freshEntrySignalCodes" in previous:
                previous_opinion = "매수" if previous["freshEntrySignalCodes"] else "관망"
        if current_opinion != "매수" or nasdaq_peak_alert:
            continue
        # Undo only the obsolete MA200-recovery watch boundary for strategy 4.
        if previous_opinion == "관망" and "200일선 위 회복" in previous_reason:
            recovered = [trade for trade in open_for_ticker_all if strategy_code(trade.get("strategy")) == "4"]
            if recovered:
                for trade in recovered:
                    trade.pop("restoreWatchDate", None)
                previous_opinion = "매수"
        # A recovered maintenance condition is not a new entry. Persist the
        # watch boundary so already-published false buy opinions are repaired too.
        watched_trades = [
            trade for trade in open_for_ticker_all
            if previous_opinion == "관망" or trade.get("restoreWatchDate")
        ]
        for trade in watched_trades:
            mark_restore_watch(trade, today)
        if watched_trades and not any(
            hold_restore_allowed(trade, current_price, today_date)
            for trade in watched_trades
        ):
            if mutate_public_state:
                signal_state_changed = block_held_public_buy_signal(
                    stock, row, "관망", previous_reason, watched_trades[0]
                ) or signal_state_changed
            continue
        if "1" in active_entry_codes:
            season["open"] = True
            season["openedAt"] = season.get("openedAt") or publish_iso()
            season["openedByTicker"] = season.get("openedByTicker") or ticker
            season["updatedAt"] = publish_iso()
        ticker_appended = False
        for investment_type in INVESTMENT_TYPES:
            if investment_type == "long_term" and (account_settings or {}).get("collectingSince"):
                # Collecting accounts use their own targets, timing and recorded fills.
                continue
            if ticker not in set(entry_tickers_by_type.get(investment_type, [])):
                continue
            open_for_ticker = [
                trade
                for trade in open_for_ticker_all
                if trade_investment_type(trade) == investment_type
            ]
            restore_candidates = [
                trade
                for trade in open_for_ticker
                if hold_restore_allowed(trade, current_price, today_date)
            ]
            allocation_decision: dict[str, Any] | None = None
            deferred_buy = False
            if investment_type == "swing":
                allocation_decision = swing_entry_decision(stock, open_swing_trades, stocks_by_symbol)
                if account_settings is not None and not open_for_ticker:
                    candidate = {
                        'slotId': '__allocation_candidate__', 'investmentType': investment_type,
                        'buyTimestamp': now.astimezone(timezone.utc).isoformat(),
                        'ticker': ticker, 'name': stock.get('name'), 'market': stock.get('market'),
                        'strategy': strategy_display_name(active_entry_codes[0]) if active_entry_codes else '-',
                        'buyDate': today, 'buyPrice': stock.get('currentPrice'), 'currentPrice': stock.get('currentPrice'),
                        'status': OPEN_POSITION_STATUS, 'sellDate': OPEN_POSITION_STATUS,
                        'riskGroup': allocation_decision.get('riskGroup'),
                    }
                    allocated = reconcile_account_trades(entry_trades + [candidate], stocks, account_settings, account_trend_rows())[-1]
                    allocation_decision = {**allocation_decision, **{
                        key: allocated[key] for key in ('allocationSource', 'allocationSignalStatus',
                            'investmentAmount', 'allocationStatus', 'allocationReason')
                    }}
                if mutate_public_state:
                    signal_state_changed = (
                        apply_allocation_guidance(stock, row, allocation_decision) or signal_state_changed
                    )
                if allocation_decision.get('allocationStatus') == '보유' and restore_candidates:
                    allocation_decision = {**allocation_decision, 'allocationStatus': DEFERRED_BUY_STATUS,
                        'allocationReason': '추가 진입 조건 충족 · 동일 종목 한 포지션 제한으로 매수 보류'}
                    if mutate_public_state:
                        signal_state_changed = apply_allocation_guidance(stock, row, allocation_decision) or signal_state_changed
                allocation_status = str(allocation_decision.get("allocationStatus") or "")
                deferred_buy = allocation_status == DEFERRED_BUY_STATUS
                if not deferred_buy and allocation_status != "진입 가능":
                    continue
            for code in active_entry_codes:
                if code not in ACTIVE_STRATEGIES:
                    continue
                if code in SWING_ONLY_STRATEGIES and investment_type != "swing":
                    continue
                if open_for_ticker and (code in {"5", "6", "7"} or any(strategy_code(t.get("strategy")) in {"5", "6", "7"} for t in open_for_ticker)):
                    continue
                trend_levels = trend_entry_levels(code, row, current_price) if code in {"5", "6"} else None
                if code in {"5", "6"} and trend_levels is None:
                    continue
                slot_key = (investment_type, ticker, code)
                open_count = current_open_counts.get(slot_key, 0)
                restore_source_trades: list[dict[str, Any]] = []
                if open_count >= MAX_OPEN_PER_STRATEGY:
                    continue
                if open_for_ticker:
                    restore_source_trades = restore_candidates
                same_strategy_open = [
                    trade
                    for trade in open_for_ticker
                    if strategy_code(trade.get("strategy")) == code
                ]
                if same_strategy_open:
                    same_strategy_restore = [
                        trade
                        for trade in restore_source_trades
                        if strategy_code(trade.get("strategy")) == code
                    ]
                    if not same_strategy_restore:
                        continue
                family_restore_sources = [
                    trade
                    for trade in restore_source_trades
                    if strategy_code(trade.get("strategy")) in RESTORE_FAMILY_STRATEGIES
                    and strategy_code(trade.get("strategy")) != code
                ]
                if family_restore_sources and not any(confirm_restore_signal(trade, code) for trade in family_restore_sources):
                    continue
                if deferred_buy and has_deferred_buy_log(entry_trades, ticker, code, investment_type):
                    continue
                closed_trade = latest_closed_trade(entry_trades, ticker, code, investment_type)
                if code in {"5", "6", "7"}:
                    closed_for_ticker = [t for t in entry_trades if str(t.get("ticker") or "").upper() == ticker
                                         and trade_investment_type(t) == investment_type and not is_tracked_trade(t)]
                    closed_trade = max(closed_for_ticker, key=lambda t: parse_trade_date(t.get("sellDate")) or date.min, default=None)
                if (
                    code not in {"5", "6", "7"}
                    and not seed_after_reset
                    and open_count == 0
                    and closed_trade is None
                    and previous_opinion == "매수"
                    and not restore_source_trades
                    and not deferred_buy
                ):
                    continue
                if investment_type == "swing" and not sell_reentry_allowed(closed_trade, current_price, today_date):
                    continue
                status = DEFERRED_BUY_STATUS if deferred_buy else OPEN_POSITION_STATUS
                new_trade = {
                    "slotId": next_slot_id(ticker, code, trades, today, investment_type),
                    "investmentType": investment_type,
                    "ticker": ticker,
                    "name": stock.get("name") or ticker,
                    "market": stock.get("market") or "-",
                    "currentPrice": stock.get("currentPrice") or tech_value(row, "현재가"),
                    "strategy": strategy_display_name(code),
                    "buyDate": today,
                    "buyTimestamp": now.astimezone(timezone.utc).isoformat(),
                    "buyPrice": stock.get("currentPrice") or tech_value(row, "현재가"),
                    "sellDate": OPEN_POSITION_STATUS if status == OPEN_POSITION_STATUS else "-",
                    "sellPrice": "-",
                    "returnPct": 0,
                    "holdingDays": "-",
                    "status": status,
                }
                if allocation_decision is not None:
                    new_trade.update(allocation_decision)
                if code == "3":
                    new_trade["entrySessionDate"] = row.get("dailyPriceDate")
                    support_stop = strategy_3_support_stop(row, current_price or 0)
                    if support_stop is not None:
                        new_trade["supportLevel"] = support_stop[0]
                        new_trade["supportStopPrice"] = support_stop[1]
                if trend_levels is not None:
                    if any(str(t.get("trendSignalDate")) == trend_levels["trendSignalDate"] and str(t.get("ticker") or "").upper() == ticker
                           and strategy_code(t.get("strategy")) == code and trade_investment_type(t) == investment_type for t in entry_trades):
                        continue
                    new_trade.update(trend_levels)
                trades.append(new_trade)
                entry_trades.append(new_trade)
                for trade in restore_source_trades:
                    trade.pop("restoreWatchDate", None)
                    set_restore_signal_count(trade, code, 0)
                if status == OPEN_POSITION_STATUS:
                    current_open_counts[slot_key] = open_count + 1
                    current_open_trades.setdefault(slot_key, []).append(new_trade)
                    current_open_by_ticker.setdefault(ticker, []).append(new_trade)
                    if investment_type == "swing":
                        open_swing_trades.append(new_trade)
                appended += 1
                ticker_appended = True
                if investment_type == "swing":
                    break
        if (
            open_for_ticker_all
            and not ticker_appended
            and mutate_public_state
        ):
            signal_state_changed = (
                block_held_public_buy_signal(
                    stock,
                    row,
                    previous_opinion,
                    previous_reason,
                    open_for_ticker_all[0] if open_for_ticker_all else None,
                ) or signal_state_changed
            )

    # Drop retired A/C/D/E/F/G/H rows from the live log; keep 1/2/3/4 (+ migrated B).
    cleaned: list[dict[str, Any]] = []
    for trade in trades:
        raw = str(trade.get("strategy") or "")
        first = raw.split(".", 1)[0].strip().upper()
        if first in REMOVED_STRATEGIES:
            continue
        code = strategy_code(raw)
        if first == "B" or code == "1":
            trade["strategy"] = strategy_display_name("1")
        elif code == "2":
            trade["strategy"] = strategy_display_name("2")
        elif code == "3":
            trade["strategy"] = strategy_display_name("3")
        elif code == "4":
            trade["strategy"] = strategy_display_name("4")
        elif code in {"5", "6", "7"}:
            trade["strategy"] = strategy_display_name(code)
        cleaned.append(trade)
    trades = cleaned

    # 중복 제거는 공용 로그 정리용이다. 개인 로그는 사용자 데이터 유실을 막기 위해 그대로 둔다.
    deduped = dedupe_public_trades(trades) if mutate_public_state else trades
    if mutate_public_state:
        signal_state_changed = (
            apply_sparse_watch_opinion_reasons(stocks, technical, deduped) or signal_state_changed
        )
    if mutate_public_state and season.get("open") and not recovery_ended:
        save_strategy_season_state(season)
    return {
        "trades": deduped,
        "appended": appended,
        "closed": closed,
        "corrected": corrected_closed_statuses,
        "signal_state_changed": signal_state_changed,
        "season": season,
    }


def apply_sparse_watch_opinion_reasons(
    stocks: list[dict[str, Any]],
    technical: dict[str, Any],
    trades: list[dict[str, Any]],
) -> bool:
    changed = False
    open_by_ticker: dict[str, dict[str, Any]] = {}
    for trade in trades:
        if str(trade.get("status") or "").strip() != "보유 중":
            continue
        ticker = str(trade.get("ticker") or "").strip().upper()
        if ticker and ticker not in open_by_ticker:
            open_by_ticker[ticker] = trade

    for stock in stocks:
        ticker = str(stock.get("ticker") or "").strip().upper()
        if not ticker or stock.get("opinion") != "관망":
            continue
        open_trade = open_by_ticker.get(ticker)
        if not open_trade:
            continue
        if not is_sparse_watch_reason(stock.get("opinionReason")):
            continue
        reason = build_held_watch_opinion_reason(
            strategy_code_from_trade(open_trade),
            trade=open_trade,
        )
        if stock.get("opinionReason") != reason:
            stock["opinionReason"] = reason
            changed = True
        row = technical.get(ticker, {}) if isinstance(technical, dict) else {}
        if isinstance(row, dict) and row.get("opinion") == "관망" and is_sparse_watch_reason(row.get("opinionReason")):
            row["opinionReason"] = reason
            changed = True
    return changed


def parse_log_tasks(argv: list[str]) -> set[str]:
    aliases = {
        "all": {"value-analysis", "technical-analysis", "market-trends"},
        "valuation": {"value-analysis"},
        "value-analysis": {"value-analysis"},
        "technical": {"technical-analysis"},
        "technical-analysis": {"technical-analysis"},
        "market-trends": {"market-trends"},
    }
    # Refresh scopes that do not have their own 운영 로그 tab.
    ignored_tasks = {"stocks", "stock-universe", "market-events"}
    raw_values = argv or [os.environ.get("REFRESH_TASKS", "all")]
    tasks: set[str] = set()
    for raw in raw_values:
        for value in str(raw or "").replace(",", " ").split():
            if not value:
                continue
            matched = aliases.get(value)
            if matched is None:
                if value in ignored_tasks:
                    continue
                raise SystemExit(f"unknown log task: {value}")
            tasks.update(matched)
    return tasks or set(VALID_TASKS)


def meaningful_log_value(value: Any) -> bool:
    return str(value or "").strip() not in {"", "-"}


def log_mark(passed: bool) -> str:
    return "✅" if passed else "❌"


def checked_value(value: Any) -> str:
    return f"{log_mark(meaningful_log_value(value))} {value or '-'}"


def value_log_text(row: dict[str, Any]) -> str:
    header_parts = [
        f"{row.get('ticker') or '-'}",
        str(row.get("name") or "-"),
        str(row.get("market") or "-"),
    ]
    if row.get("industry"):
        header_parts.append(str(row["industry"]))

    metric_lines = [
        f"  {label}: {checked_value(row.get(key))}"
        for key, label in VALUATION_LOG_FIELDS
    ]
    can_judge = row.get("fairPriceReason") not in {"loss_making", "etf"} and meaningful_log_value(row.get("fairPrice"))

    return "\n".join([
        f"====== {' | '.join(header_parts)} ======",
        "[요약]",
        f"  현재가: {row.get('currentPrice') or '-'}",
        f"  적정 주가 범위: {row.get('fairPrice') or '-'}",
        f"  가치 평가: {row.get('valuation') or '-'}",
        f"  투자의견: {row.get('opinion') or '-'}",
        f"  종목 분류: {row.get('category') or '-'}",
        f"  갱신: {row.get('updatedAt') or '-'}",
        "[판단]",
        f"  적정가 산정 가능: {log_mark(can_judge)}",
        f"  저평가 여부: {log_mark(row.get('valuation') == '저평가')} {row.get('valuation') or '-'}",
        f"  매수 의견 여부: {log_mark(row.get('opinion') == '매수')} {row.get('opinion') or '-'}",
        "[가치 지표]",
        *metric_lines,
        "[원본 추출값]",
        "  " + ",".join(str(row.get(key) or "-") for key, _ in VALUATION_LOG_FIELDS),
    ])


def value_log_rows(stocks: list[dict[str, Any]], valuation: dict[str, Any], tickers: set[str]) -> list[dict[str, Any]]:
    rows = []
    for stock in stocks:
        ticker = str(stock.get("ticker", "")).upper()
        if ticker not in tickers:
            continue
        metric = valuation.get(ticker, {}) if isinstance(valuation, dict) else {}
        log_row = {
            "ticker": ticker,
            "name": stock.get("name") or "-",
            "market": stock.get("market") or "-",
            "industry": stock.get("industry") or "-",
            "category": stock.get("category") or "-",
            "currentPrice": stock.get("currentPrice") or "-",
            "fairPrice": stock.get("fairPrice") or "-",
            "fairPriceReason": stock.get("fairPriceReason") or "-",
            "valuation": stock.get("valuation") or "-",
            "opinion": "-" if stock.get("fairPriceReason") in {"loss_making", "etf"} else stock.get("opinion", "-"),
            "updatedAt": stock.get("updatedAt") or "-",
            **{key: metric.get(key, "-") for key, _ in VALUATION_LOG_FIELDS if key != "valuationIndustry"},
            "valuationIndustry": metric.get("industry", "-"),
        }
        log_row["logText"] = value_log_text(log_row)
        rows.append(log_row)
    return rows[:MAX_LOG_ROWS]


def tech_value(row: dict[str, Any], *candidates: str) -> Any:
    for candidate in candidates:
        if candidate in row and row[candidate]:
            return row[candidate]
        found = next((value for key, value in row.items() if candidate.lower() in str(key).lower() and value), None)
        if found:
            return found
    return "-"


TECHNICAL_GROUP_TITLES = {
    "1": "시장 공포 저점 진입 (시즌 오픈)",
    "2": "상승 추세 이평선 눌림목 (시즌 중)",
    "3": "정상장 볼린저 워시아웃",
    "4": "장기선 아래 반등 초입",
    "5": "저항선 돌파 후 눌림",
    "6": "하락 추세 이탈 시도",
}
CIRCLED_NUMBERS = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨"]


def numbered_condition(index: int, detail: str) -> str:
    label, _, raw_status = detail.partition(":")
    passed = raw_status.strip() == "통과"
    prefix = CIRCLED_NUMBERS[index - 1] if index <= len(CIRCLED_NUMBERS) else str(index)
    return f"  {prefix} {label.strip()}: {log_mark(passed)}"


def formatted_technical_decision(decision: str, signal_codes: list[str]) -> list[str]:
    lines: list[str] = []
    final_label = ", ".join(signal_codes) if signal_codes else "-"

    for raw_line in str(decision or "-").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("시장 국면:"):
            lines.extend(["[시장]", f"  {line.removeprefix('시장 국면:').strip()}"])
            continue

        group_match = re.match(r"^전략([1-6])\s+([0-9]+/[0-9]+)\s+-\s+(.+)$", line)
        if group_match:
            group, _score, details = group_match.groups()
            title = TECHNICAL_GROUP_TITLES.get(group, "전략 조건")
            lines.append(f"[전략{group}: {title}]")
            for index, detail in enumerate(details.split(" / "), start=1):
                lines.append(numbered_condition(index, detail))
            continue

        if "최종 판단:" in line:
            continue
        if line.startswith("진입 전략:"):
            continue
        lines.append(f"  {line}")

    lines.append(f"→ 최종 매수 신호: {log_mark(bool(signal_codes))} {'충족' if signal_codes else '미충족'} [{final_label}]")
    return lines


def technical_log_text(row: dict[str, Any]) -> str:
    header_parts = [
        f"{row.get('ticker') or '-'}",
        str(row.get("name") or "-"),
        str(row.get("market") or "-"),
    ]
    if row.get("industry"):
        header_parts.append(str(row["industry"]))

    signal_codes = row.get("entrySignalCodes")
    signal_code_list = signal_codes if isinstance(signal_codes, list) else [
        code.strip()
        for code in str(signal_codes or "").split(",")
        if code.strip()
    ]

    return "\n".join([
        f"====== {' | '.join(header_parts)} ======",
        "[요약]",
        f"  변경: {row.get('change') or '-'}",
        f"  투자의견: {row.get('opinion') or '-'}",
        f"  진입 전략: {row.get('strategy') or '-'}",
        *formatted_technical_decision(str(row.get("decision") or "-"), signal_code_list),
        "[핵심 지표]",
        f"  현재가: {row.get('currentPrice') or '-'}",
        f"  RSI: {row.get('rsi') or '-'}",
        f"  종가%B: {row.get('pctB') or '-'}",
        f"  MA200: {row.get('ma200') or '-'}",
        f"  갱신: {row.get('updatedAt') or '-'}",
    ])


def technical_log_rows(
    stocks: list[dict[str, Any]],
    previous_stocks: dict[str, dict[str, Any]],
    technical: dict[str, Any],
    tickers: set[str],
) -> list[dict[str, Any]]:
    rows = []
    for stock in stocks:
        ticker = str(stock.get("ticker", "")).upper()
        if ticker not in tickers:
            continue
        row = technical.get(ticker, {}) if isinstance(technical, dict) else {}
        previous_opinion = str(previous_stocks.get(ticker, {}).get("opinion") or "-")
        current_opinion = str(stock.get("opinion") or "-")
        strategies = stock.get("strategies")
        log_row = {
            "ticker": ticker,
            "name": stock.get("name") or row.get("name") or "-",
            "market": stock.get("market") or "-",
            "industry": stock.get("industry") or "-",
            "change": "변경" if previous_opinion != current_opinion else "유지",
            "opinion": f"{previous_opinion} -> {current_opinion}",
            "strategy": ", ".join(str(v) for v in strategies) if isinstance(strategies, list) and strategies else tech_value(row, "진입 전략"),
            "entrySignalCodes": row.get("entrySignalCodes") or "",
            "decision": row.get("decisionLog") or row.get("conditionSummary") or "-",
            "currentPrice": tech_value(row, "현재가") or stock.get("currentPrice") or "-",
            "rsi": tech_value(row, "RSI"),
            "pctB": tech_value(row, "%B"),
            "ma200": tech_value(row, "MA200", "200일선"),
            "updatedAt": stock.get("updatedAt") or "-",
        }
        log_row["logText"] = technical_log_text(log_row)
        rows.append(log_row)
    return rows[:MAX_LOG_ROWS]


def market_trend_log_rows(market_trends: list[dict[str, Any]]) -> list[dict[str, Any]]:
    rows = []
    for trend in market_trends[:12]:
        for index, rank_text in enumerate(trend.get("ranks") or [], start=1):
            parts = [part.strip() for part in str(rank_text).split("|")]
            rows.append({
                "date": trend.get("date") or "-",
                "rank": index,
                "sector": parts[0] if parts else "-",
                "keywords": parts[1] if len(parts) > 1 else "",
                "summary": trend.get("summary") or "-",
            })
    return rows


def actions_url() -> str:
    server = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    run_id = os.environ.get("GITHUB_RUN_ID", "")
    if repo and run_id:
        return f"{server}/{repo}/actions/runs/{run_id}"
    return ""


def update_trade_logs_for_tasks(enabled_tasks: set[str]) -> bool:
    if "technical-analysis" not in enabled_tasks:
        print("[trade_logs] no technical-analysis task; skipped.")
        return False

    stocks_payload = load_json(API_DIR / "stocks.json", {"rows": []})
    previous_stocks_payload = load_json(PREVIOUS_STOCKS_PATH, {"rows": []})
    previous_technical_payload = load_json(PREVIOUS_TECHNICAL_PATH, {"rows": {}})
    technical_payload = load_json(API_DIR / "technical.json", {"rows": {}})

    stocks = stocks_payload.get("rows", []) if isinstance(stocks_payload, dict) else []
    previous_stocks_list = previous_stocks_payload.get("rows", []) if isinstance(previous_stocks_payload, dict) else []
    previous_stocks = stocks_by_ticker(previous_stocks_list)
    previous_technical = previous_technical_payload.get("rows", {}) if isinstance(previous_technical_payload, dict) else {}
    technical = technical_payload.get("rows", {}) if isinstance(technical_payload, dict) else {}
    qqq_market_state = technical_payload.get("qqqMarketState", {}) if isinstance(technical_payload, dict) else {}
    signal_state_changed = update_trade_logs(stocks, previous_stocks, technical, qqq_market_state, previous_technical)
    if signal_state_changed:
        write_stock_payload(stocks_payload)
        write_technical_payload(technical_payload)
        print("[trade_logs] adjusted held-position buy signals.")
    print("[trade_logs] updated trade logs.")
    return True


def build_logs(enabled_tasks: set[str], *, update_trade_logs_enabled: bool = True) -> list[dict[str, Any]]:
    stocks_payload = load_json(API_DIR / "stocks.json", {"rows": []})
    previous_stocks_payload = load_json(PREVIOUS_STOCKS_PATH, {"rows": []})
    valuation_payload = load_json(API_DIR / "valuation.json", {"rows": {}})
    technical_payload = load_json(API_DIR / "technical.json", {"rows": {}})
    trends_payload = load_json(API_DIR / "market-trends.json", {"rows": []})

    stocks = stocks_payload.get("rows", []) if isinstance(stocks_payload, dict) else []
    previous_stocks_list = previous_stocks_payload.get("rows", []) if isinstance(previous_stocks_payload, dict) else []
    previous_stocks = stocks_by_ticker(previous_stocks_list)
    valuation = valuation_payload.get("rows", {}) if isinstance(valuation_payload, dict) else {}
    technical = technical_payload.get("rows", {}) if isinstance(technical_payload, dict) else {}
    qqq_market_state = technical_payload.get("qqqMarketState", {}) if isinstance(technical_payload, dict) else {}
    market_trends = trends_payload.get("rows", []) if isinstance(trends_payload, dict) else []
    tickers = set(load_watchlist_tickers(stocks))
    base = {
        "source": "github-actions",
        "actionsUrl": actions_url(),
        "tickers": sorted(tickers),
    }

    value_rows = value_log_rows(stocks, valuation, tickers)
    technical_rows = technical_log_rows(stocks, previous_stocks, technical, tickers)
    trend_rows = market_trend_log_rows(market_trends)
    if update_trade_logs_enabled:
        update_trade_logs_for_tasks(enabled_tasks)

    logs = [
        {
            "trigger_name": "value-analysis",
            "status": "success",
            "message": f"{len(value_rows)}개 종목 가치분석 데이터를 기록했습니다.",
            "metadata": {
                **base,
                "task": "value-analysis",
                "summary": "GitHub Actions 갱신 후 종목별 가치분석 전체 지표 로그입니다.",
                "total": len(value_rows),
                "view": "logText",
                "columns": [
                    {"key": "ticker", "label": "종목"},
                    {"key": "name", "label": "종목명"},
                    {"key": "market", "label": "시장"},
                    {"key": "currentPrice", "label": "현재가"},
                    {"key": "fairPrice", "label": "적정 주가 범위"},
                    {"key": "valuation", "label": "판단"},
                    {"key": "opinion", "label": "투자의견"},
                ],
                "rows": value_rows,
            },
        },
        {
            "trigger_name": "technical-analysis",
            "status": "success",
            "message": f"{len(technical_rows)}개 종목 기술분석 데이터를 기록했습니다.",
            "metadata": {
                **base,
                "task": "technical-analysis",
                "summary": "GitHub Actions 갱신 후 종목별 매매 기준 판단 로그입니다.",
                "total": len(technical_rows),
                "view": "logText",
                "columns": [
                    {"key": "ticker", "label": "종목"},
                    {"key": "name", "label": "종목명"},
                    {"key": "market", "label": "시장"},
                    {"key": "change", "label": "변경"},
                    {"key": "opinion", "label": "투자의견"},
                    {"key": "strategy", "label": "진입 전략"},
                    {"key": "decision", "label": "판단 로그"},
                ],
                "rows": technical_rows,
            },
        },
        {
            "trigger_name": "market-trends",
            "status": "success",
            "message": f"{len(trend_rows)}개 시장 트렌드 항목을 기록했습니다.",
            "metadata": {
                **base,
                "task": "market-trends",
                "summary": "GitHub Actions 갱신 후 시장 트렌드 순위 데이터입니다.",
                "total": len(trend_rows),
                "columns": [
                    {"key": "date", "label": "기준일"},
                    {"key": "rank", "label": "순위"},
                    {"key": "sector", "label": "섹터"},
                    {"key": "keywords", "label": "키워드"},
                    {"key": "summary", "label": "요약"},
                ],
                "rows": trend_rows,
            },
        },
    ]
    return [log for log in logs if log["trigger_name"] in enabled_tasks]


def parse_runtime_args(argv: list[str]) -> tuple[bool, bool, list[str]]:
    trade_logs_only = False
    skip_trade_log_update = False
    tasks: list[str] = []
    for arg in argv:
        if arg == "--trade-logs-only":
            trade_logs_only = True
        elif arg == "--skip-trade-log-update":
            skip_trade_log_update = True
        else:
            tasks.append(arg)
    return trade_logs_only, skip_trade_log_update, tasks


def main() -> None:
    trade_logs_only, skip_trade_log_update, task_args = parse_runtime_args(sys.argv[1:])
    enabled_tasks = parse_log_tasks(task_args)
    if trade_logs_only:
        # Record the final public opinion, including market hours and trade overrides.
        if update_trade_logs_for_tasks(enabled_tasks):
            record_daily_signal_snapshots()
        return

    if not supabase_url() or not service_key():
        print("[api_logs] Supabase service credentials are missing; skipped.")
        return
    if runtime_reset_requested():
        reset_api_logs()
    else:
        clean_old_logs()
    logs = build_logs(enabled_tasks, update_trade_logs_enabled=not skip_trade_log_update)
    if not logs:
        print("[api_logs] no matching operation-log tasks; skipped.")
        return
    supabase_request("/rest/v1/api_logs", method="POST", payload=logs)
    print(f"[api_logs] recorded {len(logs)} stock-level refresh logs.")


if __name__ == "__main__":
    main()
