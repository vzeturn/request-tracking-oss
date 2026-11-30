"""RT-1312: while the hub has cloud dispatch off the watcher takes the work it would leave to the cloud.

Run: python3 -m unittest discover agent"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import capacity
import cloud_lane
import fleet
import rt_watcher


class FakeRt:
    def __init__(self, request: dict, project: dict, claim: dict) -> None:
        self.request, self.project, self.claim, self.calls = request, project, claim, []

    def __call__(self, tool: str, args: dict) -> object:
        self.calls.append((tool, args))
        if tool == "list_requests":
            return [dict(self.request)]
        if tool == "list_projects":
            return [self.project]
        if tool == "claim_work":
            return self.claim
        raise AssertionError(f"unexpected tool {tool}")

    def claims(self) -> int:
        return sum(1 for tool, _ in self.calls if tool == "claim_work")


ROOM = capacity.Capacity(
    weekly=10.0,
    pace=50.0,
    five_hour=None,
    estimated=False,
    max_units=10.0,
    used_units=0.0,
    load=0.1,
)


class CloudOffTick(unittest.TestCase):
    """IMAC_ONLY watcher, a normal (not hard) request of a GitHub project that does not need the iMac."""

    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.started: list[str] = []
        self.request = {
            "id": 7,
            "code": "RT-0007",
            "project_id": "pda",
            "status": "approved",
            "priority": "normal",
            "requires_imac": False,
            "waiting_note": "",
            "claimed_by": "",
            "claim_until": "",
            "updated_at": "2026-11-26T00:00:00Z",
        }
        self.project = {
            "id": "pda",
            "github": "example-org/pda",
            "repo_path": self.dir.name,
        }
        fleet.REPOS_FILE = Path(self.dir.name) / "repos.json"
        fleet.peers[:] = []
        rt_watcher.left_to_cloud.clear()

        def start(request: dict, *_args: object) -> str:
            self.started.append(request["code"])
            return "session:test"

        patches = [
            mock.patch.object(rt_watcher, "IMAC_ONLY", True),
            mock.patch.object(rt_watcher, "IMAC_TAKES_HARD", True),
            mock.patch.object(
                rt_watcher, "MARKERS", Path(self.dir.name) / "dispatched"
            ),
            mock.patch.object(rt_watcher, "mark_blockers", lambda _watched: None),
            mock.patch.object(rt_watcher, "poll_cloud", lambda _now: None),
            mock.patch.object(rt_watcher, "duty", lambda _request, _now: "start"),
            mock.patch.object(rt_watcher, "sessions", lambda: []),
            mock.patch.object(
                rt_watcher, "current_capacity", lambda _active, _now: ROOM
            ),
            mock.patch.object(rt_watcher, "ask_haiku", lambda _batch: {}),
            mock.patch.object(rt_watcher, "start_session", start),
            mock.patch.object(rt_watcher, "record_spend", lambda *_args: None),
            mock.patch.object(rt_watcher, "log", lambda *_args, **_fields: None),
            mock.patch.object(cloud_lane, "rank", lambda *_args: 2),
            # Room and quota rules are capacity.py's own (unchanged by RT-1312): out of this test.
            mock.patch.object(capacity, "admit", lambda *_args: ""),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(setattr, fleet, "cloud_off", False)
        self.addCleanup(self.dir.cleanup)

    def tick(self, claim: dict) -> FakeRt:
        rt = FakeRt(self.request, self.project, claim)
        with mock.patch.object(rt_watcher, "rt_call", rt):
            rt_watcher.tick()
        return rt

    def test_cloud_on_leaves_the_request_to_the_cloud(self) -> None:
        fleet.cloud_off = False
        rt = self.tick({"claimed": True})
        self.assertEqual(rt.claims(), 0)
        self.assertEqual(self.started, [])

    def test_cloud_off_takes_the_request(self) -> None:
        fleet.cloud_off = True
        rt = self.tick({"claimed": True})
        self.assertEqual(rt.claims(), 1)
        self.assertEqual(self.started, ["RT-0007"])

    def test_cloud_off_asks_again_every_round_after_a_cloud_refusal(self) -> None:
        fleet.cloud_off = True
        refused = {"claimed": False, "reason": "một phiên cloud đang giữ"}
        self.assertEqual(self.tick(refused).claims(), 1)
        self.assertEqual(rt_watcher.left_to_cloud, {})
        self.assertEqual(self.tick(refused).claims(), 1)
        self.assertEqual(self.started, [])

    def test_cloud_on_still_waits_out_the_recheck_after_cloud_first(self) -> None:
        fleet.cloud_off = False
        self.request["priority"] = (
            "high"  # hard: this machine asks, the hub answers cloud-first
        )
        refused = {
            "claimed": False,
            "reason": "cloud làm trước; máy chỉ nhận việc cần iMac",
        }
        self.assertEqual(self.tick(refused).claims(), 1)
        self.assertIn(7, rt_watcher.left_to_cloud)
        self.assertEqual(self.tick(refused).claims(), 0)

    def test_a_request_a_cloud_session_still_holds_is_not_double_worked(self) -> None:
        fleet.cloud_off = True
        self.request.update(claimed_by="cloud", claim_until="2999-01-01T00:00:00Z")
        self.assertEqual(self.tick({"claimed": True}).claims(), 0)
        self.assertEqual(self.started, [])


class CloudTakes(unittest.TestCase):
    def tearDown(self) -> None:
        fleet.cloud_off = False

    def test_imac_only_keeps_to_imac_work_unless_cloud_is_off(self) -> None:
        plain, github = {"priority": "normal"}, {"github": "x/y"}
        self.assertTrue(fleet.cloud_takes(plain, github, True, False))
        self.assertFalse(fleet.cloud_takes(plain, github, False, False))
        self.assertFalse(fleet.cloud_takes(plain, github, True, True))
        self.assertFalse(
            fleet.cloud_takes({"requires_imac": True}, github, True, False)
        )
        self.assertFalse(
            fleet.cloud_takes({"waiting_note": "[cần iMac] Xcode"}, github, True, False)
        )
        self.assertFalse(fleet.cloud_takes(plain, {"github": ""}, True, False))
        fleet.cloud_off = True
        self.assertFalse(fleet.cloud_takes(plain, github, True, False))


if __name__ == "__main__":
    unittest.main()
