"""Opt-in close alerts. Never write to order, position or investing-alert state."""
from datetime import datetime, timedelta
from hashlib import sha256
from math import isfinite
import json

from calculator.market_extremes import scores, wilder_rsi
from calculator.sheet_sources import fetch_text
from scripts import web_refresh_notifications as mail
from scripts.collecting_notifications import metric, monthly_sessions

LABEL = {'fear': '공포', 'greed': '탐욕'}
LIMITS = {
    'fear': ('20 미만', '30 이상', '30 이하', '200일선 아래', 'QQQ −20% 또는 SPY −14% 이하'),
    'greed': ('80 초과', '15 이하', '70 이상', '200일선 위', 'QQQ +20% 또는 SPY +14% 이상'),
}


def closes(symbol, date):
    end = datetime.combine(date + timedelta(days=1), datetime.min.time(), mail.ET)
    url = (f'https://query1.finance.yahoo.com/v8/finance/chart/{symbol}'
           f'?period1=1262304000&period2={int(end.timestamp())}&interval=1d')
    result = json.loads(fetch_text(url))['chart']['result'][0]
    prices = {datetime.fromtimestamp(t, mail.ET).date(): price for t, price in
              zip(result['timestamp'], result['indicators']['quote'][0]['close'])
              if price is not None and isfinite(price) and price > 0}
    if max(prices) != date or min(prices).year != 2010:
        raise ValueError(f'Incomplete {symbol} history')
    return prices


def closing_scores(date, snapshot):
    cnn = metric(snapshot, 'CNN 공포·탐욕지수')
    vix = metric(snapshot, 'VIX (변동성지수)')
    if cnn is None or not 0 <= cnn <= 100 or vix is None or vix <= 0:
        raise ValueError('Missing CNN or VIX')
    q, s = closes('QQQ', date), closes('SPY', date)
    dates = sorted(q.keys() & s.keys())
    if len(dates) < 200 or dates[-200:] != sorted(q)[-200:] or dates[-200:] != sorted(s)[-200:]:
        raise ValueError('Inconsistent ETF sessions')
    qq = [q[d] for d in dates]
    return scores(qq, [s[d] for d in dates], cnn, vix, list(wilder_rsi(qq))[-1])


def deliver(date, readings, recipients, state):
    previous = state.get('marketExtremes', {})
    if previous.get('date', '') >= date:
        return 0
    pending = state.get('marketExtremesPending', {})
    sent = set(pending.get('sent', [])) if pending.get('date') == date else set()
    current = {'date': date}
    count = errors = 0
    for side, (flags, values) in readings.items():
        score = current[side] = sum(flags)
        thresholds = (5, 4, 3) if side == "greed" else (5, 3)
        levels = [n for n in thresholds if previous.get(side, 0) < n <= score]
        if not levels:
            continue
        subject = f'[GSSG] 시장 {LABEL[side]} {score}/5 · {date} 미국 장 마감'
        lines = ''.join(f'<li>{"충족" if flag else "미충족"} · {value} ({limit})</li>'
                        for flag, value, limit in zip(flags, values, LIMITS[side]))
        body = (f'<h2>{subject}</h2><ul>{lines}</ul>'
                '<p>시장 상태를 알려드리는 메일입니다. 매수·매도 주문이나 계좌 기록은 생성되지 않습니다.</p>')
        for user in recipients:
            key = next((f'{side}{n}Email' for n in levels
                        if mail.enabled(user, f'{side}{n}Email', default=False)), None)
            token = sha256(f'{date}:{side}:{user.owner_id or user.email}'.encode()).hexdigest()
            if not key or not user.email or token in sent:
                continue
            try:
                mail.send_email(user.email, subject, mail.append_notification_footer(body, user, key))
            except Exception as exc:
                print(f'::warning::Market email delivery failed ({type(exc).__name__})')
                errors += 1
                continue
            sent.add(token)
            count += 1
            state['marketExtremesPending'] = {'date': date, 'sent': sorted(sent)}
            mail.write_json(mail.NOTIFICATION_STATE, state)
    if errors:
        raise RuntimeError(f'{errors} market emails failed')
    state.pop('marketExtremesPending', None)
    state['marketExtremes'] = current
    mail.write_json(mail.NOTIFICATION_STATE, state)
    return count


def run():
    payload = mail.read_json(mail.DEFAULT_TECHNICAL)
    meta = payload.get('meta', {})
    if meta.get('failedReason') or not meta.get('lastSuccessfulRun'):
        return 0
    refreshed = datetime.fromisoformat(meta['lastSuccessfulRun'].replace('Z', '+00:00')).astimezone(mail.ET)
    now = datetime.now(mail.ET)
    if not timedelta(0) <= now-refreshed <= timedelta(hours=4):
        return 0
    # Allow for delayed closes and overnight refreshes before premarket.
    if 4 <= refreshed.hour < 16 or (refreshed.hour == 16 and refreshed.minute < 30):
        return 0
    date = refreshed.date() - timedelta(days=int(refreshed.hour < 4))
    state = mail.read_json(mail.NOTIFICATION_STATE)
    if state.get('marketExtremes', {}).get('date', '') >= date.isoformat():
        return 0
    if date not in monthly_sessions('US', date.year, date.month):
        return 0
    readings = closing_scores(date, mail.market_snapshot_map())
    return deliver(date.isoformat(), readings, mail.load_recipients(), state)


if __name__ == '__main__':
    print(f'Sent market emails: {run()}')
