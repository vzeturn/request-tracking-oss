"""Run: python3 -m unittest discover agent"""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import kit_expiry as k

ROWS = [
    {"project_id": "rt", "name": "FLY_API_TOKEN_RT_KIRO_PROXY", "kind": "fly_app", "renew_strategy": "imac_fly", "last_status": "expiring"},
    {"project_id": "rt", "name": "FLY_ORG_TOKEN", "kind": "fly_org", "renew_strategy": "imac_fly", "last_status": "ok"},
    {"project_id": "pda", "name": "FLY_API_TOKEN_MM_X", "kind": "fly_app", "renew_strategy": "hub_fly_mint", "last_status": "revoked"},
    {"project_id": "rt", "name": "FLY_API_TOKEN_SEA_HL_HUB", "kind": "fly_app", "renew_strategy": "imac_fly", "last_status": "revoked"},
]


def done(code: int = 0, out: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess([], code, stdout=out, stderr="")


class DueTest(unittest.TestCase):
    def test_only_imac_keys_that_are_expiring_or_revoked(self) -> None:
        self.assertEqual([r["name"] for r in k.due(ROWS)], ["FLY_API_TOKEN_RT_KIRO_PROXY", "FLY_API_TOKEN_SEA_HL_HUB"])

    def test_app_of_maps_a_kit_name(self) -> None:
        self.assertEqual(k.app_of("FLY_API_TOKEN_SEA_HL_HUB"), "sea-hl-hub")
        self.assertIsNone(k.app_of("FLY_ORG_TOKEN"))


class RenewTest(unittest.TestCase):
    def test_mints_a_90_day_token_proves_it_then_stores_it(self) -> None:
        calls: list[list[str]] = []

        def run(cmd, **_kw):
            calls.append(cmd)
            return done(0, json.dumps({"token": "FlyV1 new"})) if "create" in cmd else done(0)

        rt = mock.Mock(return_value="{}")
        renewed = k.renew(rt, mock.Mock(), run, ROWS)
        self.assertEqual(renewed, ["rt/FLY_API_TOKEN_RT_KIRO_PROXY", "rt/FLY_API_TOKEN_SEA_HL_HUB"])
        self.assertIn("2400h", calls[0])
        self.assertEqual(calls[0][:5], ["fly", "tokens", "create", "deploy", "-a"])
        self.assertEqual(calls[1], ["fly", "status", "-a", "rt-kiro-proxy"])
        rt.assert_any_call("set_cloud_kit", {"project_id": "rt", "secrets": {"FLY_API_TOKEN_RT_KIRO_PROXY": "FlyV1 new"}, "merge": True})

    def test_a_token_that_fails_its_proof_is_not_stored(self) -> None:
        def run(cmd, **_kw):
            return done(0, json.dumps({"token": "t"})) if "create" in cmd else done(1)

        rt = mock.Mock()
        log = mock.Mock()
        self.assertEqual(k.renew(rt, log, run, ROWS), [])
        rt.assert_not_called()
        log.assert_any_call("kit_expiry_proof_failed", key="rt/FLY_API_TOKEN_RT_KIRO_PROXY")

    def test_flyctl_refusing_to_mint_is_logged_not_raised(self) -> None:
        log = mock.Mock()
        self.assertEqual(k.renew(mock.Mock(), log, lambda *a, **kw: done(1), ROWS), [])
        log.assert_any_call("kit_expiry_mint_failed", key="rt/FLY_API_TOKEN_SEA_HL_HUB")


class SyncTest(unittest.TestCase):
    def test_runs_once_a_day(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "s.json"
            rt = mock.Mock(return_value=json.dumps({"keys": []}))
            k.sync(rt, state, mock.Mock(), now=lambda: 1_000_000.0)
            self.assertEqual(rt.call_count, 1)
            k.sync(rt, state, mock.Mock(), now=lambda: 1_000_000.0 + 3600)
            self.assertEqual(rt.call_count, 1)
            k.sync(rt, state, mock.Mock(), now=lambda: 1_000_000.0 + 86400)
            self.assertEqual(rt.call_count, 2)


if __name__ == "__main__":
    unittest.main()
