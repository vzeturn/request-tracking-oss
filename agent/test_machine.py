"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

import machine

UID = os.getuid()


def row(
    pid: int,
    command: str,
    ppid: int = 1,
    cpu: float = 0.0,
    uid: int = UID,
    rss: int = 0,
) -> dict:
    return {
        "pid": pid,
        "ppid": ppid,
        "uid": uid,
        "age": 99999.0,
        "cpu": cpu,
        "rss": rss,
        "command": command,
    }


class OrphanTest(unittest.TestCase):
    def setUp(self) -> None:
        self.saved = machine.stray.terminate
        self.killed: list[int] = []
        self.events: list[str] = []
        machine.stray.terminate = lambda pid, grace=15.0: (
            self.killed.append(pid) or "sigterm"
        )
        machine.orphan_seen.clear()

    def tearDown(self) -> None:
        machine.stray.terminate = self.saved

    def log(self, event: str, **_: object) -> None:
        self.events.append(event)

    def test_only_orphaned_dev_tools_of_this_user(self) -> None:
        rows = [
            row(1, "node /x/node_modules/wrangler/bin/wrangler.js tail --format json"),
            row(2, "/usr/bin/log stream --predicate x"),
            row(
                3, "node /x/wrangler.js tail", ppid=500
            ),  # parent alive: a live session's job
            row(4, "node /x/wrangler.js tail", uid=UID + 1),  # someone else's
            row(
                5,
                "/Users/me/.local/share/mise/installs/flyctl/latest/fly agent run x.log",
            ),  # daemon by design
            row(
                6, "/Applications/OrbStack.app/Contents/MacOS/OrbStack"
            ),  # not a dev tool
            row(7, "python3 /x/agent/rt_watcher.py"),  # the watcher itself
            row(8, "/Users/me/.local/bin/claude --remote-control x"),  # stray.py's job
            row(9, "node /x/playwright/cli.js test"),
        ]
        self.assertEqual([r["pid"] for r in machine.orphans(rows, UID)], [1, 2, 9])

    def test_stopped_only_after_an_idle_window(self) -> None:
        tail = row(1, "tail -f /tmp/x.log", cpu=1.0)
        machine.sweep_orphans(self.log, [tail], now=0)
        machine.sweep_orphans(self.log, [tail], now=machine.ORPHAN_IDLE_AFTER - 1)
        self.assertEqual(self.killed, [])
        machine.sweep_orphans(self.log, [tail], now=machine.ORPHAN_IDLE_AFTER)
        self.assertEqual(self.killed, [1])
        self.assertEqual(self.events, ["orphan_stopped"])

    def test_cpu_use_restarts_the_idle_clock(self) -> None:
        server = row(1, "node next-server", cpu=0.0)
        machine.sweep_orphans(self.log, [server], now=0)
        server["cpu"] = 10.0  # someone is still using it
        machine.sweep_orphans(self.log, [server], now=machine.ORPHAN_IDLE_AFTER)
        self.assertEqual(self.killed, [])
        machine.sweep_orphans(self.log, [server], now=2 * machine.ORPHAN_IDLE_AFTER)
        self.assertEqual(self.killed, [1])

    def test_command_logged_without_its_arguments(self) -> None:
        self.assertEqual(
            machine.short("/a/b/fly logs -a app --access-token SECRET"), "fly logs -a"
        )


class DeepDueTest(unittest.TestCase):
    calm = {"free_gb": 500.0, "pressure": 1}

    def test_schedule_and_strain(self) -> None:
        self.assertEqual(
            machine.deep_due({}, self.calm, now=machine.DEEP_EVERY), "schedule"
        )
        self.assertIsNone(machine.deep_due({"last_deep": 100}, self.calm, now=200))
        low = {"free_gb": 10.0, "pressure": 1}
        self.assertEqual(
            machine.deep_due({"last_deep": 0}, low, now=machine.DEEP_URGENT_EVERY),
            "low_disk",
        )
        self.assertIsNone(
            machine.deep_due({"last_deep": 0}, low, now=60)
        )  # not again right away
        hot = {"free_gb": 500.0, "pressure": 4}
        self.assertEqual(
            machine.deep_due({"last_deep": 0}, hot, now=machine.DEEP_URGENT_EVERY),
            "memory_pressure",
        )


class InUseTest(unittest.TestCase):
    def test_session_in_repo_or_below_counts(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d, "repo")
            (repo / "deploy").mkdir(parents=True)
            self.assertTrue(machine.in_use(repo / "deploy", [repo.resolve()]))
            self.assertTrue(machine.in_use(repo, [(repo / "deploy").resolve()]))
            self.assertFalse(machine.in_use(repo, [Path(d, "other").resolve()]))
            self.assertFalse(
                machine.in_use(repo, [Path.home().resolve()])
            )  # a session at ~ does not hold every repo


if __name__ == "__main__":
    unittest.main()
