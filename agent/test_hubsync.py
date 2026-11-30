"""Run: python3 -m unittest agent/test_hubsync.py"""

from __future__ import annotations

import json
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent / "hubsync"))

import hs_core
from hs_core import (
    HOME_TOKEN,
    HubsyncError,
    capture,
    conflict_name,
    local_path,
    merge,
    pack,
    safe_rel,
    select_files,
    unpack,
    write_file,
)
from hs_engine import Engine
from hs_extras import migrate_devsync

MANIFEST = json.loads(
    (Path(__file__).resolve().parent / "hubsync/manifest.json").read_text()
)


def meta(sha: str, mtime: int = 100, device: str = "imac") -> dict[str, Any]:
    return {"sha256": sha, "mtime": mtime, "mode": 0o600, "device": device}


class Home(unittest.TestCase):
    def setUp(self) -> None:
        self.home = Path(tempfile.mkdtemp(prefix="hubsync-test-")).resolve()
        self.addCleanup(shutil.rmtree, self.home, True)

    def put(self, rel: str, text: str = "x", mode: int = 0o644) -> Path:
        path = self.home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        path.chmod(mode)
        return path


class ManifestTest(Home):
    def test_selection_follows_the_manifest(self) -> None:
        self.put(".claude/settings.json", "{}")
        self.put(".claude/memory/a.md")
        self.put(".claude/skills/s/SKILL.md")
        self.put(".claude/skills/s/node_modules/dep/index.js")
        self.put(".claude/projects/p/transcript.jsonl")
        self.put(".claude/plugins/cache/big.bin")
        self.put(".ssh/id_ed25519", "PRIVATE")
        self.put(".config/app-arrival/mcp-root-key", "k")
        self.put(".config/gh/hosts.yml.icloud-link")
        (self.home / "Projects/App/.git").mkdir(parents=True)
        self.put("Projects/App/deploy/secrets/app.env")
        self.put("Projects/App/src/main.go")
        self.put("Projects/App-wt/.git", "gitdir: ../App/.git/worktrees/wt")
        self.put("Projects/App-wt/deploy/secrets/app.env")
        self.put("Library/LaunchAgents/vn.example.rt-watcher.plist")
        self.put("Library/LaunchAgents/vn.example.hubsync.plist")
        self.put("Library/LaunchAgents/com.other.plist")
        chosen = dict(select_files(self.home, MANIFEST))
        self.assertEqual(
            sorted(chosen),
            [
                ".claude/memory/a.md",
                ".claude/settings.json",
                ".claude/skills/s/SKILL.md",
                ".config/app-arrival/mcp-root-key",
                "Library/LaunchAgents/vn.example.rt-watcher.plist",
                "Projects/App/deploy/secrets/app.env",
            ],
        )
        self.assertTrue(chosen[".config/app-arrival/mcp-root-key"].get("secret"))
        self.assertFalse(chosen[".claude/settings.json"].get("secret", False))

    def test_claude_json_keeps_only_mcp_servers_and_home_is_rendered(self) -> None:
        servers = {"rt": {"url": "https://rt", "command": f"{self.home}/bin/x"}}
        self.put(
            ".claude.json",
            json.dumps({"mcpServers": servers, "oauthAccount": {"a": 1}}),
        )
        self.put(
            "Library/LaunchAgents/vn.example.rt-watcher.plist",
            f"<string>{self.home}/x</string>",
        )
        index, files = capture(self.home, MANIFEST, "imac", {})
        claude = json.loads(files[".claude.json"])
        self.assertEqual(list(claude), ["mcpServers"])
        self.assertIn(HOME_TOKEN, claude["mcpServers"]["rt"]["command"])
        self.assertEqual(index[".claude.json"]["render"], "json-keys")
        self.assertTrue(index[".claude.json"]["secret"])
        plist = "@imac/Library/LaunchAgents/vn.example.rt-watcher.plist"
        self.assertIn(plist, index)
        self.assertNotIn(str(self.home).encode(), files[plist])

    def test_device_stays_with_whoever_last_changed_a_file(self) -> None:
        self.put(".zshrc", "same")
        sha = hs_core.sha256(b"same")
        index, _ = capture(
            self.home, MANIFEST, "macmini", {".zshrc": meta(sha, device="imac")}
        )
        self.assertEqual(index[".zshrc"]["device"], "imac")
        index, _ = capture(
            self.home, MANIFEST, "macmini", {".zshrc": meta("old", device="imac")}
        )
        self.assertEqual(index[".zshrc"]["device"], "macmini")


class MergeTest(unittest.TestCase):
    def test_unchanged_on_both_sides_needs_nothing(self) -> None:
        result, actions = merge(
            {"a": meta("1")}, {"a": meta("1")}, {"a": meta("1")}, "imac"
        )
        self.assertEqual((list(result), actions), (["a"], []))

    def test_remote_edit_is_taken(self) -> None:
        result, actions = merge(
            {"a": meta("1")}, {"a": meta("1")}, {"a": meta("2")}, "imac"
        )
        self.assertEqual((result["a"]["sha256"], actions), ("2", [("write", "a")]))

    def test_local_edit_is_kept(self) -> None:
        result, actions = merge(
            {"a": meta("1")}, {"a": meta("2")}, {"a": meta("1")}, "imac"
        )
        self.assertEqual((result["a"]["sha256"], actions), ("2", []))

    def test_new_files_on_each_side_are_combined(self) -> None:
        result, actions = merge({}, {"l": meta("1")}, {"r": meta("2")}, "imac")
        self.assertEqual((sorted(result), actions), (["l", "r"], [("write", "r")]))

    def test_both_changed_newer_mtime_wins(self) -> None:
        base, local, remote = (
            {"a": meta("1")},
            {"a": meta("2", 300)},
            {"a": meta("3", 200)},
        )
        result, actions = merge(base, local, remote, "imac")
        self.assertEqual(
            (result["a"]["sha256"], actions), ("2", [("conflict", "a", "local")])
        )
        result, actions = merge(base, {"a": meta("2", 100)}, remote, "imac")
        self.assertEqual(
            (result["a"]["sha256"], actions), ("3", [("conflict", "a", "remote")])
        )

    def test_deletions_propagate_both_ways(self) -> None:
        result, actions = merge({"a": meta("1")}, {"a": meta("1")}, {}, "imac")
        self.assertEqual((result, actions), ({}, [("delete", "a")]))
        result, actions = merge({"a": meta("1")}, {}, {"a": meta("1")}, "imac")
        self.assertEqual((result, actions), ({}, []))

    def test_an_edit_beats_a_deletion(self) -> None:
        result, actions = merge({"a": meta("1")}, {}, {"a": meta("2")}, "imac")
        self.assertEqual((result["a"]["sha256"], actions), ("2", [("write", "a")]))
        result, actions = merge({"a": meta("1")}, {"a": meta("2")}, {}, "imac")
        self.assertEqual((result["a"]["sha256"], actions), ("2", []))

    def test_other_machines_files_follow_the_vault_only(self) -> None:
        key = "@macmini/Library/LaunchAgents/x.plist"
        result, actions = merge({key: meta("1")}, {}, {key: meta("1")}, "imac")
        self.assertEqual((list(result), actions), ([key], []))
        result, actions = merge({key: meta("1")}, {}, {key: meta("2")}, "imac")
        self.assertEqual(actions, [("write", key)])
        result, actions = merge({key: meta("1")}, {}, {}, "imac")
        self.assertEqual((result, actions), ({}, [("delete", key)]))


class PathGuardTest(Home):
    def test_bad_paths_are_rejected(self) -> None:
        for bad in [
            "",
            "/etc/passwd",
            "~/x",
            "../x",
            "a/../../x",
            "a//b",
            "./a",
            "a\\b",
            "@../x/y",
            "@Bad/x",
        ]:
            with self.assertRaises(HubsyncError, msg=bad):
                local_path(self.home, "imac", bad)
        self.assertEqual(safe_rel(".claude/x"), ".claude/x")

    def test_machine_files_map_to_this_mac_or_the_state_dir(self) -> None:
        self.assertEqual(local_path(self.home, "imac", "@imac/a/b"), self.home / "a/b")
        self.assertEqual(
            local_path(self.home, "imac", "@macmini/a/b"),
            self.home / hs_core.STATE_REL / "machines/macmini/a/b",
        )

    def test_bundle_with_a_traversal_member_is_refused(self) -> None:
        good = pack({"a": meta(hs_core.sha256(b"x"))}, {"a": b"x"}, "imac")
        self.assertEqual(unpack(good)[1], {"a": b"x"})
        evil = pack({"../evil": meta(hs_core.sha256(b"x"))}, {"../evil": b"x"}, "imac")
        with self.assertRaises(HubsyncError):
            unpack(evil)

    def test_bundle_with_a_wrong_hash_is_refused(self) -> None:
        with self.assertRaises(HubsyncError):
            unpack(pack({"a": meta("nope")}, {"a": b"x"}, "imac"))


class WriteTest(Home):
    def test_atomic_write_sets_mode_and_mtime(self) -> None:
        target = self.home / "new/dir/file"
        write_file(self.home, target, b"data", 0o640, 1_700_000_000)
        self.assertEqual(target.read_bytes(), b"data")
        self.assertEqual(target.stat().st_mode & 0o777, 0o640)
        self.assertEqual(int(target.stat().st_mtime), 1_700_000_000)

    def test_a_symlinked_file_is_replaced_by_a_real_file(self) -> None:
        cloud = self.put("cloud/secret.env", "old")
        link = self.home / ".aws/credentials"
        link.parent.mkdir()
        link.symlink_to(cloud)
        write_file(self.home, link, b"new", 0o600, 1_700_000_000)
        self.assertFalse(link.is_symlink())
        self.assertEqual(link.read_text(), "new")
        self.assertEqual(cloud.read_text(), "old")  # never written through the link
        backups = list(link.parent.glob("credentials.hubsync-link-*"))
        self.assertEqual(len(backups), 1)
        self.assertTrue(backups[0].is_symlink())

    def test_a_symlinked_directory_becomes_a_real_copy(self) -> None:
        self.put("cloud/keys/a.p8", "a")
        link = self.home / ".appstoreconnect/private_keys"
        link.parent.mkdir()
        link.symlink_to(self.home / "cloud/keys")
        write_file(self.home, link / "b.p8", b"b", 0o600, 1_700_000_000)
        self.assertFalse(link.is_symlink())
        self.assertEqual(sorted(p.name for p in link.iterdir()), ["a.p8", "b.p8"])
        self.assertFalse((self.home / "cloud/keys/b.p8").exists())

    def test_conflict_names_carry_a_stamp(self) -> None:
        name = conflict_name(Path("/h/.zshrc"))
        self.assertRegex(name.name, r"^\.zshrc\.hubsync-conflict-\d{8}-\d{6}$")
        self.assertEqual(
            conflict_name(Path("/h/a.txt"), "S").name, "a.txt.hubsync-conflict-S"
        )


class FakeAge:
    """Reversible stand-in for age: the recipients are prepended so tests can check who a bundle was sealed for."""

    def keygen(self) -> tuple[str, str]:
        return "AGE-SECRET-KEY-1FAKE", "age1fake"

    def encrypt(self, data: bytes, recipients: list[str]) -> bytes:
        return (",".join(recipients) + "\n").encode() + data

    def decrypt(self, data: bytes, identity: str) -> bytes:
        return data.split(b"\n", 1)[1]


class FakeHub:
    def __init__(self) -> None:
        self.vaults: dict[int, bytes] = {}
        self.conflicts = 0
        self.puts: list[tuple[int, list[str]]] = []

    def state(self) -> dict[str, Any]:
        latest = None
        if self.vaults:
            version = max(self.vaults)
            latest = {
                "version": version,
                "sha256": hs_core.sha256(self.vaults[version]),
            }
        return {
            "device": {"id": "d1", "status": "approved"},
            "latest": latest,
            "recipients": [{"device_id": "d1", "age_recipient": "age1imac"}],
            "recovery_recipient": "age1recovery",
            "rekey_needed": False,
        }

    def get_vault(self, version: int) -> bytes:
        return self.vaults[version]

    def put_vault(
        self, base: int, blob: bytes, recipients: list[str]
    ) -> tuple[int, Any]:
        self.puts.append((base, recipients))
        if self.conflicts:
            self.conflicts -= 1
            return 409, {"code": "STALE_BASE"}
        version = max(self.vaults, default=0) + 1
        self.vaults[version] = blob
        return 200, {"version": version}


class SyncTest(Home):
    def engine(self, hub: FakeHub, machine: str = "imac") -> Engine:
        keys = {"age-identity": "AGE-SECRET-KEY-1FAKE", "device-token": "t"}
        return Engine(
            self.home,
            "https://hub.test",
            False,
            FakeAge(),
            keys,
            hub,
            MANIFEST,
            machine,
        )

    def test_first_sync_seals_for_every_device_and_recovery(self) -> None:
        self.put(".zshrc", "alias a=b")
        hub = FakeHub()
        self.engine(hub).sync()
        self.assertEqual(hub.puts, [(0, ["d1", "recovery"])])
        self.assertTrue(hub.vaults[1].startswith(b"age1imac,age1recovery\n"))
        self.engine(hub).sync()  # nothing changed: no new version
        self.assertEqual(len(hub.vaults), 1)

    def test_recover_without_a_terminal_says_so(self) -> None:
        self.put(f"{hs_core.DEVSYNC_REL}/vault/vault-000001.age", "age1x\nbody")
        import getpass
        from unittest import mock

        with mock.patch.object(getpass, "getpass", side_effect=EOFError):
            with self.assertRaisesRegex(HubsyncError, "Terminal"):
                self.engine(FakeHub()).recover(None)

    def test_stale_base_is_retried_after_pulling(self) -> None:
        self.put(".zshrc", "one")
        hub = FakeHub()
        self.engine(hub).sync()
        self.put(".zshrc", "two")
        hub.conflicts = 1
        self.engine(hub).sync()
        self.assertEqual([p[0] for p in hub.puts], [0, 1, 1])
        self.assertEqual(max(hub.vaults), 2)

    def test_remote_edit_reaches_another_mac_and_conflicts_keep_both(self) -> None:
        self.put(".zshrc", "from imac")
        hub = FakeHub()
        self.engine(hub).sync()
        other = Path(tempfile.mkdtemp(prefix="hubsync-other-")).resolve()
        self.addCleanup(shutil.rmtree, other, True)
        mini = Engine(
            other,
            "https://hub.test",
            False,
            FakeAge(),
            {"age-identity": "k"},
            hub,
            MANIFEST,
            "macmini",
        )
        (other / ".zshrc").write_text("blank mac default")
        os.utime(other / ".zshrc", (1, 1))
        mini.sync()
        self.assertEqual((other / ".zshrc").read_text(), "from imac")
        copies = list(other.glob(".zshrc.hubsync-conflict-*"))
        self.assertEqual([c.read_text() for c in copies], ["blank mac default"])

    def test_dry_run_writes_nothing(self) -> None:
        self.put(".zshrc", "x")
        hub = FakeHub()
        keys = {"age-identity": "k"}
        Engine(
            self.home, "https://hub.test", True, FakeAge(), keys, hub, MANIFEST, "imac"
        ).sync()
        self.assertEqual(hub.vaults, {})
        self.assertFalse((self.home / hs_core.STATE_REL).exists())


class DevSyncTest(Home):
    def test_links_become_real_copies_and_icloud_is_untouched(self) -> None:
        devsync = self.home / hs_core.DEVSYNC_REL
        self.put(f"{hs_core.DEVSYNC_REL}/secrets/aws/credentials", "aws")
        self.put(f"{hs_core.DEVSYNC_REL}/secrets/asc/k.p8", "p8")
        (devsync / "links.conf").write_text(
            "# comment\n~/.aws/credentials|secrets/aws/credentials\n"
            "~/.asc/keys|secrets/asc\n~/.gone|secrets/missing\n~/.real|secrets/aws/credentials\n"
        )
        (self.home / ".aws").mkdir()
        (self.home / ".aws/credentials").symlink_to(devsync / "secrets/aws/credentials")
        (self.home / ".asc").mkdir()
        (self.home / ".asc/keys").symlink_to(devsync / "secrets/asc")
        (self.home / ".gone").symlink_to(devsync / "secrets/missing")
        self.put(".real", "mine")
        self.assertEqual(
            migrate_devsync(self.home, True), 1
        )  # one link points at a missing file
        self.assertTrue((self.home / ".aws/credentials").is_symlink())
        migrate_devsync(self.home, False)
        self.assertFalse((self.home / ".aws/credentials").is_symlink())
        self.assertEqual((self.home / ".aws/credentials").read_text(), "aws")
        self.assertTrue((self.home / ".aws/credentials.devsync-link").is_symlink())
        self.assertEqual((self.home / ".asc/keys/k.p8").read_text(), "p8")
        self.assertEqual((self.home / ".real").read_text(), "mine")
        self.assertEqual((devsync / "secrets/aws/credentials").read_text(), "aws")


@unittest.skipUnless(
    shutil.which("age") and shutil.which("age-keygen"), "age is not on PATH"
)
class AgeTest(unittest.TestCase):
    def test_round_trip_with_two_recipients(self) -> None:
        from hs_tools import Age

        age = Age()
        one, one_pub = age.keygen()
        two, two_pub = age.keygen()
        self.assertTrue(re.match(r"^age1[0-9a-z]+$", one_pub))
        sealed = age.encrypt(b"secret bundle", [one_pub, two_pub])
        self.assertNotIn(b"secret bundle", sealed)
        self.assertEqual(age.decrypt(sealed, one), b"secret bundle")
        self.assertEqual(age.decrypt(sealed, two), b"secret bundle")
        _, other_pub = age.keygen()
        with self.assertRaises(HubsyncError):
            age.decrypt(age.encrypt(b"x", [other_pub]), one)
        leftovers = [
            p
            for p in Path(tempfile.gettempdir()).glob("hubsync-*")
            if (p / "identity").exists()
        ]
        self.assertEqual(leftovers, [])


if __name__ == "__main__":
    unittest.main()
