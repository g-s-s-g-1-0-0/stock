"""Operator recovery check for the Dec 15 rollback. Retire 2026-12-28 after verification.

Retain only aggregate counts. Never persist private trades or personal identifiers.
"""
import hashlib
import json
import os
from pathlib import Path
from collections import Counter
from datetime import timedelta
from math import floor
from urllib.parse import quote

from calculator.account_allocation import reconcile_account_trades
from calculator.industry_classification import INDUSTRY_PROFILES
from scripts import record_web_api_logs as logs
from scripts.collecting_notifications import private_key, date_time


def check_private(owner, state, personal, settings):
    ids = [t["slotId"] for t in personal if t.get("slotId")]
    accounts = {"default"} | {a["id"] for a in settings.get("accounts", [])}
    receipts = set(state.get("collecting", {}).get("sentKeys", []))
    matches = 0
    for row in personal:
        ts = date_time(row.get("collectingRecordedAt"))
        if ts and row.get("collectingEntry") and row.get("slotId"):
            matches += private_key(ts.date().isoformat(), "fill", owner, row["slotId"]) in receipts
    return dict(has_rows=bool(personal), duplicate_ids=len(ids)-len(set(ids)),
                missing_ids=len(personal)-len(ids),
                orphaned=sum(logs.account_id(t) not in accounts for t in personal),
                has_recorded_entries=any(t.get("collectingEntry") for t in personal),
                matched_receipts=matches,
                has_prior_rows=any(t.get("buyDate") and t["buyDate"].replace(".", "-") < "2026-12-15" for t in personal))


def historical_inputs(old, trends):
    # Public snapshots from the first live-data commit containing each swing signal.
    archive = json.loads(Path(__file__).with_name("verified_signal_inputs.json").read_text())
    for row in trends:
        if row["date"] in archive["weeks"]:
            at, digest = archive["weeks"][row["date"]]
            if hashlib.sha256(json.dumps(row["ranks"]).encode()).hexdigest() != digest:
                raise ValueError("Ranking changed since verification")
            row["availableAt"] = at
    indexed = {r["slotId"]: dict(r) for r in old}
    for slot, source in archive["signals"].items():
        row = indexed[slot]
        if row["buyPrice"] != source["price"] or row["investmentType"] != "swing":
            raise ValueError("Historical price mismatch")
        if "quoteAt" in source:
            row["entryQuoteAt"] = source["quoteAt"]
    for row in indexed.values():
        # Only the incident workflow may replace a frozen classification.
        profile = INDUSTRY_PROFILES[row["ticker"]]
        row.pop("allocationBasis", None)
        row["entryIndustry"] = profile["industry"]
        if row["investmentType"] == "swing":
            row["entryRiskGroup"] = row["riskGroup"] = profile["riskGroup"]
    return list(indexed.values()), trends + archive["previous"]


def verify_cash(rows, settings):
    """Independent replay of the operator's automatic swing amounts in whole won."""
    swing = [r for r in rows if logs.trade_investment_type(r) == "swing"]
    policy = settings["allocationByInvestmentType"]["swing"]
    weights = policy["slotPercents"][:policy["slotCount"]]
    if not swing or not weights or any(logs.account_id(t) != "default" for t in swing):
        raise ValueError("Unexpected portfolio structure")
    cash = settings["initialCapital"]
    active = {}
    checks = 0
    events = []
    for row in swing:
        bought = logs.parse_trade_datetime(row.get("buyTimestamp") or row.get("entryQuoteAt") or row["buyDate"])
        basis = row.get("allocationBasis", {})
        at = basis.get("availableAt")
        if at and logs.parse_trade_datetime(at) > bought:
            raise ValueError("Future ranking")
        if not row["investmentAmount"]:
            continue
        if policy.get("megaTrendOnly") and row.get("allocationRequestedAmount") is None:
            if not at or basis["trendRank"] > 5:
                raise ValueError("Funded without a qualifying ranking")
        events.append((bought, 1, basis.get("trendRank", 99), row["ticker"], row))
        if not logs.is_tracked_trade(row):
            sold = logs.parse_trade_datetime(row["sellTimestamp"])
            if sold < bought:
                raise ValueError("Sale before entry")
            events.append((sold, 2 if bought == sold else 0, 0, row["ticker"], row))
    day = min(logs.parse_trade_date(t["buyDate"]) for t in swing)
    for stamp, action, _, ticker, row in sorted(events, key=lambda e: e[:4]):
        while day < stamp.astimezone(logs.KST).date():
            day += timedelta(days=1)
            freq = settings["frequency"]
            due = (day.weekday()+1) % 7 == settings.get("dayOfWeek") if freq == "weekly" else (
                day.day == settings["dayOfMonth"] and (freq != "yearly" or day.month == settings["monthOfYear"]))
            if due:
                cash += settings["amount"]
        if action != 1:
            cash += proceeds(active.pop(row["slotId"])[0])
            continue
        amount = row["investmentAmount"]
        if amount < 0 or amount > cash or len(active) >= len(weights):
            raise ValueError("Invalid cash or capacity")
        if any(r["ticker"] == ticker for r, _, _ in active.values()):
            raise ValueError("Duplicate funded ticker")
        slot = min(set(range(len(weights))) - {i for _, i, _ in active.values()})
        base = cash + sum(t["investmentAmount"] for t, _, _ in active.values())
        # Independently checked leveraged funds in the restored funded ledger.
        pct = min(5, weights[slot]) if ticker in {"SOXL", "USD", "HOOG", "QLD", "418660", "SOXS"} else weights[slot]
        exposure = sum(size for t, _, size in active.values() if t.get("riskGroup") == row.get("riskGroup"))
        if exposure + pct > 20:
            raise ValueError("Industry exposure exceeded")
        if row.get("allocationRequestedAmount") is None and amount != min(cash, floor(base * pct / 100)):
            raise ValueError("Swing amount mismatch")
        active[row["slotId"]] = (row, slot, pct)
        cash -= amount
        checks += 1
    if not checks:
        raise ValueError("No funded control")
    return checks


def proceeds(row):
    amount = row["investmentAmount"]
    return amount + floor(amount * row["returnPct"] / 100 + .5)


def verify_prefixes(prepared, updated, stocks, settings, history):
    """Replay every signal batch with later reports, signals and proceeds removed."""
    def start(row):
        return logs.parse_trade_datetime(row.get("buyTimestamp") or row.get("entryQuoteAt"))

    expected = {row["slotId"]: row["investmentAmount"] for row in updated}
    checked = 0
    for cutoff in sorted({start(row) for row in prepared}):
        prefix = []
        for row in prepared:
            if start(row) > cutoff:
                continue
            if row.get("sellTimestamp") and logs.parse_trade_datetime(row["sellTimestamp"]) > cutoff:
                row = dict(row, sellDate="보유 중", sellPrice="-", returnPct=0, status="보유 중")
                row.pop("sellTimestamp")
                if row.get("allocationSignalStatus") != "매수 보류":
                    row["allocationSignalStatus"] = "보유 중"
            prefix.append(row)
        reports = [t for t in history if t.get("availableAt") and logs.parse_trade_datetime(t["availableAt"]) <= cutoff]
        replay = reconcile_account_trades(prefix, stocks, settings, reports)
        for row in replay:
            if row["investmentAmount"] != expected[row["slotId"]]:
                raise ValueError("Later data changed an earlier allocation: " + row["ticker"])
            checked += start(row) == cutoff
    print("Point-in-time allocations verified", checked)


def check_themes(trades, reports):
    for row in trades:
        basis = row["allocationBasis"]
        profile = INDUSTRY_PROFILES[row["ticker"]]
        signal = logs.parse_trade_datetime(row.get("buyTimestamp") or row["entryQuoteAt"])
        eligible = [report for report in reports if report.get("availableAt")
                    and logs.parse_trade_datetime(report["availableAt"]) <= signal
                    and 0 <= (logs.parse_trade_date(row["buyDate"]) - logs.parse_trade_date(report["date"])).days < 7]
        report = max(eligible, key=lambda item: logs.parse_trade_datetime(item["availableAt"]), default={})
        rank = next((i for i, text in enumerate(report.get("ranks", [])[:10], 1)
                     if text.partition("|")[0].strip() in profile["themes"]), 99)
        if (basis["industry"] != profile["industry"] or basis["trendRank"] != rank
                or basis["availableAt"] != report.get("availableAt")):
            raise ValueError("Signal classification mismatch " + row["ticker"])
    print("Verified historical classifications", len(trades))


def correct_industries(stocks):
    cache = logs.TRADE_LOG_CACHE_PATH.parent
    universe = cache.parent / "search_universe.json"
    changes = {}
    for path in (universe, logs.API_DIR / "stock-search.json", logs.API_DIR / "valuation.json"):
        data = logs.load_json(path, {})
        rows = data["rows"]
        lookup = rows if isinstance(rows, dict) else {r["ticker"]: r for r in rows}
        for symbol, profile in INDUSTRY_PROFILES.items():
            lookup[symbol]["industry"] = profile["industry"]
            lookup[symbol].pop("industryReviewedAt", None)
        changes[path] = data
        if path != universe:
            changes[cache / path.name] = data
    for row in stocks:
        row["industry"] = INDUSTRY_PROFILES[row["ticker"]]["industry"]
    if {row["ticker"] for row in stocks} != set(INDUSTRY_PROFILES):
        raise ValueError("Review changed coverage before publishing")
    print("Verified company profiles", len(stocks))
    return changes


def main():
    primary = os.environ["ADMIN_EMAILS"].split(",")[0].lower().strip()
    if not primary:
        raise RuntimeError("Missing operator")
    profile, = logs.supabase_request("/rest/v1/profiles?select=id&is_admin=eq.true&email=eq." + quote(primary, safe=""))
    owner = profile["id"]
    record, = logs.supabase_request("/rest/v1/user_settings?select=personal_trade_logs,contribution_settings&owner_id=eq." + quote(owner, safe=""))
    settings = record["contribution_settings"]
    state = logs.load_json(logs.RUNTIME_STATE_PATH, {})
    print("Private integrity", check_private(owner, state, record["personal_trade_logs"], settings))
    stocks = logs.load_json(logs.STOCK_PUBLIC_PATH, {})["rows"]
    technical = logs.load_json(logs.TECHNICAL_PUBLIC_PATH, {})["rows"]
    trends = logs.account_trend_rows()
    payload = logs.load_json(logs.TRADE_LOG_PUBLIC_PATH, {})
    old = payload["rows"]
    if not settings.get("allocationByInvestmentType", {}).get("swing") or len(stocks) < 60 or len(old) < 160:
        raise RuntimeError("Missing verified recovery inputs")
    if len({r["slotId"] for r in old}) != len(old) or max(r['date'] for r in trends) < '2026.12.21':
        raise RuntimeError("Missing verified recovery inputs")
    changes = correct_industries(stocks)
    prepared, history = historical_inputs(old, trends)
    updated = reconcile_account_trades(prepared, stocks, settings, history)
    if updated != reconcile_account_trades(updated, stocks, settings, trends):
        raise RuntimeError("Replay inconsistent")
    for previous, current in zip(old, updated, strict=True):
        for key in ("slotId", "investmentAccountId", "buyPrice", "buyTimestamp", "buyDate",
                    "sellTimestamp", "sellPrice", "ticker", "strategy", "allocationRequestedAmount"):
            if previous.get(key) != current.get(key):
                raise RuntimeError("Historical record changed")
        if not logs.is_tracked_trade(previous) and current["status"] != previous["status"]:
            raise RuntimeError("Closed trade status changed")
        if logs.is_tracked_trade(current) and (current["status"] == "보유 중") != (current["investmentAmount"] > 0):
            raise RuntimeError("Allocation mismatch")
        if current["investmentType"] == "long_term" and current["investmentAmount"] != previous["investmentAmount"]:
            raise RuntimeError("Long-term cash check failed")
        if "�" in str(current):
            raise RuntimeError("Encoding error")
    hyundai = next(t for t in updated if t["slotId"] == "005380_swing_7_20261221_1")
    if hyundai["status"] != "매수 보류" or hyundai["investmentAmount"]:
        raise ValueError("Entry before publication")
    check_themes(updated, history)
    amat = next(t for t in updated if t["slotId"] == "AMAT_swing_7_20261219_1")
    if (amat["allocationBasis"]["trendRank"] != 2 or amat["investmentAmount"]
            or amat["postRiskGroupPercent"] <= 20 or "20%" not in amat["allocationReason"]):
        raise ValueError("AMAT must respect the semiconductor risk cap")
    verify_prefixes(prepared, updated, stocks, settings, history)
    print("Verified funded swing amounts", verify_cash(updated, settings))
    print("Operator positions", len(updated), Counter(x["status"] for x in updated))
    print("Amount changes", sum(x["investmentAmount"] != y["investmentAmount"] for x,y in zip(old, updated)))
    if os.environ.get("APPLY_PUBLIC") == "true":
        # Keep personal_trade_logs read-only and guard against a concurrent settings edit.
        current, = logs.supabase_request("/rest/v1/user_settings?select=contribution_settings&owner_id=eq." + quote(owner, safe=""))
        if current["contribution_settings"] != settings:
            raise RuntimeError("Settings changed")
        for path, data in changes.items():
            path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        logs.sync_account_allocation_guidance(stocks, technical, updated)
        for path, rows, writer in [(logs.TECHNICAL_PUBLIC_PATH,technical,logs.write_technical_payload),
                                   (logs.STOCK_PUBLIC_PATH,stocks,logs.write_stock_payload)]:
            data = logs.load_json(path,{})
            writer({**data,"rows":rows})
        report = logs.load_json(logs.API_DIR / "market-trends.json", {})
        for parent in (logs.API_DIR, logs.TRADE_LOG_CACHE_PATH.parent):
            (parent / "market-trends.json").write_text(json.dumps({**report, "rows": trends}, ensure_ascii=False, indent=2) + "\n")
        logs.write_trade_logs({**payload, "rows":updated})


if __name__ == "__main__":
    main()
