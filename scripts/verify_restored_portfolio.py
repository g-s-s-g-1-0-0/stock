"""Operator recovery check for the Dec 15 rollback. Retire 2026-12-28 after verification.

Retain only aggregate counts. Never persist private trades or personal identifiers.
"""
import os
from collections import Counter
from datetime import timedelta
from math import floor
from urllib.parse import quote

from calculator.account_allocation import reconcile_account_trades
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


def verify_cash(rows, settings):
    """Independent replay of the operator's automatic swing amounts in whole won."""
    swing = [r for r in rows if logs.trade_investment_type(r) == "swing"]
    policy = settings["allocationByInvestmentType"]["swing"]
    weights = policy["slotPercents"][:policy["slotCount"]]
    if not swing or not weights or any(logs.account_id(t) != "default" for t in swing):
        raise ValueError("Unexpected portfolio structure")
    cash = settings["initialCapital"]
    dates = {logs.parse_trade_date(t["buyDate"]) for t in swing}
    dates.update(logs.parse_trade_date(t["sellDate"]) for t in swing if not logs.is_tracked_trade(t))
    day = min(dates)
    active = {}
    checks = 0
    while day <= max(dates):
        if day > min(dates):
            freq = settings["frequency"]
            due = (day.weekday()+1) % 7 == settings.get("dayOfWeek") if freq == "weekly" else (
                day.day == settings["dayOfMonth"] and (freq != "yearly" or day.month == settings["monthOfYear"]))
            if due:
                cash += settings["amount"]
        exits = [r for r in swing if not logs.is_tracked_trade(r) and logs.parse_trade_date(r["sellDate"]) == day]
        for row in exits:
            if row["slotId"] in active:
                cash += proceeds(active.pop(row["slotId"]))
        base = cash + sum(t["investmentAmount"] for t in active.values())
        buys = [r for r in swing if logs.parse_trade_date(r["buyDate"]) == day and r["investmentAmount"]]
        for row in buys:
            amount = row["investmentAmount"]
            if amount < 0 or amount > cash or len(active) >= len(weights):
                raise ValueError("Invalid cash or capacity")
            if any(r["ticker"] == row["ticker"] for r in active.values()):
                raise ValueError("Duplicate funded ticker")
            if row.get("allocationRequestedAmount") is None:
                expected = {min(cash, floor(base * pct / 100)) for pct in weights}
                if any(w >= 5 for w in weights):
                    expected.add(min(cash, floor(base * 5 / 100)))
                if amount not in expected:
                    raise ValueError("Swing amount mismatch")
            active[row["slotId"]] = row
            cash -= amount
            checks += 1
        for row in exits:
            if row["slotId"] in active:
                cash += proceeds(active.pop(row["slotId"]))
        day += timedelta(days=1)
    if not checks:
        raise ValueError("No funded control")
    return checks


def proceeds(row):
    amount = row["investmentAmount"]
    return amount + floor(amount * row["returnPct"] / 100 + .5)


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
    updated = reconcile_account_trades(old, stocks, settings, trends)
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
    print("Verified funded swing amounts", verify_cash(updated, settings))
    print("Operator positions", len(updated), Counter(x["status"] for x in updated))
    print("Amount changes", sum(x["investmentAmount"] != y["investmentAmount"] for x,y in zip(old, updated)))
    if os.environ.get("APPLY_PUBLIC") == "true":
        # Keep personal_trade_logs read-only and guard against a concurrent settings edit.
        current, = logs.supabase_request("/rest/v1/user_settings?select=contribution_settings&owner_id=eq." + quote(owner, safe=""))
        if current["contribution_settings"] != settings:
            raise RuntimeError("Settings changed")
        logs.sync_account_allocation_guidance(stocks, technical, updated)
        for path, rows, writer in [(logs.TECHNICAL_PUBLIC_PATH,technical,logs.write_technical_payload),
                                   (logs.STOCK_PUBLIC_PATH,stocks,logs.write_stock_payload)]:
            data = logs.load_json(path,{})
            writer({**data,"rows":rows})
        logs.write_trade_logs({**payload, "rows":updated})


if __name__ == "__main__":
    main()
