"""Tests for the capability supplier: sources, the bundle merge and one supply round, with a fake hub."""

import base64
import io
import json
import os
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import capability


def bundle(**files: bytes) -> str:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        for name, content in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
        link = tarfile.TarInfo("home/.config/link.pem")
        link.type, link.linkname = tarfile.SYMTYPE, "/Users/someone/real.pem"
        tar.addfile(link)
    return base64.b64encode(out.getvalue()).decode()


def members(b64: str) -> dict:
    with tarfile.open(fileobj=io.BytesIO(base64.b64decode(b64)), mode="r:gz") as tar:
        return {m.name: (tar.extractfile(m).read() if m.isfile() else m.linkname) for m in tar.getmembers()}


class FakeHub:
    def __init__(self, needs, kits):
        self.needs, self.kits, self.resolved = needs, kits, []

    def __call__(self, tool, args):
        if tool == "capability_needs":
            return self.needs
        if tool == "list_projects":
            return [{"id": p, "repo_path": str(Path.home() / "Projects" / p)} for p in ("spa", "checkin", "devlib")]
        if tool == "get_cloud_kit":
            kit = self.kits.get(args["project_id"], {})
            if args.get("action") == "log":
                return {"names": sorted(kit), "log": []}
            return {"secrets": {n: v for n, v in kit.items() if n in args.get("names", kit)}}
        if tool == "set_cloud_kit":
            self.kits.setdefault(args["project_id"], {}).update(args["secrets"])
            return {"names": sorted(self.kits[args["project_id"]])}
        if tool == "resolve_capability_need":
            self.resolved.append((args["need_id"], args["outcome"], args["note"]))
            return {}
        raise AssertionError(tool)


class CapabilityTest(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        home = Path(self.home.name)
        (home / ".ssh").mkdir()
        (home / ".ssh" / "id_ed25519").write_text("machine identity")
        (home / "keys").mkdir()
        (home / "keys" / "upload.jks").write_bytes(b"JKS")
        patches = [
            mock.patch.object(Path, "home", return_value=home),
            mock.patch.object(capability, "SOURCES", home / "sources.json"),
            mock.patch.dict(os.environ, {"HOME": str(home)}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.home_path = home

    def tearDown(self):
        self.home.cleanup()

    def test_merge_keeps_members_and_symlinks(self):
        merged = capability.merge_bundle(bundle(**{"repo/a.txt": b"old", "repo/b.txt": b"b"}), {"repo/a.txt": b"new", "repo/k.jks": b"K"})
        got = members(merged)
        self.assertEqual(got["repo/a.txt"], b"new")
        self.assertEqual(got["repo/b.txt"], b"b")
        self.assertEqual(got["repo/k.jks"], b"K")
        self.assertEqual(got["home/.config/link.pem"], "/Users/someone/real.pem")

    def test_supplies_from_hint_env_and_other_kit_and_refuses_denied(self):
        needs = [
            {"id": 1, "code": "RT-0001", "project_id": "spa", "kind": "file", "name": "repo/android/upload.jks", "hint": "iMac ~/keys/upload.jks"},
            {"id": 2, "code": "RT-0001", "project_id": "spa", "kind": "secret", "name": "FROM_ENV_KEY", "hint": ""},
            {"id": 3, "code": "RT-0002", "project_id": "checkin", "kind": "secret", "name": "SHARED_KEY", "hint": ""},
            {"id": 4, "code": "RT-0002", "project_id": "checkin", "kind": "file", "name": "repo/id", "hint": "~/.ssh/id_ed25519"},
            {"id": 5, "code": "RT-0002", "project_id": "checkin", "kind": "secret", "name": "RT_INSPECT_TOKEN", "hint": ""},
        ]
        hub = FakeHub(needs, {"spa": {capability.BUNDLE: bundle(**{"repo/x": b"x"})}, "devlib": {"SHARED_KEY": "s3"}})
        with mock.patch.dict(os.environ, {"FROM_ENV_KEY": "e1", "RT_INSPECT_TOKEN": "nope"}):
            self.assertEqual(capability.supply(hub, lambda *a, **k: None), 5)
        outcomes = {need_id: outcome for need_id, outcome, _ in hub.resolved}
        self.assertEqual(outcomes, {1: "supplied", 2: "supplied", 3: "supplied", 4: "unavailable", 5: "unavailable"})
        self.assertEqual(members(hub.kits["spa"][capability.BUNDLE])["repo/android/upload.jks"], b"JKS")
        self.assertEqual(hub.kits["spa"]["FROM_ENV_KEY"], "e1")
        self.assertEqual(hub.kits["checkin"]["SHARED_KEY"], "s3")
        self.assertNotIn("RT_INSPECT_TOKEN", hub.kits["checkin"])
        for _, _, note in hub.resolved:
            for value in ("e1", "s3", "JKS", "nope", "machine identity"):
                self.assertNotIn(value, note)

    def test_vault_approle_ids_never_copied_to_another_project(self):
        needs = [
            {"id": 1, "code": "RT-0003", "project_id": "spa", "kind": "secret", "name": "VAULT_HUB_AI_SECRET_ID", "hint": ""},
            {"id": 2, "code": "RT-0003", "project_id": "spa", "kind": "secret", "name": "VAULT_HUB_ADMIN_SECRET_ID_REQUEST_TRACKING", "hint": ""},
        ]
        hub = FakeHub(needs, {"request-tracking": {"VAULT_HUB_AI_SECRET_ID": "v1", "VAULT_HUB_ADMIN_SECRET_ID": "v2"}})
        with mock.patch.dict(os.environ, {"VAULT_HUB_AI_SECRET_ID": "v3"}):
            capability.supply(hub, lambda *a, **k: None)
        outcomes = {need_id: outcome for need_id, outcome, _ in hub.resolved}
        self.assertEqual(outcomes, {1: "unavailable", 2: "unavailable"})
        self.assertFalse(any(k.startswith("VAULT_") for k in hub.kits.get("spa", {})))

    def test_registry_maps_names_and_files(self):
        (self.home_path / "token.txt").write_text("t0\n")
        capability.SOURCES.write_text('{"secrets": {"OPS_TOKEN": {"file": "%s"}}, "files": {"repo/k.jks": "%s"}}'
                                      % (self.home_path / "token.txt", self.home_path / "keys" / "upload.jks"))
        hub = FakeHub([
            {"id": 1, "code": "RT-1", "project_id": "spa", "kind": "secret", "name": "OPS_TOKEN", "hint": ""},
            {"id": 2, "code": "RT-1", "project_id": "spa", "kind": "file", "name": "repo/k.jks", "hint": ""},
        ], {})
        capability.supply(hub, lambda *a, **k: None)
        self.assertEqual(hub.kits["spa"]["OPS_TOKEN"], "t0")
        self.assertEqual(members(hub.kits["spa"][capability.BUNDLE]), {"repo/k.jks": b"JKS"})


    def test_repo_file_comes_from_the_project_checkout(self):
        repo = self.home_path / "Projects" / "spa" / "deploy" / "secrets"
        repo.mkdir(parents=True)
        (repo / "kit.env").write_text("X=1")
        path, where = capability.find_file("repo/deploy/secrets/kit.env", "", str(self.home_path / "Projects" / "spa"))
        self.assertEqual(path.read_text(), "X=1")
        self.assertIn("repo", where)
        self.assertIsNone(capability.find_file("repo/../../.ssh/id_ed25519", "", str(self.home_path / "Projects" / "spa"))[0])

    def test_fly_token_needs_an_app_in_the_hint(self):
        self.assertIsNone(capability.fly_deploy_token("token deploy check-in")[0])
        done = mock.Mock(returncode=0, stdout="FlyV1 tok\n", stderr="")
        with mock.patch.object(capability.subprocess, "run", return_value=done) as run:
            value, where = capability.fly_deploy_token("deploy app=app-arrival")
        self.assertEqual(value, "FlyV1 tok")
        self.assertIn("app-arrival", run.call_args.args[0])
        self.assertIn("app-arrival", where)

    def test_kit_env_file_suffix_and_compose_sources(self):
        (self.home_path / "root.env").write_text('export MM_TOKEN="m1"\nexport MM_URL=https://x\n')
        capability.SOURCES.write_text(
            '{"secrets": {"ALIAS": {"kit": ["checkin", "FLY_ARRIVAL"]}, "MM_TOKEN": {"env_file": ["%s", "MM_TOKEN"]}},'
            ' "files": {"repo/ops.env": {"compose": {"A": {"kit": ["devlib", "ADMIN"]}, "B": {"env_file": ["%s", "MM_URL"]}}}}}'
            % (self.home_path / "root.env", self.home_path / "root.env"))
        hub = FakeHub([
            {"id": 1, "code": "RT-1", "project_id": "spa", "kind": "secret", "name": "ALIAS", "hint": ""},
            {"id": 2, "code": "RT-1", "project_id": "spa", "kind": "secret", "name": "MM_TOKEN", "hint": ""},
            {"id": 3, "code": "RT-1", "project_id": "spa", "kind": "secret", "name": "CF_ID_CHECKIN", "hint": ""},
            {"id": 4, "code": "RT-1", "project_id": "spa", "kind": "file", "name": "repo/ops.env", "hint": ""},
        ], {"checkin": {"FLY_ARRIVAL": "f1", "CF_ID": "c1"}, "devlib": {"ADMIN": "a1"}})
        capability.supply(hub, lambda *a, **k: None)
        kit = hub.kits["spa"]
        self.assertEqual((kit["ALIAS"], kit["MM_TOKEN"], kit["CF_ID_CHECKIN"]), ("f1", "m1", "c1"))
        self.assertEqual(members(kit[capability.BUNDLE]), {"repo/ops.env": b"A=a1\nB=https://x\n"})
        for _, _, note in hub.resolved:
            for value in ("f1", "m1", "c1", "a1"):
                self.assertNotIn(value, note)

    def test_fly_app_comes_from_the_name_without_a_hint(self):
        done = mock.Mock(returncode=0, stdout="FlyV1 tok\n", stderr="")
        with mock.patch.object(capability.subprocess, "run", return_value=done) as run:
            value, _ = capability.fly_deploy_token("", "FLY_API_TOKEN_ACME_INVENTORY")
        self.assertEqual(value, "FlyV1 tok")
        self.assertIn("acme-inventory", run.call_args.args[0])

    def test_fly_token_the_kit_already_holds_is_minted_again(self):
        hub = FakeHub([{"id": 1, "code": "RT-1", "project_id": "spa", "kind": "secret", "name": "FLY_API_TOKEN_APP_ARRIVAL", "hint": ""}],
                      {"spa": {"FLY_API_TOKEN_APP_ARRIVAL": "dead"}})
        done = mock.Mock(returncode=0, stdout="FlyV1 fresh\n", stderr="")
        with mock.patch.object(capability.subprocess, "run", return_value=done):
            value, _, writes = capability._secret_for(hub, hub.needs[0], ["spa"])
        self.assertEqual(value, "FlyV1 fresh")
        self.assertEqual(writes, {"FLY_API_TOKEN_APP_ARRIVAL": "FlyV1 fresh"})

    def test_flyctl_gets_the_login_token_from_its_config(self):
        with tempfile.TemporaryDirectory() as home:
            Path(home, ".fly").mkdir()
            Path(home, ".fly", "config.yml").write_text("access_token: fm2_abc\nwire_guard_state: {}\n")
            with mock.patch.dict(capability.os.environ, {}, clear=True), mock.patch.object(capability.Path, "home", return_value=Path(home)):
                self.assertEqual(capability.fly_env()["FLY_API_TOKEN"], "fm2_abc")
            with mock.patch.dict(capability.os.environ, {"FLY_API_TOKEN": "set"}, clear=True):
                self.assertEqual(capability.fly_env()["FLY_API_TOKEN"], "set")

    def test_own_kit_already_holding_the_name_is_supplied_without_a_write(self):
        hub = FakeHub([{"id": 1, "code": "RT-1", "project_id": "spa", "kind": "secret", "name": "OWN_KEY", "hint": ""}],
                      {"spa": {"OWN_KEY": "o1"}})
        writes = []
        original = hub.__call__

        def spy(tool, args):
            if tool == "set_cloud_kit":
                writes.append(args)
            return original(tool, args)

        capability.supply(spy, lambda *a, **k: None)
        self.assertEqual(hub.resolved, [(1, "supplied", "Lấy từ kit của chính dự án.")])
        self.assertEqual(writes, [])

    def test_mints_a_cloudflare_access_service_token_and_stores_both_halves(self):
        calls = []

        def http(method, path, token, body):
            calls.append((method, path, token, body))
            if path.startswith("/accounts?"):
                return {"success": True, "result": [{"id": "acct-off"}, {"id": "acct-on"}]}
            if path.startswith("/accounts/acct-off/"):
                raise RuntimeError("Cloudflare GET HTTP 403: access not enabled")
            if method == "GET":
                return {"success": True, "result": []}
            return {"success": True, "result": {"client_id": "cid.access", "client_secret": "csecret"}}

        hub = FakeHub([{"id": 1, "code": "RT-0781", "project_id": "pad-order", "kind": "secret",
                        "name": "HUB_MCP_ACCESS_CLIENT_SECRET", "hint": ""}], {})
        logged = []
        with mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": "cf-admin"}), \
                mock.patch.object(capability, "_cf_api", http):
            capability.supply(hub, lambda *a, **k: logged.append(k))
        self.assertEqual(hub.kits["pad-order"], {"HUB_MCP_ACCESS_CLIENT_ID": "cid.access", "HUB_MCP_ACCESS_CLIENT_SECRET": "csecret"})
        post = [c for c in calls if c[0] == "POST"]
        self.assertEqual(post, [("POST", "/accounts/acct-on/access/service_tokens", "cf-admin",
                                 {"name": "pad-order:HUB_MCP", "duration": "8760h"})])
        self.assertEqual(hub.resolved[0][1], "supplied")
        for text in [hub.resolved[0][2], json.dumps(logged)]:
            for value in ("cid.access", "csecret", "cf-admin"):
                self.assertNotIn(value, text)

    def test_access_account_from_env_and_missing_admin_token(self):
        http = mock.Mock(return_value={"success": True, "result": {"client_id": "i", "client_secret": "s"}})
        with mock.patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": "t", "CF_ACCESS_ACCOUNT_ID": "acct-env"}):
            value, _, writes = capability.cf_access_service_token("rt", "X_ACCESS_CLIENT_ID", http)
        self.assertEqual((value, sorted(writes)), ("i", ["X_ACCESS_CLIENT_ID", "X_ACCESS_CLIENT_SECRET"]))
        self.assertEqual(http.call_args_list[0].args[1], "/accounts/acct-env/access/service_tokens")
        with mock.patch.dict(os.environ, {}, clear=True):
            value, where, writes = capability.cf_access_service_token("rt", "X_ACCESS_CLIENT_ID", http)
        self.assertIsNone(value)
        self.assertIn("CLOUDFLARE_API_TOKEN", where)
        self.assertEqual(writes, {})


if __name__ == "__main__":
    unittest.main()
