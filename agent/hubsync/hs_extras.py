"""hubsync extras: launchd job, DevSync migration and the doctor checklist."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable
from xml.sax.saxutils import escape

from hs_core import DEVSYNC_REL, LABEL, log, write_file
from hs_tools import run

# ---------------------------------------------------------------- launchd, devsync, doctor


PLIST = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>{label}</string>
	<key>ProgramArguments</key>
	<array><string>{python}</string><string>{script}</string><string>--hub</string><string>{hub}</string><string>sync</string></array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOME</key><string>{home}</string>
		<key>PATH</key><string>{home}/.local/bin:{home}/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
	</dict>
	<key>StartInterval</key><integer>21600</integer>
	<key>RunAtLoad</key><false/>
	<key>WorkingDirectory</key><string>{home}</string>
	<key>StandardOutPath</key><string>{home}/Library/Logs/hubsync.log</string>
	<key>StandardErrorPath</key><string>{home}/Library/Logs/hubsync.log</string>
</dict>
</plist>
"""


def render_plist(home: Path, hub: str, python: str, script: str) -> str:
    return PLIST.format(
        label=LABEL,
        python=escape(python),
        script=escape(script),
        hub=escape(hub),
        home=escape(str(home)),
    )


def install_launchd(home: Path, hub: str) -> None:
    plist = home / "Library/LaunchAgents" / f"{LABEL}.plist"
    body = render_plist(
        home, hub, sys.executable, str(Path(sys.argv[0]).resolve())
    ).encode()
    write_file(home, plist, body, 0o644, time.time())
    domain = f"gui/{os.getuid()}"
    subprocess.run(
        ["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True, check=False
    )
    run(["launchctl", "bootstrap", domain, str(plist)])
    log(
        f"đã cài launchd {LABEL}: `hubsync sync` mỗi 6 giờ ({Path(sys.argv[0]).resolve()})"
    )


def migrate_devsync(home: Path, dry: bool) -> int:
    """Replace every DevSync symlink listed in links.conf by a real local copy. iCloud files are never touched."""
    devsync = home / DEVSYNC_REL
    conf = devsync / "links.conf"
    if not conf.is_file():
        log(f"không thấy {conf}")
        return 1
    counts = {"copy": 0, "skip": 0, "missing": 0}
    for line in conf.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "|" not in line:
            continue
        local_s, inner = (x.strip() for x in line.split("|", 1))
        local = Path(
            local_s.replace("~", str(home), 1) if local_s.startswith("~") else local_s
        )
        source = devsync / inner
        if not local.is_symlink():
            log(f"bỏ qua (đã là tệp thật hoặc chưa có): {local_s}")
            counts["skip"] += 1
            continue
        if not source.exists():
            log(f"THIẾU trong iCloud (có thể chưa tải về): {inner}")
            counts["missing"] += 1
            continue
        counts["copy"] += 1
        if dry:
            log(
                f"[dry-run] sẽ thay symlink bằng bản thật: {local_s}  <- DevSync/{inner}"
            )
            continue
        tmp = local.with_name(local.name + ".hubsync-tmp")
        if source.is_dir():
            shutil.copytree(source, tmp, symlinks=False)
        else:
            shutil.copy2(source, tmp)
        os.rename(local, local.with_name(local.name + ".devsync-link"))
        os.rename(tmp, local)
        log(f"đã thay bằng bản thật: {local_s} (symlink cũ giữ tên .devsync-link)")
    log(
        f"tổng: {counts['copy']} cần chép, {counts['skip']} bỏ qua, {counts['missing']} thiếu"
    )
    return 1 if counts["missing"] else 0


def _probe(cmd: list[str], bad: str = "") -> bool:
    if not shutil.which(cmd[0]):
        return False
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            check=False,
            text=True,
            timeout=60,
            stdin=subprocess.DEVNULL,
        )
    except subprocess.TimeoutExpired:
        return False
    return proc.returncode == 0 and not (
        bad and bad in (proc.stdout + proc.stderr).lower()
    )


def _mise_has(tool: str) -> bool:
    return shutil.which(tool) is not None or _probe(["mise", "which", tool])


def doctor(home: Path, keys: Any) -> int:
    claude_json = home / ".claude.json"
    signed_in = claude_json.is_file() and "oauthAccount" in json.loads(
        claude_json.read_text() or "{}"
    )
    wrangler = (
        ["wrangler", "whoami"]
        if shutil.which("wrangler")
        else ["npx", "--no-install", "wrangler", "whoami"]
    )
    checks: list[tuple[str, Callable[[], bool], str]] = [
        (
            "mise",
            lambda: (
                shutil.which("mise") is not None or (home / ".local/bin/mise").exists()
            ),
            "curl https://mise.run | sh",
        ),
        ("age", lambda: shutil.which("age") is not None, "mise use -g age"),
        (
            "python 3.12",
            lambda: _probe(["mise", "which", "python3"]),
            "mise use -g python@3.12",
        ),
        ("node", lambda: _mise_has("node"), "mise use -g node@22"),
        ("pnpm", lambda: _mise_has("pnpm"), "mise use -g pnpm"),
        ("dotnet", lambda: _mise_has("dotnet"), "mise use -g dotnet"),
        ("go", lambda: _mise_has("go"), "mise use -g go"),
        ("gh đăng nhập", lambda: _probe(["gh", "auth", "status"]), "gh auth login"),
        (
            "fly đăng nhập",
            lambda: (
                _probe(["fly", "auth", "whoami"])
                or _probe(["flyctl", "auth", "whoami"])
            ),
            "fly auth login",
        ),
        (
            "wrangler đăng nhập",
            lambda: _probe(wrangler, "not authenticated"),
            "npx wrangler login (hoặc đặt CLOUDFLARE_API_TOKEN trong ~/.zshenv)",
        ),
        (
            "claude cài đặt",
            lambda: _probe(["claude", "--version"]),
            "curl -fsSL https://claude.ai/install.sh | bash",
        ),
        (
            "claude đăng nhập",
            lambda: signed_in,
            "chạy `claude` rồi /login bằng gói của máy này",
        ),
        (
            "hubsync khoá Keychain",
            lambda: keys.get("age-identity") is not None,
            "hubsync enrol <mã từ trang Máy>",
        ),
        (
            "launchd hubsync",
            lambda: (home / "Library/LaunchAgents" / f"{LABEL}.plist").is_file(),
            "hubsync enrol (sau khi được duyệt)",
        ),
    ]
    missing = 0
    for label, check, fix in checks:
        ok = check()
        missing += 0 if ok else 1
        log(
            f"{'OK  ' if ok else 'THIẾU'} {label}" + ("" if ok else f"  -> chạy: {fix}")
        )
    log(
        "Tất cả đã sẵn sàng."
        if not missing
        else f"Còn {missing} mục cần làm (lệnh ở trên)."
    )
    return 1 if missing else 0
