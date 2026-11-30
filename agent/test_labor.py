"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import timezone
from pathlib import Path

import labor

REPO = "/work/proj"


def user(at: str, text: str, cwd: str = REPO) -> str:
    return json.dumps(
        {
            "type": "user",
            "timestamp": at,
            "cwd": cwd,
            "message": {"role": "user", "content": text},
        }
    )


def tool(at: str, name: str, args: dict, cwd: str = REPO) -> str:
    block = {"type": "tool_use", "name": name, "input": args}
    return json.dumps(
        {
            "type": "assistant",
            "timestamp": at,
            "cwd": cwd,
            "message": {"content": [block]},
        }
    )


def t(minute: int) -> str:
    return f"2026-11-19T01:{minute:02d}:00Z"


class ScanTest(unittest.TestCase):
    def test_prompt_goes_to_the_request_touched_next(self) -> None:
        lines = [
            user(t(0), "fix the invoice push"),
            tool(t(5), "mcp__rt__create_request", {"title": "x"}),
            tool(t(6), "mcp__rt__start_work", {"id": 200}),
        ]
        [(_, cwd, seconds, rid)] = labor.scan(lines)
        self.assertEqual((cwd, seconds, rid), (REPO, 60.0, 200))

    def test_wait_is_clamped_and_falls_back_to_the_last_request(self) -> None:
        lines = [
            tool(t(0), "mcp__rt__get_request", {"id": "RT-0160"}),
            user(t(30), "what next?"),
        ]
        [(_, _, seconds, rid)] = labor.scan(lines)
        self.assertEqual((seconds, rid), (600.0, 160))

    def test_automated_turns_and_unrelated_prompts_count_nothing(self) -> None:
        self.assertEqual(labor.scan([user(t(0), "general question, no request")]), [])
        lines = [
            user(t(1), "[rt-watcher] yêu cầu RT-0175 (id 175) của dự án"),
            user(t(2), "<task-notification>done</task-notification>"),
        ]
        self.assertEqual(labor.scan(lines), [])
        # The watcher hand-off still tells later owner prompts which request the session works on.
        self.assertEqual(labor.scan([*lines, user(t(5), "go on")])[-1][3], 175)

    def test_scripted_mcp_calls_count_as_touching_the_request(self) -> None:
        lines = [
            user(t(0), "check it"),
            tool(t(1), "Bash", {"command": "call('get_request',{'id':160})"}),
        ]
        self.assertEqual(labor.scan(lines)[0][3], 160)


class MeasuredTest(unittest.TestCase):
    def test_only_prompts_inside_the_request_project_count(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "s.jsonl"
            path.write_text(
                "\n".join(
                    [
                        user(t(0), "a"),
                        tool(t(1), "mcp__rt__get_request", {"id": 7}),
                        user(t(3), "b", cwd="/elsewhere"),
                        tool(t(4), "mcp__rt__get_request", {"id": 7}, cwd="/elsewhere"),
                    ]
                )
                + "\n"
            )
            cache: dict = {}
            totals = labor.measured([path], cache, {7: Path(REPO)}, timezone.utc)
            self.assertAlmostEqual(totals[(7, "2026-11")], 60 / 3600)
            self.assertIn(str(path), cache)


class FakeRt:
    def __init__(self, logs: list[dict], closed: bool = False) -> None:
        self.logs, self.closed, self.written = logs, closed, []

    def __call__(self, name: str, args: dict) -> object:
        if name == "get_costs":
            # Only whether the month is open: get_costs lists the billed organisation's logs alone, so sync reads
            # the hours already logged from the request itself (RT-0377).
            return {"closed": self.closed}
        if name == "get_request":
            return {
                "work_logs": [l for l in self.logs if l["request_id"] == args["id"]],
            }
        if name == "list_projects":
            return [{"id": "p", "repo_path": REPO}]
        if name == "list_requests":
            return [{"id": 7, "project_id": "p"}]
        if name == "log_work":
            self.written.append(args)
            return {}
        raise AssertionError(name)


class SyncTest(unittest.TestCase):
    def run_sync(self, rt: FakeRt, hours: float) -> None:
        with tempfile.TemporaryDirectory() as folder:
            original = labor.measured, labor.transcripts
            labor.measured = lambda files, cache, roots, tz: {(7, self.month): hours}
            labor.transcripts = lambda since: []
            try:
                labor.sync(
                    rt,
                    Path(folder) / "s.json",
                    lambda *a, **k: None,
                    lambda p: Path(folder),
                    "imac",
                    True,
                )
            finally:
                labor.measured, labor.transcripts = original

    def setUp(self) -> None:
        from datetime import datetime

        self.month = datetime.now().astimezone().strftime("%Y-%m")

    def test_logs_measured_minus_already_logged(self) -> None:
        rt = FakeRt(
            [
                {
                    "kind": "labor",
                    "request_id": 7,
                    "month": self.month,
                    "hours": 0.5,
                    "description": "manual",
                }
            ]
        )
        self.run_sync(rt, 1.2)
        [entry] = rt.written
        self.assertEqual(
            (entry["id"], entry["hours"], entry["month"]), (7, 0.7, self.month)
        )
        self.assertIn("trên máy imac", entry["description"])

    def test_other_machine_measurements_are_not_subtracted(self) -> None:
        other = f"x ({labor.MARK} laptop)"
        rt = FakeRt(
            [
                {
                    "kind": "labor",
                    "request_id": 7,
                    "month": self.month,
                    "hours": 1.0,
                    "description": other,
                }
            ]
        )
        self.run_sync(rt, 0.4)
        self.assertEqual(rt.written[0]["hours"], 0.4)

    def test_nothing_when_covered_or_month_closed(self) -> None:
        rt = FakeRt(
            [
                {
                    "kind": "labor",
                    "request_id": 7,
                    "month": self.month,
                    "hours": 2.0,
                    "description": "m",
                }
            ]
        )
        self.run_sync(rt, 2.03)
        self.assertEqual(rt.written, [])
        closed = FakeRt([], closed=True)
        self.run_sync(closed, 3.0)
        self.assertEqual(closed.written, [])

    def test_own_entry_counts_whatever_the_machine_name_case(self) -> None:
        """The spelling in older entries is "iMac", the machine name is "imac" (RT-0377).

        A miss here cost 11,15 hours of duplicated labor: the request looked unlogged, so the measured hours were
        logged again on every hourly run.
        """
        rt = FakeRt(
            [
                {
                    "kind": "labor",
                    "request_id": 7,
                    "month": self.month,
                    "hours": 0.5,
                    "description": f"x ({labor.MARK} iMac)",
                }
            ]
        )
        self.run_sync(rt, 0.5)
        self.assertEqual(rt.written, [])

    def test_logging_twice_in_a_row_adds_nothing(self) -> None:
        """What actually broke: a second run must see its own first entry and stop (RT-0377)."""
        rt = FakeRt([])
        self.run_sync(rt, 0.8)
        self.assertEqual(len(rt.written), 1)
        # The entry it just wrote is now on the request, as the hub would return it.
        rt.logs.append(
            {
                "kind": "labor",
                "request_id": 7,
                "month": self.month,
                "hours": rt.written[0]["hours"],
                "description": rt.written[0]["description"],
            }
        )
        self.run_sync(rt, 0.8)
        self.assertEqual(len(rt.written), 1)


if __name__ == "__main__":
    unittest.main()
