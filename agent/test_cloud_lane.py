"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import tempfile
import time
import unittest
from unittest import mock
from pathlib import Path
from datetime import datetime

import cloud_lane

REQUEST = {
    "id": 7,
    "code": "RT-0007",
    "title": "Đổi nhãn nút Lưu",
    "priority": "normal",
    "type": "change",
}


class FakeRt:
    def __init__(self, last_seen: str | None = None, request: dict | None = None) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.last_seen = last_seen
        self.request = request or {"status": "in_progress", "waiting_on": "scheduled"}

    def __call__(self, tool: str, arguments: dict) -> dict:
        self.calls.append((tool, arguments))
        if tool == "cloud_pass" and arguments.get("action") == "status":
            return {"last_seen_at": self.last_seen}
        if tool == "get_request":
            return self.request
        return {}

    def writes(self) -> list[tuple[str, dict]]:
        return [
            (tool, args) for tool, args in self.calls
            if tool != "get_request" and not (tool == "cloud_pass" and args.get("action") == "status")
        ]


class PickLaneTest(unittest.TestCase):
    def pick(
        self,
        request: dict = REQUEST,
        kind: str = "start",
        tier: str = "simple",
        needs_imac: bool | None = False,
        enabled: bool = True,
        github: str | None = "example-org/request-tracking",
    ) -> tuple[str, str]:
        return cloud_lane.pick_lane(request, kind, tier, needs_imac, enabled, github)

    def test_new_request_that_needs_nothing_of_the_imac_goes_to_the_cloud(self) -> None:
        self.assertEqual(self.pick(), ("cloud", "cloud (simple)"))
        for case in (
            self.pick(tier="standard"),
            self.pick(tier="hard"),
            self.pick(request={**REQUEST, "priority": "urgent"}),
            self.pick(request={**REQUEST, "type": "bug", "severity": "blocker"}),
            self.pick(request={**REQUEST, "type": "data"}),
        ):
            self.assertEqual(case[0], "cloud")

    def test_a_request_marked_imac_only_stays_and_goes_first(self) -> None:
        marked = {**REQUEST, "requires_imac": True, "priority": "low"}
        self.assertEqual(self.pick(request=marked), ("imac", "requires the iMac (RT-0427)"))
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(cloud_lane.rank(marked, "start", time.time(), Path(tmp) / "h.json"), 0)

    def test_the_handoff_gives_an_imac_only_request_full_authority(self) -> None:
        import handoff
        project = {"name": "Request Tracking"}
        text = handoff.handoff_text({**REQUEST, "requires_imac": True}, project, "tóm tắt")
        self.assertIn("BẮT BUỘC iMac xử lý", text)
        self.assertNotIn("BẮT BUỘC iMac", handoff.handoff_text(REQUEST, project, "tóm tắt"))

    def test_anything_unsure_stays_on_the_imac(self) -> None:
        cases = {
            "pilot off": self.pick(enabled=False),
            "later step": self.pick(kind="continue"),
            "no github": self.pick(github=None),
            "unrated": self.pick(tier=""),
            "needs imac": self.pick(needs_imac=True),
            "not rated imac": self.pick(needs_imac=None),
        }
        for name, (lane, _why) in cases.items():
            self.assertEqual(lane, "imac", name)


class ConfigTest(unittest.TestCase):
    def test_lane_runs_only_until_the_pilot_ends_and_only_for_listed_projects(
        self,
    ) -> None:
        now = time.time()
        config = {
            "until": datetime.fromtimestamp(now + 3600).astimezone().isoformat(),
            "projects": ["rt"],
        }
        self.assertTrue(cloud_lane.enabled_for(config, "rt", now))
        self.assertFalse(cloud_lane.enabled_for(config, "pms", now))
        self.assertFalse(cloud_lane.enabled_for(config, "rt", now + 7200))
        self.assertFalse(cloud_lane.enabled_for({}, "rt", now))
        every = {**config, "projects": "*"}
        self.assertTrue(cloud_lane.enabled_for(every, "pms", now))
        self.assertTrue(cloud_lane.enabled_for({**config, "projects": ["*"]}, "pms", now))

    def test_github_remote_is_read_from_https_and_ssh_urls(self) -> None:
        for url in (
            "https://github.com/example-org/RequestTracking.git",
            "git@github.com:example-org/RequestTracking.git",
        ):
            self.assertEqual(
                cloud_lane.GITHUB.search(url).group(1), "example-org/RequestTracking"
            )
        self.assertIsNone(cloud_lane.GITHUB.search("https://gitlab.com/a/b.git"))


class BriefTest(unittest.TestCase):
    def test_brief_carries_the_request_and_keeps_deploys_on_the_imac(self) -> None:
        with mock.patch.dict("os.environ", {"RT_URL": "https://rt.example.com/"}):
            text = cloud_lane.task_text(
                {**REQUEST, "acceptance_criteria": "Nút ghi Lưu lại"},
                "Request Tracking",
                "Đổi nhãn.",
            )
        self.assertIn("RT-0007 (Request Tracking): Đổi nhãn nút Lưu", text)
        self.assertIn("Tiêu chí nghiệm thu: Nút ghi Lưu lại", text)
        self.assertIn("cloud/rt-0007", text)
        self.assertIn("curl -fsSL https://rt.example.com/cloud/bootstrap.sh | bash", text)
        self.assertIn("pulls/<số>/merge", text)
        self.assertIn("set_waiting", text)
        self.assertIn("deliver", text)
        self.assertIn("[cần iMac]", text)
        self.assertIn("Quyền tự hành tuyệt đối", text)
        self.assertIn("create_request", text)
        self.assertNotIn("Bearer", text)

    def test_with_a_pass_the_session_reports_progress_itself(self) -> None:
        cloud_pass = {
            "token": "cp_7_1_sig", "mcp_url": "https://rt.test/mcp/cloud",
            "expires_at": "2026-11-20T04:00:00Z", "secret_names": ["STAGING_DB_URL"],
        }
        text = cloud_lane.task_text(REQUEST, "Request Tracking", "Đổi nhãn.", cloud_pass)
        self.assertIn("Bearer cp_7_1_sig", text)
        self.assertIn("https://rt.test/mcp/cloud", text)
        self.assertIn("add_task", text)
        self.assertIn("STAGING_DB_URL", text)
        self.assertIn("30 phút", text)

    def test_pass_with_access_token_adds_the_cf_access_headers_to_the_curl(self) -> None:
        cloud_pass = {
            "token": "cp_7_1_sig", "mcp_url": "https://rt.test/mcp/cloud", "expires_at": "2026-11-20T04:00:00Z",
            "secret_names": [], "access": {"client_id": "id.access", "client_secret": "sec"},
        }
        text = cloud_lane.task_text(REQUEST, "Request Tracking", "Đổi nhãn.", cloud_pass)
        self.assertIn("-H 'CF-Access-Client-Id: id.access' -H 'CF-Access-Client-Secret: sec'", text)
        plain = cloud_lane.task_text(REQUEST, "Request Tracking", "Đổi nhãn.", {**cloud_pass, "access": None})
        self.assertNotIn("CF-Access", plain)


class PollTest(unittest.TestCase):
    def setUp(self) -> None:
        self.handbacks = Path(tempfile.mkdtemp()) / "handbacks.json"

    def poll(self, rt: FakeRt, runs: dict, now: float, pr: dict | None = None) -> list:
        return cloud_lane.poll(rt, runs, now, lambda github, code: pr, self.handbacks)

    PR = {"number": 12, "url": "https://github.com/o/r/pull/12", "title": "RT-0007: relabel", "isDraft": False}

    def test_a_session_that_delivers_itself_just_ends_the_run(self) -> None:
        now = time.time()
        for request, outcome in (
            ({"status": "delivered"}, "delivered"),
            ({"status": "in_progress", "waiting_on": "owner"}, "waiting owner"),
        ):
            rt = FakeRt(request=request)
            runs = {"RT-0007": {"session": "session_x", "github": "o/r", "at": now - 600}}
            self.assertEqual(self.poll(rt, runs, now, self.PR), [("RT-0007", outcome)])
            self.assertEqual(rt.writes(), [("cloud_pass", {"id": "RT-0007", "action": "revoke"})])
            self.assertEqual(runs, {})
        self.assertFalse(self.handbacks.exists())

    def test_an_open_pull_request_waits_while_the_session_works_on_it(self) -> None:
        now = time.time()
        recent = datetime.fromtimestamp(now - 120).astimezone().isoformat()
        runs = {"RT-0007": {"session": "session_x", "github": "o/r", "at": now - 1800}}
        self.assertEqual(self.poll(FakeRt(recent), runs, now, self.PR), [])
        self.assertIn("RT-0007", runs)

    def test_a_pull_request_left_without_hand_over_goes_back_first_in_line(self) -> None:
        now = time.time()
        quiet = datetime.fromtimestamp(now - 11 * 60).astimezone().isoformat()
        rt = FakeRt(quiet)
        runs = {"RT-0007": {"session": "session_x", "github": "o/r", "at": now - 1800}}
        self.assertEqual(self.poll(rt, runs, now, self.PR), [("RT-0007", "pr #12")])
        writes = rt.writes()
        self.assertEqual([tool for tool, _ in writes], ["add_comment", "cloud_pass", "set_waiting"])
        self.assertIn("pull/12", writes[0][1]["body"])
        self.assertTrue(writes[0][1]["internal"])
        self.assertEqual(writes[2][1]["waiting_on"], "scheduled")
        self.assertEqual(cloud_lane.rank({"code": "RT-0007", "priority": "low"}, "start", now, self.handbacks), 0)
        self.assertEqual(cloud_lane.rank({"code": "RT-0008", "priority": "low"}, "start", now, self.handbacks), 3)
        later = now + cloud_lane.HANDBACK_TTL.total_seconds() + 1
        self.assertEqual(cloud_lane.rank({"code": "RT-0007", "priority": "low"}, "start", later, self.handbacks), 3)

    def test_a_draft_needing_the_imac_goes_back_at_once(self) -> None:
        now = time.time()
        recent = datetime.fromtimestamp(now - 60).astimezone().isoformat()
        rt = FakeRt(recent)
        runs = {"RT-0007": {"session": "session_x", "github": "o/r", "at": now - 600}}
        self.assertEqual(self.poll(rt, runs, now, {**self.PR, "isDraft": True}), [("RT-0007", "pr #12")])
        self.assertIn("cần iMac", rt.writes()[0][1]["body"])

    def test_no_pull_request_keeps_waiting_until_the_deadline(self) -> None:
        now = time.time()
        recent = datetime.fromtimestamp(now - 60).astimezone().isoformat()
        runs = {"RT-0007": {"session": "session_x", "github": "o/r", "at": now - 600}}
        self.assertEqual(self.poll(FakeRt(recent), runs, now), [])
        self.assertIn("RT-0007", runs)
        rt = FakeRt(recent)
        late = now + cloud_lane.DEADLINE.total_seconds()
        self.assertEqual(self.poll(rt, runs, late), [("RT-0007", "deadline")])
        self.assertIn("claude --teleport session_x", rt.writes()[0][1]["body"])
        self.assertEqual(runs, {})

    def test_a_session_that_stops_reporting_goes_back_to_the_imac_early(self) -> None:
        now = time.time()
        runs = {"RT-0007": {"session": "session_x", "github": "o/r", "at": now - 3600}}
        recent = datetime.fromtimestamp(now - 300).astimezone().isoformat()
        self.assertEqual(self.poll(FakeRt(recent), runs, now), [])
        stale = datetime.fromtimestamp(now - 31 * 60 - 20).astimezone().isoformat()
        rt = FakeRt(stale)
        self.assertEqual(self.poll(rt, runs, now), [("RT-0007", "stalled")])
        self.assertIn("31 phút", rt.writes()[0][1]["body"])
        self.assertEqual(rt.writes()[1][1], {"id": "RT-0007", "action": "revoke"})

    def test_handing_to_the_cloud_starts_and_parks_the_request(self) -> None:
        rt, now = FakeRt(), time.time()
        cloud_lane.hand_to_cloud(rt, REQUEST, "session_x", now)
        self.assertEqual([tool for tool, _ in rt.calls], ["start_work", "set_waiting"])
        resume = datetime.fromisoformat(rt.calls[1][1]["resume_at"]).timestamp()
        self.assertAlmostEqual(
            resume - now, cloud_lane.DEADLINE.total_seconds(), delta=2
        )


if __name__ == "__main__":
    unittest.main()
