from pathlib import Path
import pytest
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts import record_web_api_logs as logs


def test_parse_log_tasks_ignores_stock_universe_and_keeps_market_trends():
    assert logs.parse_log_tasks(["stock-universe", "market-trends"]) == {"market-trends"}
    assert logs.parse_log_tasks([
        "stock-universe",
        "valuation",
        "technical",
        "market-trends",
        "market-events",
    ]) == {"value-analysis", "technical-analysis", "market-trends"}


def test_strategy_3_support_stop_uses_nearest_support_below_entry_with_atr_buffer():
    stop = logs.strategy_3_support_stop(
        {
            "5일 이동평균선": "$103.00",
            "20일 이동평균선": "$96.00",
            "60일 이동평균선": "$80.00",
            "ATR (14, %)": "4.00%",
        },
        100.0,
    )

    assert stop == ("MA20", 94.0)


def test_strategy_3_market_exit_requires_three_days_held_and_two_high_days():
    trade = {}

    assert logs.confirm_strategy_3_market_exit(trade, 10.6, 2, "2026.08.25") is False
    assert logs.confirm_strategy_3_market_exit(trade, 10.6, 3, "2026.08.25") is False
    assert logs.confirm_strategy_3_market_exit(trade, 10.7, 4, "2026.08.26") is True


def test_load_watchlist_tickers_includes_all_investment_types(monkeypatch):
    monkeypatch.setattr(logs, "supabase_request", lambda path: [{
        "tickers": ["AAPL"],
        "tickers_by_type": {
            "long_term": ["MSFT", "AAPL"],
            "swing": ["NVDA"],
        },
    }])

    assert logs.load_watchlist_tickers([]) == ["MSFT", "AAPL", "NVDA"]


def test_buy_signals_append_profile_specific_trades(monkeypatch, tmp_path):
    cache_path, _ = patch_log_paths(monkeypatch, tmp_path)
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {
        "long_term": ["MSFT"],
        "swing": ["MSFT"],
    })

    logs.update_trade_logs(
        [{"ticker": "MSFT", "name": "Microsoft", "market": "US", "currentPrice": "$100.00", "opinion": "매수"}],
        {},
        {"MSFT": {"entrySignalCodes": "1", "현재가": "$100.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    rows = updated["rows"]
    assert [row["investmentType"] for row in rows] == ["long_term", "swing"]
    assert all(row["status"] == "보유 중" for row in rows)
    assert rows[0]["slotId"].startswith("MSFT_long_term_1_")
    assert rows[1]["slotId"].startswith("MSFT_swing_1_")


def test_held_watch_to_buy_does_not_add_a_second_swing_position(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [{
            "slotId": "TEST_swing_4_20260827_1",
            "investmentType": "swing",
            "ticker": "TEST",
            "name": "Test",
            "market": "US",
            "strategy": "4. 장기선 아래 반등 초입",
            "buyDate": "2026.08.27",
            "buyPrice": "$100.00",
            "currentPrice": "$95.00",
            "sellDate": "보유 중",
            "sellPrice": "-",
            "returnPct": 0,
            "holdingDays": "-",
            "status": "보유 중",
        }]
    }), encoding="utf-8")
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {
        "long_term": [],
        "swing": ["TEST"],
    })

    logs.update_trade_logs(
        [{"ticker": "TEST", "name": "Test", "market": "US", "currentPrice": "$95.00", "opinion": "매수"}],
        {"TEST": {"opinion": "관망"}},
        {"TEST": {"entrySignalCodes": "1", "현재가": "$95.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    rows = updated["rows"]
    assert len(rows) == 1
    assert rows[0]["strategy"] == "4. 장기선 아래 반등 초입"
    assert updated["meta"]["appendedOpenTrades"] == 0


def test_long_term_trade_does_not_auto_exit_on_target(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "MSFT_long_term_1_20260701_1",
                "investmentType": "long_term",
                "ticker": "MSFT",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.07.01",
                "buyPrice": "$100.00",
                "currentPrice": "$100.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")

    logs.update_trade_logs(
        [{"ticker": "MSFT", "name": "Microsoft", "market": "US", "currentPrice": "$130.00", "opinion": "관망"}],
        {},
        {"MSFT": {"현재가": "$130.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    row = updated["rows"][0]
    assert row["investmentType"] == "long_term"
    assert row["status"] == "보유 중"
    assert row["sellPrice"] == "-"


def test_strategy_3_enters_swing_only_and_ignores_unconfirmed_sideways_peak(monkeypatch, tmp_path):
    cache_path, _ = patch_log_paths(monkeypatch, tmp_path)
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {
        "long_term": ["NVDA"],
        "swing": ["NVDA"],
    })
    # Force seed path so previous-opinion continuity gate does not block first entry.
    monkeypatch.setattr(logs, "runtime_reset_requested", lambda: True)

    logs.update_trade_logs(
        [{"ticker": "NVDA", "name": "NVIDIA", "market": "US", "currentPrice": "$100.00", "opinion": "매수"}],
        {},
        {"NVDA": {"entrySignalCodes": "3", "현재가": "$100.00"}},
        {"peakTriggered": False, "regimeLabel": "정상장"},
    )
    opened = logs.load_json(cache_path, {})["rows"]
    assert len(opened) == 1
    assert opened[0]["investmentType"] == "swing"
    assert opened[0]["strategy"].startswith("3.")

    # A same-day 횡보장 고점 does not pass the three-day/two-close confirmation gate.
    today = logs.kst_trade_date()
    public_path = logs.TRADE_LOG_PUBLIC_PATH
    public_path.write_text(logs.json.dumps({
        "rows": [{
            **opened[0],
            "buyDate": today,
            "buyPrice": "$100.00",
            "currentPrice": "$105.00",
        }]
    }), encoding="utf-8")
    logs.update_trade_logs(
        [{"ticker": "NVDA", "name": "NVIDIA", "market": "US", "currentPrice": "$105.00", "opinion": "매수"}],
        {},
        {"NVDA": {"entrySignalCodes": "3", "현재가": "$105.00", "C - Close": "$105.00", "dailyPriceDate": today}},
        {"peakTriggered": True, "regimeLabel": "횡보장 고점"},
    )
    held = logs.load_json(cache_path, {})["rows"][0]
    assert held["status"] == "보유 중"


def test_strategy_3_ignores_recovery_end_and_peak_without_sideways(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    today = logs.kst_trade_date()
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [{
            "slotId": f"NVDA_swing_3_{today.replace('.', '')}_1",
            "investmentType": "swing",
            "ticker": "NVDA",
            "strategy": "3. 정상장 볼린저 워시아웃",
            "buyDate": today,
            "buyPrice": "$100.00",
            "currentPrice": "$105.00",
            "sellDate": "보유 중",
            "sellPrice": "-",
            "returnPct": 0,
            "holdingDays": "-",
            "status": "보유 중",
        }]
    }), encoding="utf-8")
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {
        "long_term": [],
        "swing": ["NVDA"],
    })

    logs.update_trade_logs(
        [{"ticker": "NVDA", "name": "NVIDIA", "market": "US", "currentPrice": "$105.00", "opinion": "매수"}],
        {},
        {"NVDA": {"현재가": "$105.00"}},
        {"peakTriggered": True, "regimeLabel": "정상장", "isRecoveryMarket": False},
    )
    # Peak alone must not close S3 unless own rules (TP/SL/time/횡보장 고점) fire.
    row = logs.load_json(cache_path, {})["rows"][0]
    assert row["status"] == "보유 중"


def patch_log_paths(monkeypatch, tmp_path):
    from calculator import pipeline

    monkeypatch.setattr(pipeline, "CACHE_DIR", tmp_path)
    monkeypatch.setenv("DEFER_CLOSED_MARKET_SIGNALS", "false")
    cache_path = tmp_path / "data" / "cache" / "trade-logs.json"
    public_path = tmp_path / "web" / "public" / "api" / "trade-logs.json"
    monkeypatch.setattr(logs, "TRADE_LOG_CACHE_PATH", cache_path)
    monkeypatch.setattr(logs, "TRADE_LOG_PUBLIC_PATH", public_path)
    return cache_path, public_path


def test_nasdaq_peak_liquidates_only_non_exempt_strategy_slots(monkeypatch, tmp_path):
    # Stay inside strategy 3's holding period so only the peak rule is tested.
    monkeypatch.setattr(logs, "kst_trade_date", lambda: "2026.05.06")
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    payload = {
        "rows": [
            {
                "ticker": "NVDA",
                "strategy": "3. 정상장 볼린저 워시아웃",
                "buyDate": "2026.05.01",
                "buyPrice": "$100.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            },
            {
                "ticker": "NVDA",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.05.02",
                "buyPrice": "$95.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            },
        ],
    }
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps(payload), encoding="utf-8")

    logs.update_trade_logs(
        [{"ticker": "NVDA", "name": "NVIDIA", "market": "US", "currentPrice": "$110.00", "opinion": "관망"}],
        {},
        {"NVDA": {}},
        {"peakTriggered": True},
    )

    updated = logs.load_json(cache_path, {})
    rows = updated["rows"]
    assert [row["status"] for row in rows] == ["보유 중", "익절"]
    assert rows[0]["sellDate"] == "보유 중"
    assert rows[1]["sellDate"] != "보유 중"
    assert rows[1]["exitReason"] == "나스닥 고점 청산/강제매도"
    assert updated["meta"]["closedTrades"] == 1
    assert updated["meta"]["nasdaqPeakLiquidation"] is True


def test_exit_updates_stock_and_technical_opinion_to_sell(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "WULF",
                "name": "TeraWulf",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.05.23",
                "buyPrice": "$22.84",
                "currentPrice": "$25.84",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")
    stocks = [{"ticker": "WULF", "name": "TeraWulf", "market": "US", "currentPrice": "$25.84", "opinion": "관망", "strategies": []}]
    technical = {"WULF": {"opinion": "관망", "opinionReason": "-", "entrySignalCodes": "", "현재가": "$25.84"}}

    changed = logs.update_trade_logs(stocks, {}, technical, {"peakTriggered": True})

    updated = logs.load_json(cache_path, {})
    assert changed is True
    assert updated["rows"][0]["status"] == "익절"
    assert stocks[0]["opinion"] == "매도"
    assert stocks[0]["opinionReason"] == "1. 시장 공포 저점 진입 · 나스닥 고점 청산/강제매도"
    assert stocks[0]["strategies"] == []
    assert technical["WULF"]["opinion"] == "매도"
    assert technical["WULF"]["opinionReason"] == "1. 시장 공포 저점 진입 · 나스닥 고점 청산/강제매도"
    assert technical["WULF"]["exitReason"] == "1. 시장 공포 저점 진입 · 나스닥 고점 청산/강제매도"
    assert technical["WULF"]["entrySignalCodes"] == ""


def test_closed_market_defers_peak_liquidation_and_restores_previous_opinion(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "TE",
                "name": "TE Connectivity",
                "market": "US",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": "2026.06.23",
                "buyPrice": "$100.00",
                "currentPrice": "$115.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")
    monkeypatch.setenv("DEFER_CLOSED_MARKET_SIGNALS", "true")
    monkeypatch.setattr(logs, "is_stock_market_open", lambda market, now: False)
    stocks = [{
        "ticker": "TE",
        "name": "TE Connectivity",
        "market": "US",
        "currentPrice": "$115.00",
        "opinion": "매도",
        "opinionReason": "나스닥 고점 청산/강제매도",
        "strategies": [],
    }]
    previous_stocks = {
        "TE": {
            "ticker": "TE",
            "name": "TE Connectivity",
            "market": "US",
            "currentPrice": "$114.00",
            "opinion": "매수",
            "opinionReason": "보유 유지",
            "strategies": ["2. 상승 추세 이평선 눌림목"],
        }
    }
    technical = {
        "TE": {
            "opinion": "매도",
            "opinionReason": "나스닥 고점 청산/강제매도",
            "exitReason": "나스닥 고점 청산/강제매도",
            "entrySignalCodes": "",
            "현재가": "$115.00",
        }
    }
    previous_technical = {
        "TE": {
            "opinion": "매수",
            "opinionReason": "보유 유지",
            "entrySignalCodes": "2",
            "entryStrategy": "2. 상승 추세 이평선 눌림목",
        }
    }

    changed = logs.update_trade_logs(stocks, previous_stocks, technical, {"peakTriggered": True}, previous_technical)

    updated = logs.load_json(cache_path, {})
    assert changed is True
    assert updated["rows"][0]["status"] == "보유 중"
    assert updated["rows"][0]["sellDate"] == "보유 중"
    assert updated["meta"]["closedTrades"] == 0
    assert stocks[0]["opinion"] == "매수"
    assert stocks[0]["opinionReason"] == "보유 유지"
    assert stocks[0]["strategies"] == ["2. 상승 추세 이평선 눌림목"]
    assert technical["TE"]["opinion"] == "매수"
    assert technical["TE"]["opinionReason"] == "보유 유지"
    assert technical["TE"]["entrySignalCodes"] == previous_technical["TE"]["entrySignalCodes"]
    assert "exitReason" not in technical["TE"]


def test_live_strategy_7_target_exit_runs_when_daily_price_date_is_unchanged(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "TE_7_20260624_1",
                "ticker": "TE",
                "name": "TE Connectivity",
                "market": "US",
                "strategy": "7. 이평선 눌림 반등",
                "buyDate": "2026.06.24",
                "buyPrice": "$100.00",
                "currentPrice": "$105.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")
    stocks = [{"ticker": "TE", "name": "TE Connectivity", "market": "US", "currentPrice": "$113.00", "opinion": "관망", "strategies": []}]
    technical = {
        "TE": {
            "opinion": "관망",
            "opinionReason": "-",
            "entrySignalCodes": "",
            "현재가": "$113.00",
            "C - Close": "$105.00",
            "dailyPriceDate": "2026-06-30",
        }
    }
    previous_technical = {"TE": {"dailyPriceDate": "2026-06-30"}}

    changed = logs.update_trade_logs(stocks, {}, technical, {"peakTriggered": False}, previous_technical)

    updated = logs.load_json(cache_path, {})
    row = updated["rows"][0]
    assert changed is True
    assert row["status"] == "익절"
    assert row["sellPrice"] == "$113.00"
    assert row["returnPct"] == 13.0
    assert row["exitReason"] == "익절 기준 도달 +13.00% [이평선 눌림 반등 기준 +10% 또는 회복장 종료 청산]"
    assert stocks[0]["opinion"] == "매도"
    assert technical["TE"]["opinion"] == "매도"


def test_strategy_2_holds_above_circuit_stop(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "TE_2_20260624_1",
                "ticker": "TE",
                "name": "TE Connectivity",
                "market": "US",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": "2026.06.24",
                "buyPrice": "$100.00",
                "currentPrice": "$100.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")
    stocks = [{"ticker": "TE", "name": "TE Connectivity", "market": "US", "currentPrice": "$79.00", "opinion": "관망", "strategies": []}]
    technical = {
        "TE": {
            "opinion": "관망",
            "opinionReason": "-",
            "entrySignalCodes": "",
            "현재가": "$79.00",
            "C - Close": "$100.00",
            "20일 이동평균선": "$100.00",
            "dailyPriceDate": "2026-06-30",
        }
    }
    previous_technical = {"TE": {"dailyPriceDate": "2026-06-30"}}

    logs.update_trade_logs(stocks, {}, technical, {"peakTriggered": False}, previous_technical)

    updated = logs.load_json(cache_path, {})
    row = updated["rows"][0]
    assert row["status"] == "보유 중"
    assert row["sellPrice"] == "-"


def test_strategy_2_exits_at_daily_circuit_stop(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "TE_2_20260624_1",
                "ticker": "TE",
                "name": "TE Connectivity",
                "market": "US",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": "2026.06.24",
                "buyPrice": "$100.00",
                "currentPrice": "$100.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")
    stocks = [{"ticker": "TE", "name": "TE Connectivity", "market": "US", "currentPrice": "$100.00", "opinion": "관망", "strategies": []}]
    technical = {
        "TE": {
            "opinion": "관망",
            "opinionReason": "-",
            "entrySignalCodes": "",
            "현재가": "$100.00",
            "C - Close": "$70.00",
            "20일 이동평균선": "$100.00",
            "dailyPriceDate": "2026-07-01",
        }
    }
    previous_technical = {"TE": {"dailyPriceDate": "2026-06-30"}}

    changed = logs.update_trade_logs(stocks, {}, technical, {"peakTriggered": False}, previous_technical)

    updated = logs.load_json(cache_path, {})
    row = updated["rows"][0]
    assert changed is True
    assert row["status"] == "손절"
    assert row["sellPrice"] == "$70.00"
    assert row["exitReason"] == "손절 기준 도달 -30.00% [상승 추세 이평선 눌림목 기준 -30%]"


def test_strategy_2_gain_does_not_arm_a_fixed_target(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "BE",
                "name": "Bloom Energy",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": "2026.06.06",
                "buyPrice": "$265.11",
                "currentPrice": "$312.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")
    stocks = [{"ticker": "BE", "name": "Bloom Energy", "market": "US", "currentPrice": "$329.00", "opinion": "관망", "strategies": []}]
    technical = {
        "BE": {
            "opinion": "관망",
            "opinionReason": "-",
            "entrySignalCodes": "",
            "현재가": "$329.00",
            "C - Close": "$284.99",
            "MACD Histogram (D)": "-1.59",
            "M - H (D-1)": "-3.17",
            "M - H (D-2)": "-5.07",
            "dailyPriceDate": "2026-06-17",
        }
    }
    previous_technical = {"BE": {"dailyPriceDate": "2026-06-18"}}

    changed = logs.update_trade_logs(stocks, {}, technical, {"peakTriggered": False}, previous_technical)

    updated = logs.load_json(cache_path, {})
    row = updated["rows"][0]
    assert changed is True
    assert stocks[0]["opinionReason"] == technical["BE"]["opinionReason"]
    assert "상승 추세 이평선 눌림목" in stocks[0]["opinionReason"]
    assert row["status"] == "보유 중"
    assert row["sellDate"] == "보유 중"
    assert row["sellPrice"] == "-"
    assert row["returnPct"] == 0
    assert "exitReason" not in row
    assert "upperExitArmedDate" not in row
    assert stocks[0]["opinion"] == "관망"
    assert technical["BE"]["opinion"] == "관망"


def test_stale_daily_indicator_exit_is_ignored_when_extended_target_not_touched(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "BE",
                "strategy": "4. 장기선 아래 반등 초입",
                "buyDate": "2026.06.06",
                "buyPrice": "$265.11",
                "currentPrice": "$280.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")
    stocks = [{"ticker": "BE", "name": "Bloom Energy", "market": "US", "currentPrice": "$300.00", "opinion": "관망", "strategies": []}]
    technical = {
        "BE": {
            "opinion": "관망",
            "entrySignalCodes": "",
            "현재가": "$300.00",
            "C - Close": "$329.00",
            "MACD Histogram (D)": "-1.59",
            "M - H (D-1)": "-3.17",
            "M - H (D-2)": "-5.07",
            "dailyPriceDate": "2026-06-17",
        }
    }
    previous_technical = {"BE": {"dailyPriceDate": "2026-06-18"}}

    changed = logs.update_trade_logs(stocks, {}, technical, {"peakTriggered": False}, previous_technical)

    updated = logs.load_json(cache_path, {})
    assert changed is True
    assert "장기선 아래 반등 초입" in stocks[0]["opinionReason"]
    assert updated["rows"][0]["status"] == "보유 중"
    assert updated["meta"]["closedTrades"] == 0


def test_fresh_daily_indicator_exit_uses_daily_close_price(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "BE",
                "strategy": "4. 장기선 아래 반등 초입",
                "buyDate": "2026.06.06",
                "buyPrice": "$265.11",
                "currentPrice": "$300.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")
    stocks = [{"ticker": "BE", "name": "Bloom Energy", "market": "US", "currentPrice": "$300.00", "opinion": "관망", "strategies": []}]
    technical = {
        "BE": {
            "opinion": "관망",
            "entrySignalCodes": "",
            "현재가": "$300.00",
            "C - Close": "$329.00",
            "MACD Histogram (D)": "-1.59",
            "M - H (D-1)": "-3.17",
            "M - H (D-2)": "-5.07",
            "dailyPriceDate": "2026-06-19",
        }
    }
    previous_technical = {"BE": {"dailyPriceDate": "2026-06-18"}}

    changed = logs.update_trade_logs(stocks, {}, technical, {"peakTriggered": False}, previous_technical)

    updated = logs.load_json(cache_path, {})
    row = updated["rows"][0]
    assert changed is True
    assert row["status"] == "익절"
    assert row["sellPrice"] == "$329.00"
    assert row["returnPct"] == 24.1
    assert row["exitReason"] == "익절 기준 도달 +24.10% [장기선 아래 반등 초입 기준 +15% 또는 회복장 종료 청산]"


def test_recent_closed_trade_preserves_sell_opinion_during_reentry_cooldown(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    today = logs.kst_trade_date()
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "WULF",
                "name": "TeraWulf",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": "2026.05.23",
                "buyPrice": "$22.84",
                "currentPrice": "$24.59",
                "sellDate": today,
                "sellTimestamp": f"{today.replace('.', '-')}T15:00:00+09:00",
                "sellPrice": "$25.84",
                "returnPct": 13.13,
                "holdingDays": "-",
                "status": "익절",
                "exitReason": "목표 수익 달성 즉시 매도 +13.13% [급락 후 회복장 20일선 눌림 기준 +12%]",
            }
        ]
    }), encoding="utf-8")
    stocks = [{"ticker": "WULF", "name": "TeraWulf", "market": "US", "currentPrice": "$24.59", "opinion": "관망", "strategies": []}]
    technical = {"WULF": {"opinion": "관망", "opinionReason": "-", "entrySignalCodes": "", "현재가": "$24.59"}}

    changed = logs.update_trade_logs(stocks, {"WULF": {"opinion": "매도"}}, technical, {"peakTriggered": False})

    updated = logs.load_json(cache_path, {})
    assert changed is True
    assert updated["meta"]["appendedOpenTrades"] == 0
    assert stocks[0]["opinion"] == "매도"
    assert stocks[0]["opinionReason"] == "2. 상승 추세 이평선 눌림목 · 목표 수익 달성 즉시 매도 +13.13% [급락 후 회복장 20일선 눌림 기준 +12%]"
    assert technical["WULF"]["opinion"] == "매도"
    assert technical["WULF"]["opinionReason"] == "2. 상승 추세 이평선 눌림목 · 목표 수익 달성 즉시 매도 +13.13% [급락 후 회복장 20일선 눌림 기준 +12%]"


def test_sell_opinion_turns_watch_after_hold_even_when_price_recovers(monkeypatch, tmp_path):
    """After the fixed post-sale hold window, opinion must move 매도→관망 monotonically.

    Regression: a sold position whose price recovered above the reentry threshold used
    to flap 매도↔관망 because clearing was gated on price-based sell_reentry_allowed.
    Now the displayed opinion is purely time-based, so a recovered price stays 관망.
    """
    from datetime import timedelta

    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    sell_time = logs.datetime.now(logs.timezone.utc).astimezone(logs.KST) - timedelta(days=3)
    today = logs.kst_trade_date()
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "CRDO",
                "name": "Credo Technology Group Holding",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": "2026.05.15",
                "buyPrice": "$174.37",
                "currentPrice": "$229.00",
                "sellDate": sell_time.strftime("%Y.%m.%d"),
                "sellTimestamp": sell_time.isoformat(),
                "sellPrice": "$229.00",
                "returnPct": 31.33,
                "holdingDays": "-",
                "status": "익절",
                "exitReason": "목표 수익 구간 + MACD 히스토그램 둔화전환 매도",
            }
        ]
    }), encoding="utf-8")
    # Price recovered well above the sell price (no reentry-drop), yet hold window expired.
    stocks = [{"ticker": "CRDO", "name": "Credo Technology Group Holding", "market": "US", "currentPrice": "$240.00", "opinion": "매도", "opinionReason": "목표 수익 구간 + MACD 히스토그램 둔화전환 매도", "strategies": []}]
    technical = {"CRDO": {"opinion": "매도", "opinionReason": "목표 수익 구간 + MACD 히스토그램 둔화전환 매도", "exitReason": "목표 수익 구간 + MACD 히스토그램 둔화전환 매도", "entrySignalCodes": "", "현재가": "$240.00"}}

    changed = logs.update_trade_logs(stocks, {}, technical, {"peakTriggered": False, "premiumPercent": 9, "buyBlockMax": 7})

    assert changed is True
    assert stocks[0]["opinion"] == "관망"
    assert "QQQ 과열(+9.0% > 차단선 +7%)" in stocks[0]["opinionReason"]
    assert technical["CRDO"]["opinionReason"] == stocks[0]["opinionReason"]
    assert technical["CRDO"]["opinion"] == "관망"
    assert "exitReason" not in technical["CRDO"]


def test_nasdaq_peak_uses_existing_trade_price_when_stock_cache_omits_ticker(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    payload = {
        "rows": [
            {
                "ticker": "NVDA",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.05.01",
                "buyPrice": "$100.00",
                "currentPrice": "$120.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            },
        ],
    }
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps(payload), encoding="utf-8")

    logs.update_trade_logs([], {}, {}, {"peakTriggered": True})

    updated = logs.load_json(cache_path, {})
    row = updated["rows"][0]
    assert row["sellPrice"] == "$120.00"
    assert row["returnPct"] == 20.0
    assert row["status"] == "익절"


def test_strategy_1_profitable_peak_exit_is_success(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    payload = {
        "rows": [
            {
                "ticker": "AVGO",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.05.01",
                "buyPrice": "$100.00",
                "currentPrice": "$115.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            },
        ],
    }
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps(payload), encoding="utf-8")

    logs.update_trade_logs([], {}, {}, {"peakTriggered": True})

    updated = logs.load_json(cache_path, {})
    row = updated["rows"][0]
    assert row["returnPct"] == 15.0
    assert row["status"] == "익절"


def test_strategy4_market_exit_stays_success_below_fifteen_percent():
    trade = {"strategy": "4. 장기선 아래 반등 초입"}

    assert logs.trade_status_for_exit(trade, 8.0) == "익절"
    assert logs.trade_status_for_exit(trade, 15.0) == "익절"
    assert logs.trade_status_for_exit(trade, -3.0) == "손절"


def test_strategy_2_has_no_fixed_target():
    trade = {"strategy": "2. 상승 추세 이평선 눌림목"}

    assert logs.target_return_pct(trade["strategy"]) == 0.0
    assert logs.trade_status_for_exit(trade, 15.46) == "익절"


def test_closed_trade_status_is_normalized_to_strategy_target(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "GLW_2_20260622_1",
                "ticker": "GLW",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": "2026.06.22",
                "buyPrice": "$194.92",
                "sellDate": "2026.06.25",
                "sellPrice": "$225.05",
                "returnPct": 15.46,
                "holdingDays": "-",
                "status": "실패 익절",
            }
        ]
    }), encoding="utf-8")

    logs.update_trade_logs([], {}, {}, {"peakTriggered": False})

    updated = logs.load_json(cache_path, {})
    assert updated["rows"][0]["status"] == "익절"
    assert updated["meta"]["correctedClosedStatuses"] == 1


def test_buy_signal_appends_one_swing_position_with_allocation_guidance(monkeypatch, tmp_path):
    cache_path, _ = patch_log_paths(monkeypatch, tmp_path)
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {
        "long_term": [],
        "swing": ["MSFT"],
    })

    logs.update_trade_logs(
        [{
            "ticker": "MSFT",
            "name": "Microsoft",
            "market": "US",
            "industry": "소프트웨어·클라우드",
            "currentPrice": "$100.00",
            "opinion": "매수",
        }],
        {},
        {"MSFT": {"entrySignalCodes": "1,2", "현재가": "$100.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    rows = updated["rows"]
    assert len(rows) == 1
    assert rows[0]["strategy"] == "1. 시장 공포 저점 진입"
    assert rows[0]["investmentType"] == "swing"
    assert rows[0]["recommendedAllocationPercent"] == 10
    assert rows[0]["riskGroup"] == "소프트웨어·클라우드"
    assert rows[0]["status"] == "보유 중"
    assert updated["meta"]["appendedOpenTrades"] == 1


def test_industry_cap_keeps_buy_signal_but_blocks_trade_allocation(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "investmentType": "swing",
                "ticker": "000660",
                "name": "SK하이닉스",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.09.01",
                "buyPrice": "₩1,000,000",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "status": "보유 중",
                "recommendedAllocationPercent": 10,
            },
            {
                "investmentType": "swing",
                "ticker": "CRDO",
                "name": "Credo Technology Group",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.09.02",
                "buyPrice": "$100.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "status": "보유 중",
                "recommendedAllocationPercent": 10,
            },
        ]
    }), encoding="utf-8")
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {
        "long_term": [],
        "swing": ["ALAB"],
    })
    stock = {
        "ticker": "ALAB",
        "name": "Astera Labs",
        "market": "US",
        "industry": "반도체, AI 데이터센터 연결",
        "currentPrice": "$290.00",
        "opinion": "매수",
    }
    technical = {"ALAB": {"entrySignalCodes": "1", "현재가": "$290.00"}}

    logs.update_trade_logs([stock], {"ALAB": {"opinion": "관망"}}, technical, {"peakTriggered": False})

    updated = logs.load_json(cache_path, {})
    assert len([row for row in updated["rows"] if row["status"] == "보유 중"]) == 2
    deferred = [row for row in updated["rows"] if row["status"] == "매수 보류"]
    assert updated["meta"]["appendedOpenTrades"] == 1
    assert len(deferred) == 1
    assert deferred[0]["ticker"] == "ALAB"
    assert deferred[0]["allocationStatus"] == "매수 보류"
    assert stock["opinion"] == "매수"
    assert stock["allocationStatus"] == "매수 보류"
    assert stock["riskGroup"] == "반도체·AI 인프라"
    assert stock["currentRiskGroupPercent"] == 20
    assert technical["ALAB"]["entrySignalCodes"] == "1"

    logs.update_trade_logs([stock], {"ALAB": {"opinion": "매수"}}, technical, {"peakTriggered": False})
    updated = logs.load_json(cache_path, {})
    assert len([row for row in updated["rows"] if row["ticker"] == "ALAB" and row["status"] == "매수 보류"]) == 1
    assert updated["meta"]["appendedOpenTrades"] == 0


def test_strategy_one_signal_opens_season_even_when_allocation_is_blocked(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "investmentType": "swing",
                "ticker": "000660",
                "name": "SK하이닉스",
                "status": "보유 중",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.09.01",
                "buyPrice": "₩1,000,000",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "recommendedAllocationPercent": 10,
            },
            {
                "investmentType": "swing",
                "ticker": "CRDO",
                "name": "Credo Technology Group",
                "status": "보유 중",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.09.02",
                "buyPrice": "$100.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "recommendedAllocationPercent": 10,
            },
        ]
    }), encoding="utf-8")
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {
        "long_term": [],
        "swing": ["ALAB"],
    })
    initial_season = {
        "open": False,
        "sawRecovery": False,
        "nonRecoveryStreak": 0,
        "openedAt": None,
        "openedByTicker": None,
    }
    saved: list[dict] = []
    monkeypatch.setattr(logs, "load_strategy_season_state", lambda: dict(initial_season))
    monkeypatch.setattr(logs, "save_strategy_season_state", lambda state: saved.append(dict(state)))

    logs.update_trade_logs(
        [{
            "ticker": "ALAB",
            "name": "Astera Labs",
            "market": "US",
            "industry": "반도체, AI 데이터센터 연결",
            "currentPrice": "$290.00",
            "opinion": "매수",
        }],
        {"ALAB": {"opinion": "관망"}},
        {"ALAB": {"entrySignalCodes": "1", "현재가": "$290.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    assert updated["meta"]["appendedOpenTrades"] == 1
    assert updated["meta"]["strategySeasonOpen"] is True
    assert [row["status"] for row in updated["rows"] if row["ticker"] == "ALAB"] == ["매수 보류"]
    assert saved[-1]["open"] is True
    assert saved[-1]["openedByTicker"] == "ALAB"


def test_same_strategy_does_not_duplicate_while_signal_never_left(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    today = logs.kst_trade_date()
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "MP",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": today,
                "buyPrice": "$100.00",
                "currentPrice": "$101.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")

    logs.update_trade_logs(
        [{"ticker": "MP", "name": "MP Materials", "market": "US", "currentPrice": "$101.00", "opinion": "매수"}],
        {},
        {"MP": {"entrySignalCodes": "1", "현재가": "$101.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    assert len([row for row in updated["rows"] if row["status"] == "보유 중"]) == 1
    assert updated["meta"]["appendedOpenTrades"] == 0


def test_public_log_removes_duplicate_closed_same_day_strategy_slots(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "INTC_swing_3_20260825_1",
                "investmentType": "swing",
                "ticker": "INTC",
                "strategy": "3. 정상장 볼린저 워시아웃",
                "buyDate": "2026.08.25",
                "buyPrice": "$86.29",
                "sellDate": "2026.08.25",
                "sellPrice": "$89.85",
                "returnPct": 4.13,
                "status": "실패 익절",
            },
            {
                "slotId": "INTC_swing_3_20260825_2",
                "investmentType": "swing",
                "ticker": "INTC",
                "strategy": "3. 정상장 볼린저 워시아웃",
                "buyDate": "2026.08.25",
                "buyPrice": "$87.46",
                "sellDate": "2026.08.25",
                "sellPrice": "$89.85",
                "returnPct": 2.73,
                "status": "실패 익절",
            },
        ]
    }), encoding="utf-8")

    logs.update_trade_logs([], {}, {}, {"peakTriggered": False})

    updated = logs.load_json(cache_path, {})
    assert len(updated["rows"]) == 1
    assert updated["rows"][0]["slotId"] == "INTC_swing_3_20260825_1"


def test_same_strategy_never_adds_a_second_swing_position(monkeypatch, tmp_path):
    monkeypatch.setattr(logs, "should_defer_market_signal", lambda *args: False)
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    today = logs.kst_trade_date()
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "MP",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": today,
                "buyPrice": "$100.00",
                "currentPrice": "$90.00",
                "restoreWatchDate": "2026.05.01",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")

    logs.update_trade_logs(
        [{"ticker": "MP", "name": "MP Materials", "market": "US", "currentPrice": "$90.00", "opinion": "매수"}],
        {},
        {"MP": {"entrySignalCodes": "1", "현재가": "$90.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    rows = [row for row in updated["rows"] if row["status"] == "보유 중"]
    assert len(rows) == 1
    assert len([row for row in updated["rows"] if row["status"] == "매수 보류"]) == 1
    assert rows[0]["strategy"] == "1. 시장 공포 저점 진입"
    assert updated["meta"]["appendedOpenTrades"] == 1


def test_one_position_rule_does_not_create_restore_state(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    today = logs.kst_trade_date()
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "DL",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": today,
                "buyPrice": "$100.00",
                "currentPrice": "$99.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")

    logs.update_trade_logs(
        [{"ticker": "DL", "name": "DL", "market": "US", "currentPrice": "$99.00", "opinion": "매수"}],
        {"DL": {"opinion": "매수"}},
        {"DL": {"entrySignalCodes": "2", "현재가": "$99.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    rows = [row for row in updated["rows"] if row["status"] == "보유 중"]
    assert len(rows) == 1
    assert rows[0]["strategy"] == "2. 상승 추세 이평선 눌림목"
    assert "restoreWatchDate" not in rows[0]
    assert updated["meta"]["appendedOpenTrades"] == 0


def test_one_position_rule_ignores_repeated_restore_signals(monkeypatch, tmp_path):
    monkeypatch.setattr(logs, "should_defer_market_signal", lambda *args: False)
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    today = logs.kst_trade_date()
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "DL",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": today,
                "buyPrice": "$100.00",
                "currentPrice": "$90.00",
                "restoreWatchDate": "2026.05.01",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")

    logs.update_trade_logs(
        [{"ticker": "DL", "name": "DL", "market": "US", "currentPrice": "$90.00", "opinion": "매수"}],
        {"DL": {"opinion": "매수"}},
        {"DL": {"entrySignalCodes": "2", "현재가": "$90.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    rows = [row for row in updated["rows"] if row["status"] == "보유 중"]
    assert len(rows) == 1
    assert len([row for row in updated["rows"] if row["status"] == "매수 보류"]) == 1
    assert "restoreSignalCounts" not in rows[0]
    assert updated["meta"]["appendedOpenTrades"] == 1

    logs.update_trade_logs(
        [{"ticker": "DL", "name": "DL", "market": "US", "currentPrice": "$90.00", "opinion": "매수"}],
        {"DL": {"opinion": "매수"}},
        {"DL": {"entrySignalCodes": "2", "현재가": "$90.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    rows = [row for row in updated["rows"] if row["status"] == "보유 중"]
    assert len(rows) == 1
    assert len([row for row in updated["rows"] if row["status"] == "매수 보류"]) == 1
    assert rows[0]["strategy"] == "2. 상승 추세 이평선 눌림목"
    assert "restoreSignalCounts" not in rows[0]
    assert updated["meta"]["appendedOpenTrades"] == 0


def test_same_day_sell_does_not_reopen_same_strategy(monkeypatch, tmp_path):
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "ticker": "MP",
                "strategy": "4. 장기선 아래 반등 초입",
                "buyDate": "2026.05.01",
                "buyPrice": "$100.00",
                "currentPrice": "$130.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")

    logs.update_trade_logs(
        [{"ticker": "MP", "name": "MP Materials", "market": "US", "currentPrice": "$130.00", "opinion": "매수"}],
        {},
        {"MP": {"entrySignalCodes": "4", "현재가": "$130.00"}},
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    assert len(updated["rows"]) == 1
    assert updated["rows"][0]["status"] == "익절"
    assert updated["meta"]["appendedOpenTrades"] == 0


def test_offlist_ticker_does_not_generate_buy_signal(monkeypatch, tmp_path):
    # 관심종목(watchlist)에 없는 종목은 매수 신호가 계산돼도 trade가 추가되지 않고,
    # 의견은 관망으로 강제된다(보유 포지션 청산 추적과 매수 시그널을 분리).
    cache_path, _ = patch_log_paths(monkeypatch, tmp_path)
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {"long_term": [], "swing": ["MSFT"]})

    stock = {"ticker": "ACLS", "name": "Axcelis", "market": "US", "currentPrice": "$154.49", "opinion": "매수"}
    technical = {"ACLS": {"opinion": "매수", "entrySignalCodes": "2", "entryStrategy": "2. 상승 추세 이평선 눌림목", "현재가": "$154.49"}}

    changed = logs.update_trade_logs([stock], {}, technical, {"peakTriggered": False})

    updated = logs.load_json(cache_path, {})
    assert updated["rows"] == []
    assert updated["meta"]["appendedOpenTrades"] == 0
    assert changed is True
    assert stock["opinion"] == "관망"
    assert technical["ACLS"]["opinion"] == "관망"
    assert technical["ACLS"]["entrySignalCodes"] == ""


def test_offlist_held_trade_keeps_tracking_but_blocks_additional_buy(monkeypatch, tmp_path):
    # 관심종목에서 제거됐어도 '보유 중' 기록은 유지되며, 매수/추가매수만 차단된다.
    # (청산되기 전까지는 trade-log에 남아 청산 조건을 계속 추적)
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {"long_term": [], "swing": ["MSFT"]})
    monkeypatch.setattr(logs, "kst_trade_date", lambda: "2026.05.25")
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "ACLS_2_20260522_1",
                "ticker": "ACLS",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": "2026.05.22",
                "buyPrice": "$152.51",
                "currentPrice": "$152.51",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")

    # 관심종목이 아니어도 매수 신호로 의견이 계산될 수 있다(보유라 universe 포함). 추가매수는 차단돼야 한다.
    stock = {"ticker": "ACLS", "name": "Axcelis", "market": "US", "currentPrice": "$154.49", "opinion": "매수"}
    technical = {"ACLS": {"opinion": "매수", "entrySignalCodes": "2", "현재가": "$154.49"}}
    logs.update_trade_logs([stock], {}, technical, {"peakTriggered": False})

    updated = logs.load_json(cache_path, {})
    acls_rows = [row for row in updated["rows"] if row["ticker"] == "ACLS"]
    assert len(acls_rows) == 1  # 보유 기록 유지, 추가 trade 없음
    assert acls_rows[0]["status"] == "보유 중"
    assert updated["meta"]["appendedOpenTrades"] == 0
    # 매수 시그널은 차단되어 의견은 관망으로 정리된다.
    assert stock["opinion"] == "관망"


def test_published_false_buy_is_repaired_using_persisted_watch_date(monkeypatch, tmp_path):
    # 직전 캐시가 이미 매수여도 관망 기록이 있으면 추가 진입 조건을 다시 확인한다.
    monkeypatch.setattr(logs, "should_defer_market_signal", lambda *args: False)
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {"long_term": [], "swing": ["INTC"]})
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "INTC_2_20260606_1",
                "ticker": "INTC",
                "strategy": "2. 상승 추세 이평선 눌림목",
                "buyDate": "2026.06.06",
                "buyPrice": "$102.90",
                "currentPrice": "$102.90",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
                "restoreWatchDate": "2026.06.06",
            }
        ]
    }), encoding="utf-8")

    stock = {"ticker": "INTC", "name": "Intel", "market": "US", "currentPrice": "$109.82", "opinion": "매수", "strategies": ["2. 상승 추세 이평선 눌림목"]}
    technical = {"INTC": {"opinion": "매수", "entrySignalCodes": "2", "entryStrategy": "2. 상승 추세 이평선 눌림목", "현재가": "$109.82"}}

    changed = logs.update_trade_logs([stock], {"INTC": {"opinion": "매수"}}, technical, {"peakTriggered": False})

    updated = logs.load_json(cache_path, {})
    intc_rows = [row for row in updated["rows"] if row["ticker"] == "INTC"]
    assert len(intc_rows) == 1
    # 추가 슬롯은 생성되지 않는다(추가매수 조건 미충족).
    assert updated["meta"]["appendedOpenTrades"] == 0
    assert changed is True
    assert stock["opinion"] == "관망"
    assert stock["strategies"] == []
    assert technical["INTC"]["opinion"] == "관망"
    assert technical["INTC"]["entrySignalCodes"] == ""


def test_held_watch_stays_watch_without_valid_reentry(monkeypatch, tmp_path):
    monkeypatch.setattr(logs, "evaluate_exit_condition", lambda *args, **kwargs: {"shouldExit": False, "reason": None})
    monkeypatch.setattr(logs, "should_defer_market_signal", lambda *args: False)
    # 보유 유지 조건 회복만으로 관망→매수 전환을 알리지 않는다.
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {"long_term": [], "swing": ["BE"]})
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "BE_swing_5_20260914_1",
                "ticker": "BE",
                "strategy": "5. 저항선 돌파 후 눌림",
                "buyDate": "2026.09.14",
                "buyPrice": "$258.67",
                "currentPrice": "$278.03",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
                "trendSignalClose": 258.75,
            }
        ]
    }), encoding="utf-8")

    stock = {"ticker": "BE", "name": "Bloom Energy", "market": "US", "currentPrice": "$278.03", "opinion": "매수", "strategies": ["5. 저항선 돌파 후 눌림"]}
    technical = {"BE": {"opinion": "매수", "entrySignalCodes": "5", "entryStrategy": "5. 저항선 돌파 후 눌림", "현재가": "$278.03"}}

    logs.update_trade_logs([stock], {"BE": {"opinion": "관망"}}, technical, {"peakTriggered": False})

    updated = logs.load_json(cache_path, {})
    be_rows = [row for row in updated["rows"] if row["ticker"] == "BE"]
    assert len(be_rows) == 1
    assert updated["meta"]["appendedOpenTrades"] == 0
    assert stock["opinion"] == "관망"
    assert stock["strategies"] == []
    assert technical["BE"]["opinion"] == "관망"
    assert technical["BE"]["entrySignalCodes"] == ""


def test_event_watch_stays_watch_without_valid_reentry(monkeypatch, tmp_path):
    monkeypatch.setattr(logs, "evaluate_exit_condition", lambda *args, **kwargs: {"shouldExit": False, "reason": None})
    monkeypatch.setattr(logs, "should_defer_market_signal", lambda *args: False)
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {"long_term": [], "swing": ["STX"]})
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "STX_swing_3_20260915_1",
                "ticker": "STX",
                "strategy": "3. 정상장 볼린저 워시아웃",
                "buyDate": "2026.09.15",
                "buyPrice": "$771.00",
                "currentPrice": "$792.70",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")

    stock = {
        "ticker": "STX",
        "name": "Seagate",
        "market": "US",
        "currentPrice": "$792.70",
        "opinion": "매수",
        "strategies": ["3. 정상장 볼린저 워시아웃"],
    }
    technical = {
        "STX": {
            "opinion": "매수",
            "entrySignalCodes": "3",
            "entryStrategy": "3. 정상장 볼린저 워시아웃",
            "현재가": "$792.70",
        }
    }

    changed = logs.update_trade_logs(
        [stock],
        {"STX": {"opinion": "관망", "opinionReason": "이벤트 기간 관망 (금리 발표)"}},
        technical,
        {"peakTriggered": False},
    )

    updated = logs.load_json(cache_path, {})
    stx_rows = [row for row in updated["rows"] if row["ticker"] == "STX"]
    assert len(stx_rows) == 1
    assert updated["meta"]["appendedOpenTrades"] == 0
    assert changed is True
    assert stock["opinion"] == "관망"
    assert stock["strategies"] == []
    assert technical["STX"]["opinion"] == "관망"
    assert technical["STX"]["entrySignalCodes"] == ""


def test_offlist_held_trade_still_liquidates_on_exit(monkeypatch, tmp_path):
    # 관심종목 밖 보유 종목도 청산 조건이 충족되면 정상적으로 매도 처리된다(나스닥 고점 강제 청산).
    cache_path, public_path = patch_log_paths(monkeypatch, tmp_path)
    monkeypatch.setattr(logs, "load_watchlist_tickers_by_type", lambda stocks: {"long_term": [], "swing": ["MSFT"]})
    public_path.parent.mkdir(parents=True)
    public_path.write_text(logs.json.dumps({
        "rows": [
            {
                "slotId": "OFL_1_20260501_1",
                "ticker": "OFL",
                "strategy": "1. 시장 공포 저점 진입",
                "buyDate": "2026.05.01",
                "buyPrice": "$100.00",
                "currentPrice": "$120.00",
                "sellDate": "보유 중",
                "sellPrice": "-",
                "returnPct": 0,
                "holdingDays": "-",
                "status": "보유 중",
            }
        ]
    }), encoding="utf-8")

    logs.update_trade_logs(
        [{"ticker": "OFL", "name": "Offlist Co", "market": "US", "currentPrice": "$120.00", "opinion": "관망"}],
        {},
        {"OFL": {}},
        {"peakTriggered": True},
    )

    updated = logs.load_json(cache_path, {})
    ofl_rows = [row for row in updated["rows"] if row["ticker"] == "OFL"]
    assert len(ofl_rows) == 1
    assert ofl_rows[0]["status"] != "보유 중"
    assert ofl_rows[0]["exitReason"] == "나스닥 고점 청산/강제매도"


def test_strategy_4_stops_at_eight_percent_and_keeps_target():
    from calculator.rules import IndicatorRow, evaluate_exit_condition
    for price, exits in [(92.01, False), (92.0, True), (90.0, True)]:
        result = evaluate_exit_condition(IndicatorRow(stock_name="S4", current_price=price, entry_price=100), strategy_type="4")
        assert result["shouldExit"] is exits
        if exits:
            assert "-8%" in result["reason"]
    result = evaluate_exit_condition(IndicatorRow(stock_name="S4", current_price=115, entry_price=100), strategy_type="4")
    assert result["shouldExit"] and "익절" in result["reason"]


def test_strategy_4_live_stop_precedes_fresh_daily_close():
    from datetime import date, datetime, timezone
    trade = {"ticker": "TEST", "investmentType": "swing", "strategy": "4. 장기선 아래 반등 초입", "buyDate": "2026.10.01", "buyPrice": "$100", "status": "보유 중"}
    stock = {"ticker": "TEST", "market": "US", "currentPrice": "$90", "opinion": "관망"}
    logs.run_trade_engine([trade], {}, stocks=[stock], stocks_by_symbol={"TEST":stock}, previous_stocks={},
        technical={"TEST":{"C - Close":"$95", "dailyPriceDate":"2026-10-09"}}, previous_technical={"TEST":{"dailyPriceDate":"2026-10-08"}},
        season={}, deferred_tickers=set(), nasdaq_peak_alert=False, recovery_ended=False, seed_after_reset=False,
        now=datetime(2026,10,12,15,tzinfo=timezone.utc), today="2026.10.12", today_date=date(2026,10,12), mutate_public_state=False)
    assert trade["status"] == "손절"
    assert trade["sellPrice"] == "$90"


@pytest.mark.parametrize("quote", ["$48", "$39"])
@pytest.mark.parametrize("market_exit", [None, "peak", "recovery"])
def test_s3_support_exit_uses_completed_close_even_when_daily_date_is_unchanged(monkeypatch, quote, market_exit):
    from datetime import datetime, timezone
    monkeypatch.setattr(logs, "should_defer_market_signal", lambda *args: False)
    trade = {"slotId": "COHU_test", "ticker": "COHU", "market": "US", "investmentType": "swing",
             "strategy": "3. 정상장 볼린저 워시아웃", "buyDate": "2026.10.15", "buyPrice": "$53.71",
             "status": "보유 중", "supportStopPrice": 50.10, "supportLevel": "MA144"}
    candle = {"date": str(int(datetime(2026, 10, 22, 13, 30, tzinfo=timezone.utc).timestamp())), "close": 49.05}
    row = {"dailyPriceDate": "2026-10-23", "C - Close": "$52", "현재가": "$48",
           "updatedAt": "2026-10-23T13:55:00Z", "추세 차트 데이터": logs.json.dumps({"candles": [candle]})}
    stock = {"ticker": "COHU", "market": "US", "currentPrice": quote, "opinion": "관망"}
    now = datetime(2026, 10, 23, 14, tzinfo=timezone.utc)
    result = logs.run_trade_engine([trade], {"swing": [], "long_term": []}, stocks=[stock],
        stocks_by_symbol={"COHU": stock}, previous_stocks={}, technical={"COHU": row},
        previous_technical={"COHU": {"dailyPriceDate": "2026-10-23"}}, season={}, deferred_tickers=set(),
        nasdaq_peak_alert=market_exit == "peak", recovery_ended=market_exit == "recovery", seed_after_reset=False, now=now,
        today="2026.10.23", today_date=now.date(), mutate_public_state=False)
    assert result["closed"] == 1
    assert trade["sellPrice"] == quote  # Never backdate a fill at the historical close.
    if quote == "$48":
        assert trade["supportExitConfirmation"] == {"session": "2026-10-22", "close": 49.05}
    else:
        assert "손절 기준 도달" in trade["exitReason"]
        assert "supportExitConfirmation" not in trade


def test_completed_support_close_rejects_unfinished_stale_and_pre_entry_candles():
    from datetime import datetime, timezone
    trade = {"ticker": "COHU", "market": "US", "buyDate": "2026.10.22"}
    candle = {"date": str(int(datetime(2026, 10, 22, 13, 30, tzinfo=timezone.utc).timestamp())), "close": 49.05}
    row = {"updatedAt": "2026-10-22T19:55:00Z", "추세 차트 데이터": logs.json.dumps({"candles": [candle]})}
    assert logs.completed_support_close(row, trade, datetime(2026, 10, 22, 19, 55, tzinfo=timezone.utc)) is None
    # Waiting after the close does not make a pre-close snapshot final.
    assert logs.completed_support_close(row, trade, datetime(2026, 10, 22, 21, tzinfo=timezone.utc)) is None
    row["updatedAt"] = "2026-10-22T20:05:00Z"
    assert logs.completed_support_close(row, trade, datetime(2026, 10, 22, 21, tzinfo=timezone.utc)) == ("2026-10-22", 49.05)
    trade["buyDate"] = "2026.10.24"
    assert logs.completed_support_close(row, trade, datetime(2026, 10, 24, 21, tzinfo=timezone.utc)) is None
    row["추세 차트 데이터"] = "invalid"
    assert logs.completed_support_close(row, trade, datetime(2026, 10, 24, 21, tzinfo=timezone.utc)) is None


def test_completed_support_close_uses_korean_session_close():
    from datetime import datetime, timezone
    candle = {"date": str(int(datetime(2026, 10, 22, tzinfo=timezone.utc).timestamp())), "close": 100}
    row = {"updatedAt": "2026-10-22T06:29:00Z", "추세 차트 데이터": logs.json.dumps({"candles": [candle]})}
    trade = {"ticker": "005930", "market": "KR", "buyDate": "2026.10.22", "buyTimestamp": "2026-10-22T01:00:00Z"}
    now = datetime(2026, 10, 22, 7, tzinfo=timezone.utc)
    assert logs.completed_support_close(row, trade, now) is None
    row["updatedAt"] = "2026-10-22T06:35:00Z"
    assert logs.completed_support_close(row, trade, now) == ("2026-10-22", 100)


def test_completed_support_close_never_uses_a_close_before_entry():
    from datetime import datetime, timezone
    candle = {"date": str(int(datetime(2026, 10, 22, 13, 30, tzinfo=timezone.utc).timestamp())), "close": 49}
    row = {"updatedAt": "2026-10-23T15:00:00Z", "추세 차트 데이터": logs.json.dumps({"candles": [candle]})}
    trade = {"ticker": "COHU", "market": "US", "buyDate": "2026.10.23", "buyTimestamp": "2026-10-23T14:00:00Z"}
    now = datetime(2026, 10, 23, 15, tzinfo=timezone.utc)
    assert logs.completed_support_close(row, trade, now) is None
    del trade["buyTimestamp"]  # Legacy rows without entry times use a conservative next-date boundary.
    assert logs.completed_support_close(row, trade, now) is None


@pytest.fixture
def supabase_open(monkeypatch):
    from unittest.mock import MagicMock

    monkeypatch.setenv("SUPABASE_URL", "https://example.invalid")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "test")
    monkeypatch.setattr(logs.time, "sleep", lambda _: None)
    opener = MagicMock()
    monkeypatch.setattr(logs.urllib.request, "urlopen", opener)
    return opener


def test_profile_read_recovers_after_timeout(supabase_open):
    response = supabase_open.return_value.__enter__.return_value
    response.read.side_effect = [TimeoutError(), b'[{"id": 7}]']
    assert logs.supabase_request("/rest/v1/profiles") == [{"id": 7}]
    assert supabase_open.call_count == 2


@pytest.mark.parametrize("method, attempts", [("GET", 3), ("POST", 1), ("PATCH", 1), ("DELETE", 1)])
def test_supabase_timeout_limit(supabase_open, method, attempts):
    supabase_open.side_effect = TimeoutError()
    with pytest.raises(TimeoutError):
        logs.supabase_request("/rest/v1/test", method=method)
    assert supabase_open.call_count == attempts


def test_supabase_auth_error_is_not_retried(supabase_open):
    supabase_open.side_effect = logs.HTTPError("https://example.invalid", 401, "Unauthorized", {}, None)
    with pytest.raises(logs.HTTPError):
        logs.supabase_request("/rest/v1/profiles")
    assert supabase_open.call_count == 1


def test_recovery_confirmation_uses_consecutive_qqq_sessions_across_refreshes(monkeypatch, tmp_path):
    from calculator import pipeline

    monkeypatch.setattr(pipeline, "CACHE_DIR", tmp_path)
    season = {"open": True, "sawRecovery": True, "nonRecoveryStreak": 1}
    friday = dict(dailyPriceDate="2026-12-18", previousDailyPriceDate="2026-12-17",
                  isRecoveryMarket=False, premiumPercent=-1)
    assert not logs.confirm_recovery_end(season, friday)
    pipeline.save_strategy_season_state(season)
    season = pipeline.load_strategy_season_state()
    assert not logs.confirm_recovery_end(season, {})
    assert not logs.confirm_recovery_end(season, friday)
    assert season["nonRecoveryStreak"] == 1
    monday = dict(friday, dailyPriceDate="2026-12-21", previousDailyPriceDate="2026-12-18")
    assert logs.confirm_recovery_end(season, monday)
    assert season["nonRecoveryStreak"] == 2
    assert not logs.confirm_recovery_end(season, dict(monday, isRecoveryMarket=True))
    assert season["nonRecoveryStreak"] == 0


def test_missing_qqq_session_breaks_both_confirmation_streaks():
    season = {"open": True, "sawRecovery": True, "nonRecoveryStreak": 1, "nonRecoverySession": "2026-12-17"}
    monday = dict(dailyPriceDate="2026-12-21", previousDailyPriceDate="2026-12-18",
                  isRecoveryMarket=False, premiumPercent=-1)
    assert not logs.confirm_recovery_end(season, monday)
    trade = {}
    assert not logs.confirm_strategy_3_market_exit(trade, 11, 3, "2026-12-17", "2026-12-16")
    assert not logs.confirm_strategy_3_market_exit(trade, 11, 4, "2026-12-21", "2026-12-18")
    assert not logs.confirm_strategy_3_market_exit(trade, 11, 4, "2026-12-21", "2026-12-18")
    assert logs.confirm_strategy_3_market_exit(trade, 11, 5, "2026-12-22", "2026-12-21")


def test_final_decision_matches_the_published_opinion():
    row = {"opinion": "매도", "entryStrategy": "-", "decisionLog": "XYZ 최종 판단: 매수\n진입 전략: 7\n조건 기록"}
    assert logs.sync_decision_logs({"XYZ": row})
    assert row["decisionLog"] == "XYZ 최종 판단: 매도\n진입 전략: -\n조건 기록"
    assert not logs.sync_decision_logs({"XYZ": row})


def test_snapshot_after_trade_overrides(monkeypatch):
    calls = []
    monkeypatch.setattr(sys, "argv", ["record_web_api_logs.py", "--trade-logs-only", "technical"])
    monkeypatch.setattr(logs, "update_trade_logs_for_tasks", lambda tasks: calls.append("trades") or True)
    monkeypatch.setattr(logs, "record_daily_signal_snapshots", lambda: calls.append("snapshot"))
    logs.main()
    assert calls == ["trades", "snapshot"]
