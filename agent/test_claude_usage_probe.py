import unittest
from datetime import datetime, timezone

import claude_usage_probe

SAMPLE = """You are currently using your subscription to power your Claude Code usage

Current session: 35% used · resets Nov 22 at 9:10pm (Asia/Saigon)
Current week (all models): 5% used · resets Nov 24 at 12pm (Asia/Saigon)
Current week (Fable): 0% used · resets Nov 24 at 12pm (Asia/Saigon)
"""
NOW = datetime(2026, 11, 22, 11, 40, tzinfo=timezone.utc).timestamp()


class ProbeTest(unittest.TestCase):
    def test_parses_both_windows_in_the_account_zone(self):
        limits = claude_usage_probe.parse(SAMPLE, NOW)
        self.assertEqual((limits.five_hour, limits.weekly), (35.0, 5.0))
        self.assertEqual(datetime.fromtimestamp(limits.five_reset, timezone.utc).isoformat(), "2026-11-22T14:10:00+00:00")
        self.assertEqual(datetime.fromtimestamp(limits.weekly_reset, timezone.utc).isoformat(), "2026-11-24T05:00:00+00:00")

    def test_no_weekly_window_is_no_reading(self):
        self.assertIsNone(claude_usage_probe.parse("Current session: 1% used · resets Nov 22 at 9pm (Asia/Saigon)", NOW))


if __name__ == "__main__":
    unittest.main()
