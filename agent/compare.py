"""Compare mode on the iMac watcher (RT-1538, Orca F4, ADR 0166): one brief, 2-3 model variants, the best one kept.

Off unless the hub's list_requests carries a `compare` hint on the request, which it does only while the hub setting
orca_f4_enabled is on (default off, with an expiry) and the owner or hub AI opted that request in. Without a hint the
watcher starts one session as before.

With a hint, on the request's first start: claim() enforces the hub's daily cap (one compare a UTC day by default) and
never compares a request twice; start() makes one git worktree and branch per variant from the repository's origin HEAD
and hands each to a launcher with the same brief plus the compare rules (no RT writes, commit on the branch, write
RESULT_FILE). sweep(), every watcher round, finishes a run once every variant wrote its result or the timeout passed:
a variant without a usable result counts as failed and never blocks the others. The hub ranks the run
(report_compare), the comparison goes on the request as an internal comment naming the winner's branch, the ledger row
is appended to the model-value ledger, and the losers' worktrees and branches are removed. The request then starts
normally and its lead session continues from the winner's branch.

The hub also gets the variant the current routing would have run (baseline), so each ledger row says "F4 win: yes|no|n/a"
(ADR 0166). `python3 agent/compare.py` prints the ledger's compare rows and wins: the keep-or-remove check.
"""

from __future__ import annotations

import fcntl
import json
import os
import subprocess
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

MODELS = {"sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5"}
EFFORTS = ("low", "medium", "high", "xhigh")
MIN_VARIANTS, MAX_VARIANTS, MAX_CAP = 2, 3, 3
RESULT_FILE = ".rt-compare.json"

Variant = tuple[str, str, str]  # (label "model/effort", model id, effort)
Log = Callable[..., None]


def state_dir() -> Path:
    return Path(
        os.environ.get(
            "RT_WATCH_COMPARE_DIR", str(Path.home() / ".rt-watcher" / "compare")
        )
    )


def ledger_path() -> Path:
    return Path(
        os.environ.get(
            "RT_WATCH_MODEL_LEDGER",
            str(Path.home() / ".claude" / "docs" / "model-value-ledger.md"),
        )
    )


def timeout_s() -> int:
    return int(os.environ.get("RT_WATCH_COMPARE_TIMEOUT", str(3 * 3600)))


def variants_of(request: dict) -> list[Variant]:
    """The hub's compare variants as runnable (label, model id, effort); [] when there is no valid hint."""
    hint = request.get("compare")
    if request.get("fable_route") or not isinstance(hint, dict):
        return []  # critical work keeps its mandatory Fable run
    raw = hint.get("variants")
    if not isinstance(raw, list) or not MIN_VARIANTS <= len(raw) <= MAX_VARIANTS:
        return []
    out: list[Variant] = []
    for label in raw:
        model, _, effort = str(label).partition("/")
        if (
            model not in MODELS
            or effort not in EFFORTS
            or any(v[0] == label for v in out)
        ):
            return []
        out.append((str(label), MODELS[model], effort))
    return out


def label_of(model: str, effort: str) -> str:
    """The variant label ("opus/high") of a model id and effort; a model compare mode does not run keeps its id."""
    name = next((k for k, v in MODELS.items() if v == model), model)
    return f"{name}/{effort}"


def cap_of(request: dict) -> int:
    hint = request.get("compare") or {}
    try:
        cap = int(hint.get("daily_cap", 1))
    except (TypeError, ValueError):
        cap = 1
    return min(MAX_CAP, max(1, cap))


@contextmanager
def _state() -> Iterator[dict]:
    """The run records under an exclusive lock; written back when the block ends without an error."""
    folder = state_dir()
    folder.mkdir(parents=True, exist_ok=True)
    with open(folder / "runs.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = folder / "runs.json"
        data = json.loads(path.read_text()) if path.exists() else {}
        data.setdefault("runs", {})
        yield data
        path.write_text(json.dumps(data, indent=1))


def _day(now: float) -> str:
    return datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-%d")


def claim(request_id: int, cap: int, now: float) -> bool:
    """Takes today's compare slot for the request: False when it was compared before or the day's cap is used."""
    with _state() as data:
        runs = data["runs"]
        if str(request_id) in runs:
            return False
        if sum(1 for r in runs.values() if r.get("day") == _day(now)) >= cap:
            return False
        runs[str(request_id)] = {
            "day": _day(now),
            "started": now,
            "entries": [],
            "done": False,
        }
        return True


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def _base(repo: Path) -> str:
    for ref in ("origin/HEAD", "HEAD"):
        try:
            return _git(repo, "rev-parse", "--verify", "--quiet", ref)
        except subprocess.CalledProcessError:
            continue
    raise RuntimeError(f"no base commit in {repo}")


def brief_suffix(code: str, label: str, index: int, total: int, branch: str) -> str:
    return (
        f"\n\nCOMPARE MODE (Orca F4): you are variant {index + 1} of {total} ({label}) for {code}; the others work the same "
        f"brief in their own worktrees and the hub keeps the best. These rules override the hand-off above: work only in this "
        f"worktree on branch {branch}; do not call RT write tools (start_work, add_task, log_work, set_waiting, add_comment, "
        f"deliver); do not push, merge or deploy. Commit your change on {branch}. Then run the tests for what you changed and "
        f'write {RESULT_FILE} at the worktree root: {{"tests_green": true|false, "tests": "<command and result line>", '
        f'"cost_usd": <number or null>}}. Then stop.'
    )


def start(
    request: dict,
    repo: Path,
    variants: list[Variant],
    now: float,
    launch: Callable[[dict, str], None],
    baseline: str = "",
) -> list[dict]:
    """One worktree + branch per variant from the base, each launched with its brief; a variant that cannot start is failed.
    baseline: the variant label the current routing would have run, kept for the hub's win verdict."""
    code = request["code"]
    base = _base(repo)
    entries = []
    for index, (label, model, effort) in enumerate(variants):
        branch = f"compare/{code.lower()}-{index + 1}"
        path = repo.parent / f"{repo.name}-cmp-{code.lower()}-{index + 1}"
        entry = {
            "variant": label,
            "model": model,
            "effort": effort,
            "branch": branch,
            "path": str(path),
            "base": base,
        }
        try:
            _git(repo, "worktree", "add", "-q", "-b", branch, str(path), base)
            launch(entry, brief_suffix(code, label, index, len(variants), branch))
        except (subprocess.CalledProcessError, OSError) as error:
            entry["failed"] = f"start failed: {error}"[:200]
        entries.append(entry)
    with _state() as data:
        run = data["runs"].setdefault(
            str(request["id"]), {"day": _day(now), "done": False}
        )
        run.update(
            {
                "started": now,
                "entries": entries,
                "code": code,
                "repo": str(repo),
                "baseline": baseline,
            }
        )
    return entries


def active(request_id: int) -> bool:
    """A compare of the request is under way (claimed, not finished): no other session is started for it."""
    if not (state_dir() / "runs.json").exists():
        return False  # nothing was ever compared on this machine: no state is created while the feature is unused
    with _state() as data:
        run = data["runs"].get(str(request_id))
        return bool(run) and not run.get("done")


def abandon(request_id: int, now: float) -> None:
    """A compare that could not start: closed, so the request runs as one session and is never compared again."""
    with _state() as data:
        data["runs"].setdefault(str(request_id), {"day": _day(now)}).update(
            {"done": True, "abandoned": now}
        )


def begin(
    request: dict,
    repo: Path,
    now: float,
    launch: Callable[[dict, str], None],
    log: Log,
    baseline: str = "",
) -> bool:
    """The watcher's hook on a first start: True when the request is (or already was) handed to its compare variants."""
    if active(request["id"]):
        return True  # its variants are still at work
    variants = variants_of(request)
    if not variants or not claim(request["id"], cap_of(request), now):
        return False
    try:
        start(request, repo, variants, now, launch, baseline)
    except (RuntimeError, subprocess.CalledProcessError, OSError) as error:
        abandon(request["id"], now)
        log("compare_start_failed", request=request["code"], error=str(error)[:300])
        return False
    log("compare_started", request=request["code"], variants=[v[0] for v in variants])
    return True


def _result(entry: dict, started: float, now: float) -> dict:
    """What a variant reports to the hub; missing or unreadable output = failed, never an exception."""
    out = {
        "variant": entry["variant"],
        "tests_green": False,
        "diff_lines": 0,
        "cost_usd": 0.0,
        "seconds": max(0.0, now - started),
    }
    if entry.get("failed"):
        return {**out, "failed": entry["failed"]}
    path = Path(entry["path"])
    result = path / RESULT_FILE
    if not result.exists():
        return {**out, "failed": "no result before the timeout"}
    try:
        reported = json.loads(result.read_text())
        numstat = _git(path, "diff", "--numstat", entry["base"])
    except (OSError, json.JSONDecodeError, subprocess.CalledProcessError) as error:
        return {**out, "failed": f"unreadable result: {error}"[:200]}
    lines = 0
    for row in numstat.splitlines():
        added, removed, _ = (row.split("\t") + ["", "", ""])[:3]
        lines += (int(added) if added.isdigit() else 0) + (
            int(removed) if removed.isdigit() else 0
        )
    cost = reported.get("cost_usd")
    return {
        **out,
        "tests_green": reported.get("tests_green") is True,
        "diff_lines": lines,
        "cost_usd": float(cost)
        if isinstance(cost, (int, float)) and cost >= 0
        else 0.0,
        "seconds": max(0.0, result.stat().st_mtime - started),
    }


def _due(run: dict, now: float) -> bool:
    live = [e for e in run.get("entries", []) if not e.get("failed")]
    all_in = all((Path(e["path"]) / RESULT_FILE).exists() for e in live)
    return bool(run.get("entries")) and (
        all_in or now - run.get("started", now) > timeout_s()
    )


def _finish(
    request_id: int,
    run: dict,
    rt_call: Callable[[str, dict], object],
    now: float,
    log: Log,
) -> None:
    results = [_result(e, run["started"], now) for e in run["entries"]]
    report: dict = {"id": request_id, "results": results}
    if run.get("baseline"):
        report["baseline"] = run["baseline"]
    answer = rt_call("report_compare", report)
    if not isinstance(answer, dict) or not isinstance(answer.get("winner"), dict):
        raise TypeError(f"report_compare gave no winner: {answer!r}"[:300])
    winner = next(
        e for e in run["entries"] if e["variant"] == answer["winner"].get("variant")
    )
    rt_call(
        "add_comment",
        {
            "id": request_id,
            "internal": True,
            "body": (
                f"So sánh mô hình (Orca F4) xong: biến thể thắng {winner['variant']}, nhánh {winner['branch']} tại "
                f"{winner['path']}. Phiên chính làm tiếp từ nhánh này (xem lại, chạy test, bàn giao); nhánh thua đã xoá.\n\n"
                f"{answer.get('table', '')}"
            ),
        },
    )
    with open(ledger_path(), "a") as ledger:
        ledger.write(str(answer.get("ledger_row", "")).strip() + "\n")
    _discard(Path(run["repo"]), [e for e in run["entries"] if e is not winner], log)


def _discard(repo: Path, losers: list[dict], log: Log) -> None:
    """Removes the losers' worktrees and branches. The outcome is already recorded, so a failure is logged, not retried."""
    for entry in losers:
        try:
            if Path(entry["path"]).exists():
                _git(repo, "worktree", "remove", "--force", entry["path"])
            if _git(repo, "branch", "--list", entry["branch"]):
                _git(repo, "branch", "-D", entry["branch"])
        except subprocess.CalledProcessError as error:
            log(
                "compare_cleanup_failed",
                branch=entry["branch"],
                error=(error.stderr or str(error))[:300],
            )


def sweep(rt_call: Callable[[str, dict], object], now: float, log: Log) -> list[int]:
    """Finishes the compare runs that are due; returns their request ids. A failure is logged and retried next round."""
    finished = []
    with _state() as data:
        for key, run in data["runs"].items():
            if run.get("done") or not _due(run, now):
                continue
            try:
                _finish(int(key), run, rt_call, now, log)
            except (
                RuntimeError,
                TypeError,
                OSError,
                subprocess.SubprocessError,
                StopIteration,
                KeyError,
            ) as error:
                log(
                    "compare_finish_failed",
                    request=run.get("code", key),
                    error=str(error)[:300],
                )
                continue
            run.update({"done": True, "finished": now})
            finished.append(int(key))
            log("compare_finished", request=run.get("code", key))
    return finished


def verdict(ledger: Path) -> dict:
    """ADR 0166 removal condition: how many compare rows the ledger holds and how many were wins (F4 stays with one)."""
    try:
        lines = ledger.read_text().splitlines()
    except FileNotFoundError:
        return {"compares": 0, "wins": 0}
    rows = [line for line in lines if "Compare mode (Orca F4)" in line]
    return {"compares": len(rows), "wins": sum("F4 win: yes" in row for row in rows)}


if __name__ == "__main__":
    print(json.dumps({"ledger": str(ledger_path()), **verdict(ledger_path())}))
