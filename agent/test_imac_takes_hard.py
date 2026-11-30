import unittest

import rt_watcher


class IsHardRequest(unittest.TestCase):
    def test_hard_signals(self):
        for r in (
            {"priority": "urgent"},
            {"priority": "high"},
            {"severity": "critical"},
            {"severity": "blocker"},
            {"cloud_handbacks": 2},
        ):
            self.assertTrue(rt_watcher.is_hard_request(r), r)

    def test_plain_request_is_not_hard(self):
        for r in (
            {},
            {"priority": "normal"},
            {"severity": "minor"},
            {"cloud_handbacks": 1},
        ):
            self.assertFalse(rt_watcher.is_hard_request(r), r)


if __name__ == "__main__":
    unittest.main()
