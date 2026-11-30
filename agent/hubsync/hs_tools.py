"""hubsync tools: the age and security command line tools and the hub HTTP client."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from hs_core import SERVICE, HubsyncError, sha256

# ---------------------------------------------------------------- tools: age, keychain, hub


def run(cmd: list[str], data: bytes | None = None, timeout: int = 120) -> bytes:
    proc = subprocess.run(
        cmd, input=data, capture_output=True, check=False, timeout=timeout
    )
    if proc.returncode != 0:
        raise HubsyncError(
            f"{Path(cmd[0]).name} lỗi: {proc.stderr.decode(errors='replace').strip()[:300]}"
        )
    return proc.stdout


class Age:
    def __init__(self) -> None:
        self.bin = shutil.which("age")
        if not self.bin:
            raise HubsyncError("thiếu age: chạy `mise use -g age`")
        sibling = Path(self.bin).resolve().with_name("age-keygen")
        self.keygen_bin = shutil.which("age-keygen") or str(sibling)

    def keygen(self) -> tuple[str, str]:
        out = run([self.keygen_bin]).decode()
        identity = next(l for l in out.splitlines() if l.startswith("AGE-SECRET-KEY-"))
        recipient = run([self.keygen_bin, "-y"], identity.encode()).decode().strip()
        return identity, recipient

    def encrypt(self, data: bytes, recipients: list[str]) -> bytes:
        args = [self.bin]
        for recipient in recipients:
            args += ["-r", recipient]
        return run(args, data, timeout=600)

    def decrypt(self, data: bytes, identity: str) -> bytes:
        folder = tempfile.mkdtemp(prefix="hubsync-")
        os.chmod(folder, 0o700)
        key = os.path.join(folder, "identity")
        try:
            fd = os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w") as handle:
                handle.write(identity + "\n")
            return run([self.bin, "-d", "-i", key], data, timeout=600)
        finally:
            shutil.rmtree(folder, ignore_errors=True)


class Keychain:
    def get(self, account: str) -> str | None:
        proc = subprocess.run(
            ["security", "find-generic-password", "-s", SERVICE, "-a", account, "-w"],
            capture_output=True,
            check=False,
            text=True,
        )
        return proc.stdout.strip() if proc.returncode == 0 else None

    def set(self, account: str, value: str) -> None:
        run(
            [
                "security",
                "add-generic-password",
                "-U",
                "-s",
                SERVICE,
                "-a",
                account,
                "-w",
                value,
            ]
        )


class Hub:
    def __init__(
        self, base: str, device_id: str | None = None, token: str | None = None
    ) -> None:
        self.base = base.rstrip("/")
        self.auth = f"Bearer {device_id}.{token}" if device_id and token else None

    def call(
        self,
        method: str,
        path: str,
        body: Any = None,
        raw: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, Any]:
        # Cloudflare's bot rules refuse the default "Python-urllib" agent with 403.
        heads = {"User-Agent": "hubsync/1", **(headers or {})}
        data = raw
        if body is not None:
            data, heads["Content-Type"] = json.dumps(body).encode(), "application/json"
        if self.auth:
            heads["Authorization"] = self.auth
        req = urllib.request.Request(
            self.base + path, data=data, method=method, headers=heads
        )
        try:
            with urllib.request.urlopen(req, timeout=300) as resp:
                status, payload, kind = (
                    resp.status,
                    resp.read(),
                    resp.headers.get("Content-Type", ""),
                )
        except urllib.error.HTTPError as err:
            status, payload, kind = (
                err.code,
                err.read(),
                err.headers.get("Content-Type", ""),
            )
        if "json" in kind:
            return status, json.loads(payload or b"null")
        return status, payload

    @staticmethod
    def _ok(status: int, payload: Any, what: str, allow: int = 0) -> Any:
        if status >= 400 and status != allow:
            detail = (
                payload.get("error") or payload.get("code")
                if isinstance(payload, dict)
                else status
            )
            raise HubsyncError(f"hub từ chối {what} ({status}: {detail})")
        return payload

    def enrol(self, body: dict[str, Any]) -> dict[str, Any]:
        return self._ok(*self.call("POST", "/api/sync/enrol", body), "đăng ký máy")

    def state(self) -> dict[str, Any]:
        return self._ok(*self.call("GET", "/api/sync/state"), "đọc trạng thái")

    def get_vault(self, version: int) -> bytes:
        return self._ok(*self.call("GET", f"/api/sync/vault/{version}"), "tải gói")

    def put_vault(
        self, base: int, blob: bytes, recipients: list[str]
    ) -> tuple[int, Any]:
        heads = {
            "Content-Type": "application/octet-stream",
            "X-Sha256": sha256(blob),
            "X-Recipients": ",".join(recipients),
        }
        status, payload = self.call(
            "PUT", f"/api/sync/vault?base={base}", raw=blob, headers=heads
        )
        return status, self._ok(status, payload, "tải gói lên", allow=409)

    def set_recovery(self, recipient: str) -> Any:
        return self._ok(
            *self.call("POST", "/api/sync/recovery", {"age_recipient": recipient}),
            "lưu khoá khôi phục",
        )
