"""Replay published prices for the operator's established investing targets.

Dry run by default. Recovery never invents fills: rows are system signal holdings,
with the original signal timestamp, price, and previously recorded plan amount.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from html import escape
import json
import os
from pathlib import Path
import re
import urllib.parse
import urllib.request

from scripts import collecting_notifications as collecting
from scripts import web_refresh_notifications as notifications
from scripts.record_web_api_logs import write_trade_logs


def github_json(path):
    request = urllib.request.Request(
        "https://api.github.com/repos/" + os.environ["GITHUB_REPOSITORY"] + path,
        headers={"Authorization": "Bearer " + os.environ["GH_TOKEN"]},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def published_snapshots(start, end, directory):
    commits = []
    for page in range(1, 30):
        query = urllib.parse.urlencode({
            "sha": "live-data", "path": "web/public/api/technical.json",
            "since": (start - timedelta(days=1)).isoformat(), "until": end.isoformat(),
            "per_page": 100, "page": page,
        })
        batch = github_json("/commits?" + query)
        commits.extend(batch)
        if len(batch) < 100:
            break
    else:
        raise RuntimeError("History exceeded the bounded recovery window")

    def download(commit):
        sha = commit["sha"]
        path = directory / (sha + ".json")
        if not path.exists():
            url = f"https://raw.githubusercontent.com/{os.environ['GITHUB_REPOSITORY']}/{sha}/web/public/api/technical.json"
            with urllib.request.urlopen(url, timeout=90) as response:
                path.write_bytes(response.read())
        data = notifications.read_json(path)
        at = collecting.date_time(data.get("meta", {}).get("updatedAt"))
        return at, sha, path

    directory.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=6) as pool:
        snapshots = list(pool.map(download, commits))
    return sorted((at, sha, path) for at, sha, path in snapshots if at and start <= at <= end)


def historical_entry_codes(row, vix):
    """Use the recorded checks, with the stricter fresh-entry VIX threshold."""
    if "collectingEntrySignalCodes" in row:
        return row["collectingEntrySignalCodes"]
    if row.get("marketEvent") != "당분간 없음":
        return []
    sections = str(row.get("conditionSummary") or "").split(" | ")
    checks = {}
    for section in sections:
        match = re.match(r"전략([12]) \d+/(\d+) - (.*)", section)
        if match:
            flags = re.findall(r":(통과|실패)(?: / |$)", match[3])
            if len(flags) == int(match[2]):
                checks[match[1]] = [flag == "통과" for flag in flags]
    first = checks.get("1", [])
    if len(first) == 6:
        first[1] = vix is not None and vix >= collecting.STRATEGY_RULES["VIX_MIN"]
        if all(first):
            return ["1"]
    second = checks.get("2", [])
    return ["2"] if len(second) == 4 and all(second) else []


def replay(baselines, snapshots, actual_trades):
    ledger = {}
    candidates = []
    processed = set()
    for at, sha, path in snapshots:
        if at in processed:
            continue
        processed.add(at)
        data = notifications.read_json(path)
        snapshot = {row[0]: row[1] for row in data.get("marketSnapshot", []) if len(row) > 1}
        vix = collecting.metric(snapshot, "VIX (변동성지수)")
        cnn = collecting.metric(snapshot, "CNN 공포·탐욕지수")
        fear = (vix is not None and vix >= collecting.FEAR_VIX) or (cnn is not None and 0 <= cnn <= collecting.FEAR_CNN_MAX)
        for (account_id, ticker), baseline in baselines.items():
            initial_at = collecting.date_time(baseline["buyTimestamp"])
            if at <= initial_at:
                continue
            row = data.get("rows", {}).get(ticker)
            if not row or collecting.positive_price(row.get("currentPrice")) is None:
                continue
            market = row.get("market")
            if market not in {"KR", "US"}:
                continue
            local = at.astimezone(notifications.KST if market == "KR" else notifications.ET)
            if local.date() not in collecting.monthly_sessions(market, local.year, local.month) or local.hour < (9 if market == "KR" else 4):
                continue
            codes = (["2"] if fear else []) + [
                {"1": "3", "2": "4"}[code] for code in historical_entry_codes(row, vix)
                if code in {"1", "2"}
            ]
            for code in ("2", "3", "4"):
                key = (account_id, ticker, code)
                if key not in ledger and code == collecting.collecting_strategy_code(baseline.get("strategy")):
                    ledger[key] = (initial_at, collecting.positive_price(baseline["buyPrice"]))
                for trade in actual_trades:
                    recorded = collecting.date_time(trade.get("collectingRecordedAt"))
                    if (trade.get("collectingEntry") and recorded and recorded <= at
                        and (trade.get("investmentAccountId") or "default") == account_id
                        and trade.get("ticker") == ticker
                        and collecting.collecting_strategy_code(trade.get("strategy")) == code
                        and (key not in ledger or recorded > ledger[key][0])):
                        ledger[key] = (recorded, collecting.positive_price(trade.get("buyPrice")))
                if code not in codes or not collecting.repeat_buy_allowed(ledger.get(key), collecting.positive_price(row["currentPrice"]), market, at):
                    continue
                account = {"id": account_id, "nickname": baseline.get("investmentAccountName")}
                signal = collecting.operator_signal_row(account, ticker, row, code, baseline.get("allocationRequestedAmount", baseline.get("investmentAmount")), at)
                # Separate strategies may become eligible at the same published time.
                signal["slotId"] = collecting.private_key(at.isoformat(), "collecting-recovery", account_id, ticker, code)
                signal["collectingRecovery"] = {"sourceCommit": sha, "strategyCode": code, "reason": "재매수 대기 해제 후 활성 신호 누락 복원"}
                candidates.append(signal)
                ledger[key] = (at, collecting.positive_price(row["currentPrice"]))
    return candidates, ledger


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--start", default="2026-11-09T00:00:00+00:00")
    parser.add_argument("--end", required=True, help="Last affected published snapshot, with timezone")
    args = parser.parse_args()
    primary = next(email.strip().lower() for email in os.environ["ADMIN_EMAILS"].split(",") if email.strip())
    recipient = next(r for r in notifications.load_recipients() if r.is_admin and r.email.lower() == primary)
    settings_rows = notifications.supabase_request(
        "/rest/v1/user_settings?select=personal_trade_logs&owner_id=eq." + urllib.parse.quote(recipient.owner_id, safe="")
    )
    payload = notifications.read_json(notifications.DEFAULT_CURRENT_TRADE_LOGS)
    baselines = {}
    start = collecting.date_time(args.start)
    if start is None:
        raise ValueError("A timezone-aware start is required")
    for trade in payload.get("rows", []):
        if trade.get("collectingSystemEntry") and not trade.get("collectingRecovery"):
            at = collecting.date_time(trade.get("buyTimestamp"))
            if at and at >= start:
                key = (trade.get("investmentAccountId") or "default", trade["ticker"])
                if key not in baselines or at < collecting.date_time(baselines[key]["buyTimestamp"]):
                    baselines[key] = trade
    if not baselines:
        raise RuntimeError("No recorded baseline holdings; refusing to infer historical targets")
    end = collecting.date_time(args.end)
    if end is None or end < start or end > datetime.now(timezone.utc):
        raise ValueError("Recovery end must be between start and now")
    snapshots = published_snapshots(start, end, Path(os.environ.get("RUNNER_TEMP", "/tmp")) / "collecting-replay")
    candidates, ledger = replay(baselines, snapshots, settings_rows[0].get("personal_trade_logs") or [])
    known = {row.get("slotId") for row in payload.get("rows", [])}
    additions = [row for row in candidates if row["slotId"] not in known]
    report = {"snapshotCount": len(snapshots), "baselineTargets": len(baselines), "signals": additions}
    Path("collecting-recovery-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if not args.apply:
        return
    state = notifications.read_json(notifications.NOTIFICATION_STATE)
    recovery = state.setdefault("collectingRecovery", {})
    sent = set(recovery.get("sentKeys", []))
    unsent = [row for row in additions if row["slotId"] not in sent]
    if unsent:
        rows = "".join(
            f"<p>{escape(row.get('investmentAccountName') or '')} · {escape(row['ticker'])} · "
            f"{escape(row['buyTimestamp'])} · {escape(row['buyPrice'])}<br>"
            f"{escape(collecting.STRATEGIES[row['collectingRecovery']['strategyCode']])}</p>"
            for row in unsent
        )
        body = notifications.signal_email_layout(
            "가치투자 누락 신호 복원", f"{len(unsent)}건의 과거 매수 신호를 투자 로그에 복원했습니다.",
            "<p>현재의 신규 매수 권유가 아닌 과거 누락 알림입니다. 아래 날짜·가격은 당시 공개된 분석 데이터 기준이며 실제 체결 기록이 아닙니다. 계획 금액은 최초 시스템 기록의 금액을 사용했습니다.</p>" + rows,
            "#15803d", "매수 신호 복원", "#f0fdf4", "#166534",
        )
        # The user explicitly requested email, even if their usual channel is Slack.
        notifications.send_email(recipient.email, "가치투자 누락 매수 신호 복원", notifications.append_notification_footer(body, recipient, "opinionChangeEmail"))
        sent.update(row["slotId"] for row in unsent)
    payload["rows"].extend(additions)
    write_trade_logs(payload)
    for (account_id, ticker, code), (at, price) in ledger.items():
        key = collecting.private_key("buy", recipient.owner_id, account_id, ticker, code)
        existing = state.setdefault("collectingLastBuy", {}).get(key, {})
        previous = collecting.date_time(existing.get("at"))
        if previous is None or previous <= at:
            state["collectingLastBuy"][key] = {"at": at.isoformat(), "price": price}
    recovery.update(sentKeys=sorted(sent), updatedAt=end.isoformat())
    notifications.write_json(notifications.NOTIFICATION_STATE, state)
    print(f"Recovered signals: {len(additions)}; emailed signals: {len(unsent)}")


if __name__ == "__main__":
    main()
