"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import stray


class SweepTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.saved = (stray.SESSIONS_DIR, stray.watcher_sessions, stray.terminate)
        stray.SESSIONS_DIR = Path(self.dir.name)
        stray.cpu_seen.clear()
        self.rows: list[dict] = []
        self.killed: list[int] = []
        self.events: list[str] = []
        stray.watcher_sessions = lambda: self.rows
        stray.terminate = lambda pid, grace=15.0: self.killed.append(pid) or "sigkill"

    def tearDown(self) -> None:
        stray.SESSIONS_DIR, stray.watcher_sessions, stray.terminate = self.saved
        self.dir.cleanup()

    def log(self, event: str, **_: object) -> None:
        self.events.append(event)

    def row(self, pid: int, cpu: float, age: float = 3600) -> dict:
        return {"pid": pid, "ppid": 1, "age": age, "cpu": cpu, "command": f"/x/claude --name RT-0{pid} P --model m"}

    def test_unregistered_idle_session_is_ended_after_the_window(self) -> None:
        self.rows = [self.row(7, 60.0)]
        stray.sweep(180, self.log, now=1000)
        self.assertEqual(self.killed, [])
        self.rows = [self.row(7, 61.0)]
        stray.sweep(180, self.log, now=1200)
        self.assertEqual(self.killed, [7])
        self.assertEqual(self.events, ["stray_stopped"])

    def test_registered_young_or_busy_sessions_are_left_alone(self) -> None:
        (Path(self.dir.name) / "8.json").write_text("{}")
        self.rows = [self.row(8, 1.0), self.row(9, 1.0, age=60), self.row(10, 1.0)]
        stray.sweep(180, self.log, now=1000)
        self.rows = [self.row(8, 1.0), self.row(9, 1.0, age=400), self.row(10, 40.0)]
        stray.sweep(180, self.log, now=1300)
        self.assertEqual(self.killed, [])

    def test_ps_time_parses(self) -> None:
        self.assertAlmostEqual(stray._cpu_seconds("1:04.66"), 64.66)
        self.assertEqual(stray._cpu_seconds("2-01:00:00"), 2 * 86400 + 3600)


if __name__ == "__main__":
    unittest.main()
