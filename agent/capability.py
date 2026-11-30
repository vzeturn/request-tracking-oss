"""Capability supplier (ADR 0057): one mechanism for every project.

A session that lacks a key or a key file calls request_capability; the request waits on the hub. Each watcher round this
module reads the open needs of all projects, supplies each one it has a source for into that project's cloud kit and
resolves it (the request resumes once nothing is left open). A need no source has is resolved "unavailable", which hands
the request back to the AI on the iMac to create the key itself with the admin keys it holds (ADR 0121); only the same
need coming back unavailable again reaches the owner. Values never reach a log, a note or stdout: notes name the source
kind only.

Sources, in order:
  secret  0. the asking project's own kit already holds the name (a session created it, or it raced another supply)
          1. ~/.config/rt-kits/sources.json  {"secrets": {NAME: entry}}, entry one of
             {"file": path} | {"env": VAR} | {"cmd": [argv]} | {"env_file": [path, VAR]} | {"kit": [project, NAME]}
          2. the same name in the watcher's environment
          3. the same name in another project's kit (a key shared across projects)
          4. NAME_<PROJECT> (e.g. CF_ACCESS_TEST_CLIENT_ID_SEA_PMS): NAME from that project's kit
  file    1. sources.json {"files": {bundle/path: local path | {"compose": {VAR: entry}}}}; compose writes VAR=value
             lines built from secret entries, so a file that gathers keys of several kits never goes stale
          2. a "repo/<path>" name: that path in the project's repo_path checkout (RT-0339)
          3. an absolute or ~ path named in the hint, inside $HOME and outside the denied folders
A FLY_API_TOKEN_<APP> secret is minted first, before any source (RT-1068: asked again means the kit's value was revoked),
as a deploy token for the Fly app the hint names (app=<name>), or else the app the name spells
(FLY_API_TOKEN_ACME_INVENTORY -> acme-inventory); the sources are the fallback when minting fails. flyctl gets the
login token from ~/.fly/config.yml explicitly, since it calls a login older than 720 hours expired on its own.
A <BASE>_ACCESS_CLIENT_ID / <BASE>_ACCESS_CLIENT_SECRET secret no other source has is minted as a new Cloudflare Access
service token "<project>:<BASE>" (8760h) with CLOUDFLARE_API_TOKEN; both halves go into the kit in one merge, since
Cloudflare returns the secret only once.
A file goes into the kit's SECRETS_BUNDLE_TGZ_B64 at the path asked, keeping every other member as it is (symlinks too).
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import subprocess
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable

BUNDLE = "SECRETS_BUNDLE_TGZ_B64"
SOURCES = Path.home() / ".config" / "rt-kits" / "sources.json"
MAX_FILE_BYTES = 40 * 1024  # the whole kit is capped at 64 KB, base64 included
# Never shipped into a kit, whatever a request asks for: the machine's own identity and the hub's inspection token.
DENIED_DIRS = (
    ".ssh",
    ".gnupg",
    "Library/Keychains",
    ".claude",
    ".claude.json",
    ".aws",
    ".config/gh",
)
DENIED_NAMES = {"RT_INSPECT_TOKEN"}
FLY_APP = re.compile(r"(?:\bapp\s*[=:]\s*|-a\s+)([a-z0-9][a-z0-9-]{1,62})")
ACCESS_NAME = re.compile(r"^([A-Z][A-Z0-9_]*?)_ACCESS_CLIENT_(?:ID|SECRET)$")
CF_API = "https://api.cloudflare.com/client/v4"
ACCESS_TOKEN_DURATION = "8760h"
HINT_PATH = re.compile(r"(~/[^\s,;'\"()]+|/Users/[^\s,;'\"()]+)")

Rt = Callable[[str, dict], object]
Log = Callable[..., None]
# (method, path under /client/v4, API token, JSON body or None) -> the decoded reply; raises on a non-2xx answer.
Http = Callable[[str, str, str, "dict | None"], dict]


def _registry() -> dict:
    try:
        return json.loads(SOURCES.read_text())
    except FileNotFoundError:
        return {}


def _allowed_file(path: Path) -> bool:
    home = Path.home().resolve()
    try:
        real = path.expanduser().resolve()
        rel = real.relative_to(home).as_posix()
    except (ValueError, OSError):
        return False
    if any(rel == d or rel.startswith(d + "/") for d in DENIED_DIRS):
        return False
    return real.is_file() and real.stat().st_size <= MAX_FILE_BYTES


def _kit_secret(rt: Rt, project: str, name: str) -> str | None:
    """One value from a project's kit; nothing when the project has no kit or not that name."""
    try:
        names = _json(rt("get_cloud_kit", {"project_id": project, "action": "log", "limit": 1})).get("names", [])
    except Exception:  # noqa: BLE001 - a project without a kit simply has nothing to offer
        return None
    if name not in names:
        return None
    secrets = _json(rt("get_cloud_kit", {"project_id": project, "action": "pull", "names": [name]}))["secrets"]
    return secrets.get(name) or None


def _env_file_value(path: Path, var: str) -> str | None:
    """VAR from a shell-style env file (VAR=value or export VAR=value, optional quotes)."""
    if not path.is_file():
        return None
    for line in path.read_text().splitlines():
        match = re.match(r"\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$", line)
        if match and match.group(1) == var:
            value = match.group(2).strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                value = value[1:-1]
            return value or None
    return None


def _from_entry(entry: dict, rt: Rt | None = None) -> str | None:
    if "kit" in entry:
        project, name = entry["kit"]
        return _kit_secret(rt, project, name) if rt else None
    if "env_file" in entry:
        path, var = entry["env_file"]
        return _env_file_value(Path(path).expanduser(), var)
    if "file" in entry:
        path = Path(entry["file"]).expanduser()
        return path.read_text().strip() if path.is_file() else None
    if "env" in entry:
        return os.environ.get(entry["env"]) or None
    if "cmd" in entry:
        out = subprocess.run(entry["cmd"], capture_output=True, text=True, timeout=60)
        return (
            out.stdout.strip() if out.returncode == 0 and out.stdout.strip() else None
        )
    return None


def find_secret(
    rt: Rt, name: str, project: str, projects: list[str], hint: str = ""
) -> tuple[str | None, str]:
    """(value, where) for a secret name; where names the source kind, never the value."""
    if name in DENIED_NAMES or name.startswith("VAULT_"):
        # Vault AppRole ids (RT-0668) never travel to another project's kit: they would read or write every kit.
        return None, "tên này không được đưa vào kit"
    entry = _registry().get("secrets", {}).get(name)
    if entry:
        value = _from_entry(entry, rt)
        if value:
            return value, f"sổ nguồn iMac ({next(iter(entry))})"
    if os.environ.get(name):
        return os.environ[name], "biến môi trường iMac"
    for other in projects:
        if other == project:
            continue
        value = _kit_secret(rt, other, name)
        if value:
            return value, f"kit dự án {other}"
    for other in projects:
        suffix = "_" + other.upper().replace("-", "_")
        if name.endswith(suffix) and len(name) > len(suffix):
            value = _kit_secret(rt, other, name[: -len(suffix)])
            if value:
                return value, f"kit dự án {other} ({name[: -len(suffix)]})"
    if name.startswith("FLY_API_TOKEN"):
        return fly_deploy_token(hint, name)
    return None, "không có trong sổ nguồn, biến môi trường hay kit dự án khác"


def fly_env() -> dict[str, str]:
    """The environment for flyctl, with the iMac's login token passed explicitly (RT-1068).

    flyctl treats a login older than 720 hours as expired on its own side and refuses to run ("no access token"), while
    Fly still accepts that token. Passing it as FLY_API_TOKEN keeps minting working until Fly itself rejects it.
    """
    env = dict(os.environ)
    if env.get("FLY_API_TOKEN"):
        return env
    config = Path.home() / ".fly" / "config.yml"
    try:
        match = re.search(r"^access_token:\s*(\S+)\s*$", config.read_text(), re.M)
    except OSError:
        match = None
    if match:
        env["FLY_API_TOKEN"] = match.group(1).strip("'\"")
    return env


def fly_deploy_token(hint: str, name: str = "") -> tuple[str | None, str]:
    """A deploy token scoped to the one Fly app the hint names, else the app the secret's name spells."""
    match = FLY_APP.search(hint or "")
    app = match.group(1) if match else name[len("FLY_API_TOKEN_"):].lower().replace("_", "-") if name.startswith("FLY_API_TOKEN_") else ""
    if not app:
        return None, "token Fly cần gợi ý nêu app (app=<tên app Fly>)"
    out = subprocess.run(
        ["fly", "tokens", "create", "deploy", "-a", app, "-x", "8760h"],
        capture_output=True, text=True, timeout=60, env=fly_env(),
    )
    token = out.stdout.strip()
    if out.returncode != 0 or not token:
        return None, f"fly tokens create deploy -a {app} lỗi: {out.stderr.strip()[:200]}"
    return token, f"token deploy Fly mới cho app {app}"


def _cf_api(method: str, path: str, token: str, body: dict | None = None) -> dict:
    """One Cloudflare API call; an error names the status and Cloudflare's messages, never the token or a value."""
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        CF_API + path,
        data=data,
        method=method,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as reply:
            return json.loads(reply.read())
    except urllib.error.HTTPError as error:
        try:
            errors = [e.get("message", "") for e in json.loads(error.read()).get("errors", [])]
        except (ValueError, AttributeError):
            errors = []
        raise RuntimeError(f"Cloudflare {method} {path.split('?')[0]} HTTP {error.code}: {'; '.join(errors)[:150]}") from None


def _access_account(http: Http, token: str) -> str | None:
    """CF_ACCESS_ACCOUNT_ID, else the first account the token can list Access service tokens in."""
    if os.environ.get("CF_ACCESS_ACCOUNT_ID"):
        return os.environ["CF_ACCESS_ACCOUNT_ID"]
    for account in http("GET", "/accounts?per_page=50", token, None).get("result") or []:
        try:
            if http("GET", f"/accounts/{account['id']}/access/service_tokens?per_page=1", token, None).get("success"):
                return account["id"]
        except RuntimeError:  # an account without Access (or without the right) is skipped
            continue
    return None


def cf_access_service_token(
    project: str, name: str, http: Http | None = None
) -> tuple[str | None, str, dict[str, str]]:
    """(value, where, kit writes) for a <BASE>_ACCESS_CLIENT_ID/_SECRET: a new Access service token, both halves."""
    http = http or _cf_api
    match = ACCESS_NAME.match(name)
    if not match:
        return None, "", {}
    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    if not token:
        return None, "thiếu CLOUDFLARE_API_TOKEN để tạo token dịch vụ Cloudflare Access", {}
    account = _access_account(http, token)
    if not account:
        return None, "không tìm thấy tài khoản Cloudflare có Access (đặt CF_ACCESS_ACCOUNT_ID)", {}
    base = match.group(1)
    label = f"{project}:{base}"
    reply = http(
        "POST",
        f"/accounts/{account}/access/service_tokens",
        token,
        {"name": label, "duration": ACCESS_TOKEN_DURATION},
    )
    result = reply.get("result") or {}
    client_id, client_secret = result.get("client_id"), result.get("client_secret")
    if not reply.get("success") or not client_id or not client_secret:
        return None, f"Cloudflare không trả token dịch vụ Access cho {label}", {}
    writes = {f"{base}_ACCESS_CLIENT_ID": client_id, f"{base}_ACCESS_CLIENT_SECRET": client_secret}
    return writes[name], f"token dịch vụ Cloudflare Access mới {label} ({ACCESS_TOKEN_DURATION})", writes


def compose_file(rt: Rt, name: str) -> tuple[bytes | None, str]:
    """A registry file built from secret entries as VAR=value lines; nothing when it is not a compose entry."""
    mapped = _registry().get("files", {}).get(name)
    if not isinstance(mapped, dict) or "compose" not in mapped:
        return None, ""
    lines, missing = [], []
    for var, entry in mapped["compose"].items():
        value = _from_entry(entry, rt)
        if value:
            lines.append(f"{var}={value}")
        else:
            missing.append(var)
    if missing:
        return None, f"sổ nguồn ghép tệp thiếu: {', '.join(missing)}"
    return ("\n".join(lines) + "\n").encode(), "sổ nguồn iMac (ghép từ kit/tệp)"


def find_file(name: str, hint: str, repo_path: str = "") -> tuple[Path | None, str]:
    mapped = _registry().get("files", {}).get(name)
    candidates: list[tuple[Path, str]] = [(Path(mapped), "sổ nguồn iMac")] if isinstance(mapped, str) else []
    if repo_path and name.startswith("repo/"):
        candidates.append((Path(repo_path).expanduser() / name[len("repo/"):], "repo dự án trên iMac"))
    candidates += [(Path(match), "đường dẫn trong gợi ý") for match in HINT_PATH.findall(hint or "")]
    for path, where in candidates:
        if _allowed_file(path):
            return path.expanduser().resolve(), where
    return (
        None,
        "không thấy tệp (sổ nguồn hoặc đường dẫn trong gợi ý, dưới $HOME, ≤ 40 KB)",
    )


def merge_bundle(bundle_b64: str | None, additions: dict[str, bytes]) -> str:
    """The bundle with each addition put at its path (replacing any member there); other members are copied raw."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as target:
        if bundle_b64:
            with tarfile.open(
                fileobj=io.BytesIO(base64.b64decode(bundle_b64)), mode="r:gz"
            ) as source:
                for member in source.getmembers():
                    if member.name.lstrip("./") in additions:
                        continue
                    data = source.extractfile(member) if member.isfile() else None
                    target.addfile(member, data)
        for path, content in additions.items():
            info = tarfile.TarInfo(path)
            info.size, info.mode, info.mtime = len(content), 0o600, int(time.time())
            target.addfile(info, io.BytesIO(content))
    return base64.b64encode(out.getvalue()).decode()


def add_files(rt: Rt, project: str, additions: dict[str, bytes]) -> int:
    """Puts files into a project's kit bundle; returns the bundle's member count."""
    pulled = _json(rt("get_cloud_kit", {"project_id": project, "action": "pull", "names": [BUNDLE]}))
    current = pulled["secrets"].get(BUNDLE)  # a project without a kit pulls nothing, not an error
    merged = merge_bundle(current, additions)
    rt(
        "set_cloud_kit",
        {"project_id": project, "secrets": {BUNDLE: merged}, "merge": True},
    )
    with tarfile.open(fileobj=io.BytesIO(base64.b64decode(merged)), mode="r:gz") as tar:
        return len(tar.getmembers())


def _json(reply: object) -> dict:
    return json.loads(reply) if isinstance(reply, str) else reply  # type: ignore[return-value]


def _secret_for(
    rt: Rt, need: dict, projects: list[str]
) -> tuple[str | None, str, dict[str, str]]:
    """(value, where, what to merge into the asking kit): own kit first, then the sources, then minting."""
    name, project = need["name"], need["project_id"]
    if name.startswith("FLY_API_TOKEN_"):
        # RT-1068: a session asks for a Fly token its kit already holds only when that value stopped working (revoked
        # root), so a fresh deploy token is minted first; the kit's own value is the fallback when minting fails.
        value, where = fly_deploy_token(need.get("hint", ""), name)
        if value is not None:
            return value, where, {name: value}
    own = _kit_secret(rt, project, name)
    if own:
        return own, "kit của chính dự án", {}
    value, where = find_secret(rt, name, project, projects, need.get("hint", ""))
    if value is not None:
        return value, where, {name: value}
    if ACCESS_NAME.match(name):
        return cf_access_service_token(project, name)
    return None, where, {}


def supply(rt: Rt, log: Log) -> int:
    """One round over the open needs of every project; returns how many were closed."""
    needs = rt("capability_needs", {"status": "open"})
    if not needs:
        return 0
    listed = rt("list_projects", {})
    projects = [p["id"] for p in listed]  # type: ignore[union-attr]
    repos = {p["id"]: p.get("repo_path") or "" for p in listed}  # type: ignore[union-attr]
    closed = 0
    for need in needs:  # type: ignore[union-attr]
        try:
            if need["kind"] == "secret":
                value, where, writes = _secret_for(rt, need, projects)
                if writes:
                    rt(
                        "set_cloud_kit",
                        {"project_id": need["project_id"], "secrets": writes, "merge": True},
                    )
            else:
                content, where = compose_file(rt, need["name"])
                if content is None and not where:
                    path, where = find_file(
                        need["name"], need["hint"], repos.get(need["project_id"], "")
                    )
                    content = path.read_bytes() if path is not None else None
                value = content
                if content is not None:
                    add_files(rt, need["project_id"], {need["name"]: content})
            outcome = "supplied" if value is not None else "unavailable"
            note = f"Lấy từ {where}." if value is not None else where
        except Exception as error:  # noqa: BLE001 - the need goes to the owner with the reason, never silently dropped
            outcome, note = (
                "unavailable",
                f"lỗi khi cấp: {type(error).__name__}: {str(error)[:200]}",
            )
        rt(
            "resolve_capability_need",
            {"need_id": need["id"], "outcome": outcome, "note": note},
        )
        log(
            "capability",
            code=need["code"],
            name=need["name"],
            outcome=outcome,
            note=note,
        )
        closed += 1
    return closed
