import unittest

import rt_watcher


class FableRoute(unittest.TestCase):
    """RT-1301: only work the hub marked as a Fable route runs on Fable, and it always does."""

    def test_fable_route_starts_fable(self):
        self.assertEqual(
            rt_watcher.worker_run({"fable_route": True}, "start", "standard"),
            rt_watcher.FABLE_RUN,
        )
        self.assertTrue(rt_watcher.FABLE_RUN[0].startswith("claude-fable"))

    def test_checking_a_delivery_stays_cheap(self):
        self.assertEqual(
            rt_watcher.worker_run({"fable_route": True}, "check", ""),
            rt_watcher.TIERS["simple"],
        )

    def test_other_work_never_gets_fable(self):
        for request, tier in (
            ({}, "hard"),
            ({"priority": "urgent", "severity": "blocker"}, ""),
            ({"requires_imac": True}, "standard"),
        ):
            model, _ = rt_watcher.worker_run(request, "start", tier)
            self.assertNotIn("fable", model, request)


if __name__ == "__main__":
    unittest.main()
