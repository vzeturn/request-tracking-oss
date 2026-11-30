import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import compare

DAY = 86400
NOW = 1_795_946_400.0  # 2026-11-29T10:00:00Z


def hinted(variants, cap=1, **extra):
    return {
        "id": 1538,
        "code": "RT-1538",
        "compare": {"variants": variants, "daily_cap": cap},
        **extra,
    }


def git(*args, cwd):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True)


class VariantsTest(unittest.TestCase):
    def test_no_hint_no_compare(self):
        self.assertEqual(compare.variants_of({"id": 1}), [])

    def test_hint_maps_to_model_ids(self):
        got = compare.variants_of(hinted(["opus/high", "sonnet/medium"]))
        self.assertEqual(
            got,
            [
                ("opus/high", "claude-opus-5-5", "high"),
                ("sonnet/medium", "claude-sonnet-5-5", "medium"),
            ],
        )

    def test_bad_hints_are_ignored(self):
        self.assertEqual(compare.variants_of(hinted(["opus/high"])), [])
        self.assertEqual(compare.variants_of(hinted(["opus/high", "gpt/high"])), [])
        self.assertEqual(
            compare.variants_of(
                hinted(["opus/high", "sonnet/low", "sonnet/medium", "sonnet/high"])
            ),
            [],
        )
        # Fable-routed (critical) work keeps its mandatory model: never compared.
        self.assertEqual(
            compare.variants_of(
                hinted(["opus/high", "sonnet/medium"], fable_route=True)
            ),
            [],
        )

    def test_label_of_maps_model_ids_back_to_variant_labels(self):
        self.assertEqual(compare.label_of("claude-opus-5-5", "high"), "opus/high")
        self.assertEqual(
            compare.label_of("claude-sonnet-5-5", "medium"), "sonnet/medium"
        )
        # A model compare mode does not run stays recognisable, so the hub reads it as "not compared".
        self.assertEqual(
            compare.label_of("claude-fable-5-2", "high"), "claude-fable-5-2/high"
        )

    def test_cap_defaults_to_one_and_is_clamped(self):
        self.assertEqual(
            compare.cap_of(hinted(["opus/high", "sonnet/medium"], cap=9)), 3
        )
        self.assertEqual(compare.cap_of({"compare": {}}), 1)


class StateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        patcher = mock.patch.dict(os.environ, {"RT_WATCH_COMPARE_DIR": self.tmp.name})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)

    def test_no_hint_touches_no_state(self):
        launched = []
        self.assertFalse(
            compare.begin(
                {"id": 1, "code": "RT-0001"},
                Path(self.tmp.name),
                NOW,
                lambda *a: launched.append(a),
                lambda *a, **k: None,
            )
        )
        self.assertEqual(launched, [])
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [])

    def test_one_compare_per_day_and_never_twice_per_request(self):
        self.assertTrue(compare.claim(1, 1, NOW))
        self.assertFalse(compare.claim(2, 1, NOW + 60))  # cap reached today
        self.assertFalse(compare.claim(1, 3, NOW + DAY))  # a request is compared once
        self.assertTrue(compare.claim(2, 1, NOW + DAY))  # next UTC day


class RunTest(unittest.TestCase):
    """A real git repository: worktrees per variant, results collected, losers discarded, ledger row appended."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.repo = root / "proj"
        self.repo.mkdir()
        git("init", "-q", "-b", "master", cwd=self.repo)
        git("config", "user.email", "t@example.com", cwd=self.repo)
        git("config", "user.name", "t", cwd=self.repo)
        (self.repo / "a.txt").write_text("one\n")
        git("add", "a.txt", cwd=self.repo)
        git("commit", "-q", "-m", "init", cwd=self.repo)
        self.ledger = root / "ledger.md"
        self.ledger.write_text("# Model value ledger\n")
        patcher = mock.patch.dict(
            os.environ,
            {
                "RT_WATCH_COMPARE_DIR": str(root / "state"),
                "RT_WATCH_MODEL_LEDGER": str(self.ledger),
                "RT_WATCH_COMPARE_TIMEOUT": "3600",
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        self.request = hinted(["opus/high", "sonnet/medium"])
        self.calls = []

    def rt_call(self, tool, arguments):
        self.calls.append((tool, arguments))
        if tool == "report_compare":
            green = [
                r
                for r in arguments["results"]
                if r["tests_green"] and not r.get("failed")
            ]
            winner = (green or arguments["results"])[0]
            return {
                "winner": {"variant": winner["variant"]},
                "table": "| t |",
                "ledger_row": "| 2026-11-29 | row |",
            }
        return {}

    def start(self, baseline=""):
        started = []
        entries = compare.start(
            self.request,
            self.repo,
            compare.variants_of(self.request),
            NOW,
            lambda entry, brief: started.append((entry, brief)),
            baseline,
        )
        return entries, started

    def test_start_makes_one_worktree_per_variant(self):
        entries, started = self.start()
        self.assertEqual(len(entries), 2)
        self.assertEqual(len(started), 2)
        for entry, brief in started:
            self.assertTrue(Path(entry["path"]).is_dir())
            self.assertIn(compare.RESULT_FILE, brief)
            self.assertIn(entry["branch"], brief)
        self.assertNotEqual(entries[0]["path"], entries[1]["path"])

    def test_active_until_finished_or_abandoned(self):
        self.assertTrue(compare.claim(1538, 1, NOW))
        self.assertTrue(compare.active(1538))
        compare.abandon(1538, NOW)
        self.assertFalse(compare.active(1538))
        self.assertFalse(compare.claim(1538, 3, NOW + DAY))

    def test_failed_variant_does_not_block(self):
        entries, _ = self.start()
        good = Path(entries[1]["path"])
        (good / "a.txt").write_text("one\ntwo\n")
        git("commit", "-qam", "work", cwd=good)
        (good / compare.RESULT_FILE).write_text(
            json.dumps({"tests_green": True, "cost_usd": 0.8})
        )
        # Variant 0 never writes a result: not due until the timeout, then it counts as failed and the other still wins.
        self.assertEqual(
            compare.sweep(self.rt_call, NOW + 60, lambda *a, **k: None), []
        )
        finished = compare.sweep(self.rt_call, NOW + 3601, lambda *a, **k: None)
        self.assertEqual(finished, [1538])
        tool, args = self.calls[0]
        self.assertEqual(tool, "report_compare")
        by = {r["variant"]: r for r in args["results"]}
        self.assertEqual(by["opus/high"]["failed"], "no result before the timeout")
        self.assertFalse(by["opus/high"]["tests_green"])
        self.assertEqual(by["sonnet/medium"]["diff_lines"], 1)
        self.assertTrue(by["sonnet/medium"]["tests_green"])
        self.assertEqual(self.calls[1][0], "add_comment")
        self.assertIn(entries[1]["branch"], self.calls[1][1]["body"])
        self.assertTrue(self.calls[1][1]["internal"])
        self.assertIn("| 2026-11-29 | row |", self.ledger.read_text())
        self.assertFalse(Path(entries[0]["path"]).exists())  # loser discarded
        self.assertTrue(good.is_dir())  # winner kept for the lead session
        self.assertEqual(
            compare.sweep(self.rt_call, NOW + 7200, lambda *a, **k: None), []
        )  # finished once

    def test_all_results_in_finishes_before_the_timeout(self):
        entries, _ = self.start()
        for entry in entries:
            (Path(entry["path"]) / compare.RESULT_FILE).write_text(
                json.dumps({"tests_green": False})
            )
        self.assertEqual(
            compare.sweep(self.rt_call, NOW + 60, lambda *a, **k: None), [1538]
        )

    def test_routing_pick_goes_to_the_hub_with_the_results(self):
        entries, _ = self.start(baseline="opus/high")
        for entry in entries:
            (Path(entry["path"]) / compare.RESULT_FILE).write_text(
                json.dumps({"tests_green": True})
            )
        compare.sweep(self.rt_call, NOW + 60, lambda *a, **k: None)
        tool, args = self.calls[0]
        self.assertEqual(tool, "report_compare")
        self.assertEqual(args["baseline"], "opus/high")

    def test_no_routing_pick_sends_no_baseline(self):
        entries, _ = self.start()
        for entry in entries:
            (Path(entry["path"]) / compare.RESULT_FILE).write_text(
                json.dumps({"tests_green": True})
            )
        compare.sweep(self.rt_call, NOW + 60, lambda *a, **k: None)
        self.assertNotIn("baseline", self.calls[0][1])

    def test_hub_down_keeps_the_run_for_the_next_round(self):
        entries, _ = self.start()
        for entry in entries:
            (Path(entry["path"]) / compare.RESULT_FILE).write_text(
                json.dumps({"tests_green": True})
            )
        logged = []

        def down(tool, arguments):
            raise RuntimeError("hub unreachable")

        self.assertEqual(
            compare.sweep(down, NOW + 60, lambda event, **f: logged.append(event)), []
        )
        self.assertIn("compare_finish_failed", logged)
        self.assertEqual(
            compare.sweep(self.rt_call, NOW + 120, lambda *a, **k: None), [1538]
        )


class VerdictTest(unittest.TestCase):
    """ADR 0166 removal condition: the ledger's compare rows and wins, read by the owner or hub AI after two weeks."""

    def test_counts_compare_rows_and_wins(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "ledger.md"
            ledger.write_text(
                "# Model value ledger\n"
                "| 2026-11-16 | SPA · S1 | Migration | opus/high | 68k | 25 | Yes | 0 | ≈0.4 | plain run |\n"
                "| 2026-11-30 | rt · RT-1538 compare | Compare mode (Orca F4), 2 variants | sonnet/medium | — | 20 | "
                "Yes (tests green) | — | ≈0.90 | ...; routing pick opus/high; F4 win: yes |\n"
                "| 2026-12-01 | rt · RT-1600 compare | Compare mode (Orca F4), 2 variants | opus/high | — | 25 | "
                "Yes (tests green) | — | ≈2.40 | ...; routing pick opus/high; F4 win: no |\n"
            )
            self.assertEqual(compare.verdict(ledger), {"compares": 2, "wins": 1})

    def test_missing_ledger_is_no_compare_yet(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(
                compare.verdict(Path(tmp) / "none.md"), {"compares": 0, "wins": 0}
            )


if __name__ == "__main__":
    unittest.main()
