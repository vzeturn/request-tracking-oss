"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import claude_limits_push


class FakeOpener:
    """Stands in for urllib.request.urlopen: records each request and answers with `answer`."""

    def __init__(self, answer: dict) -> None:
        self.answer = answer
        self.requests: list = []

    def __call__(self, request, timeout: float = 0):
        self.requests.append(request)
        body = io.BytesIO(json.dumps(self.answer).encode())
        return body


def limits_file(at: str = "2026-11-21T04:55:00Z", five: object = 42) -> Path:
    path = Path(tempfile.mkdtemp()) / "rate-limits.json"
    rate = {"seven_day": {"used_percentage": 63, "resets_at": "2026-11-25T00:00:00Z"}}
    if five is not None:
        rate["five_hour"] = {"used_percentage": five, "resets_at": 1795246200}
    path.write_text(json.dumps({"at": at, "rate_limits": rate}))
    return path


class SyncTest(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.object(claude_limits_push.claude_usage_probe, "probe", return_value=None)  # no real /usage
        patcher.start()
        self.addCleanup(patcher.stop)
        self.state = Path(tempfile.mkdtemp()) / "claude_limits.json"
        self.logs: list[tuple[str, dict]] = []

    def log(self, event: str, **fields: object) -> None:
        self.logs.append((event, fields))

    def run_sync(self, env: dict, path: Path, opener: FakeOpener, force: bool = True):
        with mock.patch.dict("os.environ", env), mock.patch.object(claude_limits_push, "ACCOUNT_FILE", Path("/nope")), \
                mock.patch("ai_usage_push.TOKEN_FILE", Path("/nope")):
            return claude_limits_push.sync(self.state, self.log, "imac", "https://rt.test/", path, force=force, opener=opener)

    def test_pushes_the_reading_with_the_ingest_bearer_and_the_account(self) -> None:
        opener = FakeOpener({"stored": True})
        stored = self.run_sync({"RT_CLAUDE_ACCOUNT": "2", "RT_INGEST_TOKEN": "t"}, limits_file(), opener)
        self.assertTrue(stored)
        [request] = opener.requests
        self.assertEqual(request.full_url, "https://rt.test/api/ingest/claude-limits")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.headers["Authorization"], "Bearer t")
        self.assertEqual(
            json.loads(request.data),
            {
                "account": "2",
                "machine": "imac",
                "reading_at": "2026-11-21T04:55:00Z",
                "five_hour": {"used_percentage": 42.0, "resets_at": "2026-11-21T07:30:00Z"},
                "seven_day": {"used_percentage": 63.0, "resets_at": "2026-11-25T00:00:00Z"},
            },
        )
        self.assertEqual(self.logs, [("claude_limits_pushed", {"account": "2", "stored": True})])

    def test_sends_a_missing_five_hour_window_as_null(self) -> None:
        opener = FakeOpener({"stored": False, "reason": "stale"})
        self.assertFalse(self.run_sync({"RT_CLAUDE_ACCOUNT": "1", "RT_INGEST_TOKEN": "t"}, limits_file(five=None), opener))
        self.assertIsNone(json.loads(opener.requests[0].data)["five_hour"])

    def test_does_not_resend_an_unchanged_reading_and_waits_five_minutes(self) -> None:
        env = {"RT_CLAUDE_ACCOUNT": "1", "RT_INGEST_TOKEN": "t"}
        path = limits_file()
        opener = FakeOpener({"stored": True})
        self.run_sync(env, path, opener)
        self.assertIsNone(self.run_sync(env, path, opener))  # same reading
        self.assertIsNone(self.run_sync(env, limits_file(at="2026-11-21T05:00:00Z"), opener, force=False))  # within 5 min
        self.assertTrue(self.run_sync(env, limits_file(at="2026-11-21T05:00:00Z"), opener))
        self.assertEqual(len(opener.requests), 2)

    def test_off_without_an_account_or_a_token_said_once(self) -> None:
        opener = FakeOpener({"stored": True})
        for _ in range(2):
            self.assertIsNone(self.run_sync({"RT_CLAUDE_ACCOUNT": "", "RT_INGEST_TOKEN": "t"}, limits_file(), opener))
        self.assertIsNone(self.run_sync({"RT_CLAUDE_ACCOUNT": "5", "RT_INGEST_TOKEN": "t"}, limits_file(), opener))
        self.assertIsNone(self.run_sync({"RT_CLAUDE_ACCOUNT": "1", "RT_INGEST_TOKEN": ""}, limits_file(), opener))
        self.assertEqual(
            self.logs,
            [("claude_limits_push_off", {"reason": "no RT_CLAUDE_ACCOUNT"}), ("claude_limits_push_off", {"reason": "no RT_INGEST_TOKEN"})],
        )
        self.assertEqual(opener.requests, [])

    def test_no_reading_sends_nothing(self) -> None:
        opener = FakeOpener({"stored": True})
        self.assertIsNone(self.run_sync({"RT_CLAUDE_ACCOUNT": "1", "RT_INGEST_TOKEN": "t"}, Path("/nope.json"), opener))
        self.assertEqual(opener.requests, [])

    def test_reads_the_account_from_the_config_file(self) -> None:
        folder = Path(tempfile.mkdtemp())
        (folder / "claude-account").write_text("2\n")
        with mock.patch.dict("os.environ", {"RT_CLAUDE_ACCOUNT": ""}), \
                mock.patch.object(claude_limits_push, "ACCOUNT_FILE", folder / "claude-account"):
            self.assertEqual(claude_limits_push.account_id(), "2")


if __name__ == "__main__":
    unittest.main()
