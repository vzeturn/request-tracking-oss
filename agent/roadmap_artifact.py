"""Keeps the shareable roadmap artifact on claude.ai in step with the hub's live roadmap (RT-0562).

The artifact cannot reach the hub itself (its page may load nothing from other hosts), so a Claude run with the
Artifact tool writes the hub's roadmap document (roadmap_artifact_doc) to the artifact's database (roadmap/live). Since
RT-0567 the hub decides when: this machine writes a change first; one it leaves unwritten (machine off) goes to the
cloud routine "RT roadmap artifact sync", which the hub wakes. The page shows who wrote it and when.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path
from typing import Callable

ARTIFACT_URL = "https://claude.ai/code/artifact/00000000-0000-0000-0000-000000000000"
COLLECTION = "roadmap"
DOC_ID = "live"
# At most one push in this many seconds, even when the roadmap changes every round.
EVERY_SECONDS = 1800
MODEL = "claude-haiku-5-5"
RUN_TIMEOUT = 240
# The Artifact tool is offered only on the IDE/desktop surfaces, not to a bare CLI run started by launchd, so the
# push run identifies as the VS Code extension the owner works in (where this artifact is published from).
PUSH_ENV = {"CLAUDE_CODE_ENTRYPOINT": "claude-vscode"}


def prompt(file_path: Path) -> str:
    return (
        f'Write the JSON file "{file_path}" as document "{DOC_ID}" of collection "{COLLECTION}" in the database of the '
        f'artifact "{ARTIFACT_URL}", replacing it: one call, either the Artifact tool with action "write_db", '
        'db_op "set", or the ArtifactData tool with its set operation, whichever this session offers, passing '
        "file_path rather than reading the file. If the document already exists the write needs its current version: "
        "get the document first and pass that version as if_version (retry once on version_mismatch). "
        "Do not publish or do anything else. "
        "Then answer with the single word OK if the write succeeded, otherwise FAIL followed by the error text."
    )


def push(claude: str, file_path: Path) -> tuple[bool, str]:
    """One headless run allowed only the Artifact tool; True when it reports the write went through."""
    done = subprocess.run(
        [
            claude,
            "-p",
            prompt(file_path),
            "--model",
            MODEL,
            # Only the artifact tools (plus Read, which a write from file_path needs) exist in this run, and their
            # database write is pre-approved (a headless run cannot answer the approval prompt); no MCP servers load.
            "--tools",
            "Artifact,ArtifactData,Read",
            "--permission-mode",
            "bypassPermissions",
            "--strict-mcp-config",
            "--output-format",
            "json",
        ],
        capture_output=True,
        text=True,
        timeout=RUN_TIMEOUT,
        cwd=str(file_path.parent),
        env={**os.environ, **PUSH_ENV},
    )
    if done.returncode != 0:
        return (
            False,
            f"exit {done.returncode}: {(done.stderr or done.stdout).strip()[:300]}",
        )
    try:
        answer = str(json.loads(done.stdout).get("result", "")).strip()
    except json.JSONDecodeError:
        answer = done.stdout.strip()
    return answer.upper().startswith("OK"), answer[:300]


def sync(
    rt_call: Callable[[str, dict], object],
    state_file: Path,
    log: Callable[..., None],
    claude: str,
    now: float | None = None,
    pusher: Callable[[str, Path], tuple[bool, str]] = push,
) -> bool:
    """Writes the hub's roadmap document when the artifact does not show it yet; True when a write went through.

    The hub builds the document and remembers what the artifact shows (RT-0567), so this machine and the cloud
    routine never write the same change twice: whoever writes it acknowledges the digest.
    """
    now = time.time() if now is None else now
    state = json.loads(state_file.read_text()) if state_file.exists() else {}
    fails = int(state.get("fails", 0))
    # A push that keeps failing (artifact deleted, no access) backs off 2x per failure up to 16 h: each try costs a Haiku run.
    wait = EVERY_SECONDS * (2 ** min(fails, 5))
    if now - float(state.get("attempted_at", 0)) < wait:
        return False
    answer = rt_call("roadmap_artifact_doc", {"source": "imac"})
    if not isinstance(answer, dict) or not isinstance(answer.get("doc"), dict):
        raise ValueError(f"roadmap_artifact_doc returned {type(answer).__name__}")
    if not answer.get("changed"):
        return False
    state_file.parent.mkdir(parents=True, exist_ok=True)
    data_file = state_file.with_name("roadmap_live.json")
    data_file.write_text(json.dumps(answer["doc"], ensure_ascii=False))
    ok, said = pusher(claude, data_file)
    state["attempted_at"] = now
    state["fails"] = 0 if ok else fails + 1
    state_file.write_text(json.dumps(state))
    ack = {"digest": answer["digest"], "ok": ok, "source": "imac"}
    if not ok:
        ack["error"] = said
    rt_call("roadmap_artifact_ack", ack)
    if ok:
        log(
            "roadmap_artifact_pushed",
            done=answer["doc"].get("done"),
            total=answer["doc"].get("total"),
        )
    else:
        log("roadmap_artifact_push_failed", answer=said)
    return ok
