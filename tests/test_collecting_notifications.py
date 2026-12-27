from contextlib import ExitStack
from datetime import date, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from scripts import collecting_notifications as collecting
from scripts import web_refresh_notifications as notifications


class CollectingNotificationsTest(TestCase):
    def setUp(self):
        self.now = datetime.fromisoformat("2026-11-02T09:00:00-05:00")
        self.settings = {
            "collectingSince": "2026-11-01T00:00:00+00:00", "frequency": "monthly", "amount": 500000,
            "accounts": [{"id": "default", "nickname": "모으기", "buyTiming": "월초",
                          "collecting": [{"ticker": "VOO", "percent": 70}]}],
        }
        self.stock = {"market": "US", "opinion": "관망", "currentPrice": "$100"}
        self.snapshot = {"VIX (변동성지수)": "20", "CNN 공포·탐욕지수": "50"}
        self.trades = []
        self.sessions = tuple(date(2026, 11, day) for day in range(1, 31)
                              if date(2026, 11, day).weekday() < 5)
        recipient = notifications.Recipient("owner", "example@example.invalid", False, {})
        stack = ExitStack()
        self.addCleanup(stack.close)
        directory = stack.enter_context(TemporaryDirectory())
        self.state_path = Path(directory) / "state.json"
        stack.enter_context(patch.multiple(notifications, **{
            "NOTIFICATION_STATE": self.state_path,
            "load_recipients": lambda: [recipient],
            "supabase_request": lambda _: [{
                "contribution_settings": self.settings, "personal_trade_logs": self.trades,
            }],
            "search_universe_rows_by_ticker": lambda _: {},
            "stock_rows_by_ticker": lambda _: {"VOO": self.stock},
            "technical_rows_by_ticker": lambda: {},
            "market_snapshot_map": lambda: self.snapshot,
            "append_notification_footer": lambda body, *_: body,
        }))
        stack.enter_context(patch.object(collecting, "monthly_sessions", return_value=self.sessions))
        self.send = stack.enter_context(patch.object(notifications, "send_notification"))

    def test_scheduled_and_optional_strategies_share_one_account_card(self):
        self.stock.update(opinion="매수", strategies=["1.", "2."])
        self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
        body = self.send.call_args.args[2]
        self.assertEqual(body.count(">VOO</div>"), 1)
        self.assertIn(">모으기</h2>", body)
        self.assertIn("350,000원", body)
        self.assertIn("VIX 20 이상", body)
        self.assertIn("120일 저가 회귀선", body)
        self.assertIn("20·60·144·200일선", body)
        self.assertNotIn("시장 트렌드", body)
        self.assertEqual(collecting.send_collecting_notifications(self.now), 0)

    def test_release_and_reactivation_require_time_and_price(self):
        self.settings["accounts"][0]["buyTiming"] = "중순"
        self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
        self.snapshot["VIX (변동성지수)"] = "19"
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(hours=2)), 1)
        self.assertIn("매수 조건 해제", self.send.call_args.args[2])
        self.snapshot["VIX (변동성지수)"] = "20"
        self.stock["currentPrice"] = "$97"
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(hours=4)), 0)
        self.stock["currentPrice"] = "$98"
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(days=2)), 0)
        self.stock["currentPrice"] = "$97"
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(days=2, hours=1)), 1)
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(days=2, hours=2)), 0)

    def test_actual_fill_blocks_optional_strategies_only_for_its_account(self):
        self.settings["accounts"][0]["buyTiming"] = "중순"
        self.settings["accounts"].append({**self.settings["accounts"][0], "id": "isa", "nickname": "ISA"})
        self.trades.append({
            "collectingEntry": True, "collectingRecordedAt": self.now.isoformat(), "slotId": "actual",
            "ticker": "VOO", "buyPrice": "$100", "investmentAmount": 350000, "strategy": "공포 구간 매수 (선택)",
        })
        self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
        body = self.send.call_args.args[2]
        self.assertIn("매수 기록 저장", body)
        self.assertEqual(body.count("전략 2 공포 구간 매수 (선택)"), 1)
        self.assertIn(">ISA</h2>", body)
        self.assertEqual(collecting.send_collecting_notifications(self.now), 0)
        sent = notifications.read_sent_keys("collecting")
        self.assertTrue(all("owner" not in key and "VOO" not in key for key in sent))

    def test_old_alerts_without_reference_price_still_observe_the_window(self):
        self.settings["accounts"][0]["buyTiming"] = "중순"
        key = collecting.private_key(self.now.isoformat(), "signal", "owner", "2026-11-02:default:VOO:2")
        notifications.record_sent_keys("collecting", {key})
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(hours=3)), 0)
        self.assertFalse(collecting.repeat_buy_allowed((self.now, None), 97, "US", self.now + timedelta(days=14)))
        self.assertTrue(collecting.repeat_buy_allowed((self.now, None), 97, "US", self.now + timedelta(days=15)))

    def test_failed_delivery_does_not_consume_the_signal(self):
        self.send.side_effect = RuntimeError("delivery failed")
        with self.assertRaises(RuntimeError):
            collecting.send_collecting_notifications(self.now)
        self.assertFalse(self.state_path.exists())
        self.send.side_effect = None
        self.assertEqual(collecting.send_collecting_notifications(self.now), 1)

    def test_operator_email_and_system_holding_use_same_amount_and_signal_time(self):
        self.settings["accounts"][0]["buyTiming"] = "중순"
        recipient = notifications.Recipient("owner", "example@example.invalid", True, {})
        trade_path = self.state_path.with_name("trade-logs.json")
        with patch.dict("os.environ", {"ADMIN_EMAILS": recipient.email}), \
             patch.object(notifications, "load_recipients", return_value=[recipient]), \
             patch.object(notifications, "DEFAULT_CURRENT_TRADE_LOGS", trade_path), \
             patch.object(collecting, "write_trade_logs", side_effect=lambda payload: notifications.write_json(trade_path, payload)):
            self.send.side_effect = RuntimeError("delivery failed")
            with self.assertRaises(RuntimeError):
                collecting.send_collecting_notifications(self.now)
            failed, = notifications.read_json(trade_path)["rows"]
            self.assertEqual(notifications.read_json(self.state_path)["collectingRetrySlots"], [failed["slotId"]])
            self.send.side_effect = None
            self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
            self.assertEqual(notifications.read_json(self.state_path)["collectingRetrySlots"], [])
            self.assertEqual(collecting.send_collecting_notifications(self.now), 0)
        trade, = notifications.read_json(trade_path)["rows"]
        self.assertEqual(trade["buyTimestamp"], self.now.isoformat())
        self.assertEqual(trade["buyPrice"], "$100")
        self.assertEqual(trade["status"], "보유 중")
        self.assertEqual(trade["investmentAmount"], 350000)
        self.assertIn("계획 금액 350,000원", self.send.call_args.args[2])

    def test_operator_uses_deferred_history_when_cooldowns_are_lost(self):
        recipient = notifications.Recipient("owner", "example@example.invalid", True, {})
        trade_path = self.state_path.with_name("trade-logs.json")
        self.settings["accounts"] = [
            {"id": account, "buyTiming": "월초", "collecting": [{"ticker": "360750", "percent": 100}]}
            for account in ("one", "two")
        ]
        rows = [
            {"slotId": account, "investmentAccountId": account, "collectingSystemEntry": True,
             "investmentType": "long_term", "ticker": "360750", "market": "KR",
             "strategy": collecting.STRATEGIES["2"], "status": "매수 보류",
             "buyDate": "2026.12.07", "buyTimestamp": "2026-12-07T10:00:00+09:00", "buyPrice": "₩23,805"}
            for account in ("one", "two")
        ]
        notifications.write_json(trade_path, {"rows": rows})
        now = datetime.fromisoformat("2026-12-15T10:00:00+09:00")
        sessions = tuple(date(2026, 12, d) for d in range(1, 18) if date(2026, 12, d).weekday() < 5)
        stock = {"ticker": "360750", "market": "KR", "currentPrice": "₩23,105"}
        with patch.dict("os.environ", {"ADMIN_EMAILS": recipient.email}), \
             patch.object(collecting, "monthly_sessions", return_value=sessions), \
             patch.object(notifications, "load_recipients", return_value=[recipient]), \
             patch.object(notifications, "stock_rows_by_ticker", return_value={"360750": stock}), \
             patch.object(notifications, "DEFAULT_CURRENT_TRADE_LOGS", trade_path), \
             patch.object(collecting, "write_trade_logs", side_effect=lambda payload: notifications.write_json(trade_path, payload)):
            self.assertEqual(collecting.send_collecting_notifications(now), 0)
            stock["currentPrice"] = "₩23,070"
            self.assertEqual(collecting.send_collecting_notifications(now + timedelta(days=1)), 1)
            self.assertEqual(collecting.send_collecting_notifications(now + timedelta(days=1, hours=2)), 0)
        restored = notifications.read_json(trade_path)["rows"][2:]
        self.assertCountEqual([r["investmentAccountId"] for r in restored], ["one", "two"])
        self.assertTrue(all(r["buyDate"] == "2026.12.16" and r["buyPrice"] == "₩23,070" for r in restored))
        self.send.assert_called_once()

    def test_continuous_fear_repeats_after_price_or_time_without_release(self):
        self.settings["accounts"][0]["buyTiming"] = "월말"
        self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
        self.stock["currentPrice"] = "$97"
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(hours=47)), 0)
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(hours=48)), 1)
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(hours=50)), 0)
        self.stock["currentPrice"] = "$100"
        later = self.now + timedelta(days=17)
        self.assertEqual(collecting.send_collecting_notifications(later), 1)
        self.assertEqual(collecting.send_collecting_notifications(later), 0)

    def test_strategy_cooldowns_are_independent(self):
        self.settings["accounts"][0]["buyTiming"] = "월말"
        self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
        self.stock.update(opinion="매수", strategies=["1."])
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(hours=2)), 1)
        body = self.send.call_args.args[2]
        self.assertIn("전략 3", body)
        self.assertNotIn("전략 2 공포", body)
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(hours=4)), 0)

    def test_monthly_signal_does_not_reset_optional_cooldown(self):
        self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
        self.stock["currentPrice"] = "$97"
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(days=2)), 1)

    def test_expired_cooldown_still_requires_current_condition(self):
        self.settings["accounts"][0]["buyTiming"] = "월말"
        self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
        self.snapshot = {"VIX (변동성지수)": "19", "CNN 공포·탐욕지수": "50"}
        collecting.send_collecting_notifications(self.now + timedelta(days=15))
        self.assertEqual(collecting.send_collecting_notifications(self.now + timedelta(days=16)), 0)

    def test_fresh_entry_codes_ignore_shared_watch_opinion(self):
        self.settings["accounts"][0]["buyTiming"] = "월말"
        self.snapshot = {"VIX (변동성지수)": "19", "CNN 공포·탐욕지수": "50"}
        with patch.object(notifications, "technical_rows_by_ticker", return_value={"VOO": {"collectingEntrySignalCodes": ["1"]}}):
            self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
        self.assertIn("전략 3", self.send.call_args.args[2])

    def test_empty_fresh_entry_codes_do_not_reuse_holding_buy(self):
        self.settings["accounts"][0]["buyTiming"] = "월말"
        self.snapshot = {"VIX (변동성지수)": "19", "CNN 공포·탐욕지수": "50"}
        self.stock.update(opinion="매수", strategies=["1."])
        with patch.object(notifications, "technical_rows_by_ticker", return_value={"VOO": {"collectingEntrySignalCodes": []}}):
            self.assertEqual(collecting.send_collecting_notifications(self.now), 0)

    def test_operator_records_each_strategy_at_the_signal_price(self):
        self.settings["accounts"][0]["buyTiming"] = "월말"
        self.stock.update(opinion="매수", strategies=["1."])
        recipient = notifications.Recipient("owner", "example@example.invalid", True, {})
        trade_path = self.state_path.with_name("trade-logs.json")
        with patch.dict("os.environ", {"ADMIN_EMAILS": recipient.email}), \
             patch.object(notifications, "load_recipients", return_value=[recipient]), \
             patch.object(notifications, "DEFAULT_CURRENT_TRADE_LOGS", trade_path), \
             patch.object(collecting, "write_trade_logs", side_effect=lambda payload: notifications.write_json(trade_path, payload)):
            self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
            self.assertEqual(collecting.send_collecting_notifications(self.now), 0)
        rows = notifications.read_json(trade_path)["rows"]
        self.assertEqual(len(rows), 2)
        self.assertEqual(len({row["slotId"] for row in rows}), 2)
        self.assertEqual({row["buyPrice"] for row in rows}, {"$100"})

    def test_stale_or_missing_price_cannot_trigger_scheduled_or_fear_buys(self):
        with patch.object(notifications, "technical_rows_by_ticker", return_value={"VOO":{"dataStatus":"stale"}}):
            self.assertEqual(collecting.send_collecting_notifications(self.now), 0)
        self.stock["currentPrice"] = "-"
        self.assertEqual(collecting.send_collecting_notifications(self.now), 0)
        self.send.assert_not_called()
        self.stock["currentPrice"] = "$100"
        self.assertEqual(collecting.send_collecting_notifications(self.now), 1)
