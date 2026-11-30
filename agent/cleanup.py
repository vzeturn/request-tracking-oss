"""Deep clean-up of the worker Mac, started by machine.tick in a niced child process (RT-0160, ADR 0025).

Only what can be rebuilt or is plainly finished goes: Docker build cache, dangling images and anonymous volumes,
long-stopped small containers, idle dev stacks nobody works on (stopped, not removed), old Go/Xcode/npx build caches,
old scratch files, worktrees whose branch is merged and that hold nothing but build output, agent leftovers at the top
of ~/Projects (moved to the Trash), and an oversized watcher log. Every step logs what it freed; one failing step never
stops the others. Run by hand: python3 agent/cleanup.py --deep
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import isolation  # noqa: E402
import machine  # noqa: E402 - sits next to this file

HOME = Path.home()
PROJECTS = Path(os.environ.get("RT_WATCH_PROJECTS", str(HOME / "Projects")))
LOG_FILE = Path(
    os.environ.get("RT_WATCH_LOG", str(HOME / "Library" / "Logs" / "rt-watcher.log"))
)
DAY = 86400.0
LOG_MAX_BYTES = 20 * 2**20
BIG_CONTAINER = (
    2**30
)  # a stopped container holding more than this may hold data someone wants: reported, kept
# Ignored paths a merged worktree may hold and still be removed: all rebuilt by a build or an install.
REGENERABLE = {
    "node_modules", "bin", "obj", "dist", "build", "out", ".next", ".turbo", ".wrangler", "target", "coverage",
    "test-results", "playwright-report", "blob-report", "__pycache__", ".venv", ".pytest_cache", ".svelte-kit",
    ".dart_tool", ".gradle", ".parcel-cache", ".vite", "storybook-static", ".cache", "tmp", ".ruff_cache",
    ".mypy_cache", ".gates-cache.json", "coverage.out", ".eslintcache", ".flutter-plugins", ".flutter-plugins-dependencies",
}  # fmt: skip
REGENERABLE_SUFFIXES = (".tsbuildinfo", ".log")
JUNK = re.compile(r".+\.log$|.+-(pr|review|report|notes)\.md$")


def log(event: str, **fields: object) -> None:
    print(
        json.dumps(
            {"at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "event": event, **fields},
            ensure_ascii=False,
        ),
        flush=True,
    )


def run(
    args: list[str], timeout: float = 120, cwd: Path | None = None
) -> subprocess.CompletedProcess:
    return subprocess.run(
        args, capture_output=True, text=True, timeout=timeout, cwd=cwd
    )


def delete_older(
    root: Path, days: float, now: float, remove_dirs: bool = True
) -> tuple[int, int]:
    """Deletes files under `root` not modified for `days`; empty folders too unless `remove_dirs` is off."""
    files = freed = 0
    cutoff = now - days * DAY
    if not root.is_dir():
        return 0, 0
    for folder, dirs, names in os.walk(root, topdown=False):
        for name in names:
            path = Path(folder, name)
            try:
                st = path.lstat()
                if st.st_mtime < cutoff:
                    path.unlink()
                    files, freed = files + 1, freed + st.st_size
            except OSError:
                continue  # in use or gone already: next time
        if remove_dirs and Path(folder) != root:
            try:
                if (
                    Path(folder).stat().st_mtime < cutoff
                ):  # a fresh empty folder may be a live session's scratchpad
                    Path(folder).rmdir()  # only succeeds when empty
            except OSError:
                pass
    return files, freed


def remove_old_children(root: Path, days: float, now: float) -> tuple[int, int]:
    """Removes whole sub-folders of `root` untouched for `days` (Xcode DerivedData, npx installs)."""
    count = freed = 0
    if not root.is_dir():
        return 0, 0
    for child in root.iterdir():
        try:
            if (
                child.is_dir()
                and not child.is_symlink()
                and child.stat().st_mtime < now - days * DAY
            ):
                size = sum(
                    f.stat().st_size
                    for f in child.rglob("*")
                    if f.is_file() and not f.is_symlink()
                )
                shutil.rmtree(child)
                count, freed = count + 1, freed + size
        except OSError:
            continue
    return count, freed


def gb(n: float) -> float:
    return round(n / 1e9, 2)


def docker_clean(now: float) -> dict:
    if (
        not shutil.which("docker")
        or run(["docker", "info", "--format", "{{.ServerVersion}}"], 20).returncode
    ):
        return {"skipped": "docker not running"}
    reclaimed = {}
    for name, args in (
        ("build_cache", ["builder", "prune", "-f", "--filter", "until=72h"]),
        ("dangling_images", ["image", "prune", "-f"]),
        ("anonymous_volumes", ["volume", "prune", "-f"]),
    ):
        found = re.search(
            r"Total reclaimed space:\s*(\S+)", run(["docker", *args], 900).stdout
        )
        reclaimed[name] = found.group(1) if found else "0B"
    removed, kept, stopped = [], [], []
    exited = run(["docker", "ps", "-aq", "--filter", "status=exited"]).stdout.split()
    for c in (
        json.loads(run(["docker", "inspect", "--size", *exited]).stdout or "[]")
        if exited
        else []
    ):
        name = c["Name"].lstrip("/")
        if now - _docker_time(c["State"]["FinishedAt"]) < 7 * DAY:
            continue
        if (c.get("SizeRw") or 0) > BIG_CONTAINER:
            kept.append(f"{name} {gb(c['SizeRw'])}GB")
        elif run(["docker", "rm", c["Id"]]).returncode == 0:
            removed.append(name)
    running = run(["docker", "ps", "-q"]).stdout.split()
    cwds = machine.live_cwds()
    busy = _busy_containers(running)
    for c in (
        json.loads(run(["docker", "inspect", *running]).stdout or "[]")
        if running
        else []
    ):
        folder = (c["Config"].get("Labels") or {}).get(
            "com.docker.compose.project.working_dir"
        )
        if (
            not folder
            or now - _docker_time(c["State"]["StartedAt"]) < 12 * 3600
            or c["Id"][:12] in busy
        ):
            continue
        if machine.in_use(_repo_of(Path(folder)), cwds):
            continue
        if run(["docker", "stop", c["Id"]], 120).returncode == 0:
            stopped.append(c["Name"].lstrip("/"))
    return {
        "reclaimed": reclaimed,
        "removed": removed,
        "stopped_idle": stopped,
        "kept_large_stopped": kept,
    }


def _docker_time(text: str) -> float:
    try:
        return (
            datetime.fromisoformat(text[:19]).replace(tzinfo=timezone.utc).timestamp()
        )
    except ValueError:
        return time.time()  # unknown: treat as just now, so nothing is touched


def _busy_containers(ids: list[str]) -> set[str]:
    """Containers using more than 1% CPU right now."""
    if not ids:
        return set()
    out = run(
        ["docker", "stats", "--no-stream", "--format", "{{.ID}} {{.CPUPerc}}", *ids], 60
    ).stdout
    busy = set()
    for line in out.splitlines():
        cid, _, cpu = line.partition(" ")
        try:
            if float(cpu.strip().rstrip("%")) > 1.0:
                busy.add(cid[:12])
        except ValueError:
            busy.add(cid[:12])
    return busy


def _repo_of(folder: Path) -> Path:
    for path in (folder, *folder.parents):
        if (path / ".git").exists():
            return path
    return folder


def caches(now: float) -> dict:
    gocache = Path(
        os.environ.get("GOCACHE") or HOME / "Library" / "Caches" / "go-build"
    )
    go_files, go_freed = delete_older(
        gocache, 7, now, remove_dirs=False
    )  # Go expects its 256 sub-folders
    dd, dd_freed = remove_old_children(
        HOME / "Library" / "Developer" / "Xcode" / "DerivedData", 14, now
    )
    npx, npx_freed = remove_old_children(HOME / ".npm" / "_npx", 14, now)
    tmp_files, tmp_freed = delete_older(
        Path(f"/private/tmp/claude-{os.getuid()}"), 3, now
    )
    if shutil.which("xcrun"):
        run(["xcrun", "simctl", "delete", "unavailable"], 300)
    return {
        "go_build_gb": gb(go_freed), "go_files": go_files, "derived_data_gb": gb(dd_freed), "derived_data": dd,
        "npx_gb": gb(npx_freed), "npx": npx, "claude_tmp_gb": gb(tmp_freed), "claude_tmp_files": tmp_files,
    }  # fmt: skip


def pnpm_store(now: float) -> dict:
    state = machine.load_state()
    if now - float(state.get("last_pnpm_prune", 0)) < 7 * DAY or not shutil.which(
        "pnpm"
    ):
        return {"skipped": "weekly"}
    done = run(["pnpm", "store", "prune"], 1800)
    state = machine.load_state()
    state["last_pnpm_prune"] = now
    machine.save_state(state)
    return {
        "ok": done.returncode == 0,
        "tail": (done.stdout or done.stderr).strip().splitlines()[-1:],
    }


def worktree_blocks(repo: Path) -> list[dict]:
    blocks, current = [], {}
    for line in run(
        ["git", "-C", str(repo), "worktree", "list", "--porcelain"]
    ).stdout.splitlines() + [""]:
        if not line:
            if current:
                blocks.append(current)
            current = {}
            continue
        key, _, value = line.partition(" ")
        current[key] = value or True
    return blocks


def only_build_output(status: str) -> bool:
    """`git status --porcelain --ignored` shows no change and only rebuildable ignored paths."""
    for line in status.splitlines():
        if not line.startswith("!! "):
            return False
        path = Path(line[3:].rstrip("/"))
        if not any(
            part in REGENERABLE for part in path.parts
        ) and not path.name.endswith(REGENERABLE_SUFFIXES):
            return False  # e.g. .env or deploy/secrets: may exist nowhere else
    return True


def merged(repo: Path, sha: str) -> bool:
    for base in ("master", "main", "origin/master", "origin/main"):
        if run(
            ["git", "-C", str(repo), "rev-parse", "--verify", "-q", base]
        ).returncode:
            continue
        if (
            run(
                ["git", "-C", str(repo), "merge-base", "--is-ancestor", sha, base]
            ).returncode
            == 0
        ):
            return True
    return False


def worktrees(now: float, roots: list[Path] | None = None) -> dict:
    removed, kept = [], 0
    cwds = machine.live_cwds()
    repos = (
        roots
        if roots is not None
        else [p for p in sorted(PROJECTS.iterdir()) if (p / ".git").is_dir()]
    )
    for repo in repos:
        run(["git", "-C", str(repo), "worktree", "prune"])
        for wt in worktree_blocks(repo)[1:]:
            path = Path(str(wt.get("worktree", "")))
            if (
                wt.get("locked")
                or wt.get("bare")
                or not path.is_dir()
                or machine.in_use(path, cwds)
            ):
                kept += 1
                continue
            last = float(
                run(
                    ["git", "-C", str(path), "log", "-1", "--format=%ct"]
                ).stdout.strip()
                or now
            )
            status = run(
                ["git", "-C", str(path), "status", "--porcelain", "--ignored"]
            ).stdout
            if (
                now - max(last, path.stat().st_mtime) < DAY
                or not only_build_output(status)
                or not merged(repo, str(wt["HEAD"]))
            ):
                kept += 1
                continue
            if run(
                ["git", "-C", str(repo), "worktree", "remove", "--force", str(path)],
                600,
            ).returncode:
                kept += 1
                continue
            branch = str(wt.get("branch", "")).removeprefix("refs/heads/")
            if branch:
                run(
                    ["git", "-C", str(repo), "branch", "-d", branch]
                )  # refuses unless merged; a failure keeps it
            removed.append(f"{repo.name}:{path.name}")
    return {"removed": removed, "kept": kept}


def projects_junk(now: float) -> dict:
    """Agent leftovers (gate logs, PR drafts) at the top of ~/Projects, a week old: moved to the Trash."""
    moved = []
    trash = HOME / ".Trash" / f"rt-watcher-{time.strftime('%Y%m%d')}"
    for path in sorted(PROJECTS.iterdir()) if PROJECTS.is_dir() else []:
        if (
            path.is_file()
            and JUNK.match(path.name)
            and path.stat().st_mtime < now - 7 * DAY
        ):
            trash.mkdir(parents=True, exist_ok=True)
            shutil.move(str(path), trash / path.name)
            moved.append(path.name)
    return {"moved_to_trash": len(moved)}


def rotate_log() -> dict:
    """launchd keeps the log open, so it is copied aside and truncated in place."""
    if not LOG_FILE.exists() or LOG_FILE.stat().st_size < LOG_MAX_BYTES:
        return {"skipped": "small"}
    size = LOG_FILE.stat().st_size
    shutil.copyfile(LOG_FILE, LOG_FILE.with_name(LOG_FILE.name + ".1"))
    with open(LOG_FILE, "r+") as f:
        f.truncate(0)
    return {"rotated_mb": round(size / 2**20)}


def isolation_sweep() -> dict:
    """Reclaims port blocks of owners that died without release (Orca F6)."""
    with isolation.locked() as state:
        dead = [k for k, v in state.items() if not isolation.alive(int(v["pid"]))]
        for k in dead:
            del state[k]
    return {"reclaimed": len(dead)}


def deep() -> None:
    now = time.time()
    before = machine.health(machine.processes())
    steps = [
        ("docker", lambda: docker_clean(now)),
        ("caches", lambda: caches(now)),
        ("pnpm_store", lambda: pnpm_store(now)),
        ("worktrees", lambda: worktrees(now)),
        ("projects_junk", lambda: projects_junk(now)),
        ("isolation", isolation_sweep),
        ("watcher_log", rotate_log),
    ]
    for name, step in steps:
        try:
            log("housekeeping_step", step=name, **step())
        except Exception as error:  # noqa: BLE001 - logged in full; the other steps still run
            log(
                "housekeeping_failed",
                step=name,
                error=f"{type(error).__name__}: {error}",
            )
    after = machine.health(machine.processes())
    log(
        "housekeeping_done",
        free_gb_before=before["free_gb"],
        **after,
        seconds=round(time.time() - now),
    )


if __name__ == "__main__":
    if "--deep" in sys.argv:
        deep()
