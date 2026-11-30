"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import ai_usage_push

REPO = "/work/proj"


def assistant(
    at: str,
    mid: str,
    output: int,
    cwd: str = REPO,
    model: str = "claude-opus-5-5",
    **usage: int,
) -> str:
    return json.dumps(
        {
            "type": "assistant",
            "timestamp": at,
            "sessionId": "s1",
            "cwd": cwd,
            "message": {
                "id": mid,
                "model": model,
                "usage": {"input_tokens": 10, "output_tokens": output, **usage},
            },
        }
    )


class CollectTest(unittest.TestCase):
    def write(self, *lines: str) -> Path:
        folder = Path(tempfile.mkdtemp())
        path = folder / "s1.jsonl"
        path.write_text("\n".join(lines))
        return path

    def test_counts_a_message_once_splits_by_vietnam_day_and_ties_the_project(
        self,
    ) -> None:
        path = self.write(
            assistant("2026-11-20T16:00:00Z", "m1", 5),
            assistant(
                "2026-11-20T16:00:01Z", "m1", 40, cache_read_input_tokens=100
            ),  # same message, final count
            assistant(
                "2026-11-20T17:30:00Z",  # 00:30 on the 21st in Vietnam
                "m2",
                7,
                cache_creation_input_tokens=50,
                cache_creation={"ephemeral_1h_input_tokens": 20},
            ),
            assistant("2026-11-20T18:00:00Z", "m3", 9, model="<synthetic>"),
            "not json",
        )
        records = ai_usage_push.collect([path], {"proj": Path(REPO)}, "2026-11-20")
        self.assertEqual(
            [
                (
                    r["day"],
                    r["slot"],
                    r["project_id"],
                    r["output_tokens"],
                    r["cache_read"],
                    r["cache_write_5m"],
                    r["cache_write_1h"],
                )
                for r in records
            ],
            [
                ("2026-11-20", 16, "proj", 40, 100, 0, 0),
                ("2026-11-21", 0, "proj", 7, 0, 30, 20),
            ],
        )
        self.assertEqual(records[0]["input_tokens"], 10)

    def test_skips_days_before_the_window_and_unknown_checkouts(self) -> None:
        path = self.write(
            assistant("2026-11-10T03:00:00Z", "old", 5),
            assistant("2026-11-20T03:00:00Z", "new", 5, cwd="/elsewhere"),
        )
        records = ai_usage_push.collect([path], {"proj": Path(REPO)}, "2026-11-18")
        self.assertEqual(
            [(r["day"], r["project_id"]) for r in records], [("2026-11-20", None)]
        )


class SyncTest(unittest.TestCase):
    def test_off_without_a_token_and_pushes_with_one(self) -> None:
        state = Path(tempfile.mkdtemp()) / "state.json"
        logs: list[str] = []
        sent: list[int] = []
        with (
            mock.patch.dict("os.environ", {"RT_INGEST_TOKEN": ""}),
            mock.patch.object(ai_usage_push, "TOKEN_FILE", Path("/nope")),
        ):
            self.assertEqual(
                ai_usage_push.sync(
                    lambda *_: [],
                    state,
                    lambda e, **_: logs.append(e),
                    lambda _: None,
                    "imac",
                    "https://rt.test",
                ),
                0,
            )
        self.assertEqual(logs, ["ai_usage_push_off"])
        records = [{"session_id": "s1", "day": "2026-11-20"}]
        with (
            mock.patch.dict("os.environ", {"RT_INGEST_TOKEN": "t"}),
            mock.patch.object(ai_usage_push, "collect", return_value=records),
        ):
            stored = ai_usage_push.sync(
                lambda *_: [{"id": "proj"}],
                state,
                lambda e, **_: logs.append(e),
                lambda _: Path(REPO),
                "imac",
                "https://rt.test",
                force=True,
                send=lambda url, token, machine, rows: (
                    sent.append(len(rows)) or len(rows)
                ),
            )
        self.assertEqual((stored, sent, logs[-1]), (1, [1], "ai_usage_pushed"))
        # Within the hour nothing runs again.
        self.assertEqual(
            ai_usage_push.sync(
                lambda *_: [],
                state,
                logs.append,
                lambda _: None,
                "imac",
                "https://rt.test",
            ),
            0,
        )


class CloudPushTest(unittest.TestCase):
    """RT-0605 (ADR 0095): a cloud lead session pushes its own AI with its dispatch token and request codes."""

    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp())
        self.token = self.dir / "token"
        self.state = self.dir / "requests"
        self.dispatch = self.dir / "dispatch.json"

    def test_codes_come_from_the_state_file_and_the_current_batch_without_repeats(
        self,
    ) -> None:
        self.state.write_text("RT-0001\nRT-0002\n\n")
        self.dispatch.write_text(
            json.dumps(
                {"state": "batch", "items": [{"code": "RT-0002"}, {"code": "RT-0003"}]}
            )
        )
        self.assertEqual(
            ai_usage_push.cloud_requests(self.state, self.dispatch),
            ["RT-0001", "RT-0002", "RT-0003"],
        )
        self.dispatch.write_text(json.dumps({"state": "work", "code": "RT-0004"}))
        self.assertEqual(
            ai_usage_push.cloud_requests(self.state, self.dispatch),
            ["RT-0001", "RT-0002", "RT-0004"],
        )
        self.dispatch.write_text("not json")
        self.assertEqual(
            ai_usage_push.cloud_requests(self.state, self.dispatch),
            ["RT-0001", "RT-0002"],
        )

    def test_keeps_the_newest_codes_within_the_hub_limit(self) -> None:
        self.state.write_text("\n".join(f"RT-{i:04d}" for i in range(1, 61)))
        codes = ai_usage_push.cloud_requests(self.state, self.dir / "none.json")
        self.assertEqual((len(codes), codes[0], codes[-1]), (50, "RT-0011", "RT-0060"))

    def test_sends_the_dispatch_token_and_codes_and_stops_without_a_token(self) -> None:
        with self.assertRaises(SystemExit) as stop:
            ai_usage_push.cloud_push(
                "https://rt.test", self.token, self.state, self.dispatch, 0
            )
        self.assertNotIn("secret", str(stop.exception))
        self.token.write_text("secret-dispatch\n")
        self.state.write_text("RT-0001\n")
        sent: list[tuple] = []
        records = [{"session_id": "s1", "day": "2026-11-21", "project_id": None}]
        with mock.patch.object(ai_usage_push, "collect", return_value=records):
            summary = ai_usage_push.cloud_push(
                "https://rt.test",
                self.token,
                self.state,
                self.dispatch,
                0,
                send=lambda url, token, rows, codes: (
                    sent.append((url, token, rows, codes)) or {"rows": len(rows)}
                ),
            )
        self.assertEqual(summary, {"rows": 1})
        self.assertEqual(
            sent, [("https://rt.test", "secret-dispatch", records, ["RT-0001"])]
        )

    def test_posts_to_the_cloud_door_with_the_bearer(self) -> None:
        seen: list = []

        class Answer:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read(self, *_):
                return json.dumps(
                    {
                        "upserted": 2,
                        "machine": "cloud-a1",
                        "requests": ["RT-0001"],
                        "ignored_requests": ["RT-0009"],
                    }
                ).encode()

        def opener(request, timeout):
            seen.append(
                (
                    request.full_url,
                    request.get_header("Authorization"),
                    json.loads(request.data),
                )
            )
            return Answer()

        with mock.patch.object(ai_usage_push.urllib.request, "urlopen", opener):
            summary = ai_usage_push.post_cloud(
                "https://rt.test/",
                "tok",
                [{"session_id": "s1"}, {"session_id": "s2"}],
                ["RT-0001", "RT-0009"],
            )
        self.assertEqual(
            summary,
            {
                "rows": 2,
                "machine": "cloud-a1",
                "requests": ["RT-0001"],
                "ignored_requests": ["RT-0009"],
            },
        )
        self.assertEqual(
            seen[0][:2], ("https://rt.test/api/ingest/cloud-ai-usage", "Bearer tok")
        )
        self.assertEqual(seen[0][2]["requests"], ["RT-0001", "RT-0009"])
        self.assertNotIn("machine", seen[0][2])


def _row(session: str, model: str, out: int, read: int = 0) -> dict:
    return {
        "session_id": session,
        "day": "2026-11-23",
        "slot": 16,
        "model": model,
        "project_id": None,
        "input_tokens": 1,
        "cache_read": read,
        "cache_write_5m": 0,
        "cache_write_1h": 0,
        "output_tokens": out,
        "attended_minutes": 0,
    }


class FoldSideSessionsTest(unittest.TestCase):
    def test_haiku_side_runs_fold_into_the_lead_session(self) -> None:
        rows = [
            _row("lead", "claude-sonnet-5-5", 900, 50_000),
            _row("lead", "claude-haiku-5-5", 10),
            _row("side-1", "claude-haiku-5-5", 4, 29_000),
            _row("side-2", "claude-haiku-5-5", 4, 29_000),
        ]
        folded = ai_usage_push.fold_side_sessions(rows)
        self.assertEqual({r["session_id"] for r in folded}, {"lead"})
        haiku = next(r for r in folded if "haiku" in r["model"])
        self.assertEqual(
            (haiku["output_tokens"], haiku["cache_read"], haiku["input_tokens"]),
            (18, 58_000, 3),
        )
        self.assertEqual(
            sum(r["output_tokens"] for r in folded),
            sum(r["output_tokens"] for r in rows),
        )

    def test_nothing_folds_without_a_lead_model(self) -> None:
        rows = [_row("a", "claude-haiku-5-5", 4), _row("b", "claude-haiku-5-5", 4)]
        self.assertEqual(ai_usage_push.fold_side_sessions(rows), rows)

    def test_a_second_real_session_stays_apart(self) -> None:
        rows = [
            _row("big", "claude-sonnet-5-5", 900),
            _row("small", "claude-opus-5-5", 10),
            _row("x", "claude-haiku-5-5", 1),
        ]
        ids = sorted(r["session_id"] for r in ai_usage_push.fold_side_sessions(rows))
        self.assertEqual(ids, ["big", "big", "small"])



class HubUrlTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.config = Path(self.dir.name) / ".claude.json"

    def test_env_wins_and_loses_the_trailing_slash(self) -> None:
        self.config.write_text(json.dumps({"mcpServers": {"rt": {"url": "https://other.example.com/mcp"}}}))
        url = ai_usage_push.hub_url({"RT_URL": "https://rt.example.com/"}, self.config)
        self.assertEqual(url, "https://rt.example.com")

    def test_falls_back_to_the_rt_mcp_server_without_mcp(self) -> None:
        self.config.write_text(json.dumps({"mcpServers": {"rt": {"url": "https://rt.example.com/mcp"}}}))
        self.assertEqual(ai_usage_push.hub_url({}, self.config), "https://rt.example.com")

    def test_neither_stops_with_a_clear_error(self) -> None:
        with self.assertRaisesRegex(ai_usage_push.HubUnknown, "RT_URL is not set"):
            ai_usage_push.hub_url({}, self.config)


if __name__ == "__main__":
    unittest.main()
