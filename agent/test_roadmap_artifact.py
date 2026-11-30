"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import roadmap_artifact as ra

DIGEST = "a" * 64


class Recorder:
    def __init__(self, ok: bool = True) -> None:
        self.ok = ok
        self.calls: list[dict] = []

    def __call__(self, claude: str, path: Path) -> tuple[bool, str]:
        self.calls.append(json.loads(path.read_text()))
        return self.ok, "OK" if self.ok else "FAIL not_granted"


class FakeHub:
    """The hub side of RT-0567: hands out the document and records acknowledgements."""

    def __init__(self) -> None:
        self.changed = True
        self.acks: list[dict] = []

    def __call__(self, tool: str, args: dict) -> object:
        if tool == "roadmap_artifact_doc":
            assert args == {"source": "imac"}
            return {
                "changed": self.changed,
                "digest": DIGEST,
                "doc": {
                    "done": 1,
                    "total": 2,
                    "source": "imac",
                    "updated_at": "2026-11-21T10:00:00Z",
                },
            }
        if tool == "roadmap_artifact_ack":
            self.acks.append(args)
            if args["ok"]:
                self.changed = False
            return {"ok": True}
        raise AssertionError(tool)


class SyncTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.state = Path(self.dir.name) / "roadmap_artifact.json"
        self.events: list[str] = []
        self.hub = FakeHub()

    def tearDown(self) -> None:
        self.dir.cleanup()

    def run_sync(self, now: float, pusher: Recorder) -> bool:
        return ra.sync(
            self.hub,
            self.state,
            lambda e, **_: self.events.append(e),
            "claude",
            now,
            pusher,
        )

    def test_writes_the_hub_document_and_acknowledges_it(self) -> None:
        pusher = Recorder()
        self.assertTrue(self.run_sync(1_000_000, pusher))
        self.assertEqual(pusher.calls[0]["source"], "imac")
        self.assertEqual(
            self.hub.acks, [{"digest": DIGEST, "ok": True, "source": "imac"}]
        )
        self.assertIn("roadmap_artifact_pushed", self.events)

    def test_nothing_to_write_when_the_artifact_is_current(self) -> None:
        self.hub.changed = False
        pusher = Recorder()
        self.assertFalse(self.run_sync(1_000_000, pusher))
        self.assertEqual(pusher.calls, [])
        self.assertEqual(self.hub.acks, [])

    def test_waits_for_rate_limit_between_attempts(self) -> None:
        pusher = Recorder()
        self.run_sync(1_000_000, pusher)
        self.hub.changed = True
        self.assertFalse(self.run_sync(1_000_000 + 60, pusher))
        self.assertTrue(self.run_sync(1_000_000 + ra.EVERY_SECONDS, pusher))
        self.assertEqual(len(pusher.calls), 2)

    def test_failed_write_is_reported_to_the_hub_and_retried_later(self) -> None:
        self.assertFalse(self.run_sync(1_000_000, Recorder(ok=False)))
        self.assertEqual(self.hub.acks[0]["ok"], False)
        self.assertIn("not_granted", self.hub.acks[0]["error"])
        self.assertIn("roadmap_artifact_push_failed", self.events)
        # One failure doubles the wait; success resets it.
        self.assertFalse(self.run_sync(1_000_000 + ra.EVERY_SECONDS, Recorder()))
        self.assertTrue(self.run_sync(1_000_000 + 2 * ra.EVERY_SECONDS, Recorder()))
        self.assertEqual(json.loads(self.state.read_text())["fails"], 0)

    def test_repeated_failures_back_off_up_to_the_cap(self) -> None:
        t = 1_000_000
        for _ in range(8):
            self.run_sync(t, Recorder(ok=False))
            t += 32 * ra.EVERY_SECONDS
            self.hub.changed = True
        self.assertEqual(json.loads(self.state.read_text())["fails"], 8)
        self.assertFalse(self.run_sync(t - 31 * ra.EVERY_SECONDS, Recorder()))


if __name__ == "__main__":
    unittest.main()
