from datetime import date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from scripts import recover_collecting_signals as recovery
from scripts import web_refresh_notifications as notifications


class RecoveryTest(TestCase):
    def test_historical_entry_requires_fresh_vix_and_all_recorded_checks(self):
        row = {"marketEvent": "당분간 없음", "conditionSummary":
               "전략1 6/6 - A:통과 / B:통과 / C:통과 / D:통과 / E:통과 / F:통과 | 전략2 3/4 - A:통과 / B:실패 / C:통과 / D:통과"}
        self.assertEqual(recovery.historical_entry_codes(row, 20), [])
        self.assertEqual(recovery.historical_entry_codes(row, 25), ["1"])
        self.assertEqual(recovery.historical_entry_codes({**row, "marketEvent": "CPI"}, 25), [])

    def test_replay_keeps_original_prices_and_advances_cooldown(self):
        baseline = {"buyTimestamp": "2026-11-09T09:00:00+09:00", "buyPrice": "₩100", "strategy": "간편 공포 매수", "investmentAmount": 10000}
        with TemporaryDirectory() as directory:
            snapshots = []
            for day, price in ((10, 90), (11, 97), (12, 96), (13, 94)):
                at = datetime.fromisoformat(f"2026-11-{day}T10:00:00+09:00")
                path = Path(directory) / f"{day}.json"
                notifications.write_json(path, {"marketSnapshot": [["VIX (변동성지수)", "25"]], "rows": {"TEST": {
                    "market": "KR", "name": "Test", "currentPrice": f"₩{price}", "collectingEntrySignalCodes": [],
                }}})
                snapshots.append((at, str(day), path))
            with patch.object(recovery.collecting, "monthly_sessions", return_value=tuple(date(2026, 11, d) for d in range(9, 30))):
                rows, ledger = recovery.replay({("default", "TEST"): baseline}, snapshots, [])
        self.assertEqual([r["buyPrice"] for r in rows], ["₩97", "₩94"])
        self.assertEqual([r["buyDate"] for r in rows], ["2026.11.11", "2026.11.13"])
        self.assertEqual(rows[0]["collectingRecovery"]["sourceCommit"], "11")
        self.assertEqual(ledger[("default", "TEST", "2")][1], 94)
