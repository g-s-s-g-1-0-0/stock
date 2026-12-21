"""Refresh web caches for tickers currently saved in Supabase watchlists."""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from calculator import build_stock_universe
from calculator.industry_review import preserve_reviewed_industries, review_universe_industries
from calculator.pipeline import build_stock_search_cache, read_search_universe, run, write_cache
from calculator.ticker_aliases import canonical_ticker
from scripts.record_signal_snapshots import record_daily_signal_snapshots

VALID_TASKS = {"stock-universe", "valuation", "technical", "stocks", "market-trends", "market-events"}
TRADE_LOG_PATHS = [
    ROOT_DIR / "web" / "public" / "api" / "trade-logs.json",
    ROOT_DIR / "data" / "cache" / "trade-logs.json",
]
WATCHLIST_CACHE_PATH = ROOT_DIR / "data" / "cache" / "watchlists.json"
SUPABASE_RETRY_STATUS_CODES = {408, 425, 429, 500, 502, 503, 504}
SUPABASE_MAX_ATTEMPTS = 3


def supabase_request(path: str) -> list[dict]:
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


def load_watchlist_tickers() -> list[str]:
    rows = load_watchlist_rows()
    tickers: list[str] = []
    for row in rows:
        append_watchlist_values(tickers, row.get("tickers"))
        by_type = row.get("tickers_by_type")
        if isinstance(by_type, dict):
            for values in by_type.values():
                append_watchlist_values(tickers, values)
    return tickers


def load_watchlist_rows() -> list[dict]:
    return supabase_request(
        "/rest/v1/watchlists?select=id,scope,owner_id,tickers,tickers_by_type,watchlist_sort,updated_at&order=scope.asc,updated_at.asc"
    )


def write_watchlist_snapshot(rows: list[dict]) -> None:
    WATCHLIST_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    snapshot_rows = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        snapshot_rows.append({
            "id": row.get("id"),
            "scope": row.get("scope"),
            "ownerId": row.get("owner_id"),
            "tickers": row.get("tickers") if isinstance(row.get("tickers"), list) else [],
            "tickersByType": row.get("tickers_by_type") if isinstance(row.get("tickers_by_type"), dict) else {},
            "watchlistSort": row.get("watchlist_sort") if isinstance(row.get("watchlist_sort"), dict) else None,
            "remoteUpdatedAt": row.get("updated_at"),
        })
    payload = {
        "meta": {
            "kind": "watchlists",
            "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "rowCount": len(snapshot_rows),
        },
        "rows": snapshot_rows,
    }
    WATCHLIST_CACHE_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def load_requested_tickers() -> list[str]:
    tickers: list[str] = []
    for value in os.environ.get("REFRESH_TICKERS", "").replace(",", " ").split():
        append_unique(tickers, value)
    return tickers


def append_unique(tickers: list[str], value: object) -> None:
    ticker = canonical_ticker(value)
    if ticker and ticker not in tickers:
        tickers.append(ticker)


def append_watchlist_values(tickers: list[str], values: object) -> None:
    if not isinstance(values, list):
        return
    for value in values:
        append_unique(tickers, value)


def load_trade_log_tickers() -> list[str]:
    for path in TRADE_LOG_PATHS:
        if not path.exists():
            continue
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        rows = payload.get("rows") if isinstance(payload, dict) else []
        tickers: list[str] = []
        for row in rows if isinstance(rows, list) else []:
            if isinstance(row, dict):
                append_unique(tickers, row.get("ticker"))
        return tickers
    return []


def load_personal_open_trade_tickers() -> list[str]:
    """개인 로그의 '보유 중' 종목. 관심종목에서 빠져도 청산 추적을 위해 universe에 유지한다."""
    try:
        rows = supabase_request("/rest/v1/user_settings?select=personal_trade_logs")
    except OSError:
        return []
    tickers: list[str] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        trades = row.get("personal_trade_logs")
        if not isinstance(trades, list):
            continue
        for trade in trades:
            if isinstance(trade, dict) and str(trade.get("status") or "") == "보유 중":
                append_unique(tickers, trade.get("ticker"))
    return tickers


def refresh_tickers() -> list[str]:
    rows = load_watchlist_rows()
    write_watchlist_snapshot(rows)
    tickers: list[str] = []
    for row in rows:
        append_watchlist_values(tickers, row.get("tickers"))
        by_type = row.get("tickers_by_type")
        if isinstance(by_type, dict):
            for values in by_type.values():
                append_watchlist_values(tickers, values)
    for ticker in load_requested_tickers():
        append_unique(tickers, ticker)
    for ticker in load_trade_log_tickers():
        append_unique(tickers, ticker)
    for ticker in load_personal_open_trade_tickers():
        append_unique(tickers, ticker)
    return tickers


def universe_for_tickers(tickers: list[str]) -> list[dict[str, str]]:
    requested = set(tickers)
    rows_by_ticker = {
        str(row.get("ticker", "")).strip().upper(): row
        for row in read_search_universe()
        if isinstance(row, dict)
    }
    universe = []
    for ticker in tickers:
        row = rows_by_ticker.get(ticker)
        if not row:
            continue
        universe.append({
            key: row[key]
            for key in ("ticker", "name", "market", "category", "industry", "rawIndustry", "products", "industryReviewedAt", "etfFlag", "instrumentType")
            if key in row
        })

    return universe


def latest_market_trend_text() -> str:
    for path in (
        ROOT_DIR / "web" / "public" / "api" / "market-trends.json",
        ROOT_DIR / "data" / "cache" / "market-trends.json",
    ):
        if not path.exists():
            continue
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        rows = payload.get("rows") if isinstance(payload, dict) else []
        if not isinstance(rows, list) or not rows:
            continue
        latest = next((row for row in reversed(rows) if isinstance(row, dict)), {})
        ranks = latest.get("ranks") if isinstance(latest.get("ranks"), list) else []
        summary = str(latest.get("summary") or "").strip()
        rank_text = "\n".join(str(rank) for rank in ranks if str(rank).strip())
        parts = [part for part in (summary, rank_text) if part]
        if parts:
            return "\n".join(parts)
    return ""


def refresh_search_universe() -> dict:
    previous = None
    if build_stock_universe.OUTPUT_PATH.exists():
        try:
            previous = json.loads(build_stock_universe.OUTPUT_PATH.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            previous = None
    payload = build_stock_universe.build()
    if isinstance(previous, dict):
        payload = preserve_reviewed_industries(payload, previous)
    build_stock_universe.OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    build_stock_universe.OUTPUT_PATH.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    search_payload = build_stock_search_cache()
    write_cache("stock-search", search_payload)
    return payload


def enrich_search_universe(tickers: list[str]) -> int:
    if not tickers or not build_stock_universe.OUTPUT_PATH.exists():
        return 0
    try:
        payload = json.loads(build_stock_universe.OUTPUT_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return 0
    if not isinstance(payload, dict):
        return 0

    enriched_payload, changed = build_stock_universe.enrich_industries(payload, tickers)
    if not changed:
        return 0

    build_stock_universe.OUTPUT_PATH.write_text(
        json.dumps(enriched_payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    search_payload = build_stock_search_cache()
    write_cache("stock-search", search_payload)
    return changed


def review_search_universe_industries(tickers: list[str]) -> int:
    if not tickers or not build_stock_universe.OUTPUT_PATH.exists():
        return 0
    api_key = os.environ.get("GROQ_API_KEY", "").strip()
    if not api_key:
        print("industry review skipped: GROQ_API_KEY missing")
        return 0
    try:
        payload = json.loads(build_stock_universe.OUTPUT_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return 0
    if not isinstance(payload, dict):
        return 0

    reviewed_payload, changed = review_universe_industries(
        payload,
        tickers,
        trend_text=latest_market_trend_text(),
        api_key=api_key,
    )
    if not changed:
        return 0

    build_stock_universe.OUTPUT_PATH.write_text(
        json.dumps(reviewed_payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    search_payload = build_stock_search_cache()
    write_cache("stock-search", search_payload)
    return changed


def parse_tasks(argv: list[str]) -> list[str]:
    raw_values = argv or [os.environ.get("REFRESH_TASKS", "all")]
    tasks: list[str] = []
    for raw in raw_values:
        for value in str(raw or "").replace(",", " ").split():
            task = value.strip()
            if not task:
                continue
            if task == "all":
                return ["stock-universe", "valuation", "technical", "stocks", "market-trends", "market-events"]
            if task not in VALID_TASKS:
                raise SystemExit(f"unknown refresh task: {task}")
            if task not in tasks:
                tasks.append(task)

    if not tasks:
        return ["valuation", "technical", "stocks", "market-trends", "market-events"]
    if "stock-universe" in tasks and "stocks" not in tasks:
        tasks.append("stocks")
    if ("valuation" in tasks or "technical" in tasks) and "stocks" not in tasks:
        tasks.append("stocks")
    return tasks


def main() -> None:
    tasks = parse_tasks(sys.argv[1:])
    tickers = refresh_tickers()
    if "stock-universe" in tasks:
        payload = refresh_search_universe()
        print(f"wrote search-universe: {payload['meta']['updatedAt']} ({payload['meta']['count']} stocks)")
    if any(task in tasks for task in ("stock-universe", "valuation", "stocks")):
        enriched_count = enrich_search_universe(tickers)
        print(f"industry enriched search-universe rows: {enriched_count}")
    if "stock-universe" in tasks:
        reviewed_count = review_search_universe_industries(tickers)
        print(f"industry reviewed search-universe rows: {reviewed_count}")
    universe = universe_for_tickers(tickers)
    print(f"refresh universe size: {len(universe)}")
    print(f"refresh tasks: {', '.join(tasks)}")
    if "valuation" in tasks:
        run("valuation", universe=universe)
    if "technical" in tasks:
        run("technical", universe=universe)
        record_daily_signal_snapshots()
    if "stocks" in tasks:
        run("stocks", universe=universe)
    if "market-trends" in tasks:
        run("market-trends")
    if "market-events" in tasks:
        run("market-events")


if __name__ == "__main__":
    main()
