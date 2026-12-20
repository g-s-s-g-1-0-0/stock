"""Replay the 13-item historical notification without changing live state."""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import record_web_api_logs as logs
from scripts import web_refresh_notifications as mail

# Selected public fields from live-data commit 49a8743d66aa008f0b95537995ffcba141d2d95e
# and its parent. A main-only checkout has neither snapshot.
SNAPSHOT = Path(__file__).with_name('opinion_preview_20261026.json')
TICKERS = {'AMD', 'ASX', 'BE', 'CRDO', 'STX', 'TER', 'VST', 'GNRC', 'QQQ', 'QLD', 'USD', 'ARM', 'COHU'}


class HistoricalClock(datetime):
    @classmethod
    def now(cls, tz=None):
        value = datetime(2026, 10, 26, 9, tzinfo=timezone.utc)
        return value.astimezone(tz) if tz else value.replace(tzinfo=None)


def build_preview():
    data = json.loads(SNAPSHOT.read_text(encoding='utf-8'))
    rows = {row['ticker']: row for row in data['technical']}
    with patch.object(logs, 'datetime', HistoricalClock):
        logs.repair_unqualified_buy_opinions(data['current'], rows, data['current_trades'], HistoricalClock.now().date())
    data['technical'] = rows
    with TemporaryDirectory() as temp:
        paths = {}
        for name, records in data.items():
            paths[name] = Path(temp) / (name + '.json')
            paths[name].write_text(json.dumps({'rows': records}, ensure_ascii=False), encoding='utf-8')
        with patch.object(mail, 'runtime_reset_state', return_value={}):
            changes = mail.opinion_changes(paths['previous'], paths['current'], paths['technical'],
                                          paths['previous_trades'], paths['current_trades'])
    changes = [change for change in changes if change['ticker'] in TICKERS]
    assert len(changes) == len(TICKERS) and {c['ticker'] for c in changes} == TICKERS
    assert all(c['to'] == '관망' for c in changes if c['ticker'] != 'QLD')
    deferred = next(c for c in changes if c['ticker'] == 'QLD')
    assert deferred['to'] == '매도' and '매수 보류' in deferred['allocationNote']
    assert all('entryNote' not in c for c in changes)
    stocks = {r['ticker']: r for r in data['current']}
    buy, watch, sell = mail.opinion_groups_for_tickers(stocks, TICKERS, set())
    with patch.object(mail, 'now_labels', return_value=('2026-10-26 18:00 (당시 기준)', '2026-10-26 05:00 (당시 기준)')):
        body = mail.opinion_email_body(changes, buy, watch, sell)
    body = '<p style="font-size:13px;color:#666">[임시 확인용] 2026년 10월 26일 18시의 13개 항목을 수정된 기준으로 재구성했습니다. 현재 매매 안내가 아닙니다.</p>' + body
    assert '신규 진입' not in body and '권장 매도가:' not in body
    return changes, body


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--send', action='store_true')
    parser.add_argument('--output', default='/tmp/opinion-email-preview.html')
    args = parser.parse_args()
    changes, body = build_preview()
    Path(args.output).write_text(body, encoding='utf-8')
    for change in changes:
        print(change['ticker'], change['from'], '→', change['to'], change['reason'])
    if args.send:
        recipients = [r for r in mail.load_recipients() if r.is_admin and r.investment_type == 'swing']
        if len(recipients) != 1 or not recipients[0].email:
            raise RuntimeError('Expected exactly one swing administrator email recipient')
        recipient = recipients[0]
        result = mail.send_email(recipient.email, '[임시 확인용] 투자의견 변경 13개 항목 · 10/26 18시 기준', body)
        print('Preview email accepted:', mail.masked_email(recipient.email), result)
