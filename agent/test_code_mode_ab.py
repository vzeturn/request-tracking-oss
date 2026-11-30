"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

import code_mode_ab as ab

AT = "2026-11-24T10:00:00Z"


def user(text: str) -> dict:
    return {
        "type": "user",
        "timestamp": AT,
        "message": {"role": "user", "content": text},
    }


def assistant(
    msg_id: str,
    tools: list[str],
    usage: dict,
    model: str = "claude-opus-5-5",
    at: str = AT,
) -> dict:
    content = [{"type": "tool_use", "name": t, "input": {}} for t in tools] or [
        {"type": "text", "text": "ok"}
    ]
    return {
        "type": "assistant",
        "timestamp": at,
        "message": {"id": msg_id, "model": model, "usage": usage, "content": content},
    }


USAGE = {
    "input_tokens": 1000,
    "output_tokens": 1000,
    "cache_read_input_tokens": 1_000_000,
    "cache_creation_input_tokens": 0,
}


class CodeModeAbTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "proj").mkdir()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def session(self, name: str, entries: list[dict]) -> None:
        (self.root / "proj" / f"{name}.jsonl").write_text(
            "\n".join(json.dumps(e) for e in entries) + "\nnot json\n"
        )

    def test_price_counts_fresh_cache_and_output(self) -> None:
        usd = ab.message_usd("claude-opus-5-5", USAGE)
        # 1000*4e-6 + 1e6*4e-6*0.05 + 1000*20e-6
        self.assertAlmostEqual(usd, 0.004 + 0.2 + 0.02)

    def test_cache_write_1h_costs_double(self) -> None:
        usage = {
            "cache_creation_input_tokens": 1_000_000,
            "cache_creation": {"ephemeral_1h_input_tokens": 1_000_000},
        }
        self.assertAlmostEqual(ab.message_usd("claude-sonnet-5-5", usage), 4.0)
        self.assertAlmostEqual(
            ab.message_usd("unknown", {"cache_creation_input_tokens": 1_000_000}), 5.0
        )

    def test_groups_by_repl_use_and_counts_each_message_once(self) -> None:
        self.session(
            "a",
            [
                user("làm tiếp RT-1077"),
                assistant("m1", [], USAGE),
                assistant("m1", ["REPL"], USAGE),
            ],
        )
        self.session(
            "b",
            [user("[rt-watcher] RT-0012 approved"), assistant("m2", ["Bash"], USAGE)],
        )
        self.session("c", [user("no request here"), assistant("m3", ["REPL"], USAGE)])
        rows = {r["session"]: r for r in ab.collect(self.root, None)}
        self.assertEqual(set(rows), {"a", "b"})
        self.assertEqual(rows["a"]["group"], "code_mode")
        self.assertEqual(rows["a"]["turns"], 1)
        self.assertEqual(rows["a"]["request"], "RT-1077")
        self.assertEqual(rows["b"]["group"], "classic")
        summary = ab.summarise(rows.values())
        self.assertEqual(summary["code_mode"]["sessions"], 1)
        self.assertEqual(summary["delta_usd_mean_pct"], 0.0)

    def test_days_window_drops_old_sessions(self) -> None:
        self.session(
            "old",
            [
                user("RT-0001"),
                assistant("m", ["Bash"], USAGE, at="2026-10-01T00:00:00Z"),
            ],
        )
        now = datetime(2026, 11, 24, tzinfo=timezone.utc)
        self.assertEqual(ab.collect(self.root, 7, now), [])
        self.assertEqual(len(ab.collect(self.root, None, now)), 1)

    def test_session_without_tool_calls_is_watcher_triage_and_skipped(self) -> None:
        self.session(
            "triage", [user("[rt-watcher] RT-0002"), assistant("t", [], USAGE)]
        )
        self.session(
            "work", [user("[rt-watcher] RT-0003"), assistant("w", ["Bash"], USAGE)]
        )
        rows = ab.collect(self.root, None, datetime(2026, 11, 24, tzinfo=timezone.utc))
        self.assertEqual([r["request"] for r in rows], ["RT-0003"])

    def test_empty_groups_have_no_delta(self) -> None:
        self.assertIsNone(ab.summarise([])["delta_usd_mean_pct"])

    def test_arm_label_wins_over_the_repl_guess(self) -> None:
        """RT-1076: a nested cloud session counts in its arm even when it never called REPL (or the classic one did)."""
        first = ab.label("code_mode", "7", ["RT-0101", "RT-0102"])
        self.assertEqual(
            first, "[rt-ab arm=code_mode batch=7 requests=RT-0101,RT-0102]"
        )
        self.session(
            "n1", [user(first + "\nwork the batch"), assistant("m1", ["Bash"], USAGE)]
        )
        self.session(
            "n2",
            [
                user(ab.label("classic", "8", ["RT-0103"])),
                assistant("m2", ["REPL"], USAGE),
            ],
        )
        rows = {r["session"]: r for r in ab.collect(self.root, None)}
        self.assertEqual(
            (rows["n1"]["group"], rows["n1"]["arm_source"], rows["n1"]["repl"]),
            ("code_mode", "label", False),
        )
        self.assertEqual((rows["n2"]["group"], rows["n2"]["repl"]), ("classic", True))
        self.assertEqual(rows["n1"]["request"], "RT-0101")

    def test_records_file_summarises_by_arm(self) -> None:
        records = self.root / "ab-runs.jsonl"
        lines = [
            {
                "arm": "code_mode",
                "batch": "1",
                "session": "s1",
                "requests": ["RT-0001"],
                "outcome": "done",
                "repl": True,
                "turns": 10,
                "total_tokens": 100,
                "usd": 1.0,
            },
            {
                "arm": "classic",
                "batch": "2",
                "session": "s2",
                "requests": ["RT-0002"],
                "outcome": "done",
                "repl": False,
                "turns": 10,
                "total_tokens": 200,
                "usd": 2.0,
            },
            {
                "arm": "classic",
                "batch": "3",
                "session": "s3",
                "requests": [],
                "outcome": "login",
                "turns": 0,
            },
        ]
        records.write_text("\n".join(json.dumps(r) for r in lines) + "\nnot json\n")
        rows = ab.read_records(records)
        self.assertEqual([r["session"] for r in rows], ["s1", "s2"])
        summary = ab.summarise(rows)
        self.assertEqual(summary["delta_usd_mean_pct"], -50.0)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(ab.main(["--records", str(records), "--json"]), 0)
        self.assertEqual(
            json.loads(out.getvalue())["summary"]["code_mode"]["sessions"], 1
        )


if __name__ == "__main__":
    unittest.main()
