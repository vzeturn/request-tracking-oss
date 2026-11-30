"""hubsync core: paths, manifest capture, three-way merge and bundles (ADR 0038).

Python 3.9 stdlib only; the CLI lives in hubsync.py.
Secrets (age identity, device token) live only in the login Keychain; nothing secret is printed except the
recovery key, once, by `recovery init`.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import socket
import subprocess
import tarfile
import tempfile
import time
import zipfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

SERVICE = "rt-hubsync"
LABEL = "vn.example.hubsync"
HOME_TOKEN = "@@HUBSYNC_HOME@@"
MAX_BUNDLE = 95 * 1024 * 1024
MAX_FILE = 20 * 1024 * 1024
KEEP_ICLOUD = 5
MAX_RETRIES = 3
STATE_REL = "Library/Application Support/hubsync"
DEVSYNC_REL = "Library/Mobile Documents/com~apple~CloudDocs/DevSync"
MACHINE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")

Meta = dict[str, Any]
Index = dict[str, Meta]
Files = dict[str, bytes]


class HubsyncError(Exception):
    """A failure the user can act on; printed without a traceback."""


def log(msg: str) -> None:
    print(msg, flush=True)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def stamp() -> str:
    return time.strftime("%Y%m%d-%H%M%S")


def fingerprint(recipient: str) -> str:
    digest = sha256(recipient.encode())[:16]
    return "-".join(digest[i : i + 4] for i in range(0, 16, 4))


def conflict_name(path: Path, when: str | None = None) -> Path:
    return path.with_name(f"{path.name}.hubsync-conflict-{when or stamp()}")


def default_machine() -> str:
    """RT_MACHINE, else the macOS LocalHostName (the BSD host name can be an IP address)."""
    local = subprocess.run(
        ["scutil", "--get", "LocalHostName"],
        capture_output=True,
        check=False,
        text=True,
    ).stdout.strip()
    raw = os.environ.get("RT_MACHINE") or local or socket.gethostname().split(".")[0]
    name = re.sub(r"[^a-z0-9-]", "-", raw.lower()).strip("-") or "mac"
    return name[:63]


# ---------------------------------------------------------------- paths


def safe_rel(rel: str) -> str:
    """Reject absolute, home-relative, empty or `..` paths so a bundle can never write outside $HOME."""
    if not rel or rel.startswith(("/", "~")) or "\\" in rel or "\x00" in rel:
        raise HubsyncError(f"đường dẫn không hợp lệ trong gói: {rel!r}")
    if any(part in ("", ".", "..") for part in rel.split("/")):
        raise HubsyncError(f"đường dẫn không hợp lệ trong gói: {rel!r}")
    return rel


def local_path(home: Path, machine: str, key: str) -> Path:
    """Where a bundle key lives on this Mac. `@m/rel` is m's own file; other machines' copies go to the state dir."""
    if key.startswith("@"):
        owner, _, rest = key[1:].partition("/")
        if not MACHINE_RE.match(owner):
            raise HubsyncError(f"tên máy không hợp lệ trong gói: {key!r}")
        rest = safe_rel(rest)
        return (
            home / rest
            if owner == machine
            else home / STATE_REL / "machines" / owner / rest
        )
    return home / safe_rel(key)


def is_foreign(key: str, machine: str) -> bool:
    return key.startswith("@") and not key.startswith(f"@{machine}/")


def _link_backup(path: Path) -> None:
    os.rename(path, path.with_name(f"{path.name}.hubsync-link-{stamp()}"))


def ensure_real_dirs(home: Path, target: Path) -> None:
    """Create the parents of target; a parent that is a symlink (DevSync into iCloud) becomes a real copy."""
    current = home
    for part in target.relative_to(home).parts[:-1]:
        current = current / part
        if current.is_symlink():
            real = current.resolve()
            tmp = current.with_name(current.name + ".hubsync-tmp")
            if real.is_dir():
                shutil.copytree(real, tmp, symlinks=False)
            else:
                tmp.mkdir(mode=0o700)
            _link_backup(current)
            os.rename(tmp, current)
        elif not current.exists():
            current.mkdir(mode=0o700)
        elif not current.is_dir():
            raise HubsyncError(f"{current} không phải thư mục")


def write_file(home: Path, target: Path, data: bytes, mode: int, mtime: float) -> None:
    """Write atomically with mode and mtime, never through a symlink."""
    ensure_real_dirs(home, target)
    if not str(target.parent.resolve()).startswith(str(home.resolve())):
        raise HubsyncError(f"{target} nằm ngoài thư mục nhà")
    if target.is_symlink():
        _link_backup(target)
    elif target.is_dir():
        raise HubsyncError(f"{target} là thư mục, không ghi đè")
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), prefix=".hubsync-")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            os.fchmod(handle.fileno(), mode & 0o777 or 0o600)
        os.utime(tmp, (mtime, mtime))
        os.replace(tmp, target)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


# ---------------------------------------------------------------- manifest + capture


def glob_regex(pattern: str) -> re.Pattern[str]:
    out, i = "", 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out, i = out + "(?:.*/)?", i + 3
        elif pattern.startswith("**", i):
            out, i = out + ".*", i + 2
        elif pattern[i] == "*":
            out, i = out + "[^/]*", i + 1
        elif pattern[i] == "?":
            out, i = out + "[^/]", i + 1
        else:
            out, i = out + re.escape(pattern[i]), i + 1
    return re.compile(out + r"\Z")


def load_manifest(explicit: str | None, hub: str) -> dict[str, Any]:
    candidates = (
        [explicit]
        if explicit
        else [
            str(Path(__file__).resolve().with_name("manifest.json")),
            str(Path.home() / "Projects/request-tracking/agent/hubsync/manifest.json"),
        ]
    )
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return json.loads(Path(candidate).read_text())
    archive = Path(__file__).resolve().parent
    if not explicit and archive.is_file() and zipfile.is_zipfile(archive):
        with zipfile.ZipFile(archive) as bundle:  # running from the hubsync zipapp
            return json.loads(bundle.read("manifest.json"))
    if explicit:
        raise HubsyncError(f"không thấy manifest {explicit}")
    raise HubsyncError(
        "không thấy manifest.json: tải lại hubsync từ hub (/sync/hubsync.py) hoặc dùng --manifest"
    )


def _walk(home: Path, top: Path, prune: list[str]) -> Iterator[str]:
    seen = set()
    for root, dirs, files in os.walk(top, followlinks=True):
        real = os.path.realpath(root)
        if real in seen:
            dirs[:] = []
            continue
        seen.add(real)
        dirs[:] = sorted(d for d in dirs if d not in prune)
        for name in sorted(files):
            yield str((Path(root) / name).relative_to(home))


def _expand(
    home: Path, base: Path, parts: list[str], prune: list[str]
) -> Iterator[str]:
    """Files matched segment by segment: `*`/`?` match one name; a directory or a final `**` takes the tree."""
    if not parts or parts == ["**"]:
        if base.is_file() and not parts:
            yield str(base.relative_to(home))
        elif base.is_dir():
            yield from _walk(home, base, prune)
        return
    head, rest = parts[0], parts[1:]
    if any(c in head for c in "*?"):
        regex = glob_regex(head)
        for child in sorted(base.iterdir()) if base.is_dir() else []:
            if child.name not in prune and regex.match(child.name):
                yield from _expand(home, child, rest, prune)
    else:
        yield from _expand(home, base / head, rest, prune)


def select_files(
    home: Path, manifest: dict[str, Any]
) -> list[tuple[str, dict[str, Any]]]:
    """Every (path relative to home, entry) the manifest captures on this Mac."""
    excludes = [glob_regex(p) for p in manifest.get("exclude", [])]
    prune = manifest.get("prune_dirs", [])
    chosen: dict[str, dict[str, Any]] = {}
    for entry in manifest["entries"]:
        pattern = entry["include"]
        for rel in _expand(home, home, pattern.split("/"), prune):
            if any(x.match(rel) for x in excludes) or rel in chosen:
                continue
            depth = entry.get("repo_depth")
            if depth and not (home.joinpath(*rel.split("/")[:depth]) / ".git").is_dir():
                continue  # a worktree (.git is a file) or not a checkout at all
            chosen[rel] = entry
    return sorted(chosen.items())


def render(
    home: Path, entry: dict[str, Any], raw: bytes
) -> tuple[bytes, dict[str, Any]]:
    """Machine-independent content of a file plus the hints apply needs to undo it."""
    extra: dict[str, Any] = {}
    if entry.get("render") == "json-keys":
        data = json.loads(raw or b"{}")
        raw = json.dumps(
            {k: data[k] for k in entry["keys"] if k in data}, indent=2, sort_keys=True
        ).encode()
        extra["render"] = "json-keys"
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw, extra
    if str(home) in text:
        raw = text.replace(str(home), HOME_TOKEN).encode()
        extra["home"] = True
    return raw, extra


def unrender(home: Path, meta: Meta, data: bytes, target: Path) -> bytes:
    if meta.get("home"):
        data = data.decode("utf-8").replace(HOME_TOKEN, str(home)).encode()
    if meta.get("render") == "json-keys":
        current = json.loads(target.read_bytes() or b"{}") if target.is_file() else {}
        current.update(json.loads(data))
        data = (json.dumps(current, indent=2) + "\n").encode()
    return data


def refresh_repos(home: Path, manifest: dict[str, Any]) -> None:
    """Write this Mac's repository list (path + origin) so a new Mac can clone the same set."""
    root = home / manifest.get("repos_root", "Projects")
    repos = []
    for repo in sorted(root.iterdir()) if root.is_dir() else []:
        if not (repo / ".git").is_dir():
            continue
        out = subprocess.run(
            ["git", "-C", str(repo), "remote", "get-url", "origin"],
            capture_output=True,
            check=False,
            text=True,
            timeout=20,
        )
        if out.returncode == 0 and out.stdout.strip():
            repos.append(
                {"path": str(repo.relative_to(home)), "remote": out.stdout.strip()}
            )
    target = home / STATE_REL / "repos.json"
    body = (json.dumps(repos, indent=2) + "\n").encode()
    if not target.is_file() or target.read_bytes() != body:
        write_file(home, target, body, 0o600, time.time())


def capture(
    home: Path, manifest: dict[str, Any], machine: str, base: Index
) -> tuple[Index, Files]:
    index: Index = {}
    files: Files = {}
    for rel, entry in select_files(home, manifest):
        path = home / rel
        st = path.stat()
        if st.st_size > MAX_FILE:
            log(f"bỏ qua (quá {MAX_FILE >> 20} MB): {rel}")
            continue
        data, extra = render(home, entry, path.read_bytes())
        key = f"@{machine}/{rel}" if entry.get("scope") == "machine" else rel
        digest = sha256(data)
        before = base.get(key, {})
        index[key] = {
            "sha256": digest,
            "mtime": int(st.st_mtime),
            "mode": st.st_mode & 0o777,
            "device": before.get("device", machine)
            if before.get("sha256") == digest
            else machine,
            "secret": bool(entry.get("secret")),
            **extra,
        }
        files[key] = data
    return index, files


# ---------------------------------------------------------------- merge


def merge(
    base: Index, local: Index, remote: Index, machine: str
) -> tuple[Index, list[tuple[str, ...]]]:
    """Three-way merge of indexes. Actions: (write, p) take remote; (delete, p); (conflict, p, winner)."""
    result: Index = {}
    actions: list[tuple[str, ...]] = []
    for p in sorted(set(base) | set(local) | set(remote)):
        b, l, r = (d.get(p, {}).get("sha256") for d in (base, local, remote))
        if is_foreign(p, machine):
            if r is not None:
                result[p] = remote[p]
            if r != b:
                actions.append(("write", p) if r is not None else ("delete", p))
        elif l == r:
            if l is not None:
                result[p] = local[p]
        elif l == b:
            if r is None:
                actions.append(("delete", p))
            else:
                result[p] = remote[p]
                actions.append(("write", p))
        elif r == b or r is None:
            if l is not None:
                result[p] = local[p]
        elif l is None:
            result[p] = remote[p]
            actions.append(("write", p))
        elif remote[p]["mtime"] > local[p]["mtime"]:
            result[p] = remote[p]
            actions.append(("conflict", p, "remote"))
        else:
            result[p] = local[p]
            actions.append(("conflict", p, "local"))
    return result, actions


def shas(index: Index) -> dict[str, str]:
    return {p: m["sha256"] for p, m in index.items()}


# ---------------------------------------------------------------- bundle


def pack(index: Index, files: Files, machine: str) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:

        def add(name: str, data: bytes) -> None:
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), 0o600, int(time.time())
            tar.addfile(info, io.BytesIO(data))

        meta = {
            "format": 1,
            "device": machine,
            "created_at": int(time.time()),
            "files": index,
        }
        add("index.json", json.dumps(meta, indent=1, sort_keys=True).encode())
        for key in sorted(index):
            add("files/" + key, files[key])
    return buf.getvalue()


def unpack(blob: bytes) -> tuple[Index, Files]:
    """Read a bundle in memory; nothing is extracted to disk, every name is validated."""
    index: Index | None = None
    files: Files = {}
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
        for member in tar.getmembers():
            if not member.isfile():
                raise HubsyncError(f"gói có mục lạ: {member.name!r}")
            data = tar.extractfile(member).read()  # type: ignore[union-attr]
            if member.name == "index.json":
                index = json.loads(data)["files"]
            elif member.name.startswith("files/"):
                key = member.name[len("files/") :]
                local_path(Path("/h"), "-", key)  # validation only
                files[key] = data
            else:
                raise HubsyncError(f"gói có mục lạ: {member.name!r}")
    if index is None:
        raise HubsyncError("gói thiếu index.json")
    for key, meta in index.items():
        local_path(Path("/h"), "-", key)
        if key not in files or sha256(files[key]) != meta["sha256"]:
            raise HubsyncError(f"gói hỏng ở {key}")
    return index, files
