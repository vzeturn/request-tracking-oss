"""Run: python3 -m unittest discover agent"""

import json
import unittest
from unittest import mock

import cloud_limits_push as c

EVENT = {"type": "rate_limit_event", "rate_limit_info": {"unifiedWindows": {
    "five_hour": {"utilization": 0.36, "resetsAt": 1795356600},
    "seven_day": {"utilization": 0.05, "resetsAt": 1795496400}}}}


class ParseTest(unittest.TestCase):
    def test_converts_utilization_and_epoch_in_code(self) -> None:
        stream = "noise\n" + json.dumps(EVENT) + "\n" + json.dumps({"type": "result"})
        body = c.parse(stream, 1795354000)
        self.assertEqual(body["five_hour"], {"used_percentage": 36.0, "resets_at": "2026-11-22T14:10:00Z"})
        self.assertEqual(body["seven_day"], {"used_percentage": 5.0, "resets_at": "2026-11-24T05:00:00Z"})
        self.assertEqual(body["reading_at"], "2026-11-22T13:26:40Z")

    def test_no_weekly_window_gives_none(self) -> None:
        event = {"rate_limit_info": {"unifiedWindows": {"five_hour": {"utilization": 0.1, "resetsAt": 1}}}}
        self.assertIsNone(c.parse(json.dumps(event), 0))

    def test_probe_survives_a_missing_binary(self) -> None:
        self.assertIsNone(c.probe(0, run=mock.Mock(side_effect=OSError)))


class PushTest(unittest.TestCase):
    def test_sends_its_own_user_agent(self) -> None:
        answer = mock.MagicMock()
        answer.__enter__.return_value.read.return_value = b'{"ok": true}'
        opener = mock.Mock(return_value=answer)
        self.assertEqual(c.push("https://rt.example/", "t", {}, opener=opener), {"ok": True})
        request = opener.call_args.args[0]
        self.assertEqual(request.full_url, "https://rt.example/api/ingest/claude-limits")
        self.assertEqual(request.get_header("User-agent"), "rt-limits-push/1")


if __name__ == "__main__":
    unittest.main()
