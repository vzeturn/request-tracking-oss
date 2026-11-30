"""hubsync engine: enrol, pull, apply, sync, recovery and status against the hub."""

from __future__ import annotations

import getpass
import json
import os
import secrets
import socket
import subprocess
import time
import urllib.error
from pathlib import Path
from typing import Any

from hs_core import (
    DEVSYNC_REL,
    KEEP_ICLOUD,
    LABEL,
    MACHINE_RE,
    MAX_BUNDLE,
    MAX_RETRIES,
    STATE_REL,
    Files,
    HubsyncError,
    Index,
    capture,
    conflict_name,
    default_machine,
    fingerprint,
    load_manifest,
    local_path,
    log,
    merge,
    pack,
    refresh_repos,
    safe_rel,
    sha256,
    shas,
    stamp,
    unpack,
    unrender,
    write_file,
)
from hs_extras import install_launchd
from hs_tools import Age, Hub, Keychain

# ---------------------------------------------------------------- the engine


class Engine:
    def __init__(
        self,
        home: Path,
        hub_url: str,
        dry: bool,
        age: Any = None,
        keys: Any = None,
        hub: Any = None,
        manifest: dict[str, Any] | None = None,
        machine: str | None = None,
    ) -> None:
        self.home, self.hub_url, self.dry = home, hub_url, dry
        self.state_dir = home / STATE_REL
        self.device = self._read_json("device.json") or {}
        self.machine = machine or self.device.get("machine") or default_machine()
        self.keys = keys if keys is not None else Keychain()
        self._age, self._hub, self._manifest = age, hub, manifest

    # -- small helpers
    @property
    def age(self) -> Any:
        if self._age is None:
            self._age = Age()
        return self._age

    @property
    def hub(self) -> Any:
        if self._hub is None:
            self._hub = Hub(
                self.hub_url,
                self.device.get("device_id"),
                self.keys.get("device-token"),
            )
        return self._hub

    @property
    def manifest(self) -> dict[str, Any]:
        if self._manifest is None:
            self._manifest = load_manifest(None, self.hub_url)
        return self._manifest

    def _read_json(self, name: str) -> dict[str, Any] | None:
        path = self.state_dir / name
        return json.loads(path.read_text()) if path.is_file() else None

    def _write_json(self, name: str, data: Any) -> None:
        write_file(
            self.home,
            self.state_dir / name,
            json.dumps(data, indent=1).encode(),
            0o600,
            time.time(),
        )

    def identity(self) -> str:
        identity = self.keys.get("age-identity")
        if not identity:
            raise HubsyncError(
                "máy chưa đăng ký (không có khoá trong Keychain): chạy `hubsync enrol <mã>`"
            )
        return identity

    def approved_state(self) -> dict[str, Any]:
        state = self.hub.state()
        if state.get("device", {}).get("status") != "approved":
            raise HubsyncError(
                f"máy chưa được duyệt (trạng thái: {state.get('device', {}).get('status')})"
            )
        return state

    def recipients(self, state: dict[str, Any]) -> tuple[list[str], list[str]]:
        if not state.get("recovery_recipient"):
            raise HubsyncError(
                "hub chưa có khoá khôi phục: chạy `hubsync recovery init` trước"
            )
        devices = sorted(state.get("recipients") or [], key=lambda d: d["device_id"])
        keys = [d["age_recipient"] for d in devices] + [state["recovery_recipient"]]
        return keys, [d["device_id"] for d in devices] + ["recovery"]

    # -- enrol
    def enrol(
        self, code: str | None, name: str | None, wait: bool, launchd: bool
    ) -> None:
        if self.device.get("device_id") and self.keys.get("device-token"):
            log(
                f"máy đã đăng ký: {self.device['device_id']} ({self.device.get('fingerprint')})"
            )
        else:
            if not code:
                raise HubsyncError("cần mã đăng ký: tạo ở trang Máy trên hub")
            if not MACHINE_RE.match(self.machine):
                raise HubsyncError(
                    f"tên máy {self.machine!r} không hợp lệ (chữ thường, số, gạch ngang)"
                )
            body = {
                "code": code,
                "machine_id": self.machine,
                "name": name or self.machine,
                "hostname": socket.gethostname(),
                "arch": os.uname().machine,
                "os_version": subprocess.run(
                    ["sw_vers", "-productVersion"],
                    capture_output=True,
                    check=False,
                    text=True,
                ).stdout.strip(),
            }
            if self.dry:
                log(
                    f"[dry-run] sẽ tạo khoá age + token trong Keychain và đăng ký {body['name']} lên {self.hub_url}"
                )
                return
            identity, recipient = self.age.keygen()
            token = secrets.token_hex(32)
            self.keys.set("age-identity", identity)
            self.keys.set("device-token", token)
            answer = Hub(self.hub_url).enrol(
                {
                    **body,
                    "age_recipient": recipient,
                    "token_hash": sha256(token.encode()),
                }
            )
            self.device = {
                "device_id": answer["device_id"],
                "machine": self.machine,
                "hub": self.hub_url,
                "fingerprint": answer.get("fingerprint") or fingerprint(recipient),
            }
            self._write_json("device.json", self.device)
            self._hub = None
            log(
                f"đã đăng ký {self.machine}, chờ duyệt. Dấu vân tay: {self.device['fingerprint']}"
            )
        status = self.hub.state().get("device", {}).get("status")
        while wait and status == "pending":
            log(
                f"chờ chủ duyệt trên hub (vân tay {self.device.get('fingerprint')}) ..."
            )
            time.sleep(10)
            status = self.hub.state().get("device", {}).get("status")
        log(f"trạng thái: {status}")
        if status == "approved" and launchd and not self.dry:
            install_launchd(self.home, self.hub_url)

    # -- pull / apply
    def pull(self) -> Path | None:
        state = self.approved_state()
        latest = state.get("latest")
        if not latest:
            log("hub chưa có gói nào")
            return None
        target = self.state_dir / "vault" / f"{latest['version']}.age"
        if self.dry:
            log(
                f"[dry-run] sẽ tải gói {latest['version']} ({latest.get('size')} byte) vào {target}"
            )
            return None
        blob = self.hub.get_vault(latest["version"])
        if sha256(blob) != latest["sha256"]:
            raise HubsyncError("gói tải về sai sha256")
        write_file(self.home, target, blob, 0o600, time.time())
        log(f"đã tải gói {latest['version']}")
        return target

    def staged(self) -> tuple[int, Path]:
        folder = self.state_dir / "vault"
        found = (
            sorted((int(p.stem), p) for p in folder.glob("*.age") if p.stem.isdigit())
            if folder.is_dir()
            else []
        )
        if not found:
            raise HubsyncError("chưa có gói đã tải: chạy `hubsync pull`")
        return found[-1]

    def take_all(self, index: Index, files: Files, version: int) -> None:
        """Remote wins for every differing file; the local copy is kept as a conflict file."""
        base = (self._read_json("base.json") or {}).get("index", {})
        local, _ = (
            capture(self.home, self.manifest, self.machine, base)
            if self._has_manifest()
            else ({}, {})
        )
        actions = []
        for key in sorted(index):
            mine = local.get(key, {}).get("sha256")
            if mine == index[key]["sha256"]:
                continue
            exists = local_path(self.home, self.machine, key).exists()
            actions.append(
                ("conflict", key, "remote") if mine or exists else ("write", key)
            )
        self.execute(actions, index, files)
        if not self.dry:
            self._write_json(
                "base.json",
                {"version": version, "index": index, "at": int(time.time())},
            )

    def _has_manifest(self) -> bool:
        try:
            return bool(self.manifest)
        except (OSError, urllib.error.URLError, HubsyncError) as err:
            log(f"không đọc được manifest ({err}); áp dụng không so sánh trước")
            return False

    def apply(self, file: str | None) -> None:
        version, path = (0, Path(file)) if file else self.staged()
        index, files = unpack(self.age.decrypt(path.read_bytes(), self.identity()))
        self.take_all(index, files, version)

    def execute(
        self,
        actions: list[tuple[str, ...]],
        remote: Index,
        rfiles: Files,
    ) -> None:
        when = stamp()
        for action in actions:
            kind, key = action[0], action[1]
            target = local_path(self.home, self.machine, key)
            note = (
                f" ({action[2]} thắng, bản kia: {conflict_name(target, when).name})"
                if kind == "conflict"
                else ""
            )
            log(f"{'[dry-run] ' if self.dry else ''}{kind} {key}{note}")
            if self.dry or key.startswith(f"@{self.machine}/"):
                continue  # this Mac's own machine files are never overwritten from the vault
            if kind == "delete":
                if target.is_symlink() or target.is_file():
                    target.unlink()
                continue
            meta = remote[key]
            if kind == "conflict" and action[2] == "local":
                loser = unrender(
                    self.home, {**meta, "render": None}, rfiles[key], target
                )
                write_file(
                    self.home, conflict_name(target, when), loser, 0o600, meta["mtime"]
                )
                continue
            if kind == "conflict" and target.exists():
                write_file(
                    self.home,
                    conflict_name(target, when),
                    target.read_bytes(),
                    0o600,
                    time.time(),
                )
            data = unrender(self.home, meta, rfiles[key], target)
            write_file(
                self.home,
                target,
                data,
                0o600 if meta.get("render") else meta["mode"],
                meta["mtime"],
            )

    # -- sync
    def sync(self) -> None:
        identity = self.identity()
        for attempt in range(1, MAX_RETRIES + 1):
            state = self.approved_state()
            base_doc = self._read_json("base.json") or {"version": 0, "index": {}}
            if not self.dry:
                refresh_repos(self.home, self.manifest)
            local, lfiles = capture(
                self.home, self.manifest, self.machine, base_doc["index"]
            )
            latest = state.get("latest")
            remote, rfiles, version = {}, {}, 0
            if latest:
                version = latest["version"]
                blob = self.hub.get_vault(version)
                if sha256(blob) != latest["sha256"]:
                    raise HubsyncError("gói tải về sai sha256")
                remote, rfiles = unpack(self.age.decrypt(blob, identity))
            result, actions = merge(base_doc["index"], local, remote, self.machine)
            self.execute(actions, remote, rfiles)
            if latest and not self.dry:
                # Local now holds this version plus our own edits, so it becomes the base: a retry after a 409
                # must not mistake what we just took from the vault for a local edit.
                self._write_json(
                    "base.json",
                    {"version": version, "index": remote, "at": int(time.time())},
                )
            if (
                latest
                and shas(result) == shas(remote)
                and not state.get("rekey_needed")
            ):
                log(f"đã đồng bộ, không có gì mới (gói {version})")
                if not self.dry:
                    self._write_json(
                        "base.json",
                        {"version": version, "index": result, "at": int(time.time())},
                    )
                return
            content = {
                k: (
                    lfiles[k]
                    if local.get(k, {}).get("sha256") == m["sha256"]
                    else rfiles[k]
                )
                for k, m in result.items()
            }
            keys, ids = self.recipients(state)
            if self.dry:
                log(
                    f"[dry-run] sẽ niêm phong {len(result)} tệp cho {', '.join(ids)} và tải lên (base={version})"
                )
                return
            sealed = self.age.encrypt(pack(result, content, self.machine), keys)
            if len(sealed) > MAX_BUNDLE:
                raise HubsyncError(f"gói {len(sealed) >> 20} MB vượt giới hạn 95 MB")
            status, answer = self.hub.put_vault(version, sealed, ids)
            if status == 409:
                log(
                    f"hub báo {answer.get('code') if isinstance(answer, dict) else answer}, thử lại ({attempt}/{MAX_RETRIES})"
                )
                continue
            new_version = int(answer["version"])
            self._write_json(
                "base.json",
                {"version": new_version, "index": result, "at": int(time.time())},
            )
            self.copy_to_icloud(new_version, sealed)
            log(
                f"đã niêm phong gói {new_version}: {len(result)} tệp, {len(actions)} thay đổi từ máy khác"
            )
            return
        raise HubsyncError(f"hub vẫn báo xung đột sau {MAX_RETRIES} lần thử")

    def copy_to_icloud(self, version: int, sealed: bytes) -> None:
        devsync = self.home / DEVSYNC_REL
        if not devsync.is_dir():
            log("không thấy DevSync trong iCloud Drive, bỏ qua bản sao iCloud")
            return
        vault = devsync / "vault"
        write_file(
            self.home, vault / f"vault-{version:06d}.age", sealed, 0o600, time.time()
        )
        for old in sorted(vault.glob("vault-*.age"))[:-KEEP_ICLOUD]:
            old.unlink()

    # -- recovery
    def recovery_init(self) -> None:
        state = self.approved_state()
        if state.get("recovery_recipient"):
            raise HubsyncError(
                "hub đã có khoá khôi phục; muốn đổi thì chủ xoá trên hub trước"
            )
        if self.dry:
            log(
                "[dry-run] sẽ tạo khoá khôi phục, in khoá riêng một lần và gửi khoá công khai lên hub"
            )
            return
        identity, recipient = self.age.keygen()
        self.hub.set_recovery(recipient)
        print(
            RECOVERY_NOTE.format(identity=identity, fp=fingerprint(recipient)),
            flush=True,
        )

    def recover(self, file: str | None) -> None:
        if file:
            path = Path(file)
        else:
            found = sorted((self.home / DEVSYNC_REL / "vault").glob("vault-*.age"))
            if not found:
                raise HubsyncError(
                    "không thấy gói nào trong iCloud Drive/DevSync/vault"
                )
            path = found[-1]
        log(f"khôi phục từ {path.name}")
        try:
            key = getpass.getpass("Dán khoá khôi phục (AGE-SECRET-KEY-...): ").strip()
        except EOFError as err:
            raise HubsyncError(
                "cần chạy `hubsync recover` trong Terminal để dán khoá khôi phục"
            ) from err
        if not key.startswith("AGE-SECRET-KEY-"):
            raise HubsyncError("khoá khôi phục phải bắt đầu bằng AGE-SECRET-KEY-")
        index, files = unpack(self.age.decrypt(path.read_bytes(), key))
        self.take_all(index, files, 0)

    def status(self) -> int:
        log(f"máy: {self.machine}  hub: {self.hub_url}")
        log(
            f"thiết bị: {self.device.get('device_id') or 'chưa đăng ký'}  vân tay: {self.device.get('fingerprint', '-')}"
        )
        log(
            f"Keychain: khoá age {'có' if self.keys.get('age-identity') else 'KHÔNG'}, "
            f"token {'có' if self.keys.get('device-token') else 'KHÔNG'}"
        )
        base = self._read_json("base.json")
        log(
            f"lần đồng bộ cuối: gói {base['version']} lúc {time.ctime(base['at'])}"
            if base
            else "chưa đồng bộ lần nào"
        )
        plist = self.home / "Library/LaunchAgents" / f"{LABEL}.plist"
        log(f"launchd {LABEL}: {'đã cài' if plist.is_file() else 'chưa cài'}")
        if not self.device.get("device_id"):
            return 1
        state = self.hub.state()
        latest = state.get("latest") or {}
        log(
            f"trên hub: {state.get('device', {}).get('status')}, gói mới nhất {latest.get('version', '-')}, "
            f"khôi phục {'đã đặt' if state.get('recovery_recipient') else 'CHƯA đặt'}, "
            f"cần niêm phong lại: {'có' if state.get('rekey_needed') else 'không'}"
        )
        return 0

    def repos(self) -> None:
        lists = [self.state_dir / "repos.json"] + sorted(
            (self.state_dir / "machines").glob("*/" + STATE_REL + "/repos.json")
        )
        seen: dict[str, str] = {}
        for path in lists:
            for repo in json.loads(path.read_text()) if path.is_file() else []:
                seen.setdefault(safe_rel(repo["path"]), repo["remote"])
        for path, remote in sorted(seen.items()):
            print(f"{path}\t{remote}")


RECOVERY_NOTE = """
================= KHOÁ KHÔI PHỤC — CHỈ HIỆN MỘT LẦN =================
{identity}
=====================================================================
Vân tay khoá công khai: {fp}

Cất khoá này NGAY, ở hai nơi:
  1. Apple Passwords: tạo mục mới tên "RT hubsync recovery", dán cả dòng AGE-SECRET-KEY-... vào ô mật khẩu.
  2. Giấy: chép tay cả dòng, cất nơi an toàn (không chụp ảnh, không gửi qua chat/e-mail).
Hub chỉ giữ khoá công khai; mất khoá này thì không mở được bản sao khi mất cả hai máy.
Khi cần: cài age rồi chạy `hubsync recover`, dán khoá khi được hỏi.
Xoá màn hình terminal sau khi đã cất (Cmd+K).
"""
