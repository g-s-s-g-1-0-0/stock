"""Send web-only notification emails after scheduled cache refresh.

This script is intentionally stdlib-only so it can run inside GitHub Actions
without paid infrastructure. It reads:
- previous stocks cache before refresh
- current stocks cache after refresh
- Supabase user_settings/profiles for notification preferences

Email is sent through either SMTP or Brevo, selected by EMAIL_PROVIDER.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import html
import json
import os
import re
import smtplib
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime
from datetime import timedelta
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parents[1]
SWING_MAINTENANCE = json.loads((ROOT_DIR / "data/service_availability.json").read_text())["swingMaintenance"]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from calculator.market_regime import build_qqq_market_state, qqq_recent_ma200_min_distance
from calculator.market_signals import MARKET_SIGNAL_RULES, aggregate_market_signal_status
from calculator.portfolio_risk import RISK_GROUP_MAX_PERCENT, swing_entry_decision
from calculator.opinion_reasons import format_sell_opinion_reason
from calculator.rules import STRATEGY_RULES, enrich_profit_exit_reason
from calculator.sheet_sources import calc_rsi, calc_technical_row, fetch_us_ohlcv
from zoneinfo import ZoneInfo

DEFAULT_PREVIOUS_STOCKS = ROOT_DIR / "data" / "cache" / "stocks.before-refresh.json"
DEFAULT_CURRENT_STOCKS = ROOT_DIR / "web" / "public" / "api" / "stocks.json"
DEFAULT_TECHNICAL = ROOT_DIR / "web" / "public" / "api" / "technical.json"
DEFAULT_VALUATION = ROOT_DIR / "web" / "public" / "api" / "valuation.json"
DEFAULT_MARKET_TRENDS = ROOT_DIR / "web" / "public" / "api" / "market-trends.json"
DEFAULT_MARKET_EVENTS = ROOT_DIR / "web" / "public" / "api" / "market-events.json"
DEFAULT_PREVIOUS_SEARCH_UNIVERSE = ROOT_DIR / "data" / "cache" / "search-universe.before-refresh.json"
DEFAULT_CURRENT_SEARCH_UNIVERSE = ROOT_DIR / "data" / "search_universe.json"
DEFAULT_PREVIOUS_TRADE_LOGS = ROOT_DIR / "data" / "cache" / "trade-logs.before-refresh.json"
DEFAULT_CURRENT_TRADE_LOGS = ROOT_DIR / "web" / "public" / "api" / "trade-logs.json"
PERSONAL_TRADE_EXITS = ROOT_DIR / "data" / "cache" / "personal-trade-exits.json"
NOTIFICATION_STATE = ROOT_DIR / "data" / "cache" / "web-notification-state.json"
KST = ZoneInfo("Asia/Seoul")
ET = ZoneInfo("America/New_York")
VALID_OPINIONS = {"매수", "관망", "매도"}
SUPABASE_RETRY_STATUS_CODES = {408, 425, 429, 500, 502, 503, 504}
SUPABASE_MAX_ATTEMPTS = 3


def defer_closed_market_signals_enabled() -> bool:
    raw = os.environ.get("DEFER_CLOSED_MARKET_SIGNALS")
    if raw is not None:
        return raw.strip().lower() in {"1", "true", "yes", "on"}
    return os.environ.get("GITHUB_WORKFLOW") == "Web data refresh"


def is_us_market_open(now: datetime | None = None) -> bool:
    current = now or datetime.now().astimezone()
    if current.tzinfo is None:
        current = current.replace(tzinfo=KST)
    et_now = current.astimezone(ET)
    minutes = et_now.hour * 60 + et_now.minute
    return et_now.weekday() < 5 and (4 * 60) <= minutes < (20 * 60)


def should_defer_us_market_signal(now: datetime | None = None) -> bool:
    return defer_closed_market_signals_enabled() and not is_us_market_open(now)


@dataclass(frozen=True)
class Recipient:
    owner_id: str
    email: str
    is_admin: bool
    preferences: dict[str, Any]
    slack_webhook_url: str = ""
    slack_channel_name: str = ""
    # 계정의 마지막 투자 성향. 'long_term'(가치투자)은 청산을 인식하지 않아 매수/관망 전환만,
    # 'swing'은 청산까지 받는다. 온보딩 기본값이 가치투자이므로 미설정 계정도 'long_term'으로 둔다.
    investment_type: str = "long_term"


def read_json(path: Path) -> Any:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {}


def stock_rows_by_ticker(path: Path) -> dict[str, dict[str, Any]]:
    payload = read_json(path)
    rows = payload.get("rows") if isinstance(payload, dict) else []
    if not isinstance(rows, list):
        return {}
    return {
        str(row.get("ticker", "")).strip(): row
        for row in rows
        if isinstance(row, dict) and str(row.get("ticker", "")).strip()
    }


def search_universe_rows_by_ticker(path: Path) -> dict[str, dict[str, Any]]:
    return {
        ticker.upper(): row
        for ticker, row in stock_rows_by_ticker(path).items()
    }


def valuation_rows_by_ticker(path: Path = DEFAULT_VALUATION) -> dict[str, dict[str, Any]]:
    payload = read_json(path)
    rows = payload.get("rows") if isinstance(payload, dict) else {}
    if not isinstance(rows, dict):
        return {}
    return {
        str(ticker).strip().upper(): row
        for ticker, row in rows.items()
        if isinstance(row, dict) and str(ticker).strip()
    }


def write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def runtime_reset_state() -> dict[str, Any]:
    state = read_json(NOTIFICATION_STATE)
    reset = state.get("runtimeReset") if isinstance(state, dict) else None
    if isinstance(reset, dict) and reset.get("seedNextRefresh") is True:
        return reset
    return {}


def clear_runtime_reset() -> None:
    state = read_json(NOTIFICATION_STATE)
    if not isinstance(state, dict) or "runtimeReset" not in state:
        return
    state.pop("runtimeReset", None)
    write_json(NOTIFICATION_STATE, state)


def read_sent_keys(section: str) -> set[str]:
    state = read_json(NOTIFICATION_STATE)
    section_state = state.get(section) if isinstance(state, dict) else None
    keys = section_state.get("sentKeys") if isinstance(section_state, dict) else None
    return {str(key) for key in keys} if isinstance(keys, list) else set()


def record_sent_keys(section: str, keys: set[str], limit: int = 500) -> None:
    """이미 보낸 알림 키를 남겨 같은 내용이 재발송되지 않게 한다.

    워크플로가 이메일 발송 뒤 notification state만 별도 커밋하므로, 외부 cron과
    GitHub schedule이 같은 작업을 두 번 트리거해도 다음 실행이 이 상태를 읽어 건너뛴다.
    """

    if not keys:
        return
    state = read_json(NOTIFICATION_STATE)
    if not isinstance(state, dict):
        state = {}
    state[section] = {
        "sentKeys": sorted(read_sent_keys(section) | keys)[-limit:],
        "updatedAt": datetime.now().astimezone().isoformat(),
    }
    write_json(NOTIFICATION_STATE, state)


def now_labels() -> tuple[str, str]:
    now = datetime.now().astimezone()
    return (
        now.astimezone(KST).strftime("%Y. %m. %d, %H:%M:%S"),
        now.astimezone(ET).strftime("%-m/%-d/%Y, %-I:%M:%S %p"),
    )


def fmt_signed(value: Any, suffix: str = "") -> str:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return "-"
    if parsed != parsed:
        return "-"
    return f"{parsed:+.2f}{suffix}"


def fmt_number(value: Any) -> str:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return "-"
    if parsed != parsed:
        return "-"
    return f"{parsed:.2f}"


def technical_rows_by_ticker(path: Path = DEFAULT_TECHNICAL) -> dict[str, dict[str, Any]]:
    payload = read_json(path)
    rows = payload.get("rows") if isinstance(payload, dict) else {}
    return rows if isinstance(rows, dict) else {}


def trade_rows(path: Path) -> list[dict[str, Any]]:
    payload = read_json(path)
    rows = payload.get("rows") if isinstance(payload, dict) else []
    return [row for row in rows if isinstance(row, dict)]


def trade_ticker(row: dict[str, Any]) -> str:
    return str(row.get("ticker") or "").strip().upper()


def is_open_trade(row: dict[str, Any]) -> bool:
    return str(row.get("status") or "").strip() == "보유 중"


def notification_trade_investment_type(row: dict[str, Any]) -> str:
    value = str(row.get("investmentType") or "").strip()
    if value in {"long_term", "swing"}:
        return value
    return "long_term" if row.get("manualExit") is True else "swing"


def open_trades_for_investment_type(
    trades: list[dict[str, Any]],
    investment_type: str,
) -> list[dict[str, Any]]:
    return [
        trade
        for trade in trades
        if is_open_trade(trade) and notification_trade_investment_type(trade) == investment_type
    ]


def trade_key(row: dict[str, Any]) -> tuple[str, str, str]:
    slot_id = str(row.get("slotId") or "").strip()
    if slot_id:
        return (
            trade_ticker(row),
            slot_id,
            str(row.get("strategy") or "").strip(),
        )
    return (
        trade_ticker(row),
        str(row.get("buyDate") or "").strip(),
        str(row.get("strategy") or "").strip(),
    )


def display_stock(row: dict[str, Any], ticker: str | None = None) -> str:
    symbol = str(ticker or row.get("ticker") or "").strip().upper()
    name = str(row.get("name") or symbol or "-").strip()
    if not symbol or name == symbol or name.upper().endswith(f"({symbol})"):
        return name
    return f"{name} ({symbol})"


def opinion_groups(current_path: Path, trade_logs_path: Path = DEFAULT_CURRENT_TRADE_LOGS) -> tuple[list[str], list[str], list[str]]:
    current = stock_rows_by_ticker(current_path)
    open_trade_tickers = {
        trade_ticker(row)
        for row in trade_rows(trade_logs_path)
        if is_open_trade(row)
    }
    buy_opinions: list[str] = []
    watch_holding_opinions: list[str] = []
    sell_opinions: list[str] = []
    for ticker, stock in current.items():
        normalized_ticker = str(ticker).strip().upper()
        opinion = str(stock.get("opinion") or "").strip()
        label = display_stock(stock, normalized_ticker)
        if opinion == "매수":
            buy_opinions.append(label)
        elif opinion == "관망" and normalized_ticker in open_trade_tickers:
            watch_holding_opinions.append(label)
        elif opinion == "매도":
            sell_opinions.append(label)
    return buy_opinions, watch_holding_opinions, sell_opinions


def trades_by_ticker(rows: list[dict[str, Any]], *, open_only: bool = False) -> dict[str, list[dict[str, Any]]]:
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        ticker = trade_ticker(row)
        if not ticker or (open_only and not is_open_trade(row)):
            continue
        grouped.setdefault(ticker, []).append(row)
    return grouped


def added_open_trades(previous_rows: list[dict[str, Any]], current_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    previous_keys = {trade_key(row) for row in previous_rows}
    return [
        row
        for row in current_rows
        if is_open_trade(row) and trade_key(row) not in previous_keys
    ]


def first_buy_price(rows: list[dict[str, Any]]) -> str:
    for row in rows:
        price = str(row.get("buyPrice") or "").strip()
        if price and price != "-":
            return price
    return ""


def buy_entry_note(
    *,
    old_opinion: str,
    previous_trade_rows: list[dict[str, Any]],
    current_trade_rows: list[dict[str, Any]],
    added_trades: list[dict[str, Any]],
) -> str:
    previous_open = [row for row in previous_trade_rows if is_open_trade(row)]
    current_open = [row for row in current_trade_rows if is_open_trade(row)]

    if previous_open:
        reentry_count = max(len(previous_open), 1)
        entry_price = first_buy_price(previous_open + current_open)
        return (
            f"재진입 {reentry_count}회차 — 최초 진입가 {entry_price}"
            if entry_price
            else f"재진입 {reentry_count}회차"
        )

    return "신규 진입"


def buy_reason_for_trade(trade: dict[str, Any], stock: dict[str, Any], technical_row: dict[str, Any]) -> str:
    code = strategy_code(trade.get("strategy"))
    if not code:
        return buy_reason(stock, technical_row)
    return f"{strategy_label(code, stock, technical_row)} — {buy_reason_detail(code, stock, technical_row)}"


ALLOCATION_CHANGE_FIELDS = (
    "allocationStatus",
    "allocationReason",
    "recommendedAllocationPercent",
    "riskGroup",
    "currentRiskGroupPercent",
    "postRiskGroupPercent",
    "openPositionCount",
    "maxPositionCount",
)


def attach_allocation_fields(change: dict[str, Any], *sources: dict[str, Any] | None) -> None:
    for key in (*ALLOCATION_CHANGE_FIELDS, "strategy", "supportStopPrice"):
        for source in sources:
            if isinstance(source, dict) and source.get(key) not in (None, ""):
                change[key] = source[key]
                break


def attach_deferred_note(change: dict[str, Any], trade: dict[str, Any]) -> None:
    """Allocation is context for a signal, never a replacement opinion."""
    if not any(trade.get(key) == "매수 보류" for key in ("status", "allocationStatus", "allocationSignalStatus")):
        return
    reason = str(trade.get("allocationReason") or "").strip()
    change["allocationNote"] = "이 신호는 자금 배분 기준상 매수 보류로 기록된 종목입니다." + (f" ({reason})" if reason else "")


def opinion_changes(
    previous_path: Path,
    current_path: Path,
    technical_path: Path = DEFAULT_TECHNICAL,
    previous_trade_logs_path: Path | None = None,
    current_trade_logs_path: Path | None = None,
) -> list[dict[str, Any]]:
    previous = stock_rows_by_ticker(previous_path)
    current = stock_rows_by_ticker(current_path)
    technical_rows = technical_rows_by_ticker(technical_path)
    previous_trade_rows = trade_rows(previous_trade_logs_path) if previous_trade_logs_path else []
    current_trade_rows = trade_rows(current_trade_logs_path) if current_trade_logs_path else []
    previous_trades_by_ticker = trades_by_ticker(previous_trade_rows)
    current_trades_by_ticker = trades_by_ticker(current_trade_rows)
    added_trades_by_ticker = trades_by_ticker(added_open_trades(previous_trade_rows, current_trade_rows))
    reset = runtime_reset_state()
    forced_baseline = str(reset.get("opinionBaseline") or "관망").strip()
    changes: list[dict[str, Any]] = []
    buy_transition_tickers: set[str] = set()

    for ticker, current_stock in current.items():
        previous_stock = previous.get(ticker)
        new_opinion = str(current_stock.get("opinion") or "").strip()
        if reset and forced_baseline in VALID_OPINIONS:
            previous_stock = {**current_stock, "opinion": forced_baseline}
        elif not previous_stock and new_opinion == "매수":
            previous_stock = {**current_stock, "opinion": "관망"}
        if not previous_stock:
            continue
        old_opinion = str(previous_stock.get("opinion") or "").strip()
        if not old_opinion or not new_opinion or old_opinion == new_opinion:
            continue
        if old_opinion not in VALID_OPINIONS or new_opinion not in VALID_OPINIONS:
            continue
        technical_row = technical_rows.get(ticker, {})
        normalized_ticker = str(ticker).strip().upper()
        added_for_ticker = added_trades_by_ticker.get(normalized_ticker, [])
        previous_ticker_trades = previous_trades_by_ticker.get(normalized_ticker, [])
        current_ticker_trades = current_trades_by_ticker.get(normalized_ticker, [])
        change = {
            "ticker": ticker,
            "name": current_stock.get("name") or ticker,
            "from": old_opinion,
            "to": new_opinion,
            "price": current_stock.get("currentPrice") or "-",
            "valuation": current_stock.get("valuation") or "-",
            "industry": current_stock.get("industry") or "-",
            "strategies": current_stock.get("strategies") or [],
            "signalUpdatedAt": current_stock.get("updatedAt") or technical_row.get("updatedAt") or "",
            "reason": concise_opinion_reason(old_opinion, new_opinion, previous_stock, current_stock, technical_row),
        }
        if new_opinion == "매수":
            added_trade = added_for_ticker[0] if added_for_ticker else None
            holding_open = any(is_open_trade(row) for row in previous_ticker_trades)
            if holding_open and added_trade:
                reference_trade = added_trade or next((row for row in previous_ticker_trades if is_open_trade(row)), None)
                change["fromLabel"] = "매수(보유중)"
                change["toLabel"] = "추가 매수"
                change["reason"] = buy_reason_for_trade(reference_trade or {}, current_stock, technical_row)
                change["recommendedSellPrice"] = recommended_sell_price_for_trade(
                    added_trade,
                    current_stock,
                    technical_row,
                )
                change["entryNote"] = buy_entry_note(
                    old_opinion=old_opinion,
                    previous_trade_rows=previous_ticker_trades,
                    current_trade_rows=current_ticker_trades,
                    added_trades=added_for_ticker,
                )
            elif holding_open:
                change["entryNote"] = "보유 유지 — 추가 슬롯 없음"
            else:
                change["recommendedSellPrice"] = recommended_sell_price_for_trade(
                    added_trade or {},
                    current_stock,
                    technical_row,
                )
                change["entryNote"] = buy_entry_note(
                    old_opinion=old_opinion,
                    previous_trade_rows=previous_ticker_trades,
                    current_trade_rows=current_ticker_trades,
                    added_trades=added_for_ticker,
                )
            attach_allocation_fields(change, added_trade, current_stock, technical_row)
            buy_transition_tickers.add(normalized_ticker)
        reference_trade = next((row for row in reversed(current_ticker_trades) if row.get("status") in {"보유 중", "매수 보류"}), None)
        if reference_trade is None and current_ticker_trades:
            reference_trade = current_ticker_trades[-1]
        attach_deferred_note(change, reference_trade or (previous_ticker_trades[-1] if previous_ticker_trades else {}))
        changes.append(change)

    for trade in added_open_trades(previous_trade_rows, current_trade_rows):
        ticker = trade_ticker(trade)
        if not ticker or ticker in buy_transition_tickers:
            continue
        current_stock = current.get(ticker)
        previous_stock = previous.get(ticker) or {**(current_stock or {}), "opinion": "관망"}
        if not current_stock:
            continue
        current_opinion = str(current_stock.get("opinion") or "").strip()
        previous_opinion = str(previous_stock.get("opinion") or "").strip()
        if current_opinion != "매수":
            continue
        previous_trade_rows_for_ticker = previous_trades_by_ticker.get(ticker, [])
        current_trade_rows_for_ticker = current_trades_by_ticker.get(ticker, [])
        is_additional_buy = previous_opinion == "매수" or any(is_open_trade(row) for row in previous_trade_rows_for_ticker)
        if current_opinion == "매수" and previous_opinion != "매수" and not is_additional_buy:
            continue
        technical_row = technical_rows.get(ticker, {})
        change = {
            "ticker": ticker,
            "name": current_stock.get("name") or trade.get("name") or ticker,
            "from": "매수" if is_additional_buy else (previous_opinion if previous_opinion in VALID_OPINIONS else "관망"),
            "to": "매수",
            "price": current_stock.get("currentPrice") or trade.get("currentPrice") or "-",
            "valuation": current_stock.get("valuation") or "-",
            "industry": current_stock.get("industry") or "-",
            "strategies": current_stock.get("strategies") or [],
            "signalUpdatedAt": current_stock.get("updatedAt") or technical_row.get("updatedAt") or "",
            "reason": buy_reason_for_trade(trade, current_stock, technical_row),
            "recommendedSellPrice": recommended_sell_price_for_trade(trade, current_stock, technical_row),
            "entryNote": buy_entry_note(
                old_opinion="매수" if is_additional_buy else "관망",
                previous_trade_rows=previous_trade_rows_for_ticker,
                current_trade_rows=current_trade_rows_for_ticker,
                added_trades=added_trades_by_ticker.get(ticker, []),
            ),
        }
        attach_allocation_fields(change, trade, current_stock, technical_row)
        if is_additional_buy:
            change["fromLabel"] = "매수(보유중)"
            change["toLabel"] = "추가 매수"
        changes.append(change)
    return dedupe_buy_changes_by_ticker(changes)


def dedupe_buy_changes_by_ticker(changes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep one buy/add-buy notification per ticker per refresh."""
    grouped: dict[str, list[dict[str, Any]]] = {}
    order: list[str] = []
    for change in changes:
        if str(change.get("to") or "").strip() != "매수":
            key = f"__other__{len(order)}"
            grouped.setdefault(key, []).append(change)
            order.append(key)
            continue
        ticker = str(change.get("ticker") or "").strip().upper()
        if ticker not in grouped:
            order.append(ticker)
            grouped[ticker] = []
        grouped[ticker].append(change)

    deduped: list[dict[str, Any]] = []
    for key in order:
        items = grouped[key]
        if len(items) == 1:
            deduped.append(items[0])
            continue
        if key.startswith("__other__"):
            deduped.extend(items)
            continue
        primary = dict(items[0])
        if len(items) > 1:
            slot_note = f"동시 {len(items)}개 슬롯"
            existing = str(primary.get("entryNote") or "").strip()
            primary["entryNote"] = f"{existing} · {slot_note}" if existing else slot_note
        deduped.append(primary)
    return deduped


def dedupe_exit_changes_by_ticker(changes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep one exit notification per ticker when multiple slots close together."""
    grouped: dict[str, list[dict[str, Any]]] = {}
    order: list[str] = []
    for change in changes:
        ticker = str(change.get("ticker") or "").strip().upper()
        if ticker not in grouped:
            order.append(ticker)
            grouped[ticker] = []
        grouped[ticker].append(change)

    deduped: list[dict[str, Any]] = []
    for ticker in order:
        items = grouped[ticker]
        if len(items) == 1:
            deduped.append(items[0])
            continue
        primary = dict(items[0])
        returns: list[float] = []
        for item in items:
            try:
                returns.append(float(item.get("returnPct", 0)))
            except (TypeError, ValueError):
                continue
        if returns:
            primary["returnPct"] = sum(returns) / len(returns)
            result_text = f"{primary['returnPct']:+.2f}%"
            buy_price = primary.get("buyPrice") or "-"
            buy_date = primary.get("buyDate") or "-"
            primary["entryNote"] = f"{len(items)}개 슬롯 청산 · 진입가 {buy_price} ({buy_date}) · 평균 수익률 {result_text}"
        else:
            primary["entryNote"] = f"{len(items)}개 슬롯 청산"
        deduped.append(primary)
    return deduped


def exit_change_from_trade(
    current: dict[str, Any],
    previous_trade: dict[str, Any] | None = None,
) -> dict[str, Any]:
    previous_trade = previous_trade or {}
    fallback_ticker = str(current.get("ticker") or previous_trade.get("ticker") or "-")
    current_status = str(current.get("status") or "").strip()
    result = current.get("returnPct", 0)
    try:
        result_text = f"{float(result):+.2f}%"
    except (TypeError, ValueError):
        result_text = str(result or "-")
    buy_price = current.get("buyPrice") or previous_trade.get("buyPrice") or "-"
    buy_date = current.get("buyDate") or previous_trade.get("buyDate") or "-"
    strategy = current.get("strategy") or previous_trade.get("strategy") or "-"
    try:
        return_pct_value = float(result)
    except (TypeError, ValueError):
        return_pct_value = None
    exit_reason = format_sell_opinion_reason(
        str(current.get("exitReason") or current_status or "시스템 매도"),
        strategy_code(strategy),
        return_pct_value,
        trade=current,
    )
    change = {
        "ticker": current.get("ticker") or fallback_ticker,
        "name": current.get("name") or previous_trade.get("name") or fallback_ticker,
        "from": "보유 중",
        "to": "매도",
        "price": current.get("sellPrice") or current.get("currentPrice") or "-",
        "buyPrice": buy_price,
        "returnPct": current.get("returnPct", 0),
        "strategy": strategy,
        "reason": exit_reason,
        "entryNote": f"진입가 {buy_price} ({buy_date}) · 수익률 {result_text}",
        "status": current_status,
    }
    attach_deferred_note(change, previous_trade)
    attach_deferred_note(change, current)
    return change


def trade_exit_changes(previous_path: Path, current_path: Path) -> list[dict[str, Any]]:
    previous = {
        trade_key(row): row
        for row in trade_rows(previous_path)
        if str(row.get("status") or "") in {"보유 중", "매수 보류"}
    }
    changes: list[dict[str, Any]] = []
    for current in trade_rows(current_path):
        key = trade_key(current)
        previous_trade = previous.get(key)
        if not previous_trade:
            continue
        if str(current.get("status") or "").strip() in {"보유 중", "매수 보류"}:
            continue
        changes.append(exit_change_from_trade(current, previous_trade))
    return dedupe_exit_changes_by_ticker(changes)


def supabase_request(path: str) -> list[dict[str, Any]]:
    supabase_url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    service_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not supabase_url or not service_key:
        return []

    request = urllib.request.Request(
        supabase_url + path,
        headers={
            "apikey": service_key,
            "Authorization": f"Bearer {service_key}",
            "Accept": "application/json",
        },
    )
    for attempt in range(1, SUPABASE_MAX_ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = json.loads(response.read().decode("utf-8"))
            return payload if isinstance(payload, list) else []
        except urllib.error.HTTPError as error:
            if error.code not in SUPABASE_RETRY_STATUS_CODES or attempt == SUPABASE_MAX_ATTEMPTS:
                raise
            delay = min(2 ** (attempt - 1), 4)
            print(f"Supabase request returned HTTP {error.code}; retrying in {delay}s ({attempt}/{SUPABASE_MAX_ATTEMPTS - 1}).")
            time.sleep(delay)
        except urllib.error.URLError as error:
            if attempt == SUPABASE_MAX_ATTEMPTS:
                raise
            delay = min(2 ** (attempt - 1), 4)
            print(f"Supabase request failed ({error.reason}); retrying in {delay}s ({attempt}/{SUPABASE_MAX_ATTEMPTS - 1}).")
            time.sleep(delay)

    raise RuntimeError("Supabase request retry loop ended unexpectedly")


def normalize_investment_type(value: Any) -> str:
    # Apply the same effective profile as the UI, including admins and unmigrated accounts.
    if SWING_MAINTENANCE:
        return "long_term"
    # 온보딩 기본값이 가치투자(long_term)이므로 미설정/비정상 값은 long_term으로 본다.
    return "swing" if value == "swing" else "long_term"


def load_recipients() -> list[Recipient]:
    try:
        settings_rows = supabase_request("/rest/v1/user_settings?select=owner_id,notification_preferences,investment_type")
    except urllib.error.HTTPError as exc:
        # investment_type 컬럼이 적용되지 않은 환경에서는 해당 컬럼 없이 조회하고 기본값(long_term)을 사용한다.
        if exc.code != 400:
            raise
        print("user_settings.investment_type lookup failed (400); retrying without the column.")
        settings_rows = supabase_request("/rest/v1/user_settings?select=owner_id,notification_preferences")
    profile_rows = supabase_request("/rest/v1/profiles?select=id,email,is_admin")
    profiles = {row.get("id"): row for row in profile_rows}
    try:
        integration_rows = supabase_request(
            "/rest/v1/notification_integrations?provider=eq.slack&select=owner_id,webhook_url,channel_name"
        )
    except Exception as exc:
        print(f"Slack integration lookup skipped: {exc}")
        integration_rows = []
    slack_integrations = {
        str(row.get("owner_id") or ""): row
        for row in integration_rows
        if row.get("webhook_url")
    }
    recipients: list[Recipient] = []

    for row in settings_rows:
        prefs = row.get("notification_preferences") if isinstance(row.get("notification_preferences"), dict) else {}
        profile = profiles.get(row.get("owner_id"), {})
        fallback_email = str(profile.get("email") or "").strip()
        target_email = str(prefs.get("recipientEmail") or fallback_email).strip()
        owner_id = str(row.get("owner_id") or "")
        slack_integration = slack_integrations.get(owner_id, {})
        slack_webhook_url = str(slack_integration.get("webhook_url") or "").strip()
        if not target_email and not slack_webhook_url:
            continue
        recipients.append(Recipient(
            owner_id=owner_id,
            email=target_email,
            is_admin=profile.get("is_admin") is True,
            preferences=prefs,
            slack_webhook_url=slack_webhook_url,
            slack_channel_name=str(slack_integration.get("channel_name") or "").strip(),
            investment_type=normalize_investment_type(row.get("investment_type")),
        ))
    return dedupe_recipients(recipients)


def fallback_admin_recipients() -> list[Recipient]:
    emails = [
        email.strip()
        for email in os.environ.get("ADMIN_EMAILS", "").split(",")
        if email.strip()
    ]
    return [Recipient(owner_id="", email=email, is_admin=True, preferences={}) for email in emails]


def load_watchlists() -> dict[str, set[str]]:
    rows = supabase_request("/rest/v1/watchlists?select=owner_id,scope,tickers")
    result: dict[str, set[str]] = {}
    operator_tickers: set[str] = set()

    for row in rows:
        tickers = {
            str(ticker or "").strip().upper()
            for ticker in row.get("tickers") or []
            if str(ticker or "").strip()
        }
        if not tickers:
            continue
        if row.get("scope") == "operator":
            operator_tickers.update(tickers)
            continue
        owner_id = str(row.get("owner_id") or "")
        if owner_id:
            result.setdefault(owner_id, set()).update(tickers)

    if operator_tickers:
        result[""] = operator_tickers
    return result


def watchlist_tickers_for_recipient(
    recipient: Recipient,
    watchlists: dict[str, set[str]],
    *,
    admin_uses_operator: bool = False,
) -> set[str]:
    if admin_uses_operator and recipient.is_admin:
        return watchlists.get("", set())
    return watchlists.get(recipient.owner_id, set())


def dedupe_recipients(recipients: list[Recipient]) -> list[Recipient]:
    seen: set[str] = set()
    result: list[Recipient] = []
    for recipient in recipients:
        key = recipient.owner_id or recipient.email.lower() or recipient.slack_webhook_url
        if key in seen:
            continue
        seen.add(key)
        result.append(recipient)
    return result


def enabled(recipient: Recipient, key: str, *, default: bool = True) -> bool:
    # Swing recording continues independently; suppress its delivery during maintenance.
    if SWING_MAINTENANCE and recipient.investment_type == "swing" and key == "opinionChangeEmail":
        return False
    value = recipient.preferences.get(key)
    return value if isinstance(value, bool) else default


def delivery_channel(recipient: Recipient) -> str:
    requested = str(recipient.preferences.get("notificationChannel") or "email").strip()
    return "slack" if requested == "slack" else "email"


def smtp_port() -> int:
    raw_port = os.environ.get("SMTP_PORT", "").strip()
    if not raw_port:
        return 465
    try:
        return int(raw_port)
    except ValueError as exc:
        raise RuntimeError("SMTP_PORT는 숫자여야 합니다.") from exc


def email_sender() -> tuple[str, str]:
    smtp_user = os.environ.get("SMTP_USER", "").strip()
    from_email = os.environ.get("SMTP_FROM", smtp_user).strip()
    from_name = os.environ.get("SMTP_FROM_NAME", "공수성가").strip()
    if not from_email:
        raise RuntimeError("SMTP_FROM 설정이 필요합니다.")
    return from_email, from_name


def masked_email(value: str) -> str:
    local, sep, domain = value.partition("@")
    if not sep:
        return "***"
    visible = local[:2] if len(local) > 2 else local[:1]
    return f"{visible}***@{domain}"


def send_smtp_email(to_email: str, subject: str, html_body: str) -> str:
    smtp_user = os.environ.get("SMTP_USER", "").strip()
    smtp_password = os.environ.get("SMTP_PASSWORD", "").strip()
    smtp_host = (os.environ.get("SMTP_HOST") or "smtp.gmail.com").strip()
    port = smtp_port()
    from_email, from_name = email_sender()

    if not smtp_user or not smtp_password:
        raise RuntimeError("SMTP_USER, SMTP_PASSWORD 설정이 필요합니다.")

    message = MIMEMultipart("alternative")
    message["Subject"] = subject
    message["From"] = f"{from_name} <{from_email}>"
    message["To"] = to_email
    message.attach(MIMEText(html_body, "html", "utf-8"))

    context = ssl.create_default_context()
    if port == 465:
        with smtplib.SMTP_SSL(smtp_host, port, context=context, timeout=30) as server:
            server.login(smtp_user, smtp_password)
            refused = server.sendmail(from_email, [to_email], message.as_string())
        return f"smtp accepted; refused={len(refused)}"

    with smtplib.SMTP(smtp_host, port, timeout=30) as server:
        server.starttls(context=context)
        server.login(smtp_user, smtp_password)
        refused = server.sendmail(from_email, [to_email], message.as_string())
    return f"smtp accepted; refused={len(refused)}"


def send_brevo_email(to_email: str, subject: str, html_body: str) -> str:
    api_key = os.environ.get("BREVO_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("BREVO_API_KEY 설정이 필요합니다.")

    from_email, from_name = email_sender()
    payload = {
        "sender": {"email": from_email, "name": from_name},
        "to": [{"email": to_email}],
        "subject": subject,
        "htmlContent": html_body,
    }
    request = urllib.request.Request(
        "https://api.brevo.com/v3/smtp/email",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "accept": "application/json",
            "api-key": api_key,
            "content-type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read().decode("utf-8", errors="replace")
            if response.status >= 300:
                raise RuntimeError(f"Brevo email request failed with {response.status}.")
            try:
                payload = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                payload = {}
            message_id = str(payload.get("messageId") or "").strip()
            return f"brevo accepted; messageId={message_id or '-'}"
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Brevo email request failed with HTTP {exc.code}: {detail}") from exc


def html_to_text(html_body: str) -> str:
    text = str(html_body or "")
    text = re.sub(r"(?i)<br\s*/?>", "\n", text)
    text = re.sub(r"(?i)</(p|div|li|h[1-6])>", "\n", text)
    text = re.sub(r"<[^>]+>", "", text)
    text = html.unescape(text)
    lines = [line.strip() for line in text.splitlines()]
    compact_lines: list[str] = []
    blank = False
    for line in lines:
        if not line:
            if not blank:
                compact_lines.append("")
            blank = True
            continue
        compact_lines.append(line)
        blank = False
    return "\n".join(compact_lines).strip()


def slack_message_payload(subject: str, html_body: str) -> dict[str, Any]:
    text = f"*{subject}*\n{html_to_text(html_body)}".strip()
    if len(text) > 3500:
        text = text[:3490].rstrip() + "\n..."

    body_text = html_to_text(html_body)
    if len(body_text) > 2900:
        body_text = body_text[:2890].rstrip() + "\n..."
    blocks: list[dict[str, Any]] = [
        {"type": "section", "text": {"type": "mrkdwn", "text": f"*{subject}"}},
        {"type": "section", "text": {"type": "mrkdwn", "text": body_text or "내용이 없습니다."}},
    ]
    actions = []
    for href, label in re.findall(r'<a\s+[^>]*href=["\']([^"\']+)["\'][^>]*>(.*?)</a>', html_body, flags=re.IGNORECASE | re.DOTALL):
        label_text = html.unescape(re.sub(r"<[^>]+>", "", label)).strip()
        if href and label_text:
            actions.append({"type": "button", "text": {"type": "plain_text", "text": label_text[:75]}, "url": html.unescape(href)})
    if actions:
        blocks.append({"type": "actions", "elements": actions[:5]})
    return {"text": text, "blocks": blocks}


def send_slack_message(webhook_url: str, subject: str, html_body: str) -> None:
    if not webhook_url:
        raise RuntimeError("Slack webhook URL이 설정되지 않았습니다.")
    request = urllib.request.Request(
        webhook_url,
        data=json.dumps(slack_message_payload(subject, html_body), ensure_ascii=False).encode("utf-8"),
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        if response.status >= 300:
            raise RuntimeError(f"Slack webhook request failed with {response.status}.")


def send_email(to_email: str, subject: str, html_body: str) -> str:
    provider = os.environ.get("EMAIL_PROVIDER", "").strip().lower() or "smtp"
    try:
        attempts = int(os.environ.get("EMAIL_SEND_ATTEMPTS", "3"))
    except ValueError:
        attempts = 3
    attempts = max(1, attempts)

    for attempt in range(1, attempts + 1):
        try:
            if provider == "smtp":
                return send_smtp_email(to_email, subject, html_body)
            if provider == "brevo":
                return send_brevo_email(to_email, subject, html_body)
            raise RuntimeError(f"지원하지 않는 EMAIL_PROVIDER입니다: {provider}")
        except Exception as exc:
            message = str(exc)
            is_config_error = any(
                marker in message
                for marker in (
                    "설정이 필요합니다",
                    "숫자여야 합니다",
                    "지원하지 않는 EMAIL_PROVIDER",
                    "BREVO_API_KEY 설정",
                )
            )
            if is_config_error or attempt == attempts:
                raise
            wait_seconds = min(2 ** attempt, 10)
            print(f"Email send failed for {to_email}; retrying in {wait_seconds}s ({attempt}/{attempts}): {exc}")
            time.sleep(wait_seconds)


def send_notification(recipient: Recipient, subject: str, html_body: str) -> str:
    if delivery_channel(recipient) == "slack":
        send_slack_message(recipient.slack_webhook_url, subject, html_body)
        print(f"Notification sent via slack to owner={recipient.owner_id or '-'} channel={recipient.slack_channel_name or '-'}")
        return "slack"

    if not recipient.email:
        raise RuntimeError("이메일 수신처가 없어 알림을 보낼 수 없습니다.")
    detail = send_email(recipient.email, subject, html_body)
    print(f"Notification sent via email to {masked_email(recipient.email)} ({detail})")
    return "email"


def base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def unsubscribe_secret() -> str:
    return (os.environ.get("NOTIFICATION_UNSUBSCRIBE_SECRET") or os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or "").strip()


def web_app_url() -> str:
    return (
        os.environ.get("WEB_APP_URL")
        or os.environ.get("APP_URL")
        or os.environ.get("SITE_URL")
        or ""
    ).strip().rstrip("/")


def settings_url() -> str:
    base_url = web_app_url()
    return f"{base_url}/#home?settings=notifications" if base_url else ""


def unsubscribe_token(recipient: Recipient, preference_key: str) -> str:
    secret = unsubscribe_secret()
    if not secret or not recipient.owner_id:
        return ""
    payload = {
        "ownerId": recipient.owner_id,
        "email": recipient.email.lower(),
        "key": preference_key,
        "exp": int((datetime.now().astimezone() + timedelta(days=365)).timestamp()),
    }
    encoded_payload = base64url(json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8"))
    signature = hmac.new(secret.encode("utf-8"), encoded_payload.encode("ascii"), hashlib.sha256).digest()
    return f"{encoded_payload}.{base64url(signature)}"


def notification_preference_label(preference_key: str) -> str:
    labels = {
        "opinionChangeEmail": "투자의견 변경 알림",
        "fear3Email": "시장 공포 3점 이상 알림",
        "fear5Email": "시장 공포 5점 알림",
        "greed3Email": "시장 탐욕 3점 이상 알림",
        "greed4Email": "시장 탐욕 4점 이상 알림",
        "greed5Email": "시장 탐욕 5점 알림",
        "nasdaqPeakEmail": "나스닥 고점 과열 알림",
        "nasdaqWarnEmail": "나스닥 과열 청산선 근접 경고",
        "weeklyTrendReport": "주간 트렌드 리포트",
        "earningsDayBefore": "실적발표 전날 알림",
        "adminAutoUpdateFailureEmail": "자동 업데이트 실패 알림",
    }
    return labels.get(preference_key, "이 알림")


ALERT_FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI','Apple SD Gothic Neo','Noto Sans KR',Arial,sans-serif"


def append_notification_footer(html_body: str, recipient: Recipient, preference_key: str) -> str:
    base_url = web_app_url()
    account_url = settings_url()
    unsubscribe_url = ""
    token = unsubscribe_token(recipient, preference_key)
    if token and base_url:
        unsubscribe_url = f"{base_url}/api/notifications/unsubscribe?token={urllib.parse.quote(token)}"
    if not unsubscribe_url and not account_url:
        return html_body

    label = html.escape(notification_preference_label(preference_key))
    links = []
    if unsubscribe_url:
        links.append(f'<a href="{html.escape(unsubscribe_url)}" style="color:#a8a29e;text-decoration:underline;">{label} 끄기</a>')
    if account_url:
        links.append(f'<a href="{html.escape(account_url)}" style="color:#a8a29e;text-decoration:underline;">알림 설정 열기</a>')
    return html_body + f"""
    <div style="font-family:{ALERT_FONT};max-width:640px;margin-top:16px;padding-top:12px;border-top:1px solid #f0eeeb;color:#a8a29e;font-size:12px;line-height:1.6;">
      이 메일은 계정 알림 설정에 따라 발송되었습니다.<br>
      {' · '.join(links)}
    </div>
    """


def list_text(values: list[str]) -> str:
    return ", ".join(values) if values else "없음"


def first_text(*values: Any) -> str:
    for value in values:
        if isinstance(value, list) and value:
            value = value[0]
        text = str(value or "").strip()
        if text and text != "-":
            return text
    return "-"


def tech_text(row: dict[str, Any], *keys: str) -> str:
    return first_text(*(row.get(key) for key in keys))


def strategy_code(value: Any) -> str:
    from calculator.rules import normalize_strategy_code

    return normalize_strategy_code(value) or ""


STRATEGY_LABELS = {
    "1": "1. 시장 공포 저점 진입",
    "2": "2. 상승 추세 이평선 눌림목",
    "3": "3. 정상장 볼린저 워시아웃",
    "4": "4. 장기선 아래 반등 초입",
    "5": "5. 저항선 돌파 후 눌림",
    "6": "6. 하락 추세 이탈 시도",
    "7": "7. 이평선 눌림 반등",
}


def parse_metric_number(value: Any) -> float | None:
    text = str(value or "").strip()
    if not text or text == "-":
        return None
    cleaned = re.sub(r"[^0-9.+\-]", "", text.replace(",", ""))
    if cleaned in {"", "-", "+", ".", "+.", "-."}:
        return None
    try:
        parsed = float(cleaned)
    except ValueError:
        return None
    return parsed if parsed == parsed else None


def format_target_price(reference: Any, price: float) -> str:
    text = str(reference or "").strip()
    if "₩" in text:
        return f"₩{round(price):,}"
    return f"${price:,.2f}"


def strategy_target_pct(code: str) -> float | None:
    value = STRATEGY_RULES.get(f"TARGET_PCT_{code}")
    return float(value) if isinstance(value, (int, float)) else None


def recommended_sell_price_for_trade(
    trade: dict[str, Any],
    stock: dict[str, Any],
    technical_row: dict[str, Any],
) -> str:
    code = strategy_code(trade.get("strategy"))
    if not code:
        codes = buy_strategy_codes(stock, technical_row)
        code = codes[0] if codes else ""
    target_pct = strategy_target_pct(code)
    entry_price_text = first_text(
        trade.get("buyPrice"),
        stock.get("currentPrice"),
        technical_row.get("현재가"),
    )
    entry_price = parse_metric_number(entry_price_text)
    if target_pct is None or target_pct <= 0 or entry_price is None:
        return "-"
    return format_target_price(entry_price_text, entry_price * (1 + target_pct))


def stop_guidance_for_change(
    change: dict[str, Any],
    stock: dict[str, Any],
    technical_row: dict[str, Any],
) -> tuple[str, float | None]:
    codes = buy_strategy_codes(stock, technical_row)
    code = strategy_code(change.get("strategy")) or (codes[0] if codes else "")
    trend_signal = technical_row.get("trendSignal") if isinstance(technical_row.get("trendSignal"), dict) else {}
    support_stop = parse_metric_number(
        change.get("supportStopPrice")
        or technical_row.get("supportStopPrice")
        or trend_signal.get("stopPrice")
        or stock.get("supportStopPrice")
    )
    entry_price_text = first_text(change.get("price"), stock.get("currentPrice"), technical_row.get("현재가"))
    entry_price = parse_metric_number(entry_price_text)
    if code in {"3", "6"} and support_stop is not None:
        risk_pct = (
            max(0.0, (entry_price - support_stop) / entry_price * 100)
            if entry_price and support_stop < entry_price
            else None
        )
        return f"{format_target_price(entry_price_text, support_stop)} (고정 지지선)", risk_pct

    stop_pct_by_strategy = {
        "1": 30.0,
        "2": 30.0,
        "3": 25.0,
        "4": 30.0,
        "5": 8.0,
    }
    stop_pct = stop_pct_by_strategy.get(code)
    if stop_pct is None:
        return "-", None
    if entry_price is None:
        return f"-{stop_pct:.0f}%", stop_pct
    stop_price = entry_price * (1 - stop_pct / 100)
    label = "비상손절" if code in {"1", "2", "3", "4"} else "고정손절"
    return f"{format_target_price(entry_price_text, stop_price)} (-{stop_pct:.0f}% {label})", stop_pct


def enrich_swing_change_risk(
    change: dict[str, Any],
    stock: dict[str, Any],
    technical_row: dict[str, Any],
    open_trades: list[dict[str, Any]],
    stocks_by_ticker: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    enriched = dict(change)
    target_opinion = str(enriched.get("to") or "")
    ticker = str(enriched.get("ticker") or "").strip().upper()
    reference_trade = next((trade for trade in reversed(open_trades) if trade_ticker(trade) == ticker), {})
    attach_deferred_note(enriched, reference_trade)
    is_held = any(trade_ticker(trade) == ticker and is_open_trade(trade) for trade in open_trades)
    if target_opinion == "관망":
        if is_held:
            enriched["actionLabel"] = "기존 보유 유지 · 신규·추가매수 없음"
        elif any(trade_ticker(trade) == ticker and trade.get('status') == '매수 보류' for trade in open_trades):
            enriched['actionLabel'] = '관망 · 신규·추가매수 없음'
        return enriched
    if target_opinion == "매도":
        enriched["actionLabel"] = "매도"
        return enriched
    if target_opinion != "매수":
        return enriched
    account_trade = next((trade for trade in reversed(open_trades)
        if trade_ticker(trade) == ticker and trade.get('allocationSource') == 'account'), None)
    entry_note = str(enriched.get("entryNote") or "")
    if account_trade is not None:
        enriched.update({key: account_trade.get(key) for key in ('allocationStatus', 'allocationReason',
            'recommendedAllocationPercent', 'riskGroup', 'investmentAmount')})
        if account_trade.get('status') == '매수 보류':
            enriched['actionLabel'] = '매수'
        elif entry_note.startswith('보유 유지'):
            enriched['actionLabel'] = '추가매수 없음 · 기존 보유 유지'
        else:
            enriched['actionLabel'] = f"매수 배정 {account_trade.get('investmentAmount', 0):,.0f}원"
    elif entry_note.startswith("보유 유지"):
        enriched["actionLabel"] = "추가매수 없음 · 기존 보유 유지"
    else:
        prior_open = [trade for trade in open_trades if trade_ticker(trade) != ticker]
        decision = swing_entry_decision(stock, prior_open, stocks_by_ticker)
        enriched.update(decision)
        if decision["allocationStatus"] == "진입 가능":
            enriched["actionLabel"] = f"계좌의 {decision['recommendedAllocationPercent']:.0f}%까지 매수"
        elif decision["allocationStatus"] == "보유":
            enriched["actionLabel"] = "추가매수 없음 · 기존 보유 유지"
        else:
            enriched["actionLabel"] = "매수"
            attach_deferred_note(enriched, decision)
    if enriched.get("allocationStatus") != "진입 가능":
        return enriched
    stop_guidance, stop_risk_pct = stop_guidance_for_change(enriched, stock, technical_row)
    enriched["stopGuidance"] = stop_guidance
    allocation_pct = enriched.get("recommendedAllocationPercent")
    if isinstance(allocation_pct, (int, float)) and stop_risk_pct is not None:
        enriched["maxAccountLossPercent"] = float(allocation_pct) * stop_risk_pct / 100
    return enriched


def metric_number(row: dict[str, Any], *keys: str) -> float | None:
    for key in keys:
        parsed = parse_metric_number(row.get(key))
        if parsed is not None:
            return parsed
    return None


def metric_label(row: dict[str, Any], *keys: str) -> str:
    return tech_text(row, *keys)


def strategy_values(value: Any) -> list[str]:
    if isinstance(value, list):
        values = value
    else:
        values = str(value or "").replace("/", ",").split(",")
    return [str(item or "").strip() for item in values if str(item or "").strip()]


def buy_strategy_codes(stock: dict[str, Any], technical_row: dict[str, Any]) -> list[str]:
    values = (
        strategy_values(technical_row.get("entrySignalCodes"))
        + strategy_values(stock.get("strategies"))
        + strategy_values(technical_row.get("진입 전략"))
        + strategy_values(technical_row.get("entryStrategy"))
        + strategy_values(technical_row.get("entrySignals"))
    )
    codes: list[str] = []
    for value in values:
        code = strategy_code(value)
        if code and code not in codes:
            codes.append(code)
    return codes


def strategy_label(code: str, stock: dict[str, Any], technical_row: dict[str, Any]) -> str:
    for value in (
        strategy_values(stock.get("strategies"))
        + strategy_values(technical_row.get("진입 전략"))
        + strategy_values(technical_row.get("entryStrategy"))
        + strategy_values(technical_row.get("entrySignals"))
    ):
        if strategy_code(value) == code:
            return value
    return STRATEGY_LABELS.get(code, "매수 조건 충족")


def buy_reason_detail(code: str, stock: dict[str, Any], technical_row: dict[str, Any]) -> str:
    price = first_text(stock.get("currentPrice"), technical_row.get("현재가"))
    ma200 = tech_text(technical_row, "200일 이동평균선", "MA200", "ma200")
    rsi = tech_text(technical_row, "RSI (D)", "RSI")
    cci = tech_text(technical_row, "CCI (D)", "CCI")
    ma20 = tech_text(technical_row, "20일 이동평균선", "MA20", "ma20")
    ma60 = tech_text(technical_row, "60일 이동평균선", "MA60", "ma60")
    lr_trendline = tech_text(technical_row, "120일 저가 회귀 추세선", "LR추세선", "lrTrendline")

    pct_b_low = tech_text(technical_row, "볼린저밴드 %B (저가)", "저가%B", "pctBLow")
    if code == "1":
        return f"현재가 {price} / MA200 {ma200} | RSI {rsi} / CCI {cci} | LR추세선 {lr_trendline}"
    if code == "2":
        return f"현재가 {price} / MA20 {ma20} / MA60 {ma60} / MA200 {ma200} | RSI {rsi}"
    if code == "3":
        return f"현재가 {price} / MA200 {ma200} | RSI {rsi} | 저가%B {pct_b_low} (스윙 전용)"
    if code == "4":
        macd = tech_text(technical_row, "MACD Hist (D)", "MACD Hist", "macdHist")
        return f"현재가 {price} / MA200 {ma200} | MACD Hist {macd} (스윙 전용)"
    if code == "5":
        return f"현재가 {price} | 저항선 돌파 후 10거래일 내 눌림 지지 확인 / -8% 손절 / 최대 60거래일 (스윙 전용)"
    if code == "6":
        return f"현재가 {price} | 하락 추세 이탈 시도 / 지지선 손절까지 8% 이내 / +12% 익절 (스윙 전용)"
    return f"현재가 {price} / MA200 {ma200}"


def buy_reason(stock: dict[str, Any], technical_row: dict[str, Any]) -> str:
    codes = buy_strategy_codes(stock, technical_row)
    if not codes:
        return f"매수 조건 충족 — {buy_reason_detail('', stock, technical_row)}"

    reasons = [
        f"{strategy_label(code, stock, technical_row)} — {buy_reason_detail(code, stock, technical_row)}"
        for code in codes
    ]
    if len(reasons) == 1:
        return reasons[0]
    return "동시 충족 전략 " + str(len(reasons)) + "개\n- " + "\n- ".join(reasons)


def change_strategy_code(previous_stock: dict[str, Any], current_stock: dict[str, Any], technical_row: dict[str, Any]) -> str:
    values = (
        strategy_values(previous_stock.get("strategies"))
        + strategy_values(current_stock.get("strategies"))
        + strategy_values(technical_row.get("entryStrategy"))
        + strategy_values(technical_row.get("entrySignals"))
        + strategy_values(technical_row.get("entrySignalCodes"))
        + strategy_values(technical_row.get("진입 전략"))
    )
    for value in values:
        code = strategy_code(value)
        if code:
            return code
    return "1"


def metric_context(current_stock: dict[str, Any], technical_row: dict[str, Any]) -> dict[str, Any]:
    current_price = first_text(current_stock.get("currentPrice"), technical_row.get("현재가"), technical_row.get("currentPrice"))
    context = {
        "price": current_price,
        "price_num": parse_metric_number(current_price),
        "ma200": metric_label(technical_row, "200일 이동평균선", "MA200", "ma200"),
        "ma200_num": metric_number(technical_row, "200일 이동평균선", "MA200", "ma200"),
        "rsi": metric_label(technical_row, "RSI (D)", "RSI"),
        "rsi_num": metric_number(technical_row, "RSI (D)", "RSI"),
        "cci": metric_label(technical_row, "CCI (D)", "CCI"),
        "cci_num": metric_number(technical_row, "CCI (D)", "CCI"),
        "macd": metric_label(technical_row, "MACD Histogram (D)", "MACD Hist", "macdHist"),
        "macd_num": metric_number(technical_row, "MACD Histogram (D)", "MACD Hist", "macdHist"),
        "pct_b": metric_label(technical_row, "볼린저밴드 %B (종가)", "%B", "pctB"),
        "pct_b_num": metric_number(technical_row, "볼린저밴드 %B (종가)", "%B", "pctB"),
        "pct_b_low": metric_label(technical_row, "볼린저밴드 %B (저가)", "저가%B", "pctBLow"),
        "pct_b_low_num": metric_number(technical_row, "볼린저밴드 %B (저가)", "저가%B", "pctBLow"),
        "ma20": metric_label(technical_row, "20일 이동평균선", "MA20", "ma20"),
        "ma20_num": metric_number(technical_row, "20일 이동평균선", "MA20", "ma20"),
        "ma20_slope": metric_label(technical_row, "MA20 5일 기울기", "ma20Slope5"),
        "ma20_slope_num": metric_number(technical_row, "MA20 5일 기울기", "ma20Slope5"),
        "bb_width": metric_label(technical_row, "볼린저밴드 폭 (D)", "BB폭", "bbWidth"),
        "bb_width_num": metric_number(technical_row, "볼린저밴드 폭 (D)", "BB폭", "bbWidth"),
        "bb_width_avg": metric_label(technical_row, "지난 60일 볼린저밴드 폭 평균", "60일 BB폭", "bbWidthAvg60"),
        "bb_width_avg_num": metric_number(technical_row, "지난 60일 볼린저밴드 폭 평균", "60일 BB폭", "bbWidthAvg60"),
        "vol_ratio": metric_label(technical_row, "거래량비", "Volume Ratio", "거래량 (D)"),
        "vol_ratio20": metric_label(technical_row, "20일 평균 대비 거래량 (D)", "volRatio20"),
        "plus_di": metric_label(technical_row, "+DI (DMI, 14)", "+DI"),
        "plus_di_num": metric_number(technical_row, "+DI (DMI, 14)", "+DI"),
        "minus_di": metric_label(technical_row, "-DI (DMI, 14)", "-DI"),
        "minus_di_num": metric_number(technical_row, "-DI (DMI, 14)", "-DI"),
        "adx": metric_label(technical_row, "ADX (14, D)", "ADX"),
        "low": metric_label(technical_row, "C - Low", "저가"),
        "lr_trendline": metric_label(technical_row, "120일 저가 회귀 추세선", "LR추세선", "lrTrendline"),
    }
    return context


def market_context(technical_row: dict[str, Any]) -> str:
    decision_log = str(technical_row.get("decisionLog") or "")
    for line in decision_log.splitlines():
        if line.startswith("시장 국면:"):
            return line
    return ""


def append_market_context(reason: str, technical_row: dict[str, Any]) -> str:
    return reason


def watch_release_detail(strategy: str, current_stock: dict[str, Any], technical_row: dict[str, Any]) -> str:
    s = STRATEGY_RULES
    c = metric_context(current_stock, technical_row)
    price_num = c["price_num"]
    ma200_num = c["ma200_num"]
    ma20_num = c["ma20_num"]
    rsi_num = c["rsi_num"]
    cci_num = c["cci_num"]

    code = strategy_code(strategy) or strategy

    if code == "1":
        if price_num is not None and ma200_num is not None and price_num >= ma200_num:
            return f"주가가 200일선 위로 회복 (현재가 {c['price']} / MA200 {c['ma200']})"
        if rsi_num is not None and cci_num is not None and rsi_num >= float(s["RSI_MAX"]) and cci_num >= float(s["CCI_MIN"]):
            return f"과매도 해제 (RSI {c['rsi']} / CCI {c['cci']})"
        return f"전략 1 조건 이탈 (현재가 {c['price']} / MA200 {c['ma200']} / RSI {c['rsi']} / CCI {c['cci']})"

    if code == "2":
        if ma20_num is not None and price_num is not None and price_num < ma20_num * float(s.get("MA_RECLAIM_RATIO", 0.995)):
            return f"이평선 회복 실패 (현재가 {c['price']} / MA20 {c['ma20']})"
        return f"전략 2 조건 이탈 (현재가 {c['price']} / MA20 {c['ma20']} / MA200 {c['ma200']})"

    if code == "3":
        if ma200_num is not None and price_num is not None and price_num <= ma200_num:
            return f"MA200 아래로 이탈 (현재가 {c['price']} / MA200 {c['ma200']})"
        return f"전략 3 조건 이탈 (현재가 {c['price']} / MA200 {c['ma200']} / RSI {c['rsi']} / 저가%B {c['pct_b_low']})"

    if code == "4":
        if ma200_num is not None and price_num is not None and price_num >= ma200_num:
            return f"주가가 200일선 위로 회복 (현재가 {c['price']} / MA200 {c['ma200']})"
        return f"전략 4 조건 이탈 (현재가 {c['price']} / MA200 {c['ma200']} / MACD Hist {c['macd']})"

    if code in {"5", "6"}:
        return f"전략 {code} 신규 진입 신호 종료. 보유분은 고정된 손절·익절·시장 청산·보유 기한으로 관리합니다."
    return f"매수 조건 이탈 (현재가 {c['price']} / MA200 {c['ma200']})"


def watch_reason(
    old_opinion: str,
    previous_stock: dict[str, Any],
    current_stock: dict[str, Any],
    technical_row: dict[str, Any],
) -> str:
    if old_opinion == "매수":
        strategy = change_strategy_code(previous_stock, current_stock, technical_row)
        label = STRATEGY_LABELS.get(strategy, "매수 조건")
        detail = watch_release_detail(strategy, current_stock, technical_row)
        return append_market_context(
            f"매수 조건 해제 ({label}) — {detail} (보유 포지션 유지, 매도 조건 계속 추적)",
            technical_row,
        )
    if old_opinion == "매도":
        return "매도 후 대기 완료 → 관망 전환 (재진입 필터 유지)"
    detail = buy_reason_detail("", current_stock, technical_row)
    return f"관망 전환 — 현재 매수/매도 조건 미충족 ({detail})"


def sell_reason(current_stock: dict[str, Any], technical_row: dict[str, Any]) -> str:
    explicit_reason = first_text(
        current_stock.get("opinionReason"),
        technical_row.get("exitReason"),
        technical_row.get("opinionReason"),
        technical_row.get("매도 사유"),
    )
    strategy = first_text(
        current_stock.get("strategy"),
        current_stock.get("entryStrategy"),
        technical_row.get("entryStrategy"),
        *(current_stock.get("strategies") or []),
    )
    return_pct_value = parse_metric_number(current_stock.get("returnPct"))
    if explicit_reason != "-":
        return format_sell_opinion_reason(
            explicit_reason,
            strategy_code(strategy),
            return_pct_value,
            trade=current_stock,
        )
    c = metric_context(current_stock, technical_row)
    return format_sell_opinion_reason(
        f"매도 조건 충족 — 현재가 {c['price']} / MA200 {c['ma200']}",
        strategy_code(strategy),
        return_pct_value,
        trade=current_stock,
    )


def event_watch_name(reason: Any) -> str:
    text = str(reason or "").strip()
    prefix = "이벤트 기간 관망"
    if not text.startswith(prefix):
        return ""
    rest = text[len(prefix):].strip()
    if rest.startswith("(") and rest.endswith(")"):
        return rest[1:-1].strip() or "이벤트"
    return rest.strip("() ") or "이벤트"


def concise_opinion_reason(
    old_opinion: str,
    new_opinion: str,
    previous_stock: dict[str, Any],
    current_stock: dict[str, Any],
    technical_row: dict[str, Any],
) -> str:
    if new_opinion == "매수":
        explicit_reason = first_text(current_stock.get("opinionReason"), technical_row.get("opinionReason"))
        if explicit_reason.startswith("이벤트 종료"):
            return explicit_reason
        reason = buy_reason(current_stock, technical_row)
        event_name = event_watch_name(previous_stock.get("opinionReason"))
        if event_name:
            reason = f"이벤트 종료 ({event_name}) 후 매수 조건 재충족 — {reason}"
        return reason
    if new_opinion == "매도":
        return sell_reason(current_stock, technical_row)
    if new_opinion == "관망":
        explicit_reason = first_text(current_stock.get("opinionReason"), technical_row.get("opinionReason"))
        if old_opinion == "매도":
            return "48시간 대기 종료 · 매수 조건 미충족"
        if explicit_reason != "-":
            return explicit_reason
        return watch_reason(old_opinion, previous_stock, current_stock, technical_row)
    return "-"


def change_reason_html(reason: Any) -> str:
    text = str(reason or "-")
    return html.escape(text).replace("\n", "<br>") or "-"


def change_display_from(change: dict[str, Any]) -> str:
    from_label = str(change.get("fromLabel") or "").strip()
    if from_label:
        return from_label
    if change.get("from") == "매수" and change.get("to") == "매수":
        return "매수(보유중)"
    return str(change.get("from") or "-")


def change_display_to(change: dict[str, Any]) -> str:
    to_label = str(change.get("toLabel") or "").strip()
    if to_label:
        return to_label
    if change.get("from") == "매수" and change.get("to") == "매수":
        return "추가 매수"
    return str(change.get("to") or "-")


def first_metric_number(value: Any) -> float | None:
    match = re.search(r"[+-]?\d+(?:\.\d+)?", str(value or "").replace(",", ""))
    if not match:
        return None
    try:
        return float(match.group(0))
    except ValueError:
        return None


def market_snapshot_map(technical_path: Path = DEFAULT_TECHNICAL) -> dict[str, str]:
    payload = read_json(technical_path)
    rows = payload.get("marketSnapshot") if isinstance(payload, dict) else []
    snapshot: dict[str, str] = {}
    if not isinstance(rows, list):
        return snapshot
    for row in rows:
        if not isinstance(row, list) or len(row) < 2:
            continue
        key = str(row[0] or "").strip()
        if key:
            snapshot[key] = str(row[1] or "").strip()
    return snapshot


def fmt_context_percent(value: float | None) -> str:
    return "데이터 없음" if value is None else f"{value:.2f}%"


def fmt_context_index(value: float | None) -> str:
    return "데이터 없음" if value is None else f"{value:,.2f}"


def build_macro_context_html(technical_path: Path = DEFAULT_TECHNICAL) -> str:
    snapshot = market_snapshot_map(technical_path)
    us10y = first_metric_number(snapshot.get("미국 10년물 금리"))
    dxy = first_metric_number(snapshot.get("달러 인덱스"))
    vix = first_metric_number(snapshot.get("VIX (변동성지수) 당일·전날"))
    qqq_price = first_metric_number(snapshot.get("나스닥 (QQQ, 당일)"))
    qqq_ma60 = first_metric_number(snapshot.get("나스닥 (QQQ, 60일 이동평균선)"))
    tech_weak = qqq_price is not None and qqq_ma60 is not None and qqq_price < qqq_ma60
    nasdaq_status = (
        f"{fmt_context_index(qqq_price)} / 60일선 {fmt_context_index(qqq_ma60)} ({'하회' if tech_weak else '상회'})"
        if qqq_price is not None and qqq_ma60 is not None
        else "데이터 없음"
    )

    active_flags = []
    if us10y is not None and us10y >= 4.2:
        active_flags.append("고금리")
    if dxy is not None and dxy >= 103:
        active_flags.append("강달러")
    if vix is not None and vix >= 20:
        active_flags.append("시장 불안(VIX)")
    if tech_weak:
        active_flags.append("기술주 약세")

    status_line = (
        f'현재 체크 구간: <strong style="color:#c0392b;">{html.escape(" · ".join(active_flags))}</strong>'
        if active_flags
        else '현재 체크 구간: <strong style="color:#27ae60;">해당 없음</strong>'
    )

    return f"""
      <div style="margin:14px 0 0;padding:12px 14px;background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;font-size:13px;line-height:1.55;color:#44403c;">
        <strong>매크로 참고</strong><br>
        단, 고금리(미국 10년물 4.2% 이상), 강달러(달러 인덱스 103 이상), 시장 불안(VIX 20 이상), 기술주 약세(QQQ 60일선 하회) 구간에서는 적자 성장주보다 <strong>실적이 확인되는 종목</strong>을 우선할 것을 권장합니다.<br>
        현재값: 미국 10년물 <strong>{html.escape(fmt_context_percent(us10y))}</strong> · 달러 인덱스 <strong>{html.escape(fmt_context_index(dxy))}</strong> · VIX <strong>{html.escape(fmt_number(vix)) if vix is not None else "데이터 없음"}</strong> · QQQ <strong>{html.escape(nasdaq_status)}</strong><br>
        {status_line}
      </div>
    """


def build_trend_top3_html() -> str:
    trend = latest_market_trend()
    if not trend:
        return ""
    top3 = [rank for rank in market_trend_ranks(trend) if rank["rank"] <= 3]
    if not top3:
        return ""
    rows_html = "".join(
        f"""
        <div style="padding:5px 0;border-bottom:1px solid #e8f0fe;font-size:13px;">
          <span style="color:#3498db;font-weight:bold;min-width:28px;display:inline-block;">{rank['rank']}위</span>
          <strong style="color:#222;">{html.escape(str(rank['sector']))}</strong>
          <span style="color:#666;margin-left:8px;">{html.escape(str(rank['keywords']))}</span>
        </div>
        """
        for rank in top3
    )
    date = str(trend.get("date") or "").strip()
    date_html = f" (기준: {html.escape(date)})" if date else ""
    summary = str(trend.get("summary") or "").strip()
    summary_html = f'<div style="margin-top:8px;font-size:12px;color:#555;">※ {html.escape(summary)}</div>' if summary else ""
    return f"""
      <div style="margin:10px 0 0;padding:12px 14px;background:#f8fafc;border:1px solid #e7e5e4;border-radius:12px;font-size:13px;line-height:1.55;color:#44403c;">
        <strong>이번 주 시장 트렌드 Top 3</strong>{date_html}<br>
        <div style="margin-top:6px;">{rows_html}</div>
        {summary_html}
      </div>
    """


def opinion_email_body(
    changes: list[dict[str, Any]],
    buy_opinions: list[str] | None = None,
    watch_holding_opinions: list[str] | None = None,
    sell_opinions: list[str] | None = None,
    include_sell_summary: bool = True,
    include_recommended_sell_price: bool = True,
) -> str:
    changed_html = []
    sell_opinion_labels = list(sell_opinions or [])
    has_buy_transition = any(
        (change.get("to") == "매수" and (change.get("from") != "매수" or "추가 매수" in change_display_to(change)))
        for change in changes
    )
    for index, change in enumerate(changes, start=1):
        from_label = change_display_from(change)
        to_label = change_display_to(change)
        is_buy = change["to"] == "매수" or "매수" in to_label
        is_sell = change["to"] == "매도" or "매도" in to_label
        if is_sell:
            sell_label = display_stock(change)
            if sell_label not in sell_opinion_labels:
                sell_opinion_labels.append(sell_label)
        border = "#2ecc71" if is_buy else "#e74c3c" if is_sell else "#95a5a6"
        color = "#27ae60" if is_buy else "#c0392b" if is_sell else "#7f8c8d"
        entry_note = str(change.get("entryNote") or "").strip()
        entry_note_html = ""
        if entry_note:
            note_color = "#2980b9" if entry_note == "신규 진입" else "#e67e22" if entry_note.startswith("재진입") else "#7f8c8d"
            entry_note_html = f'<br><span style="font-size:12px;color:{note_color};">{change_reason_html(entry_note)}</span>'
        industry = str(change.get("industry") or "").strip()
        trend_badge = str(change.get("trendBadge") or "").strip()
        recommended_sell_price = str(change.get("recommendedSellPrice") or "").strip()
        recommended_sell_html = (
            f'<br><span style="font-size:13px;">권장 매도가: <strong>{html.escape(recommended_sell_price)}</strong></span>'
            if include_recommended_sell_price and is_buy and recommended_sell_price and recommended_sell_price != "-"
            else ""
        )
        action_label = str(change.get("actionLabel") or "").strip()
        action_html = (
            f'<br><span style="font-size:14px;">권장 행동: <strong>{html.escape(action_label)}</strong></span>'
            if action_label
            else ""
        )
        allocation_note = str(change.get("allocationNote") or "").strip()
        allocation_note_html = (
            f'<br><span style="font-size:12px;color:#78716c;">※ {html.escape(allocation_note)}</span>'
            if allocation_note else ""
        )
        allocation_status = str(change.get("allocationStatus") or "").strip()
        risk_group = str(change.get("riskGroup") or "").strip()
        current_group_pct = change.get("currentRiskGroupPercent")
        post_group_pct = change.get("postRiskGroupPercent")
        allocation_html = ""
        if is_buy and risk_group and allocation_status in {"진입 가능", "매수 보류"}:
            exposure_text = ""
            if isinstance(current_group_pct, (int, float)) and isinstance(post_group_pct, (int, float)):
                current_pct = float(current_group_pct)
                post_pct = float(post_group_pct)
                exposure_text = (
                    f"매수 후 {post_pct:.0f}% / 한도 {RISK_GROUP_MAX_PERCENT:.0f}%"
                    if current_pct == 0
                    else f"현재 {current_pct:.0f}% → 매수 후 {post_pct:.0f}% / 한도 {RISK_GROUP_MAX_PERCENT:.0f}%"
                )
            allocation_html = (
                f'<br><span style="font-size:12px;color:#666;">산업 비중: {html.escape(risk_group)}'
                f'{f" · {html.escape(exposure_text)}" if exposure_text else ""}</span>'

            )
        stop_guidance = str(change.get("stopGuidance") or "").strip()
        max_account_loss = change.get("maxAccountLossPercent")
        stop_html = (
            f'<br><span style="font-size:12px;color:#666;">손절 기준: {html.escape(stop_guidance)}</span>'
            if is_buy and stop_guidance and stop_guidance != "-"
            else ""
        )
        if is_buy and isinstance(max_account_loss, (int, float)):
            stop_html += (
                f'<br><span style="font-size:12px;color:#666;">손절 시 계좌 영향: '
                f'약 -{float(max_account_loss):.1f}%</span>'
            )
        changed_html.append(
            f"""
            <div style="margin:0 0 10px;padding:12px 14px;background:#fafaf9;border:1px solid #f0eeeb;border-left:3px solid {border};border-radius:12px;">
              <div style="font-size:15px;font-weight:700;line-height:1.4;color:#1c1917;">{index}. {html.escape(display_stock(change))}</div>
              <div style="margin-top:4px;font-size:13px;line-height:1.45;color:#78716c;">
                <span>'{html.escape(from_label)}'</span>
                → <strong style="color:{color};">{html.escape(to_label)}</strong>
              </div>
              <div style="margin-top:8px;font-size:13px;line-height:1.55;color:#44403c;">
                이유: {change_reason_html(change.get('reason'))}<br>
                현재가: <strong>{html.escape(str(change.get('price') or '-'))}</strong>
                {action_html}
                {recommended_sell_html}
                {allocation_html}
                {stop_html}
                {entry_note_html}
                {allocation_note_html}
                {f'<br><span style="font-size:12px;color:#78716c;">산업: {html.escape(industry)}</span>' if industry and industry != '-' else ''}
                {f'<br><span style="font-size:12px;color:#c2410c;">{html.escape(trend_badge)}</span>' if trend_badge else ''}
              </div>
            </div>
            """
        )

    macro_context_html = build_macro_context_html() if has_buy_transition else ""
    trend_top3_html = build_trend_top3_html() if has_buy_transition else ""
    sell_summary_html = (
        f'<div style="padding:10px 0;border-top:1px solid #f0eeeb;font-size:13px;line-height:1.5;color:#44403c;"><span style="color:#78716c;">현재 매도 의견 종목:</span> <strong>{html.escape(list_text(sell_opinion_labels))}</strong></div>'
        if include_sell_summary
        else ""
    )
    buy_count = sum(1 for change in changes if change.get("to") == "매수" or "매수" in change_display_to(change))
    sell_count = sum(1 for change in changes if change.get("to") == "매도" or "매도" in change_display_to(change))
    if sell_count and not buy_count:
        accent, pill, pill_bg, pill_color = "#dc2626", "매도", "#fef2f2", "#b91c1c"
    elif buy_count and not sell_count:
        accent, pill, pill_bg, pill_color = "#15803d", "매수", "#f0fdf4", "#166534"
    else:
        accent, pill, pill_bg, pill_color = "#1d4ed8", "의견 변경", "#eff6ff", "#1d4ed8"
    count_label = f"{len(changes)}개 종목"
    content = f"""
            {''.join(changed_html)}
            {macro_context_html}
            {trend_top3_html}
            <div style="margin-top:14px;padding:10px 0;border-top:1px solid #f0eeeb;font-size:13px;line-height:1.5;color:#44403c;"><span style="color:#78716c;">현재 매수 의견 종목:</span> <strong>{html.escape(list_text(buy_opinions or []))}</strong></div>
            <div style="padding:10px 0;border-top:1px solid #f0eeeb;font-size:13px;line-height:1.5;color:#44403c;"><span style="color:#78716c;">보유 중 관망 종목:</span> <strong>{html.escape(list_text(watch_holding_opinions or []))}</strong></div>
            {sell_summary_html}
    """
    return signal_email_layout(
        "투자의견이 변경된 종목이 있습니다.", f"{count_label}의 의견이 바뀌었습니다.",
        content, accent, pill, pill_bg, pill_color,
    )


def signal_email_layout(
    title: str, description: str, content: str,
    accent: str, pill: str, pill_bg: str, pill_color: str,
) -> str:
    kst_label, et_label = now_labels()
    return f"""
    <div style="font-family:{ALERT_FONT};color:#1c1917;max-width:640px;line-height:1.5;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;border-spacing:0;border:1px solid #e7e5e4;border-radius:16px;background:#ffffff;">
        <tr>
          <td height="4" bgcolor="{accent}" style="height:4px;background:{accent};font-size:0;line-height:0;border-radius:16px 16px 0 0;">&nbsp;</td>
        </tr>
        <tr>
          <td style="padding:22px 22px 18px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
              <tr>
                <td style="font-size:13px;font-weight:700;letter-spacing:-0.01em;color:#1d4ed8;">공수성가</td>
                <td align="right">
                  <span style="display:inline-block;background:{pill_bg};color:{pill_color};border-radius:999px;padding:4px 10px;font-size:12px;font-weight:700;line-height:1.4;">{pill}</span>
                </td>
              </tr>
            </table>
            <div style="margin:16px 0 0;font-size:20px;font-weight:700;letter-spacing:-0.02em;line-height:1.35;">{html.escape(title)}</div>
            <div style="margin:8px 0 16px;font-size:14px;line-height:1.55;color:#57534e;">{html.escape(description)}</div>
            {content}
            <div style="margin:12px 0 0;font-size:12px;line-height:1.5;color:#a8a29e;">한국 {html.escape(kst_label)}<br>미 동부 {html.escape(et_label)}</div>
          </td>
        </tr>
      </table>
    </div>
    """


def trade_exit_email_body(changes: list[dict[str, Any]]) -> str:
    return opinion_email_body(changes)


def admin_failure_body(message: str) -> str:
    now = datetime.now().astimezone().strftime("%Y.%m.%d %H:%M")
    return f"""
    <div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.7;max-width:600px;">
      <p style="font-size:16px;font-weight:bold;color:#d32f2f;border-bottom:2px solid #ffcdd2;padding-bottom:8px;">
        자동 업데이트 실패 알림
      </p>
      <div style="margin:16px 0;padding:12px 16px;background:#fff3e0;border-left:3px solid #ff9800;font-size:13px;color:#333;">
        <strong>실패 내용:</strong> {html.escape(message)}
      </div>
      <p style="margin:0;color:#555;">GitHub Actions 실행 로그와 환경변수/시크릿 설정을 확인해 주세요.</p>
      <p style="color:#888;font-size:12px;margin-top:18px;">발송 시각: {html.escape(now)}</p>
    </div>
    """


def market_events_review_body(payload: dict[str, Any]) -> str:
    now = datetime.now().astimezone().strftime("%Y.%m.%d %H:%M")
    meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
    verification = meta.get("verification") if isinstance(meta.get("verification"), dict) else {}
    issues = verification.get("needsManualReview") if isinstance(verification.get("needsManualReview"), list) else []
    changes = verification.get("autoUpdated") if isinstance(verification.get("autoUpdated"), list) else []
    failed_reason = str(meta.get("failedReason") or "").strip()
    has_issues = bool(issues)
    has_changes = bool(changes)
    headline = "시장 주요 이벤트 수동 확인 필요" if has_issues else "시장 주요 이벤트 자동 수정 완료"
    headline_color = "#d32f2f" if has_issues else "#1b5e20"
    border_color = "#ffcdd2" if has_issues else "#c8e6c9"
    summary_bg = "#fff3e0" if has_issues else "#f1f8e9"
    summary_border = "#ff9800" if has_issues else "#43a047"
    summary = (
        failed_reason
        or ("공식 출처에서 날짜와 시간이 명확히 확인된 시장 주요 이벤트 일정이 자동 수정됐습니다." if has_changes else "시장 주요 이벤트 공식 일정 검증이 완료됐습니다.")
    )

    issues_html = "".join(
        f"<li>{html.escape(str(issue))}</li>"
        for issue in issues[:20]
    ) or "<li>수동 확인이 필요한 항목은 없습니다.</li>"
    changes_html = "".join(
        f"<li>{html.escape(str(change))}</li>"
        for change in changes[:20]
    ) or "<li>이번 실행에서 자동 수정된 확정 일정은 없습니다.</li>"

    return f"""
    <div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.7;max-width:720px;">
      <p style="font-size:16px;font-weight:bold;color:{headline_color};border-bottom:2px solid {border_color};padding-bottom:8px;">
        {html.escape(headline)}
      </p>
      <div style="margin:14px 0;padding:12px 16px;background:{summary_bg};border-left:3px solid {summary_border};color:#333;">
        {html.escape(summary)}
      </div>
      <p style="margin:12px 0 6px 0;font-weight:bold;">확실해서 자동 반영된 항목</p>
      <ul style="margin-top:0;padding-left:20px;">{changes_html}</ul>
      <p style="margin:12px 0 6px 0;font-weight:bold;">확인이 필요한 항목</p>
      <ul style="margin-top:0;padding-left:20px;">{issues_html}</ul>
      <p style="margin:12px 0 0 0;color:#555;">
        자동 수정은 공식 출처에서 날짜와 시간이 명확히 확인된 항목에만 적용했습니다.
        {html.escape("확인이 필요한 항목은 관리자 화면에서 확인 후 필요하면 직접 수정해 주세요." if has_issues else "이번 메일은 자동 수정 내역 공유용이며 추가 조치가 필요하지 않습니다.")}
      </p>
      <p style="color:#888;font-size:12px;margin-top:18px;">발송 시각: {html.escape(now)}</p>
    </div>
    """


def latest_market_trend() -> dict[str, Any]:
    payload = read_json(DEFAULT_MARKET_TRENDS)
    rows = payload.get("rows") if isinstance(payload, dict) else []
    valid_rows = [row for row in rows if isinstance(row, dict)]
    if not valid_rows:
        return {}

    def date_key(row: dict[str, Any]) -> datetime:
        try:
            return datetime.strptime(str(row.get("date", "")), "%Y.%m.%d")
        except ValueError:
            return datetime.min

    return max(valid_rows, key=date_key)


def top_sector_text() -> str:
    trend = latest_market_trend()
    ranks = trend.get("ranks") if isinstance(trend.get("ranks"), list) else []
    if not ranks:
        return "트렌드 데이터 없음"
    labels = []
    for index, rank in enumerate(ranks[:3], start=1):
        sector = str(rank).split("|", 1)[0].strip()
        if sector:
            labels.append(f"{sector} ({index}위)")
    return ", ".join(labels) if labels else "트렌드 데이터 없음"


def market_trend_ranks(trend: dict[str, Any]) -> list[dict[str, Any]]:
    ranks = trend.get("ranks") if isinstance(trend.get("ranks"), list) else []
    result = []
    for index, raw_rank in enumerate(ranks[:10], start=1):
        parts = [part.strip() for part in str(raw_rank).split("|", 1)]
        result.append({
            "rank": index,
            "sector": parts[0] if parts else "-",
            "keywords": parts[1] if len(parts) > 1 else "",
        })
    return result


def stock_universe_changes(previous: Path, current: Path = DEFAULT_CURRENT_SEARCH_UNIVERSE) -> dict[str, Any]:
    previous_rows = search_universe_rows_by_ticker(previous)
    current_rows = search_universe_rows_by_ticker(current)
    added = [
        current_rows[ticker]
        for ticker in sorted(set(current_rows) - set(previous_rows))
    ]
    removed = [
        previous_rows[ticker]
        for ticker in sorted(set(previous_rows) - set(current_rows))
    ]
    return {
        "previousCount": len(previous_rows),
        "currentCount": len(current_rows),
        "added": added,
        "removed": removed,
    }


def is_weekly_report_window(now: datetime | None = None) -> bool:
    """주간 리포트 발송 창: 한국시간 월요일 00:00~03:00.

    cron은 월요일 00:00 KST(UTC 일요일 15:00)에 1회 돌지만, GitHub Actions 지연을
    감안해 같은 월요일 새벽 3시까지 허용한다.
    """

    if os.environ.get("WEEKLY_REPORT_FORCE", "").strip().lower() in {"1", "true", "yes", "on"}:
        return True
    current = now or datetime.now().astimezone()
    kst_now = current.astimezone(KST)
    minutes = kst_now.hour * 60 + kst_now.minute
    return kst_now.weekday() == 0 and 0 <= minutes < 180


def stock_universe_change_section(changes: dict[str, Any]) -> str:
    added = changes.get("added") if isinstance(changes.get("added"), list) else []
    removed = changes.get("removed") if isinstance(changes.get("removed"), list) else []
    if not added and not removed:
        return ""

    def row_label(row: dict[str, Any]) -> str:
        ticker = str(row.get("ticker") or "").strip().upper()
        name = str(row.get("name") or ticker or "-").strip()
        market = str(row.get("market") or "-").strip()
        industry = str(row.get("industry") or row.get("rawIndustry") or row.get("products") or "-").strip()
        return f"<li><strong>{html.escape(ticker)}</strong> {html.escape(name)} <span style=\"color:#888;\">{html.escape(market)}</span><br><span style=\"color:#777;font-size:12px;\">{html.escape(industry)}</span></li>"

    added_html = "".join(row_label(row) for row in added[:20])
    removed_html = "".join(row_label(row) for row in removed[:12])
    added_more = f"<li style=\"color:#888;\">외 {len(added) - 20}개 추가</li>" if len(added) > 20 else ""
    removed_more = f"<li style=\"color:#888;\">외 {len(removed) - 12}개 제거</li>" if len(removed) > 12 else ""

    return f"""
      <div style="margin-top:18px;padding:12px 14px;border:1px solid #e8eef7;border-radius:8px;background:#fbfdff;">
        <p style="margin:0 0 8px 0;font-weight:bold;color:#333;">상장사 검색 목록 업데이트</p>
        <p style="margin:0 0 10px 0;color:#555;font-size:13px;">
          전체 {changes.get('previousCount', 0):,}개 → {changes.get('currentCount', 0):,}개 ·
          추가 {len(added):,}개 · 제거 {len(removed):,}개
        </p>
        {f'<p style="margin:10px 0 4px 0;color:#1f7a4d;font-weight:bold;">신규 추가</p><ul style="margin:0;padding-left:18px;">{added_html}{added_more}</ul>' if added else ''}
        {f'<p style="margin:12px 0 4px 0;color:#9b4d00;font-weight:bold;">원천 목록에서 제거</p><ul style="margin:0;padding-left:18px;">{removed_html}{removed_more}</ul>' if removed else ''}
      </div>
    """


def stock_universe_report_email_body(changes: dict[str, Any]) -> str:
    now, _ = now_labels()
    return f"""
    <div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.7;max-width:640px;">
      <p style="font-size:16px;font-weight:bold;color:#333;border-bottom:2px solid #eee;padding-bottom:8px;">
        상장사 검색 목록 업데이트
      </p>
      {stock_universe_change_section(changes)}
      <p style="color:#888;font-size:12px;margin-top:18px;">
        발송 시각: {html.escape(now)}<br>
        공식 Nasdaq/KRX 원천 목록을 기준으로 검색 가능한 상장사 목록을 갱신했습니다.
      </p>
    </div>
    """


def weekly_trend_email_body(trend: dict[str, Any]) -> str:
    ranks = market_trend_ranks(trend)
    report_date = str(trend.get("date") or datetime.now(KST).strftime("%Y.%m.%d"))
    summary = str(trend.get("summary") or "시장 요약 데이터가 없습니다.")
    ranks_html = "".join(
        f"""
        <div style="padding:7px 0;border-bottom:1px solid #f0f0f0;font-size:14px;">
          <span style="color:#aaa;min-width:32px;display:inline-block;">{rank['rank']}위</span>
          <strong style="color:#222;">{html.escape(str(rank['sector']))}</strong>
          <span style="color:#666;margin-left:8px;font-size:13px;">{html.escape(str(rank['keywords']))}</span>
        </div>
        """
        for rank in ranks
    )

    return f"""
    <div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.7;max-width:640px;">
      <p style="font-size:16px;font-weight:bold;color:#333;border-bottom:2px solid #eee;padding-bottom:8px;">
        주간 시장 트렌드 리포트 ({html.escape(report_date)})
      </p>
      <div style="margin:12px 0;">{ranks_html or '<p>트렌드 순위 데이터가 없습니다.</p>'}</div>
      <div style="margin-top:16px;padding:10px 14px;background:#f0f7ff;border-left:3px solid #3498db;font-size:13px;color:#333;">
        ※ {html.escape(summary)}
      </div>
      <p style="color:#888;font-size:12px;margin-top:18px;">출처·산정: CNBC·MarketWatch·Google Trends 등의 최근 7일 뉴스와 관심종목의 가격·거래량·기술지표를 종합해 테마별 순위를 산정했습니다.</p>
      <p style="color:#bbb;font-size:11px;margin-top:20px;">시장 트렌드 갱신 완료 후 자동 발송</p>
    </div>
    """


def send_weekly_trend_notifications() -> int:
    if not is_weekly_report_window():
        print("Weekly trend notification skipped outside KST Monday 00:00-03:00 window.")
        return 0

    payload = read_json(DEFAULT_MARKET_TRENDS)
    if isinstance(payload, dict) and (payload.get("meta") or {}).get("analysisStatus") == "failed":
        print("Weekly trend notification withheld: current news analysis failed.")
        return 0

    trend = latest_market_trend()
    if not trend:
        print("No market trend data.")
        return 0

    recipients = [
        recipient
        for recipient in load_recipients()
        if enabled(recipient, "weeklyTrendReport", default=False)
    ]
    if not recipients:
        print("No recipients for weeklyTrendReport.")
        return 0

    report_date = str(trend.get("date") or datetime.now(KST).strftime("%Y.%m.%d"))
    subject = f"[주간 트렌드] 시장 트렌드 리포트 ({report_date})"
    body = weekly_trend_email_body(trend)
    sent_keys = read_sent_keys("weeklyTrend")
    newly_sent_keys: set[str] = set()
    sent = 0
    skipped_duplicate = 0
    for recipient in recipients:
        key = f"{recipient.owner_id}:{report_date}"
        if key in sent_keys:
            skipped_duplicate += 1
            continue
        send_notification(recipient, subject, append_notification_footer(body, recipient, "weeklyTrendReport"))
        newly_sent_keys.add(key)
        sent += 1
    record_sent_keys("weeklyTrend", newly_sent_keys)
    print(f"Sent weekly trend notifications: {sent} (already_sent={skipped_duplicate})")
    return sent


def send_stock_universe_report_notifications(
    previous: Path,
    current: Path = DEFAULT_CURRENT_SEARCH_UNIVERSE,
) -> int:
    if not is_weekly_report_window():
        print("Stock universe report skipped outside KST Monday 00:00-03:00 window.")
        return 0

    if not previous.exists():
        print("No previous search universe snapshot.")
        return 0
    changes = stock_universe_changes(previous, current)
    added = changes.get("added") if isinstance(changes.get("added"), list) else []
    removed = changes.get("removed") if isinstance(changes.get("removed"), list) else []
    if not added and not removed:
        print("No stock universe changes.")
        return 0

    recipients = [
        recipient
        for recipient in load_recipients()
        if recipient.is_admin and enabled(recipient, "weeklyTrendReport", default=False)
    ]
    if not recipients:
        print("No admin recipients for stock universe report.")
        return 0

    report_date = datetime.now(KST).strftime("%Y.%m.%d")
    subject = f"[상장사 목록 업데이트] 추가 {len(added):,}개 · 제거 {len(removed):,}개 ({report_date})"
    body = stock_universe_report_email_body(changes)
    sent = 0
    for recipient in recipients:
        send_notification(recipient, subject, append_notification_footer(body, recipient, "weeklyTrendReport"))
        sent += 1
    print(f"Sent stock universe report notifications: {sent}")
    return sent


def fetch_weekly_rsi(symbol: str = "QQQ") -> float:
    url = (
        "https://query1.finance.yahoo.com/v8/finance/chart/"
        + urllib.parse.quote(symbol)
        + "?range=2y&interval=1wk"
    )
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=20) as response:
        payload = json.loads(response.read().decode("utf-8"))
    result = payload.get("chart", {}).get("result", [{}])[0]
    closes = [
        float(value)
        for value in result.get("indicators", {}).get("quote", [{}])[0].get("close", [])
        if value is not None
    ]
    rsi_values = calc_rsi(closes)
    if not rsi_values:
        raise RuntimeError("QQQ 주봉 RSI를 계산할 데이터가 부족합니다.")
    return round(rsi_values[-1], 2)


def qqq_peak_snapshot() -> dict[str, Any]:
    row = calc_technical_row("QQQ")
    qqq_rows = fetch_us_ohlcv("QQQ", range_value="2y")
    weekly_rsi = fetch_weekly_rsi("QQQ")
    recent_min_dist = qqq_recent_ma200_min_distance(qqq_rows)
    snapshot = build_qqq_market_state(row, recent_min_dist=recent_min_dist, weekly_rsi=weekly_rsi)
    ma200 = float(snapshot["ma200"] or 0)
    snapshot["directThreshold"] = ma200 * (1 + float(snapshot["peakDirectDist"]) / 100) if ma200 > 0 else 0
    snapshot["confirmThreshold"] = ma200 * (1 + float(snapshot["peakConfirmDist"]) / 100) if ma200 > 0 else 0
    snapshot["warnThreshold"] = ma200 * (1 + float(snapshot["peakWarnDist"]) / 100) if ma200 > 0 else 0
    snapshot["warnResetThreshold"] = ma200 * (1 + float(snapshot.get("peakWarnResetDist") or snapshot["peakWarnDist"]) / 100) if ma200 > 0 else 0
    snapshot["resetThreshold"] = ma200 * (1 + float(snapshot["peakResetDist"]) / 100) if ma200 > 0 else 0
    snapshot["triggered"] = snapshot["peakTriggered"]
    return snapshot


def _finite_float(value: Any) -> float | None:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    if parsed != parsed:
        return None
    return parsed


def _exit_gap_caption(premium: float | None, direct_dist: float) -> str:
    if premium is None:
        return "200일선 대비"
    gap = direct_dist - premium
    if gap > 0:
        return f"200일선 대비 · 청산선까지 {gap:.2f}%p"
    return "200일선 대비 · 청산선을 넘었습니다"


def _meter_ratio(premium: float | None, direct_dist: float) -> float:
    if premium is None or direct_dist <= 0:
        return 0.0
    return premium / direct_dist


def _alert_meter(ratio: float, color: str, left_label: str, right_label: str) -> str:
    fill = max(0, min(100, int(round(max(0.0, min(1.0, ratio)) * 100))))
    rest = 100 - fill
    track = "#f3efe8"
    if fill <= 0:
        bar = f'<td width="100%" height="8" bgcolor="{track}" style="height:8px;background:{track};border-radius:99px;font-size:0;line-height:0;">&nbsp;</td>'
    elif fill >= 100:
        bar = f'<td width="100%" height="8" bgcolor="{color}" style="height:8px;background:{color};border-radius:99px;font-size:0;line-height:0;">&nbsp;</td>'
    else:
        bar = (
            f'<td width="{fill}%" height="8" bgcolor="{color}" style="height:8px;background:{color};border-radius:99px 0 0 99px;font-size:0;line-height:0;">&nbsp;</td>'
            f'<td width="{rest}%" height="8" bgcolor="{track}" style="height:8px;background:{track};border-radius:0 99px 99px 0;font-size:0;line-height:0;">&nbsp;</td>'
        )
    return f"""
    <div style="margin:16px 0 2px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
        <tr>{bar}</tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:8px;">
        <tr>
          <td style="font-size:12px;line-height:1.4;color:#a8a29e;">{left_label}</td>
          <td align="right" style="font-size:12px;line-height:1.4;color:#a8a29e;">{right_label}</td>
        </tr>
      </table>
    </div>
    """


def _alert_rows(rows: list[tuple[str, str, str]]) -> str:
    rendered: list[str] = []
    for label, value, hint in rows:
        hint_html = (
            f'<div style="margin-top:2px;font-size:12px;line-height:1.4;font-weight:500;color:#a8a29e;">{hint}</div>'
            if hint
            else ""
        )
        rendered.append(
            "<tr>"
            f'<td style="padding:11px 0;border-top:1px solid #f0eeeb;color:#78716c;font-size:13px;line-height:1.4;vertical-align:top;">{label}</td>'
            f'<td align="right" style="padding:11px 0;border-top:1px solid #f0eeeb;color:#1c1917;font-size:14px;line-height:1.4;font-weight:600;vertical-align:top;">{value}{hint_html}</td>'
            "</tr>"
        )
    return (
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:8px;">'
        + "".join(rendered)
        + "</table>"
    )


def _alert_card(
    *,
    accent: str,
    pill: str,
    pill_bg: str,
    pill_color: str,
    title: str,
    lede: str,
    hero: str,
    hero_color: str,
    hero_caption: str,
    meter_html: str,
    rows_html: str,
    action_bg: str,
    action_label_color: str,
    action_html: str,
    footnote: str,
    kst_date: str,
    et_date: str,
) -> str:
    return f"""
    <div style="font-family:{ALERT_FONT};color:#1c1917;max-width:640px;line-height:1.5;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;border-spacing:0;border:1px solid #e7e5e4;border-radius:16px;background:#ffffff;">
        <tr>
          <td height="4" bgcolor="{accent}" style="height:4px;background:{accent};font-size:0;line-height:0;border-radius:16px 16px 0 0;">&nbsp;</td>
        </tr>
        <tr>
          <td style="padding:22px 22px 18px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
              <tr>
                <td style="font-size:13px;font-weight:700;letter-spacing:-0.01em;color:#1d4ed8;">공수성가</td>
                <td align="right">
                  <span style="display:inline-block;background:{pill_bg};color:{pill_color};border-radius:999px;padding:4px 10px;font-size:12px;font-weight:700;line-height:1.4;">{pill}</span>
                </td>
              </tr>
            </table>
            <div style="margin:16px 0 0;font-size:20px;font-weight:700;letter-spacing:-0.02em;line-height:1.35;color:#1c1917;">{title}</div>
            <div style="margin:8px 0 0;font-size:14px;line-height:1.55;color:#57534e;">{lede}</div>
            <div style="margin:18px 0 0;font-size:36px;font-weight:700;letter-spacing:-0.04em;line-height:1;color:{hero_color};">{hero}</div>
            <div style="margin:8px 0 0;font-size:13px;line-height:1.4;color:#78716c;">{hero_caption}</div>
            {meter_html}
            {rows_html}
            <div style="margin:16px 0 0;background:{action_bg};border-radius:12px;padding:14px 16px;">
              <div style="font-size:12px;font-weight:700;color:{action_label_color};">지금 할 일</div>
              <div style="margin:6px 0 0;font-size:14px;line-height:1.55;color:#44403c;">{action_html}</div>
            </div>
            <div style="margin:14px 0 0;font-size:12px;line-height:1.55;color:#a8a29e;">{footnote}</div>
            <div style="margin:12px 0 0;font-size:12px;line-height:1.5;color:#a8a29e;">한국 {kst_date}<br>미 동부 {et_date}</div>
          </td>
        </tr>
      </table>
    </div>
    """


def nasdaq_peak_email_body(snapshot: dict[str, Any]) -> str:
    kst_date, et_date = now_labels()
    regime = html.escape(str(snapshot.get("regimeLabel") or "-"))
    direct_dist = float(snapshot.get("peakDirectDist") or 0)
    confirm_dist = float(snapshot.get("peakConfirmDist") or 0)
    premium = _finite_float(snapshot.get("premiumPercent"))
    trigger_rule = (
        f"회복장에서는 QQQ가 200일선보다 +{direct_dist:.0f}% 이상 높으면 과열로 봅니다."
        if snapshot.get("isRecoveryMarket")
        else f"비회복장에서는 QQQ가 200일선보다 +{direct_dist:.0f}% 이상 높고 RSI가 꺾이거나, +{confirm_dist:.0f}% 이상에서 RSI와 MACD가 함께 식으면 과열로 봅니다."
    )
    rows = [
        ("현재가", f"{snapshot['currentPrice']:.2f}", ""),
        ("200일 이평선", f"{snapshot['ma200']:.2f}", ""),
        ("60일 최저 이격", fmt_signed(snapshot.get("recent60MinPremiumPercent"), "%"), ""),
        ("시장 국면", regime, ""),
        (f"직접 청산선 +{direct_dist:.0f}%", f"{snapshot['directThreshold']:.2f}", "이 위면 과열로 바로 판단"),
    ]
    if not snapshot.get("isRecoveryMarket"):
        rows.append(
            (f"확인 청산선 +{confirm_dist:.0f}%", f"{snapshot['confirmThreshold']:.2f}", "이 위에서는 RSI·MACD 둔화까지 확인")
        )
    rows.extend([
        ("주봉 RSI(14)", fmt_number(snapshot.get("weeklyRsi")), ""),
        ("일봉 RSI(14)", fmt_number(snapshot.get("dailyRsi")), ""),
        ("일봉 RSI 전일", fmt_number(snapshot.get("dailyRsiPrev")), ""),
        (
            "MACD Histogram",
            f"{fmt_signed(snapshot.get('macdHist'))} / {fmt_signed(snapshot.get('macdHistD1'))} / {fmt_signed(snapshot.get('macdHistD2'))}",
            "D / D-1 / D-2",
        ),
    ])
    return _alert_card(
        accent="#dc2626",
        pill="청산 조건",
        pill_bg="#fef2f2",
        pill_color="#b91c1c",
        title="QQQ(나스닥 100 추종 ETF) 과열 청산 조건이 켜졌습니다.",
        lede="국면별 고점 청산 기준을 충족했습니다. 웹서비스는 신규 매수와 추가매수를 막고, 보유 종목은 청산 기준으로 점검합니다.",
        hero=fmt_signed(premium, "%"),
        hero_color="#b91c1c",
        hero_caption=_exit_gap_caption(premium, direct_dist),
        meter_html=_alert_meter(_meter_ratio(premium, direct_dist), "#dc2626", "200일선", f"청산선 +{direct_dist:.0f}%"),
        rows_html=_alert_rows(rows),
        action_bg="#fef2f2",
        action_label_color="#b91c1c",
        action_html="새 매수와 추가매수는 보류해 주세요. 보유 종목의 실제 청산 반영은 웹의 보유 현황이나, 이어서 오는 투자의견 변경 메일에서 확인하면 됩니다.",
        footnote=html.escape(trigger_rule),
        kst_date=html.escape(kst_date),
        et_date=html.escape(et_date),
    )


def send_nasdaq_peak_notifications() -> int:
    if should_defer_us_market_signal():
        print("Nasdaq peak notification deferred until the US market is open.")
        return 0

    state = read_json(NOTIFICATION_STATE)
    if not isinstance(state, dict):
        state = {}
    snapshot = qqq_peak_snapshot()
    peak_state = state.get("nasdaqPeak") if isinstance(state.get("nasdaqPeak"), dict) else {}
    was_sent = peak_state.get("sent") is True

    if snapshot["currentPrice"] <= snapshot["resetThreshold"] and was_sent:
        state["nasdaqPeak"] = {"sent": False, "resetAt": datetime.now().astimezone().isoformat()}
        write_json(NOTIFICATION_STATE, state)
        print("Nasdaq peak state reset.")
        return 0

    if not snapshot["triggered"]:
        print("Nasdaq peak signal not triggered.")
        return 0
    if was_sent:
        print("Nasdaq peak notification already sent.")
        return 0

    recipients = [
        recipient
        for recipient in load_recipients()
        if enabled(recipient, "nasdaqPeakEmail")
    ]
    recipients = dedupe_recipients(recipients)
    if not recipients:
        print("No recipients for nasdaq peak notification.")
        return 0

    subject = "나스닥 과열 청산 조건 알림"
    body = nasdaq_peak_email_body(snapshot)
    sent = 0
    for recipient in recipients:
        send_notification(recipient, subject, append_notification_footer(body, recipient, "nasdaqPeakEmail"))
        sent += 1

    state["nasdaqPeak"] = {
        "sent": True,
        "sentAt": datetime.now().astimezone().isoformat(),
        "snapshot": snapshot,
    }
    write_json(NOTIFICATION_STATE, state)
    print(f"Sent nasdaq peak notifications: {sent}")
    return sent


def nasdaq_warn_email_body(snapshot: dict[str, Any]) -> str:
    kst_date, et_date = now_labels()
    regime = html.escape(str(snapshot.get("regimeLabel") or "-"))
    warn_dist = float(snapshot.get("peakWarnDist") or 0)
    direct_dist = float(snapshot.get("peakDirectDist") or 0)
    confirm_dist = float(snapshot.get("peakConfirmDist") or 0)
    if snapshot.get("isRecoveryMarket"):
        trigger_rule = (
            f"회복장에서는 QQQ가 200일선보다 +{direct_dist:.0f}% 이상 높으면 과열 청산으로 봅니다. "
            f"지금은 그 직전인 +{warn_dist:.0f}%에 도달했습니다."
        )
    else:
        trigger_rule = (
            f"비회복장에서는 QQQ가 200일선보다 +{direct_dist:.0f}% 이상(또는 +{confirm_dist:.0f}% 이상에서 RSI·MACD 둔화) "
            f"이면 과열 청산으로 봅니다. 지금은 그 직전인 +{warn_dist:.0f}%에 도달했습니다."
        )
    premium = _finite_float(snapshot.get("premiumPercent"))
    rows = [
        ("현재가", f"{snapshot['currentPrice']:.2f}", ""),
        ("200일 이평선", f"{snapshot['ma200']:.2f}", ""),
        ("60일 최저 이격", fmt_signed(snapshot.get("recent60MinPremiumPercent"), "%"), ""),
        ("시장 국면", regime, ""),
        (f"경고선 +{warn_dist:.0f}%", f"{snapshot['warnThreshold']:.2f}", "지금 도달한 지점"),
        (f"직접 청산선 +{direct_dist:.0f}%", f"{snapshot['directThreshold']:.2f}", "이 위면 과열로 바로 판단"),
    ]
    return _alert_card(
        accent="#d97706",
        pill="근접 경고",
        pill_bg="#fff7ed",
        pill_color="#9a3412",
        title="QQQ(나스닥 100 추종 ETF)가 과열 청산선 근접 구간에 들어왔습니다.",
        lede="아직 매수 차단·청산은 켜지지 않았습니다. 다만 이격도가 청산선 직전까지 올라와, 곧 하락이 나올 수 있는 구간입니다.",
        hero=fmt_signed(premium, "%"),
        hero_color="#9a3412",
        hero_caption=_exit_gap_caption(premium, direct_dist),
        meter_html=_alert_meter(_meter_ratio(premium, direct_dist), "#d97706", "200일선", f"청산선 +{direct_dist:.0f}%"),
        rows_html=_alert_rows(rows),
        action_bg="#fff7ed",
        action_label_color="#9a3412",
        action_html="새 매수와 추가매수는 신중하게 보고, 보유 종목은 청산 기준을 미리 확인해 두세요. 실제 청산이 켜지면 별도의 과열 청산 알림이 이어서 발송됩니다.",
        footnote=html.escape(trigger_rule),
        kst_date=html.escape(kst_date),
        et_date=html.escape(et_date),
    )


def send_nasdaq_warn_notifications() -> int:
    if should_defer_us_market_signal():
        print("Nasdaq warn notification deferred until the US market is open.")
        return 0

    state = read_json(NOTIFICATION_STATE)
    if not isinstance(state, dict):
        state = {}
    snapshot = qqq_peak_snapshot()
    warn_state = state.get("nasdaqWarn") if isinstance(state.get("nasdaqWarn"), dict) else {}
    was_sent = warn_state.get("sent") is True

    warn_reset_threshold = snapshot.get("warnResetThreshold") or snapshot["warnThreshold"]
    if snapshot["currentPrice"] <= warn_reset_threshold and was_sent:
        state["nasdaqWarn"] = {"sent": False, "resetAt": datetime.now().astimezone().isoformat()}
        write_json(NOTIFICATION_STATE, state)
        print("Nasdaq warn state reset.")
        return 0

    if not snapshot["warnTriggered"]:
        print("Nasdaq warn signal not triggered.")
        return 0
    if was_sent:
        print("Nasdaq warn notification already sent.")
        return 0

    recipients = [
        recipient
        for recipient in load_recipients()
        if enabled(recipient, "nasdaqWarnEmail")
    ]
    recipients = dedupe_recipients(recipients)
    if not recipients:
        print("No recipients for nasdaq warn notification.")
        return 0

    subject = "나스닥 과열 청산선 근접 경고"
    body = nasdaq_warn_email_body(snapshot)
    sent = 0
    for recipient in recipients:
        send_notification(recipient, subject, append_notification_footer(body, recipient, "nasdaqWarnEmail"))
        sent += 1

    state["nasdaqWarn"] = {
        "sent": True,
        "sentAt": datetime.now().astimezone().isoformat(),
        "snapshot": snapshot,
    }
    write_json(NOTIFICATION_STATE, state)
    print(f"Sent nasdaq warn notifications: {sent}")
    return sent


def market_signal_email_body(signals: dict[str, Any]) -> str:
    breadth = signals.get("breadth", {})
    treasury = signals.get("treasury", {})
    credit = signals.get("credit", {})
    breadth_value = breadth.get("value")
    breadth_count = breadth.get("count")
    breadth_numerator = breadth.get("numerator")
    breadth_count_text = (
        f" ({breadth_numerator:,}/{breadth_count:,})"
        if isinstance(breadth_count, int) and breadth_count > 0 and isinstance(breadth_numerator, int) else ""
    )
    breadth_text = (
        f"{breadth_value:.0f}%{breadth_count_text} · {breadth.get('status', '판단 불가')}"
        if isinstance(breadth_value, (int, float)) else "데이터 수집 실패 · 판단 불가"
    )
    treasury_text = (
        f"{treasury['current']:.2f}% · 20거래일 {treasury['change']:+.2f}%p · {treasury['status']}"
        if isinstance(treasury.get("change"), (int, float)) else "수집 실패 · 판단 불가"
    )
    credit_text = (
        f"{credit['current']:.2f}%p · 20거래일 {credit['change']:+.2f}%p · {credit['status']}"
        if isinstance(credit.get("change"), (int, float)) else "수집 실패 · 판단 불가"
    )
    overall_status = str(signals.get("status", "판단 불가"))
    recommended_action = {
        "경고": "신규 매수는 관망하고, 보유 종목은 각 전략의 보유·청산 신호를 따르세요.",
        "주의": "종목별 신호를 선별해 확인하고, 각 전략 기준에 따라 대응하세요.",
        "정상": "시장 지표상 별도 경고는 없습니다. 종목별 전략 신호에 따라 대응하세요.",
    }.get(overall_status, "판정 자료가 부족합니다. 종목별 전략 신호와 기준을 확인하세요.")
    return f"""
    <style>
      @media only screen and (max-width:600px) {{
        .market-signal-shell {{ padding:16px !important; }}
        .market-signal-title {{ font-size:18px !important; line-height:1.3 !important; }}
        .market-signal-action {{ font-size:13px !important; padding:8px 10px !important; }}
        .market-signal-table td {{ padding:8px 6px !important; font-size:13px !important; }}
        .market-signal-rules {{ font-size:11px !important; line-height:1.45 !important; }}
      }}
    </style>
    <div class="market-signal-shell" style="font-family:Arial,sans-serif;line-height:1.55;color:#222;max-width:680px;padding:20px">
      <h2 class="market-signal-title" style="font-size:24px;line-height:1.35;margin:0 0 12px">미국 시장 고점 신호: {html.escape(str(signals.get('status', '판단 불가')))}</h2>
      <div class="market-signal-action" style="margin:0 0 12px;padding:10px 12px;background:#f3f6fa;border-radius:8px;font-size:15px;line-height:1.5"><strong>권장 행동</strong> · {html.escape(recommended_action)}</div>
      <table class="market-signal-table" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 14px">
        <tr><td width="38%" style="padding:10px 8px;border-bottom:1px solid #e7eaf0;color:#596579;font-size:15px">20일선 상회율</td><td style="padding:10px 8px;border-bottom:1px solid #e7eaf0;font-size:16px;font-weight:600">{html.escape(breadth_text)}</td></tr>
        <tr><td style="padding:10px 8px;border-bottom:1px solid #e7eaf0;color:#596579;font-size:15px">미국 10년물</td><td style="padding:10px 8px;border-bottom:1px solid #e7eaf0;font-size:16px;font-weight:600">{html.escape(treasury_text.replace(' · 20거래일 ', ' · '))}</td></tr>
        <tr><td style="padding:10px 8px;border-bottom:1px solid #e7eaf0;color:#596579;font-size:15px">저신용 추가금리</td><td style="padding:10px 8px;border-bottom:1px solid #e7eaf0;font-size:16px;font-weight:600">{html.escape(credit_text.replace(' · 20거래일 ', ' · '))}</td></tr>
      </table>
      <div class="market-signal-rules" style="border-top:1px solid #ddd;padding-top:10px;font-size:12px;color:#666;line-height:1.6">
        <strong>판정 기준</strong><br>
        상회율: 정상 ≥{MARKET_SIGNAL_RULES['breadth']['cautionBelow']}% · 주의 {MARKET_SIGNAL_RULES['breadth']['warningBelow']}–{MARKET_SIGNAL_RULES['breadth']['cautionBelow']}% · 경고 &lt;{MARKET_SIGNAL_RULES['breadth']['warningBelow']}%<br>
        10년물: 주의 ≥+{MARKET_SIGNAL_RULES['treasury']['caution']:.2f}%p · 경고 ≥+{MARKET_SIGNAL_RULES['treasury']['warning']:.2f}%p<br>
        추가금리: 주의 ≥+{MARKET_SIGNAL_RULES['credit']['caution']:.2f}%p · 경고 ≥+{MARKET_SIGNAL_RULES['credit']['warning']:.2f}%p<br>
        종합: 경고 {MARKET_SIGNAL_RULES['combined']['warningSignalCount']}개 이상 또는 주의 {MARKET_SIGNAL_RULES['combined']['cautionCountForWarning']}개 이상이면 경고. 참고용 시장 지표입니다.
      </div>
    </div>
    """


def send_market_signal_notifications() -> int:
    payload = read_json(DEFAULT_TECHNICAL)
    signals = payload.get("marketSignals") if isinstance(payload, dict) else None
    if not isinstance(signals, dict):
        print("Market signal data is unavailable.")
        return 0

    state = read_json(NOTIFICATION_STATE)
    if not isinstance(state, dict):
        state = {}
    keys = ("breadth", "treasury", "credit")
    previous = state.get("marketHighSignals") if isinstance(state.get("marketHighSignals"), dict) else {}
    current = {key: str(signals.get(key, {}).get("status") or "판단 불가") for key in keys}
    current_status = str(signals.get("status") or "판단 불가")
    previous_status = state.get("marketHighSignalStatus")
    if not isinstance(previous_status, str):
        previous_parts = [str(previous[key]) for key in keys if previous.get(key) in {"정상", "주의", "경고", "판단 불가"}]
        previous_status = aggregate_market_signal_status(previous_parts) if previous_parts else current_status
    # Missing feeds must never clear an alert or arm another warning.
    if any(value not in {"정상", "주의", "경고"} for value in current.values()):
        print("Market signal data is incomplete; preserving alert state.")
        return 0

    episode = state.get("marketHighWarningEpisode")
    if not isinstance(episode, dict):
        episode = {"active": previous_status == "경고" and bool(state.get("marketHighSignalsSentAt"))}
    state["marketHighWarningEpisode"] = episode
    state["marketHighSignals"] = {**current, "overallStatus": current_status}
    state["marketHighSignalStatus"] = current_status
    session = datetime.now(ET).date()
    if all(value == "정상" for value in current.values()):
        # Multiple refreshes in one session count as only one recovery check.
        if session.weekday() < 5 and episode.get("normalSession") != session.isoformat():
            episode["normalSessions"] = int(episode.get("normalSessions", 0)) + 1
            episode["normalSession"] = session.isoformat()
        if episode.get("normalSessions", 0) >= 2:
            episode["active"] = False
            episode.pop("sentEmails", None)
    else:
        episode["normalSessions"] = 0
        episode.pop("normalSession", None)
    if current_status != "경고" or episode.get("active"):
        write_json(NOTIFICATION_STATE, state)
        print("Market warning already sent or not triggered.")
        return 0

    admin_recipients = dedupe_recipients([
        recipient for recipient in load_recipients()
        if recipient.is_admin and recipient.email
    ])
    recipients = [
        recipient for recipient in admin_recipients
        if enabled(recipient, "marketHighSignalsEmail", default=True)
    ]
    if not admin_recipients:
        recipients = dedupe_recipients(fallback_admin_recipients())
    if not recipients:
        state["marketHighSignals"] = {**current, "overallStatus": current_status}
        state["marketHighSignalStatus"] = current_status
        write_json(NOTIFICATION_STATE, state)
        print("No enabled admin recipients for market signal alert.")
        return 0

    subject = f"미국 시장 고점 신호 {signals.get('status', '판단 불가')} 알림"
    body = market_signal_email_body(signals)
    sent_emails = set(episode.get("sentEmails", []))
    sent = 0
    for recipient in recipients:
        email_key = recipient.email.strip().lower()
        if email_key in sent_emails:
            continue
        send_email(recipient.email, subject, body)
        sent += 1
        sent_emails.add(email_key)
        episode["sentEmails"] = sorted(sent_emails)
        write_json(NOTIFICATION_STATE, state)
    episode["active"] = True
    state["marketHighSignals"] = {**current, "overallStatus": current_status}
    state["marketHighSignalStatus"] = current_status
    state["marketHighSignalsSentAt"] = datetime.now().astimezone().isoformat()
    write_json(NOTIFICATION_STATE, state)
    print(f"Sent market signal notifications to admins: {sent}")
    return sent




def earnings_candidates(
    tickers: set[str],
    stocks: dict[str, dict[str, Any]],
    valuations: dict[str, dict[str, Any]],
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Pick watchlist tickers whose earnings calendar date is tomorrow in KST.

    Do not trust a cached ``(D-1)`` label alone: valuation refresh can preserve a
    stale label into the earnings day itself (seen with ALAB/COHR), which would
    otherwise re-send the same D-1 alert on consecutive KST days.
    """

    current = now or datetime.now().astimezone()
    tomorrow = current.astimezone(KST).date() + timedelta(days=1)
    candidates: list[dict[str, Any]] = []
    for ticker in sorted(tickers):
        metric = valuations.get(ticker)
        if not metric:
            continue
        earnings_date = str(metric.get("earningsDate") or "").strip()
        date_text = earnings_date.split(" ", 1)[0]
        try:
            earnings_day = datetime.strptime(date_text, "%Y-%m-%d").date()
        except ValueError:
            continue
        if earnings_day != tomorrow:
            continue
        stock = stocks.get(ticker, {})
        candidates.append({
            "ticker": ticker,
            "name": stock.get("name") or ticker,
            "date": date_text,
            "industry": stock.get("industry") or metric.get("industry") or "-",
            "opinion": stock.get("opinion") or "관망",
            "price": stock.get("currentPrice") or "-",
        })
    return candidates


def earnings_email_body(candidates: list[dict[str, Any]]) -> str:
    kst_date, et_date = now_labels()
    cards = []
    for stock in candidates:
        is_buy = stock["opinion"] == "매수"
        is_sell = "매도" in str(stock["opinion"])
        border = "#2ecc71" if is_buy else "#e74c3c" if is_sell else "#95a5a6"
        badge = "#27ae60" if is_buy else "#c0392b" if is_sell else "#7f8c8d"
        cons = ["현재 매수 신호 미충족"] if stock["opinion"] == "관망" else []
        if is_sell:
            cons.append("현재 매도/쿨다운 상태")
        cards.append(f"""
        <div style="margin-bottom:10px;padding:10px;background:#f9f9f9;border-left:3px solid {border};">
          <strong style="font-size:15px;">{html.escape(str(stock['ticker']))}</strong>
          <span style="font-size:12px;color:#fff;background:{badge};padding:1px 6px;border-radius:3px;">{html.escape(str(stock['opinion']))}</span><br>
          <span style="font-size:13px;">발표일: <strong>{html.escape(str(stock['date']).replace("-", "."))}</strong></span><br>
          <span style="font-size:13px;">현재가: <strong>{html.escape(str(stock['price']))}</strong></span><br>
          <span style="font-size:12px;color:#666;">산업: {html.escape(str(stock['industry']))}</span><br><br>
          <span style="font-size:13px;color:#27ae60;">▲ 우호 요인</span>
          <span style="font-size:13px;color:#444;"> 시장 이벤트 사전 확인 가능</span><br>
          <span style="font-size:13px;color:#c0392b;">▼ 주의 요인</span>
          <span style="font-size:13px;color:#444;"> {html.escape(" · ".join(cons) if cons else "실적 변동성 확대 가능")}</span><br><br>
          <span style="font-size:13px;font-weight:bold;color:#333;">발표 직후 볼 것: 매출 · EPS · 가이던스 · 컨콜 톤</span>
        </div>
        """)

    return f"""
    <div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;max-width:640px;">
      <p style="font-size:16px;font-weight:bold;color:#333;border-bottom:2px solid #eee;padding-bottom:8px;">
        내일 실적발표 종목 알림
      </p>
      <div style="margin-bottom:16px;padding:8px 12px;background:#f0f7ff;border-left:3px solid #3498db;font-size:13px;color:#333;">
        이번 주 주도 섹터: {html.escape(top_sector_text())}
      </div>
      {''.join(cards)}
      <div style="padding:10px 14px;background:#fffbe6;border-left:3px solid #f39c12;font-size:13px;color:#555;">
        <strong>발표 후 공통 체크</strong><br>
        숫자(매출·EPS)보다 가이던스·컨콜 톤이 시초가를 결정하는 경우가 많습니다.
      </div>
      <p style="color:#888;font-size:12px;margin-top:14px;">
        발송 시각 (한국): {html.escape(kst_date)}<br>
        발송 시각 (미 동부): {html.escape(et_date)}
      </p>
    </div>
    """


def earnings_event_key(recipient: Recipient, ticker: str, earnings_date: str) -> str:
    """Dedup one D-1 alert per owner/ticker/earnings calendar date."""

    return f"{recipient.owner_id}:{ticker}:{earnings_date}"


def earnings_send_key(recipient: Recipient, candidates: list[dict[str, Any]], now: datetime | None = None) -> str:
    # Kept for older tests/callers; send path uses per-event keys instead.
    current = now or datetime.now().astimezone()
    kst_date = current.astimezone(KST).date().isoformat()
    tickers = ",".join(sorted(str(candidate["ticker"]) for candidate in candidates))
    return f"{recipient.owner_id}:{kst_date}:{tickers}"


def send_earnings_notifications(
    current: Path = DEFAULT_CURRENT_STOCKS,
    valuation: Path = DEFAULT_VALUATION,
    now: datetime | None = None,
) -> int:
    stocks = stock_rows_by_ticker(current)
    valuations = valuation_rows_by_ticker(valuation)
    watchlists = load_watchlists()
    recipients = [
        recipient
        for recipient in load_recipients()
        if enabled(recipient, "earningsDayBefore")
    ]
    if not recipients:
        print("No recipients for earningsDayBefore.")
        return 0

    sent_keys = read_sent_keys("earnings")
    newly_sent_keys: set[str] = set()
    sent = 0
    skipped_empty = 0
    skipped_duplicate = 0
    for recipient in recipients:
        tickers = watchlist_tickers_for_recipient(recipient, watchlists, admin_uses_operator=True)
        candidates = earnings_candidates(tickers, stocks, valuations, now=now)
        pending = [
            candidate
            for candidate in candidates
            if earnings_event_key(recipient, str(candidate["ticker"]), str(candidate["date"])) not in sent_keys
            and earnings_event_key(recipient, str(candidate["ticker"]), str(candidate["date"])) not in newly_sent_keys
        ]
        if not candidates:
            skipped_empty += 1
            continue
        if not pending:
            skipped_duplicate += 1
            continue
        subject = "[실적발표 D-1] " + ", ".join(stock["ticker"] for stock in pending[:8]) + " — 내일 발표"
        send_notification(recipient, subject, append_notification_footer(earnings_email_body(pending), recipient, "earningsDayBefore"))
        newly_sent_keys.update(
            earnings_event_key(recipient, str(stock["ticker"]), str(stock["date"]))
            for stock in pending
        )
        sent += 1
    record_sent_keys("earnings", newly_sent_keys)
    print(
        f"Sent earnings notifications: {sent} "
        f"(recipients={len(recipients)} empty_watchlist_or_no_d1={skipped_empty} already_sent={skipped_duplicate})"
    )
    return sent


def load_personal_exit_changes_by_owner(path: Path = PERSONAL_TRADE_EXITS) -> dict[str, list[dict[str, Any]]]:
    """record_web_api_logs가 남긴 개인 로그 자동 청산 이벤트를 계정별 변경 목록으로 변환한다."""
    payload = read_json(path)
    events = payload.get("events") if isinstance(payload, dict) else []
    result: dict[str, list[dict[str, Any]]] = {}
    for event in events or []:
        if not isinstance(event, dict):
            continue
        owner_id = str(event.get("ownerId") or "")
        trades = [trade for trade in event.get("trades") or [] if isinstance(trade, dict)]
        if owner_id and trades:
            result[owner_id] = [exit_change_from_trade(trade) for trade in trades]
    return result


def consume_personal_exit_events(path: Path = PERSONAL_TRADE_EXITS) -> None:
    """발송 완료한 개인 청산 이벤트를 비워 다음 실행에서 중복 발송되지 않게 한다."""
    payload = read_json(path)
    if not (isinstance(payload, dict) and payload.get("events")):
        return
    meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
    path.write_text(
        json.dumps(
            {
                "meta": {
                    "kind": "personal-trade-exits",
                    "updatedAt": meta.get("updatedAt"),
                    "lastSentAt": datetime.now(KST).isoformat(timespec="seconds"),
                },
                "events": [],
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )


def load_personal_open_trades_by_owner() -> dict[str, list[dict[str, Any]]]:
    rows = supabase_request("/rest/v1/user_settings?select=owner_id,personal_trade_logs")
    result: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        owner_id = str(row.get("owner_id") or "")
        trades = row.get("personal_trade_logs")
        if not owner_id or not isinstance(trades, list):
            continue
        open_trades = [
            trade
            for trade in trades
            if isinstance(trade, dict) and str(trade.get("status")) in {"보유 중", "매수 보류"}
        ]
        if open_trades:
            result[owner_id] = open_trades
    return result


def load_personal_open_trade_tickers_by_owner() -> dict[str, set[str]]:
    return {
        owner_id: {ticker for ticker in (trade_ticker(trade) for trade in trades) if ticker}
        for owner_id, trades in load_personal_open_trades_by_owner().items()
    }


def opinion_groups_for_tickers(
    current: dict[str, dict[str, Any]],
    tickers: set[str],
    open_tickers: set[str],
) -> tuple[list[str], list[str], list[str]]:
    """공개 의견 요약을 특정 계정의 관심종목·보유 종목 범위로 좁힌다."""
    buy_opinions: list[str] = []
    watch_holding_opinions: list[str] = []
    sell_opinions: list[str] = []
    for ticker, stock in current.items():
        normalized_ticker = str(ticker).strip().upper()
        if normalized_ticker not in tickers:
            continue
        opinion = str(stock.get("opinion") or "").strip()
        label = display_stock(stock, normalized_ticker)
        if opinion == "매수":
            buy_opinions.append(label)
        elif opinion == "관망" and normalized_ticker in open_tickers:
            watch_holding_opinions.append(label)
        elif opinion == "매도":
            sell_opinions.append(label)
    return buy_opinions, watch_holding_opinions, sell_opinions


def opinion_notification_key(recipient: Recipient, change: dict[str, Any]) -> str:
    payload = {
        "owner": recipient.owner_id or recipient.email,
        "ticker": str(change.get("ticker") or "").strip().upper(),
        "from": change_display_from(change),
        "to": change_display_to(change),
        "action": change.get("actionLabel"),
        "reason": change.get("reason"),
        "entryNote": change.get("entryNote"),
        "signalDate": str(change.get("signalUpdatedAt") or "")[:10],
        "price": change.get("price"),
        "buyDate": change.get("buyDate"),
        "sellDate": change.get("sellDate"),
        "status": change.get("status"),
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def record_signal_email_times(
    previous_path: Path | None,
    current_path: Path,
    changes: list[dict[str, Any]],
    investment_type: str,
    sent_at: str,
) -> None:
    if previous_path is None:
        return
    previous = {trade_key(row): row for row in trade_rows(previous_path)}
    payload = read_json(current_path)
    rows = payload.get("rows") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        return
    updated = False
    for row in rows:
        if notification_trade_investment_type(row) != investment_type:
            continue
        old = previous.get(trade_key(row))
        for change in changes:
            if trade_ticker(change) != trade_ticker(row):
                continue
            is_entry = change.get("to") == "매수" and old is None
            is_exit = change.get("to") == "매도" and old is not None and old.get("status") in {"보유 중", "매수 보류"} and row.get("status") not in {"보유 중", "매수 보류"}
            if not (is_entry or is_exit):
                continue
            row["lastSignalEmailSentAt"] = sent_at
            row["lastSignalEmailDate"] = row.get("sellDate") if is_exit else row.get("buyDate")
            print(f"Signal email recorded: ticker={trade_ticker(row)} slot={row.get('slotId', '-')} sentAt={sent_at}")
            updated = True
            break
    if updated:
        payload.setdefault("meta", {})["updatedAt"] = sent_at
        write_json(current_path, payload)
        if current_path.resolve() == DEFAULT_CURRENT_TRADE_LOGS.resolve():
            write_json(ROOT_DIR / "data" / "cache" / "trade-logs.json", payload)


def send_opinion_notifications(
    previous: Path,
    current: Path,
    previous_trade_logs: Path | None = None,
    current_trade_logs: Path | None = None,
) -> int:
    """의견 변경·청산 알림을 계정 단위로 보낸다.

    모든 계정(어드민 포함)에 같은 규칙을 적용한다: 각 계정의 관심종목과 보유 포지션에
    해당하는 변경만 골라 그 계정에게만 발송한다. 계정의 로그는 어드민이면 공개 시스템
    로그, 일반 계정이면 personal_trade_logs이며, 청산 알림도 각자 자기 로그 기준이다.
    """
    reset_active = bool(runtime_reset_state())
    system_exit_changes = (
        trade_exit_changes(previous_trade_logs, current_trade_logs)
        if previous_trade_logs is not None and current_trade_logs is not None
        else []
    )
    changes = opinion_changes(
        previous,
        current,
        DEFAULT_TECHNICAL,
        previous_trade_logs,
        current_trade_logs,
    )
    personal_exits_by_owner = load_personal_exit_changes_by_owner()
    if not changes and not system_exit_changes and not personal_exits_by_owner:
        print("No opinion changes.")
        if reset_active:
            clear_runtime_reset()
        return 0

    recipients = [
        recipient
        for recipient in load_recipients()
        if enabled(recipient, "opinionChangeEmail")
    ]
    if not recipients:
        print("No recipients for opinionChangeEmail.")
        consume_personal_exit_events()
        if reset_active:
            clear_runtime_reset()
        return 0

    collecting_owners = {
        row.get("owner_id")
        for row in supabase_request("/rest/v1/user_settings?select=owner_id,contribution_settings")
        if isinstance(row.get("contribution_settings"), dict)
        and row["contribution_settings"].get("collectingSince")
        and any(account.get("collecting") for account in row["contribution_settings"].get("accounts", []))
    }
    recipients = [
        recipient for recipient in recipients
        if recipient.investment_type != "long_term" or recipient.owner_id not in collecting_owners
    ]
    watchlists = load_watchlists()
    personal_open_trades = load_personal_open_trades_by_owner()
    system_open_trades = [
        row
        for row in trade_rows(current_trade_logs or DEFAULT_CURRENT_TRADE_LOGS)
        if str(row.get("status")) in {"보유 중", "매수 보류"}
    ]
    current_stocks = stock_rows_by_ticker(current)
    current_technical = technical_rows_by_ticker(DEFAULT_TECHNICAL)
    already_sent_keys = read_sent_keys("opinionChange")
    newly_sent_keys: set[str] = set()

    sent = 0
    for recipient in recipients:
        my_tickers = watchlist_tickers_for_recipient(recipient, watchlists, admin_uses_operator=True)
        if recipient.is_admin:
            my_open_trades = open_trades_for_investment_type(
                system_open_trades,
                recipient.investment_type,
            )
            my_exit_changes = system_exit_changes
        else:
            my_open_trades = open_trades_for_investment_type(
                personal_open_trades.get(recipient.owner_id, []),
                recipient.investment_type,
            )
            my_exit_changes = personal_exits_by_owner.get(recipient.owner_id, [])
        my_open_tickers = {trade_ticker(trade) for trade in my_open_trades if is_open_trade(trade) and trade_ticker(trade)}
        relevant_tickers = my_tickers | {trade_ticker(trade) for trade in my_open_trades if trade_ticker(trade)}
        my_opinion_changes = [
            change
            for change in changes
            if str(change.get("ticker") or "").strip().upper() in relevant_tickers
        ]

        if recipient.investment_type == "long_term":
            # 가치투자(long_term)는 청산 조건 자체를 인식하지 않으므로 의견이 '매도'로 가는 일이 없다.
            # 따라서 매수 신호와 매수→관망(매수 의견 해제)만 알리고, 매도 전환·청산은 제외한다.
            # 전략 3·4는 스윙 전용이므로 가치투자 알림에서도 제외한다.
            my_changes = []
            for change in my_opinion_changes:
                if not (
                    change.get("to") == "매수"
                    or (change.get("to") == "관망" and change.get("from") == "매수")
                ):
                    continue
                codes = [strategy_code(value) for value in strategy_values(change.get("strategies"))]
                codes = [code for code in codes if code]
                if change.get("to") == "매수" and codes and set(codes) <= {"3", "4", "5", "6", "7"}:
                    continue
                reason_text = str(change.get("reason") or "")
                if change.get("to") == "관망" and (
                    any(STRATEGY_LABELS[code] in reason_text for code in ("3", "4", "5", "6", "7"))
                ):
                    continue
                my_changes.append(change)
            if not my_changes:
                continue
            buy_opinions, watch_holding_opinions, _ = opinion_groups_for_tickers(
                current_stocks, relevant_tickers, my_open_tickers
            )
            body = opinion_email_body(
                my_changes,
                buy_opinions,
                watch_holding_opinions,
                None,
                include_sell_summary=False,
                include_recommended_sell_price=False,
            )
        else:
            # 내 로그에서 청산된 종목은 의견 '매도' 전환 대신 진입가·수익률이 담긴 청산 항목으로 보여준다.
            exit_tickers = {str(change.get("ticker") or "").strip().upper() for change in my_exit_changes}
            my_changes = [
                change
                for change in my_opinion_changes
                if not (
                    str(change.get("ticker") or "").strip().upper() in exit_tickers
                    and change.get("to") == "매도"
                )
            ]
            my_changes.extend(my_exit_changes)
            if not my_changes:
                continue
            my_changes = [
                enrich_swing_change_risk(
                    change,
                    current_stocks.get(str(change.get("ticker") or "").strip().upper(), {}),
                    current_technical.get(str(change.get("ticker") or "").strip().upper(), {}),
                    my_open_trades,
                    current_stocks,
                )
                for change in my_changes
            ]
            buy_opinions, watch_holding_opinions, sell_opinions = opinion_groups_for_tickers(
                current_stocks, relevant_tickers, my_open_tickers
            )

        keyed_changes = [
            (change, opinion_notification_key(recipient, change))
            for change in my_changes
        ]
        keyed_changes = [
            (change, key)
            for change, key in keyed_changes
            if key not in already_sent_keys and key not in newly_sent_keys
        ]
        if not keyed_changes:
            continue
        my_changes = [change for change, _ in keyed_changes]
        if recipient.investment_type == "long_term":
            body = opinion_email_body(
                my_changes,
                buy_opinions,
                watch_holding_opinions,
                None,
                include_sell_summary=False,
                include_recommended_sell_price=False,
            )
        else:
            body = opinion_email_body(my_changes, buy_opinions, watch_holding_opinions, sell_opinions)

        subject_tickers = list(dict.fromkeys(str(change["ticker"]) for change in my_changes))
        subject = "투자의견 변경 알림 (" + ", ".join(subject_tickers[:8]) + ")"
        channel = send_notification(recipient, subject, append_notification_footer(body, recipient, "opinionChangeEmail"))
        if channel == "email":
            record_signal_email_times(
                previous_trade_logs,
                current_trade_logs or DEFAULT_CURRENT_TRADE_LOGS,
                my_changes,
                recipient.investment_type,
                datetime.now(KST).isoformat(),
            )
        newly_sent_keys.update(key for _, key in keyed_changes)
        sent += 1

    record_sent_keys("opinionChange", newly_sent_keys, limit=2000)
    consume_personal_exit_events()
    if reset_active:
        clear_runtime_reset()
    print(f"Sent opinion notifications: {sent}")
    return sent


def send_trade_exit_notifications(
    previous: Path,
    current: Path,
) -> int:
    if SWING_MAINTENANCE:
        print("Swing maintenance: trade exit delivery suppressed; logs retained.")
        return 0
    changes = trade_exit_changes(previous, current)
    if not changes:
        print("No trade exit changes.")
        return 0

    recipients = [
        recipient
        for recipient in load_recipients()
        if enabled(recipient, "opinionChangeEmail")
    ]
    if not recipients:
        print("No recipients for trade exit notifications.")
        return 0

    subject = "투자의견 변경 알림 (" + ", ".join(str(change["ticker"]) for change in changes[:8]) + ")"
    # 매도 요약은 운영 캐시 전체가 아니라 이번에 청산된 종목만 담는다.
    # opinion_email_body가 changes의 매도 종목을 매도 목록에 자동 추가한다.
    body = opinion_email_body(changes)
    sent = 0
    for recipient in recipients:
        send_notification(recipient, subject, append_notification_footer(body, recipient, "opinionChangeEmail"))
        sent += 1
    print(f"Sent trade exit notifications: {sent}")
    return sent


def send_admin_failure(message: str) -> int:
    recipients = [
        recipient
        for recipient in load_recipients()
        if recipient.is_admin and enabled(recipient, "adminAutoUpdateFailureEmail")
    ]

    recipients = dedupe_recipients(recipients)
    if not recipients:
        print("No admin recipients.")
        return 0

    subject = "[경고] 자동 업데이트 실패"
    body = admin_failure_body(message)
    sent = 0
    for recipient in recipients:
        send_notification(recipient, subject, append_notification_footer(body, recipient, "adminAutoUpdateFailureEmail"))
        sent += 1
    print(f"Sent admin failure notifications: {sent}")
    return sent


def send_market_events_review_notification(path: Path = DEFAULT_MARKET_EVENTS) -> int:
    payload = read_json(path)
    meta = payload.get("meta") if isinstance(payload, dict) else {}
    failed_reason = str(meta.get("failedReason") or "").strip()
    verification = meta.get("verification") if isinstance(meta.get("verification"), dict) else {}
    changes = verification.get("autoUpdated") if isinstance(verification.get("autoUpdated"), list) else []
    issues = verification.get("needsManualReview") if isinstance(verification.get("needsManualReview"), list) else []
    if not failed_reason and not changes and not issues:
        print("Market event verification has no changes or manual review items.")
        return 0

    recipients = [
        recipient
        for recipient in load_recipients()
        if recipient.is_admin and enabled(recipient, "adminAutoUpdateFailureEmail")
    ]

    recipients = dedupe_recipients(recipients)
    if not recipients:
        print("No admin recipients for market event review.")
        return 0

    subject = "[확인 필요] 시장 주요 이벤트 공식 일정 검증" if failed_reason or issues else "[자동 수정] 시장 주요 이벤트 공식 일정 반영"
    body = market_events_review_body(payload)
    sent = 0
    for recipient in recipients:
        send_notification(recipient, subject, append_notification_footer(body, recipient, "adminAutoUpdateFailureEmail"))
        sent += 1
    print(f"Sent market event review notifications: {sent}")
    return sent


def main() -> int:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)

    opinion_parser = subparsers.add_parser("opinion")
    opinion_parser.add_argument("--previous", type=Path, default=DEFAULT_PREVIOUS_STOCKS)
    opinion_parser.add_argument("--current", type=Path, default=DEFAULT_CURRENT_STOCKS)
    opinion_parser.add_argument("--previous-trade-logs", type=Path, default=None)
    opinion_parser.add_argument("--current-trade-logs", type=Path, default=DEFAULT_CURRENT_TRADE_LOGS)

    trade_exit_parser = subparsers.add_parser("trade-exit")
    trade_exit_parser.add_argument("--previous", type=Path, default=DEFAULT_PREVIOUS_TRADE_LOGS)
    trade_exit_parser.add_argument("--current", type=Path, default=DEFAULT_CURRENT_TRADE_LOGS)

    earnings_parser = subparsers.add_parser("earnings")
    earnings_parser.add_argument("--current", type=Path, default=DEFAULT_CURRENT_STOCKS)
    earnings_parser.add_argument("--valuation", type=Path, default=DEFAULT_VALUATION)

    subparsers.add_parser("nasdaq-peak")
    subparsers.add_parser("nasdaq-warn")
    subparsers.add_parser("market-signals")
    subparsers.add_parser("weekly-trend")
    stock_universe_parser = subparsers.add_parser("stock-universe-report")
    stock_universe_parser.add_argument("--previous", type=Path, default=DEFAULT_PREVIOUS_SEARCH_UNIVERSE)
    stock_universe_parser.add_argument("--current", type=Path, default=DEFAULT_CURRENT_SEARCH_UNIVERSE)
    market_events_parser = subparsers.add_parser("market-events-review")
    market_events_parser.add_argument("--path", type=Path, default=DEFAULT_MARKET_EVENTS)

    failure_parser = subparsers.add_parser("admin-failure")
    failure_parser.add_argument("--message", default="자동 업데이트 작업이 실패했습니다.")

    args = parser.parse_args()
    if args.command == "opinion":
        send_opinion_notifications(
            args.previous,
            args.current,
            args.previous_trade_logs,
            args.current_trade_logs,
        )
        return 0
    if args.command == "trade-exit":
        send_trade_exit_notifications(args.previous, args.current)
        return 0
    if args.command == "earnings":
        send_earnings_notifications(args.current, args.valuation)
        return 0
    if args.command == "nasdaq-peak":
        send_nasdaq_peak_notifications()
        return 0
    if args.command == "nasdaq-warn":
        send_nasdaq_warn_notifications()
        return 0
    if args.command == "market-signals":
        send_market_signal_notifications()
        return 0
    if args.command == "weekly-trend":
        send_weekly_trend_notifications()
        return 0
    if args.command == "stock-universe-report":
        send_stock_universe_report_notifications(args.previous, args.current)
        return 0
    if args.command == "market-events-review":
        send_market_events_review_notification(args.path)
        return 0
    if args.command == "admin-failure":
        send_admin_failure(args.message)
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
