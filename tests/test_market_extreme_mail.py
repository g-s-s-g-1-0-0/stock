import unittest
from unittest.mock import patch
from scripts import market_extreme_mail as alerts
from calculator.market_extremes import scores


class MarketMailTest(unittest.TestCase):
    def setUp(self):
        self.state = {'collecting': {'unchanged': True}}
        self.user = alerts.mail.Recipient('a', 'a@example.org', False, {})
        for name in ['send_email', 'write_json', 'send_slack_message']:
            mock = patch.object(alerts.mail, name)
            setattr(self, name, mock.start())
            self.addCleanup(mock.stop)

    def deliver(self, day, n, side='fear', users=None):
        flags = [i<n for i in range(5)]
        return alerts.deliver(f'2026-10-{day:02}', {side:(flags,['x']*5)}, users or [self.user], self.state)

    def test_default_off(self):
        self.assertEqual(self.deliver(1,5),0)
        self.assertEqual(self.state['collecting'],{'unchanged':True})

    def test_thresholds_repeat_and_email_only(self):
        self.user.preferences.update(fear3Email=True, fear5Email=True, notificationChannel='slack')
        for day,n in enumerate([2,3,4,5,5,4,2,5],1):
            self.deliver(day,n)
        self.deliver(8,5)
        self.assertEqual(self.send_email.call_count,3)
        self.send_slack_message.assert_not_called()

    def test_greed_independent(self):
        self.user.preferences.update(greed5Email=True)
        self.assertEqual(self.deliver(1,5),0)
        self.assertEqual(self.deliver(2,3,'greed'),0)
        self.assertEqual(self.deliver(3,5,'greed'),1)
        self.assertIn('탐욕',self.send_email.call_args.args[1])

    def test_partial_retry(self):
        self.user.preferences.update(fear3Email=True)
        users = [self.user,alerts.mail.Recipient('b','b@example.org',False,{'fear3Email':True})]
        self.send_email.side_effect = ['ok',RuntimeError(),'ok']
        with self.assertRaises(RuntimeError):
            self.deliver(1,5,users=users)
        self.assertEqual(self.deliver(1,5,users=users),1)
        self.assertEqual(self.send_email.call_count,3)
        self.assertNotIn('marketExtremesPending',self.state)

    def test_bounds(self):
        q = [100]*251
        self.assertEqual(sum(scores(q+[80],q+[100],19,30,30)['fear'][0]),5)
        self.assertEqual(sum(scores(q+[120],q+[100],81,15,70)['greed'][0]),5)
        for value in (20,80):
            result = scores(q+[100],q+[100],value,18,50)
            self.assertFalse(any(any(flags) for flags,_ in result.values()))

    def test_missing_data(self):
        with self.assertRaises(ValueError):
            alerts.closing_scores(None,{})

    def test_greed_only_highest_selected_threshold(self):
        self.user.preferences.update(greed3Email=True,greed5Email=True)
        self.assertEqual(self.deliver(1,4,'greed'),1)
        self.assertEqual(self.deliver(2,5,'greed'),1)
        self.assertEqual(self.deliver(3,4,'greed'),0)

    def test_retired_greed4_preference_does_not_send(self):
        self.user.preferences.update(greed4Email=True)
        self.assertEqual(self.deliver(1,4,'greed'),0)
        self.assertEqual(self.deliver(2,5,'greed'),0)
        self.send_email.assert_not_called()

    def test_after_close_pipeline(self):
        from datetime import datetime, timedelta
        now = datetime(2026,10,12,18,tzinfo=alerts.mail.ET)
        meta = {'lastSuccessfulRun':now.isoformat()}
        self.user.preferences.update(greed5Email=True)
        prices = {now.date()-timedelta(days=i):100 for i in range(252)}
        prices[now.date()] = 130
        with patch.object(alerts,'datetime') as dt, patch.object(alerts.mail,'read_json',side_effect=[{'meta':meta},self.state]), \
             patch.object(alerts,'monthly_sessions',return_value=[now.date()]), \
             patch.object(alerts.mail,'load_recipients',return_value=[self.user]), \
             patch.object(alerts.mail,'market_snapshot_map',return_value={'VIX (변동성지수)':'14 / 15','CNN 공포·탐욕지수':'90 / 85'}), \
             patch.object(alerts,'closes',return_value=prices):
            dt.now.return_value = now
            dt.fromisoformat.return_value = now
            self.assertEqual(alerts.run(),1)
            self.assertIn('5/5',self.send_email.call_args.args[1])

    def test_low_window_is_200_sessions_including_today(self):
        q = [75] + [100]*200
        flags, labels = scores(q, [100]*201, 50, 20, 50)['greed']
        self.assertFalse(flags[-1])
        self.assertIn('200거래일', labels[-1])
        q[1] = 75
        self.assertTrue(scores(q, [100]*201, 50, 20, 50)['greed'][0][-1])
