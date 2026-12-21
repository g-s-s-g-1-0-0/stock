from copy import deepcopy
from datetime import date, datetime, timezone
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from calculator import pipeline, sheet_sources
from calculator.leveraged_reference import is_inverse_product
from calculator.rules import IndicatorRow, evaluate_buy_condition, evaluate_exit_condition
from calculator.trend_strategies import build_trend_chart, build_trend_signal, chart_phase, trend_market_blocked
from scripts import record_web_api_logs as logs
from scripts import web_refresh_notifications as notifications


def bars():
    closes = [150 - .25 * i for i in range(280)]
    return [dict(date=f'2025-{i:03}', open=c, high=c + .2, low=c - .2, close=c, volume=1000000) for i, c in enumerate(closes)]


def buy(signal, **kwargs):
    current_price = kwargs.pop('current_price', 100)
    return evaluate_buy_condition(
        IndicatorRow(stock_name='TEST', current_price=current_price, ma200=90, rsi=50),
        vix=15, ixic_dist=kwargs.pop('ixic_dist', -2.5), ixic_filter_active=False,
        trend_market_allowed=kwargs.pop('trend_market_allowed', True),
        trend_signal={'signalClose': 100, 'stopPrice': 94, **signal}, **kwargs)


def test_chart_payload_has_averages_and_swing_lines():
    data = bars()
    for i in range(120):
        c = 80 + 6 * ((i % 20) - 10 if (i // 20) % 2 else 10 - (i % 20)) / 10 + i * .02
        data.append(dict(date=f'w{i}', open=c, high=c + .5, low=c - .5, close=c, volume=1000000))
    chart = build_trend_chart(data)
    closes = [r['close'] for r in data]
    assert len(chart['candles']) == len(chart['ma20']) == len(chart['ma200']) == 120
    assert chart['candles'][-1]['volume'] == 1000000
    assert chart['ma200'][0] == round(sum(closes[-319:-119]) / 200, 4)
    assert chart['ma20'][-1] == round(sum(closes[-20:]) / 20, 4)
    for line in (chart['resistanceLine'], chart['supportLine']):
        assert line['endIndex'] == 119 and line['endIndex'] - line['startIndex'] >= 5
    assert chart['resistanceLine']['endPrice'] > closes[-1] * .97
    assert chart['supportLine']['endPrice'] < closes[-1] * 1.03
    assert 'phase' not in chart


def test_retest_is_after_breakout_and_consumed_once():
    data = bars()
    resistance = max(r['high'] for r in data[-20:])
    data.append(dict(date='breakout', open=resistance*1.006, low=resistance*1.004, high=resistance*1.02, close=resistance*1.01, volume=1000000))
    assert chart_phase(data, len(data)-1)[0] == '상승 전환 초입'
    assert not build_trend_signal(data)['retest']
    data.append(dict(date='retest', open=resistance*1.005, low=resistance, high=resistance*1.01, close=resistance*1.005, volume=1000000))
    result = build_trend_signal(data)
    assert result['retest']
    assert result['resistance'] == resistance
    data.append({**data[-1], 'date': 'later'})
    assert not build_trend_signal(data)['retest']


@pytest.mark.parametrize('cancel', ['break', 'timeout'])
def test_retest_cancelled_after_support_break_or_ten_sessions(cancel):
    data = bars()
    resistance = max(r['high'] for r in data[-20:])
    data.append(dict(date='breakout', open=resistance*1.006, low=resistance*1.004, high=resistance*1.02, close=resistance*1.01, volume=1000000))
    if cancel == 'break':
        data.append(dict(date='failed', open=resistance*.96, low=resistance*.95, high=resistance*.97, close=resistance*.96, volume=1000000))
    else:
        data.extend(dict(date=str(i), open=resistance*1.04, low=resistance*1.02, high=resistance*1.05, close=resistance*1.04, volume=1000000) for i in range(10))
    data.append(dict(date='late', open=resistance*1.005, low=resistance, high=resistance*1.01, close=resistance*1.005, volume=1000000))
    assert not build_trend_signal(data)['retest']


def test_attempt_is_fresh_phase_and_no_future_bar_is_required():
    data = bars()
    data.append(dict(date='attempt', open=81, low=80, high=82, close=81, volume=1000000))
    result = build_trend_signal(data)
    assert result['attempt']
    assert result['stopPrice'] == min(r['low'] for r in data[-21:-1])*.97
    data.append({**data[-1], 'date': 'next'})
    assert not build_trend_signal(data)['attempt']
    assert build_trend_signal(data[:-1]) == result


def test_market_hysteresis_does_not_release_in_deep_crash():
    data = [dict(close=100.) for _ in range(220)]
    data.append(dict(close=85.))
    assert trend_market_blocked(data)
    data.append(dict(close=97.))
    assert trend_market_blocked(data)
    data.append(dict(close=98.))
    assert not trend_market_blocked(data)
    assert trend_market_blocked([])


@pytest.mark.parametrize('signal,expected', [({'retest':True},'5'), ({'attempt':True},'6'), ({'retest':True,'attempt':True},'5')])
def test_new_strategy_priority(signal, expected):
    assert buy(signal)['strategyType'] == expected


@pytest.mark.parametrize('kwargs', [{'ixic_dist':-3.01}, {'ixic_dist':9.01}, {'trend_market_allowed':False}, {'is_holding':True,'holding_strategy_type':'1'}])
def test_new_entry_market_and_holding_blocks(kwargs):
    assert buy({'attempt':True}, **kwargs)['strategyType'] is None


@pytest.mark.parametrize('code', ['5', '6'])
def test_trend_strategy_holding_uses_price_window_without_reentry_signal(code):
    result = buy({}, is_holding=True, holding_strategy_type=code, holding_signal_close=100)
    assert result['triggered']
    assert not result['entryTriggered']
    assert result['strategyType'] is None


@pytest.mark.parametrize('code', ['5', '6'])
def test_trend_strategy_holding_turns_watch_after_price_window(code):
    result = buy({}, is_holding=True, holding_strategy_type=code,
                 holding_signal_close=100,
                 current_price=104)
    assert not result['triggered']


def test_recovery_upper_bound_and_entry_risk_boundaries():
    assert buy({'attempt':True}, ixic_dist=18, is_recovery_market=True, nasdaq_buy_block_max=18)['strategyType'] == '6'
    assert buy({'attempt':True}, ixic_dist=18.01, is_recovery_market=True, nasdaq_buy_block_max=18)['strategyType'] is None
    assert buy({'attempt':True,'stopPrice':92})['strategyType'] == '6'
    assert buy({'attempt':True,'stopPrice':91.99})['strategyType'] is None
    assert buy({'retest':True,'candidatePrice':103.01})['strategyType'] is None


def _s7_touch_row():
    return IndicatorRow(
        stock_name='SOXS', current_price=101, ma20=100, ma50=120, ma120=130, ma200=140,
        candle_open=100, candle_low=99.8, close_d1=100,
    )


def test_voided_soxs_open_is_dropped_and_other_positions_stay():
    kept = logs.drop_voided_open_trades([
        {"slotId": "SOXS_swing_7_20261015_1", "status": "보유 중", "ticker": "SOXS"},
        {"slotId": "UBER_swing_7_20261015_1", "status": "보유 중", "ticker": "UBER"},
    ])
    assert [trade["ticker"] for trade in kept] == ["UBER"]


def test_only_negative_leverage_is_inverse():
    assert is_inverse_product({"ticker": "SOXS"})
    assert is_inverse_product({"ticker": "SQQQ"})
    assert not is_inverse_product({"ticker": "USD"})
    assert not is_inverse_product({"ticker": "SOXL"})
    assert not is_inverse_product({"ticker": "QQQ"})


def test_inverse_strategy_7_needs_qqq_at_or_above_the_long_ceiling():
    touched = _s7_touch_row()
    below = evaluate_buy_condition(
        touched, vix=15, ixic_dist=6.5, ixic_filter_active=False,
        trend_market_allowed=True, inverse=True, nasdaq_buy_block_max=9,
    )
    assert below['strategyType'] is None
    assert below['conditions']['7'][0] is False

    at_floor = evaluate_buy_condition(
        touched, vix=15, ixic_dist=9, ixic_filter_active=False,
        trend_market_allowed=False, inverse=True, nasdaq_buy_block_max=9,
    )
    assert at_floor['strategyType'] == '7'

    long_still = evaluate_buy_condition(
        touched, vix=15, ixic_dist=6.5, ixic_filter_active=False,
        trend_market_allowed=True, inverse=False, nasdaq_buy_block_max=9,
    )
    assert long_still['strategyType'] == '7'


def test_inverse_strategy_7_does_not_use_the_recovery_ceiling():
    result = evaluate_buy_condition(
        _s7_touch_row(), vix=15, ixic_dist=12, ixic_filter_active=False,
        trend_market_allowed=True, inverse=True, is_recovery_market=True,
        nasdaq_buy_block_max=14,
    )
    assert result['strategyType'] is None
    assert result['conditions']['7'][0] is False


def test_inverse_holding_strategy_7_turns_off_below_the_floor():
    held = evaluate_buy_condition(
        _s7_touch_row(), vix=15, ixic_dist=6.5, ixic_filter_active=False,
        trend_market_allowed=True, inverse=True, is_holding=True,
        holding_strategy_type='7', nasdaq_buy_block_max=9,
    )
    assert not held['triggered']


def test_inverse_strategy_3_market_gate_is_the_opposite_side_of_plus_seven():
    above = IndicatorRow(stock_name='SOXS', current_price=80, ma200=100, rsi=50, pct_b_low=20)
    passed = evaluate_buy_condition(
        above, vix=15, ixic_dist=7.23, ixic_filter_active=False, inverse=True,
    )
    failed = evaluate_buy_condition(
        above, vix=15, ixic_dist=6.46, ixic_filter_active=False, inverse=True,
    )
    recovery = evaluate_buy_condition(
        above, vix=15, ixic_dist=8, ixic_filter_active=False, inverse=True,
        is_recovery_market=True,
    )
    assert passed['conditions']['3'][0] is True
    assert failed['conditions']['3'][0] is False
    assert recovery['conditions']['3'][0] is False


def test_strategy_7_holding_stays_buy_while_its_conditions_hold():
    row = IndicatorRow(
        stock_name='UBER', current_price=101, ma20=100, ma50=120, ma120=130, ma200=140,
        candle_open=100, candle_low=99.8, close_d1=100,
    )
    held = evaluate_buy_condition(
        row, vix=15, ixic_dist=6.5, ixic_filter_active=False,
        trend_market_allowed=True, is_holding=True, holding_strategy_type='7',
        nasdaq_buy_block_max=9,
    )
    assert held['triggered']
    assert not held['entryTriggered']

    missed = evaluate_buy_condition(
        IndicatorRow(
            stock_name='UBER', current_price=101, ma20=90, ma50=80, ma120=70, ma200=60,
            candle_open=100, candle_low=95, close_d1=100,
        ),
        vix=15, ixic_dist=6.5, ixic_filter_active=False,
        trend_market_allowed=True, is_holding=True, holding_strategy_type='7',
        nasdaq_buy_block_max=9,
    )
    assert not missed['triggered']


def test_strategy_7_reclaims_any_major_moving_average_and_uses_eight_percent_stop():
    row = IndicatorRow(
        stock_name='TEST', current_price=101, ma20=100, ma50=120, ma120=130, ma200=140,
        candle_open=100, candle_low=99.8, close_d1=100,
    )
    result = evaluate_buy_condition(
        row, vix=15, ixic_dist=-2.5, ixic_filter_active=False,
        trend_market_allowed=True,
    )
    assert result['strategyType'] == '7'
    exit_result = evaluate_exit_condition(
        IndicatorRow(stock_name='TEST', current_price=91, entry_price=100),
        strategy_type='7',
    )
    assert exit_result['shouldExit']
    assert '-9.00%' in exit_result['reason']
    assert '-8%' in exit_result['reason']


def test_existing_strategy_wins_over_both_new_signals():
    row=IndicatorRow(stock_name='TEST',current_price=100,ma200=110,macd_hist_d1=-1,macd_hist=1)
    result=evaluate_buy_condition(row,vix=15,ixic_dist=-2.5,ixic_filter_active=False,trend_market_allowed=True,
                                  trend_signal={'retest':True,'attempt':True,'signalClose':100,'stopPrice':94})
    assert result['strategyType']=='4'
    assert logs.entry_signal_codes({'entrySignalCodes':'6,5,1'}) == ['1']


@pytest.mark.parametrize('code,price,days,peak,recovery,expected', [
    ('5',109.9,0,False,False,None), ('5',110,0,False,False,'익절'),
    ('5',110,0,True,False,'익절'), ('5',92,0,False,False,'손절'),
    ('7',109.9,0,False,False,None), ('7',110,0,False,False,'익절'),
    ('7',110,0,False,True,'회복장'), ('7',91,0,False,False,'손절'),
    ('6',112,0,False,False,'익절'), ('6',94,0,False,False,'손절'),
    ('6',94.01,0,False,False,None), ('5',100,60,False,False,'보유기간'),
    ('6',100,59,False,False,None), ('5',100,0,True,False,'나스닥'),
    ('6',100,0,False,True,'회복장'),
])
def test_new_exit_rules(code,price,days,peak,recovery,expected):
    result=evaluate_exit_condition(IndicatorRow(stock_name='TEST',current_price=price,entry_price=100,support_stop_price=94),
                                   strategy_type=code,trading_days=days,nasdaq_peak_alert=peak,recovery_ended=recovery)
    assert result['shouldExit'] == (expected is not None)
    if expected: assert expected in result['reason']


def engine(trades, row, price=100, **kwargs):
    stock=dict(ticker='TEST',name='Test',market='US',currentPrice=f'${price:.2f}',opinion='매수')
    return logs.run_trade_engine(trades, {'swing':['TEST'],'long_term':['TEST']},
        stocks=[stock],stocks_by_symbol={'TEST':stock},previous_stocks={},technical={'TEST':row},previous_technical={},
        season={},deferred_tickers=set(),nasdaq_peak_alert=kwargs.get('peak',False),recovery_ended=False,
        seed_after_reset=False,now=datetime(2026,9,10,15,tzinfo=timezone.utc),today='2026.09.10',
        today_date=date(2026,9,10),mutate_public_state=False)


def test_log_entry_freezes_stop_and_live_exit_uses_it():
    row={'entrySignalCodes':'6','dailyPriceDate':'2026-09-10','trendSignal':{'signalClose':100,'stopPrice':94,'signalDate':'2026-09-10'}}
    result=engine([],row)
    assert result['appended']==1
    trade=result['trades'][0]
    assert trade['investmentType']=='swing'
    assert trade['supportStopPrice']==94
    row['trendSignal']['stopPrice']=80
    exited=engine([trade],row,price=93)
    assert exited['closed']==1
    assert exited['trades'][0]['supportStopPrice']==94
    assert exited['trades'][0]['status']=='손절'
    assert exited['appended']==0


def test_no_duplicate_add_or_strategy_switch_with_new_holdings():
    row={'entrySignalCodes':'5','dailyPriceDate':'2026-09-10','trendSignal':{'signalClose':100,'signalDate':'2026-09-10'}}
    trade=engine([],row)['trades'][0]
    for code in ['1','3','5','6']:
        result=engine([deepcopy(trade)],{**row,'entrySignalCodes':code})
        swing=[t for t in result['trades'] if t.get('investmentType')=='swing']
        assert len(swing)==1
        assert swing[0]['strategy']=='5. 저항선 돌파 후 눌림'


def test_new_entry_gap_risk_missing_data_and_peak_block():
    row={'entrySignalCodes':'6','trendSignal':{'signalClose':100,'stopPrice':94,'signalDate':'2026-09-10'}}
    assert engine([],row,price=104)['appended']==0
    assert engine([],row,price=103)['appended']==0
    assert engine([],{'entrySignalCodes':'6'})['appended']==0
    assert engine([],row,peak=True)['appended']==0


def test_holding_session_counter_ignores_holidays_and_repeated_refreshes():
    trade={'buyDate':'2026.09.04'}
    row={'tradingDates':['2026-09-04','2026-09-08','2026-09-09']}
    assert logs.trend_held_sessions(trade,row)==2
    assert logs.trend_held_sessions(trade,row)==2
    assert logs.trend_held_sessions(trade,{})==2


def test_new_strategy_respects_same_ticker_cooldown_after_other_strategy_exit():
    old=dict(ticker='TEST',investmentType='swing',strategy='1',buyDate='2026.08.01',buyPrice='$90.00',
             sellDate='2026.09.10',sellPrice='$100.00',returnPct=11.11,status='익절')
    row={'entrySignalCodes':'6','trendSignal':{'signalClose':100,'stopPrice':94,'signalDate':'2026-09-10'}}
    assert engine([old],row)['appended']==0


def test_pipeline_exposes_new_strategy_to_stocks_and_notifications(monkeypatch):
    monkeypatch.setattr(sheet_sources,'fetch_ohlcv',lambda ticker:bars())
    monkeypatch.setattr(sheet_sources,'qqq_return_pct',lambda days:0)
    raw=sheet_sources.calc_technical_row('TEST')
    raw.update(close=100,ma200=90,rsi=50,pctBLow=50,
               trendSignal={'retest':True,'signalClose':100,'signalDate':'2026-09-10'})
    monkeypatch.setattr(pipeline,'calc_technical_row',lambda ticker:raw)
    monkeypatch.setattr(pipeline,'fetch_us_extended_price',lambda ticker:100)
    result=pipeline.latest_technical_row({'ticker':'TEST','name':'Test','market':'US'},
        qqq_market_state={'premiumPercent':-2.5,'buyBlockMax':9,'trendEntryBlocked':False},vix=15)
    assert result['entrySignalCodes']=='5'
    assert result['opinion']=='매수'
    assert pipeline.stock_strategies_from_technical(result)==['5. 저항선 돌파 후 눌림']
    assert '전략5' in result['decisionLog']
    assert '눌림' in notifications.buy_reason({},result)
    assert logs.target_return_pct('5')==10
    assert logs.target_return_pct('6')==12
    assert logs.target_return_pct('7')==10
    for code in ('5', '7'):
        trade = {'strategy': code}
        assert logs.trade_status_for_exit(trade, 5.0) == '익절'
        assert logs.trade_status_for_exit(trade, 10.0) == '익절'
        assert logs.trade_status_for_exit(trade, -3.0) == '손절'


def test_stale_candles_do_not_create_new_trades_or_repeat_old_exits():
    row = {'entrySignalCodes': '6', 'dailyPriceDate': '2026-09-10',
           'trendSignal': {'signalClose': 100, 'stopPrice': 94, 'signalDate': '2026-09-10'}}
    trade = engine([], row)['trades'][0]
    assert engine([], dict(row, dataStatus='stale'))['appended'] == 0
    assert engine([trade], dict(row, dataStatus='stale'), price=93)['closed'] == 0
    assert engine([trade], row, price=93)['closed'] == 1
