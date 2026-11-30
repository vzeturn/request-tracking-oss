"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import json
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

import fleet


def iso(at: float) -> str:
    return datetime.fromtimestamp(at, timezone.utc).isoformat().replace("+00:00", "Z")


class FakeRt:
    def __init__(self, replies: dict) -> None:
        self.replies, self.calls = replies, []

    def __call__(self, tool: str, args: dict) -> object:
        self.calls.append((tool, args))
        return self.replies[tool]


class FleetTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        fleet.REPOS_FILE = Path(self.dir.name) / "repos.json"
        fleet.peers[:] = []

    def tearDown(self) -> None:
        self.dir.cleanup()

    def test_override_wins_over_repo_path(self) -> None:
        here = Path(self.dir.name)
        fleet.REPOS_FILE.write_text(json.dumps({"pda": str(here)}))
        projects = [
            {"id": "pda", "repo_path": "/nope"},
            {"id": "pms", "repo_path": "/nope"},
        ]
        self.assertEqual(fleet.repo_for(projects[0]), here)
        self.assertEqual(fleet.local_projects(projects), ["pda"])
        self.assertIsNone(fleet.repo_for(None))

    def test_leases_of_other_machines_are_left_alone(self) -> None:
        now = time.time()
        self.assertTrue(
            fleet.held_elsewhere(
                {"claimed_by": "other", "claim_until": iso(now + 600)}, now
            )
        )
        self.assertFalse(
            fleet.held_elsewhere(
                {"claimed_by": "other", "claim_until": iso(now - 1)}, now
            )
        )
        self.assertFalse(
            fleet.held_elsewhere(
                {"claimed_by": fleet.MACHINE, "claim_until": iso(now + 600)}, now
            )
        )
        self.assertFalse(
            fleet.held_elsewhere({"claimed_by": "", "claim_until": ""}, now)
        )

    def test_checkin_keeps_the_peers_and_renew_touches_only_own_expiring_leases(
        self,
    ) -> None:
        rt = FakeRt(
            {
                "watcher_checkin": {
                    "ok": True,
                    "machines": [
                        {"id": fleet.MACHINE},
                        {"id": "mini", "projects": ["pms"]},
                    ],
                },
                "claim_work": {"claimed": True},
            }
        )
        fleet.checkin(rt, "ok", 4.0, 30.0, ["pda"])
        self.assertTrue(fleet.peer_has("pms"))
        self.assertFalse(fleet.peer_has("pda"))
        now = time.time()
        watched = [
            {"id": 1, "claimed_by": fleet.MACHINE, "claim_until": iso(now + 600)},
            {"id": 2, "claimed_by": fleet.MACHINE, "claim_until": iso(now + 7200)},
            {"id": 3, "claimed_by": "mini", "claim_until": iso(now + 60)},
        ]
        self.assertEqual(fleet.renew(rt, watched, now), 1)
        self.assertEqual(
            rt.calls[-1],
            (
                "claim_work",
                {
                    "machine": fleet.MACHINE,
                    "id": 1,
                    "lease_minutes": fleet.LEASE_MINUTES,
                },
            ),
        )

    def test_checkin_keeps_the_cloud_dispatch_switch(self) -> None:
        self.addCleanup(setattr, fleet, "cloud_off", False)
        fleet.checkin(
            FakeRt(
                {"watcher_checkin": {"ok": True, "machines": [], "cloud_off": True}}
            ),
            "ok",
            4.0,
            30.0,
            [],
        )
        self.assertTrue(fleet.cloud_off)
        fleet.checkin(
            FakeRt({"watcher_checkin": {"ok": True, "machines": []}}),
            "ok",
            4.0,
            30.0,
            [],
        )
        self.assertFalse(
            fleet.cloud_off
        )  # a hub without the switch: cloud-first as before (RT-1312)


if __name__ == "__main__":
    unittest.main()
