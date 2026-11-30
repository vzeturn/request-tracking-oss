"""Pushes the AI that coding sessions used to the hub (RT-0391, ADR 0066).

The hub rolls up every cost on its own every 8 hours; the one thing it cannot see is what Claude Code sessions spent.
This reads the machine's Claude Code transcripts, sums the token usage of each session per Vietnam day, 8-hour slot
(0, 8, 16: the hub counts a slot once it has ended) and model (an
assistant message is counted once, however many content blocks repeat it), ties the session to the project whose
checkout holds its working directory, and pushes the day totals to POST /api/ingest/ai-usage. The hub prices the tokens
with its own price list, and a re-push of the same session, day and slot replaces the row, so pushing again is harmless.

Owner-attended time is not measured here (labor stays what agent/labor.py logs); `attended_minutes` is sent as 0.

Runs hourly from the watcher, or once by hand:
    RT_URL=https://rt.example.com RT_INGEST_TOKEN=... RT_PROJECT_ID=<project> python3 agent/ai_usage_push.py

Cloud lead sessions (RT-0605, ADR 0095) run it in cloud mode from lead.sh, which downloads this file from the hub
($HUB/cloud/ai-usage-push.py, built from this one source):
    python3 ai_usage_push.py --cloud        (or RT_CLOUD_PUSH=1)
Cloud mode needs no ingest token: it sends the session's dispatch token (~/.config/rt-cloud/token) to
POST /api/ingest/cloud-ai-usage with the request codes the session was handed (~/.config/rt-cloud/requests and
/tmp/dispatch.json). The hub names the machine after the token's account and ties the sessions to those requests.
The token is never printed.
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterable, Optional

EVERY_SECONDS = 3600
DAYS_BACK = int(os.environ.get("RT_AI_DAYS_BACK", "3"))
CHUNK = 500
VN = timezone(timedelta(hours=7))
TRANSCRIPTS = Path(
    os.environ.get("RT_WATCH_TRANSCRIPTS", str(Path.home() / ".claude" / "projects"))
)
TOKEN_FILE = Path.home() / ".config" / "rt-watcher" / "ingest-token"
CLOUD_DIR = Path(
    os.environ.get("RT_LEAD_DIR", str(Path.home() / ".config" / "rt-cloud"))
)
DISPATCH_FILE = Path(os.environ.get("RT_DISPATCH_OUT", "/tmp/dispatch.json"))
MAX_REQUEST_CODES = 50  # the hub's limit per push


def _inside(cwd: str, root: Path) -> bool:
    base = os.path.normpath(str(root))
    path = os.path.normpath(cwd)
    return path == base or path.startswith(base + os.sep)


def collect(
    files: Iterable[Path], roots: dict[str, Path], since_day: str
) -> list[dict]:
    """Totals per (session, Vietnam day, slot, model) from `since_day` on; `roots` maps project id to its checkout."""
    messages: dict[str, dict] = {}
    for path in files:
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue  # a transcript removed while reading is simply not counted this round
        for line in lines:
            if '"usage"' not in line:
                continue
            try:
                entry = json.loads(line)
                message = entry["message"]
                usage = message["usage"]
                model = message["model"]
                stamp = datetime.fromisoformat(
                    entry["timestamp"].replace("Z", "+00:00")
                )
            except (ValueError, KeyError, TypeError, AttributeError):
                continue
            if not model or model.startswith("<"):
                continue  # harness-made messages carry no real usage
            key = message.get("id") or f"{path}:{entry.get('uuid')}"
            seen = messages.get(key)
            # A message is written once per content block; the last write carries the full output count.
            if seen and seen["usage"].get("output_tokens", 0) >= usage.get(
                "output_tokens", 0
            ):
                continue
            local = stamp.astimezone(VN)
            messages[key] = {
                "usage": usage,
                "model": model,
                "day": local.strftime("%Y-%m-%d"),
                "slot": local.hour // 8 * 8,
                "session": entry.get("sessionId") or path.stem,
                "cwd": entry.get("cwd") or "",
            }
    totals: dict[tuple[str, str, int, str], dict] = {}
    for m in messages.values():
        if m["day"] < since_day:
            continue
        usage = m["usage"]
        split = usage.get("cache_creation") or {}
        write = int(usage.get("cache_creation_input_tokens") or 0)
        write_1h = min(write, int(split.get("ephemeral_1h_input_tokens") or 0))
        project = next(
            (
                pid
                for pid, root in roots.items()
                if m["cwd"] and _inside(m["cwd"], root)
            ),
            None,
        )
        record = totals.setdefault(
            (m["session"], m["day"], m["slot"], m["model"]),
            {
                "session_id": m["session"],
                "day": m["day"],
                "slot": m["slot"],
                "model": m["model"],
                "project_id": project,
                "input_tokens": 0,
                "cache_read": 0,
                "cache_write_5m": 0,
                "cache_write_1h": 0,
                "output_tokens": 0,
                "attended_minutes": 0,
            },
        )
        if record["project_id"] is None:
            record["project_id"] = project
        record["input_tokens"] += int(usage.get("input_tokens") or 0)
        record["cache_read"] += int(usage.get("cache_read_input_tokens") or 0)
        record["cache_write_5m"] += write - write_1h
        record["cache_write_1h"] += write_1h
        record["output_tokens"] += int(usage.get("output_tokens") or 0)
    return sorted(
        totals.values(),
        key=lambda r: (r["day"], r["slot"], r["session_id"], r["model"]),
    )


def post(url: str, token: str, machine: str, records: list[dict]) -> int:
    """Pushes the records in chunks; returns how many the hub stored."""
    stored = 0
    for start in range(0, len(records), CHUNK):
        body = json.dumps(
            {"machine": machine, "records": records[start : start + CHUNK]}
        )
        request = urllib.request.Request(
            f"{url.rstrip('/')}/api/ingest/ai-usage",
            data=body.encode(),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "User-Agent": "rt-ai-usage/1",
            },
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            stored += int(json.load(response).get("upserted", 0))
    return stored


def post_cloud(url: str, token: str, records: list[dict], requests: list[str]) -> dict:
    """Pushes a cloud session's records in chunks with its request codes; returns the summed answer of the hub."""
    summary: dict = {"rows": 0, "machine": "", "requests": [], "ignored_requests": []}
    for start in range(0, len(records), CHUNK):
        body = json.dumps(
            {"records": records[start : start + CHUNK], "requests": requests}
        )
        request = urllib.request.Request(
            f"{url.rstrip('/')}/api/ingest/cloud-ai-usage",
            data=body.encode(),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "User-Agent": "rt-ai-usage/1",
            },
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            answer = json.load(response)
        summary["rows"] += int(answer.get("upserted", 0))
        summary["machine"] = answer.get("machine", "")
        summary["requests"] = answer.get("requests", [])
        summary["ignored_requests"] = answer.get("ignored_requests", [])
    return summary


def cloud_requests(state_file: Path, dispatch_file: Path) -> list[str]:
    """The request codes this session was handed: the accumulated state file, then the current dispatch answer.

    The newest MAX_REQUEST_CODES are kept (the hub refuses more in one push)."""
    codes: list[str] = []
    if state_file.is_file():
        codes += [
            line.strip() for line in state_file.read_text().splitlines() if line.strip()
        ]
    if dispatch_file.is_file():
        try:
            answer = json.loads(dispatch_file.read_text())
        except ValueError:
            answer = {}  # a half-written or error answer names no request; the state file still does
        if isinstance(answer, dict):
            items = answer.get("items") or (
                [answer] if answer.get("state") == "work" else []
            )
            codes += [
                str(i.get("code"))
                for i in items
                if isinstance(i, dict) and i.get("code")
            ]
    unique = list(dict.fromkeys(codes))
    return unique[-MAX_REQUEST_CODES:]


def cloud_push(
    url: str,
    token_file: Path,
    state_file: Path,
    dispatch_file: Path,
    now: float,
    send: Callable[[str, str, list[dict], list[str]], dict] = post_cloud,
) -> dict:
    """Cloud mode: this machine's transcripts, tied to the session's requests, sent with the dispatch token."""
    token = token_file.read_text().strip() if token_file.is_file() else ""
    if not token:
        raise SystemExit(f"no dispatch token in {token_file}")
    requests = cloud_requests(state_file, dispatch_file)
    records = fold_side_sessions(
        collect(transcripts(now - DAYS_BACK * 86400), {}, _since_day(now))
    )
    if not records:
        return {"rows": 0, "machine": "", "requests": [], "ignored_requests": []}
    return send(url, token, records, requests)


def _is_side(model: str) -> bool:
    return "haiku" in model.lower()


def fold_side_sessions(records: list[dict]) -> list[dict]:
    """Cloud mode (RT-0861): one VM runs one lead session. Every other transcript on it is a side run of that session
    (Haiku title/classifier/summary calls get their own session id), so its tokens are charged to the lead session
    instead of showing up as an extra "session". The lead is the session that spent the most on a non-Haiku model;
    with no such session nothing is folded. Subagent transcripts already carry the parent's sessionId."""
    if len({r.get("session_id") for r in records}) < 2:
        return records
    spend: dict[str, int] = {}
    for r in records:
        if not _is_side(str(r.get("model", ""))):
            spend[r["session_id"]] = (
                spend.get(r["session_id"], 0)
                + r["output_tokens"]
                + r["cache_read"] // 10
            )
    if not spend:
        return records
    lead = max(spend, key=lambda s: spend[s])
    merged: dict[tuple, dict] = {}
    for r in records:
        key = (r["day"], r["slot"], r["model"])
        if r["session_id"] != lead and r["session_id"] in spend:
            # Another real session on the same VM (should not happen): keep it apart.
            merged[(r["session_id"], *key)] = dict(r)
            continue
        target = merged.setdefault(
            key, {**r, "session_id": lead, **{k: 0 for k in _SUMMED}}
        )
        for k in _SUMMED:
            target[k] += r[k]
        if target.get("project_id") is None:
            target["project_id"] = r.get("project_id")
    return sorted(
        merged.values(),
        key=lambda r: (r["day"], r["slot"], r["session_id"], r["model"]),
    )


_SUMMED = (
    "input_tokens",
    "cache_read",
    "cache_write_5m",
    "cache_write_1h",
    "output_tokens",
    "attended_minutes",
)


def transcripts(since: float) -> list[Path]:
    """Every transcript touched since `since`, subagent runs included: their tokens are paid for too."""
    if not TRANSCRIPTS.is_dir():
        return []
    return [p for p in TRANSCRIPTS.glob("**/*.jsonl") if p.stat().st_mtime >= since]


class HubUnknown(RuntimeError):
    """No hub origin is configured (RT-1541: the repo names no deployment, so there is no default)."""


def hub_url(env: Optional[dict] = None, claude_json: Optional[Path] = None) -> str:
    """The hub origin: env RT_URL, else the rt MCP server of this machine's Claude Code config (~/.claude.json)."""
    env = os.environ if env is None else env
    url = env.get("RT_URL", "").strip()
    config = Path.home() / ".claude.json" if claude_json is None else claude_json
    if not url and config.is_file():
        server = json.loads(config.read_text()).get("mcpServers", {}).get("rt") or {}
        url = str(server.get("url", "")).rsplit("/mcp", 1)[0]
    if not url:
        raise HubUnknown(
            "RT_URL is not set and ~/.claude.json has no rt MCP server: set RT_URL=https://<hub host>"
        )
    return url.rstrip("/")


def ingest_token() -> str:
    token = os.environ.get("RT_INGEST_TOKEN", "")
    if not token and TOKEN_FILE.is_file():
        token = TOKEN_FILE.read_text().strip()
    return token


def _since_day(now: float) -> str:
    return (datetime.fromtimestamp(now, VN) - timedelta(days=DAYS_BACK - 1)).strftime(
        "%Y-%m-%d"
    )


def sync(
    rt_call: Callable[[str, dict], object],
    state_file: Path,
    log: Callable[..., None],
    repo_for: Callable[[Optional[dict]], Optional[Path]],
    machine: str,
    hub_url: str,
    force: bool = False,
    send: Callable[[str, str, str, list[dict]], int] = post,
) -> int:
    """At most hourly: pushes the last days' session usage. Returns the rows the hub stored (0 when off)."""
    state = json.loads(state_file.read_text()) if state_file.is_file() else {}
    if not force and time.time() - state.get("_checked", 0) < EVERY_SECONDS:
        return 0
    state["_checked"] = time.time()
    state_file.parent.mkdir(parents=True, exist_ok=True)
    state_file.write_text(json.dumps(state))
    token = ingest_token()
    if not token:
        log("ai_usage_push_off", reason="no RT_INGEST_TOKEN and no ingest-token file")
        return 0
    now = time.time()
    roots = {}
    for project in rt_call("list_projects", {}) or []:  # type: ignore[union-attr]
        root = repo_for(project)
        if root is not None:
            roots[project["id"]] = root
    records = collect(transcripts(now - DAYS_BACK * 86400), roots, _since_day(now))
    stored = send(hub_url, token, machine, records) if records else 0
    log("ai_usage_pushed", rows=stored)
    return stored


def main() -> None:
    try:
        url = hub_url()
    except HubUnknown as error:
        raise SystemExit(str(error)) from None
    if "--cloud" in sys.argv[1:] or os.environ.get("RT_CLOUD_PUSH") == "1":
        try:
            summary = cloud_push(
                url,
                CLOUD_DIR / "token",
                CLOUD_DIR / "requests",
                DISPATCH_FILE,
                time.time(),
            )
        except urllib.error.HTTPError as error:
            raise SystemExit(f"hub answered {error.code} {error.reason}") from None
        except urllib.error.URLError as error:
            raise SystemExit(f"hub unreachable: {error.reason}") from None
        print(json.dumps(summary))
        return
    token = ingest_token()
    if not token:
        raise SystemExit("RT_INGEST_TOKEN is not set")
    project = os.environ.get("RT_PROJECT_ID") or None
    machine = os.environ.get("RT_MACHINE_NAME") or os.uname().nodename
    records = collect(
        transcripts(time.time() - DAYS_BACK * 86400), {}, _since_day(time.time())
    )
    for record in records:
        record["project_id"] = record["project_id"] or project
    print(json.dumps({"rows": post(url, token, machine, records) if records else 0}))


if __name__ == "__main__":
    main()
