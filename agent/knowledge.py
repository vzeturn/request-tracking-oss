"""Keeps Request Tracking's picture of every project's codebase current (ADR 0017).

For each active project with a repo_path, a snapshot of the repository (its CLAUDE.md, README, latest CHANGELOG, ADR
titles, top of the tree and recent history) is pushed with update_project_knowledge whenever HEAD moves or the project's map has a new version; the snapshot also lists which of the map's expected terms the
watcher found in the source files (the hub cannot read code itself). The pre-review
reads it to classify, prioritise and estimate requests from the real product. Nothing secret-looking leaves the machine.
"""

from __future__ import annotations

import json
import re
import subprocess
import time
from pathlib import Path
from typing import Callable

SNAPSHOT_MAX = 28_000
EVERY_SECONDS = 3600
SKIP_DIRS = {
    ".git",
    "node_modules",
    "bin",
    "obj",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".turbo",
    ".wrangler",
    "coverage",
    "vendor",
    "packages",
    ".idea",
    ".vscode",
    "deploy",
    "secrets",
    ".dart_tool",
    "Pods",
}
SECRET = re.compile(
    r"(?i)(sk-[a-z0-9_-]{16,}|ghp_[a-z0-9]{20,}|xox[abp]-[a-z0-9-]+|AKIA[0-9A-Z]{16}|eyJ[a-zA-Z0-9_-]{20,}\.[a-zA-Z0-9_-]+"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[=:]\s*\S+)"
)
HOME_PATH = re.compile(r"/Users/[^/\s]+")


def redact(text: str) -> str:
    return HOME_PATH.sub("~", SECRET.sub("[redacted]", text))


def _git(repo: Path, *args: str) -> str:
    done = subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True, timeout=30
    )
    if done.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {done.stderr.strip()[:200]}")
    return done.stdout


def _read(path: Path, limit: int) -> str:
    try:
        text = path.read_text(errors="replace")
    except OSError:
        return ""
    return text if len(text) <= limit else text[:limit] + "\n…"


def _first(repo: Path, names: list[str]) -> Path | None:
    return next((repo / name for name in names if (repo / name).is_file()), None)


def _tree(repo: Path, depth: int = 2, limit: int = 160) -> list[str]:
    lines: list[str] = []

    def walk(folder: Path, level: int) -> None:
        try:
            children = sorted(
                p
                for p in folder.iterdir()
                if not p.name.startswith(".") and p.name not in SKIP_DIRS
            )
        except OSError:
            return
        for child in children:
            if len(lines) >= limit:
                return
            if child.is_dir():
                count = (
                    sum(1 for _ in child.rglob("*") if _.is_file())
                    if level == depth
                    else None
                )
                lines.append(
                    f"{'  ' * (level - 1)}{child.name}/"
                    + (f" ({count} files)" if count is not None else "")
                )
                if level < depth:
                    walk(child, level + 1)
            elif level == 1:
                lines.append(child.name)

    walk(repo, 1)
    return lines


def _adrs(repo: Path) -> list[str]:
    for folder in ("docs/adr", "docs/adrs", "adr", "docs/decisions"):
        found = sorted((repo / folder).glob("*.md")) if (repo / folder).is_dir() else []
        if found:
            titles = []
            for path in found[-60:]:
                head = next(
                    (
                        line
                        for line in _read(path, 2000).splitlines()
                        if line.startswith("#")
                    ),
                    path.stem,
                )
                titles.append(f"- {head.lstrip('# ').strip()}")
            return titles
    return []


CODE_SUFFIXES = {
    ".rs", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".go", ".cs", ".java", ".kt", ".swift",
    ".sql", ".toml", ".json", ".yaml", ".yml", ".sh", ".ps1", ".dart", ".rb", ".php", ".c", ".h",
    ".cpp", ".hpp", ".vue", ".svelte",
}
CODE_FILE_MAX = 400_000
TERMS_MAX = 6_000


def _code_files(repo: Path) -> list[Path]:
    """Tracked source files worth scanning (git ls-files keeps build output and vendored trees out)."""
    names = _git(repo, "ls-files", "-z").split("\0")
    files = []
    for name in names:
        path = repo / name
        if (
            name
            and path.suffix.lower() in CODE_SUFFIXES
            and not SKIP_DIRS.intersection(path.relative_to(repo).parts[:-1])
        ):
            files.append(path)
    return files


def verified_terms(repo: Path, terms: list[str]) -> list[str]:
    """The terms (case-insensitive) that really occur in the repository's source files, in the given order.

    The hub grades a project map against the snapshot, and the snapshot holds no source text; the watcher reads the code
    here and reports only which of the map's expected terms it found, so a map cannot score by quoting itself.
    """
    wanted = {" ".join(t.lower().split()): t for t in dict.fromkeys(t.strip() for t in terms) if t}
    found: set[str] = set()
    for path in _code_files(repo):
        if len(found) == len(wanted):
            break
        try:
            if path.stat().st_size > CODE_FILE_MAX:
                continue
            text = " ".join(path.read_text(errors="replace").lower().split())
        except OSError:
            continue
        found.update(term for term in wanted if term not in found and term in text)
    return [wanted[term] for term in wanted if term in found]


def map_terms(map_answer: object) -> tuple[int, list[str]]:
    """(map version, every expected term of its questions) from a get_project_map answer; (0, []) without a map."""
    stored = (map_answer or {}).get("map") if isinstance(map_answer, dict) else None
    if not isinstance(stored, dict):
        return 0, []
    questions = (stored.get("map") or {}).get("questions") or []
    terms = [str(e) for q in questions for e in (q.get("expect") or [])]
    return int(stored.get("version") or 0), terms


def terms_section(found: list[str]) -> str:
    if not found:
        return ""
    lines = ["", "## Từ khoá có trong mã (watcher đã tìm thấy trong tệp nguồn)"]
    lines += [f"- {term}" for term in found]
    return redact("\n".join(lines))[:TERMS_MAX]


def snapshot(repo: Path, terms: list[str] | None = None) -> tuple[str, str]:
    """(HEAD sha, snapshot text) of one repository; `terms` are the map's expected terms to verify against the code."""
    head = _git(repo, "rev-parse", "HEAD").strip()
    branch = _git(repo, "rev-parse", "--abbrev-ref", "HEAD").strip()
    parts = [f"Commit {head[:12]} ({branch}), {time.strftime('%Y-%m-%d')}"]
    claude = _first(repo, ["CLAUDE.md", ".claude/CLAUDE.md"])
    if claude:
        parts += ["", "## Ghi chú dự án (CLAUDE.md)", _read(claude, 8000)]
    readme = _first(repo, ["README.md", "readme.md", "README"])
    if readme:
        parts += ["", "## README", _read(readme, 3500)]
    changelog = _first(repo, ["CHANGELOG.md", "docs/CHANGELOG.md"])
    if changelog:
        parts += ["", "## CHANGELOG (mới nhất)", _read(changelog, 4000)]
    adrs = _adrs(repo)
    if adrs:
        parts += ["", "## Quyết định kiến trúc (ADR)", *adrs]
    parts += ["", "## Cấu trúc thư mục", *_tree(repo)]
    log = _git(
        repo, "log", "--first-parent", "-40", "--format=%ad %s", "--date=short"
    ).strip()
    parts += ["", "## Lịch sử gần đây", log]
    extra = terms_section(verified_terms(repo, terms)) if terms else ""
    room = SNAPSHOT_MAX - len(extra)
    text = redact("\n".join(parts))
    return head, (text if len(text) <= room else text[:room] + "\n…") + extra


def sync(
    rt_call: Callable[[str, dict], object],
    state_file: Path,
    log: Callable[..., None],
    force: bool = False,
) -> int:
    """Pushes a snapshot for each project whose HEAD moved since the last push; at most hourly unless forced."""
    state = json.loads(state_file.read_text()) if state_file.is_file() else {}
    if not force and time.time() - state.get("_checked", 0) < EVERY_SECONDS:
        return 0
    state["_checked"] = time.time()
    pushed = 0
    for project in rt_call("list_projects", {}) or []:
        path = (project.get("repo_path") or "").strip()
        if not path or not project.get("active", True):
            continue
        repo = Path(path).expanduser()
        if not (repo / ".git").exists():
            continue
        try:
            head = _git(repo, "rev-parse", "HEAD").strip()
            try:
                version, terms = map_terms(rt_call("get_project_map", {"project_id": project["id"]}))
            except Exception as error:  # noqa: BLE001 - an older hub or a network blip must not stop the snapshot; logged
                version, terms = 0, []
                log("knowledge_map_unavailable", project=project["id"], error=f"{type(error).__name__}: {error}")
            seen = f"{head}:{version}"
            if state.get(project["id"]) == seen and not force:
                continue
            head, text = snapshot(repo, terms)
            rt_call(
                "update_project_knowledge",
                {"project_id": project["id"], "snapshot": text, "commit_sha": head},
            )
            state[project["id"]] = seen
            pushed += 1
            log(
                "knowledge_pushed",
                project=project["id"],
                commit=head[:12],
                chars=len(text),
            )
        except Exception as error:  # noqa: BLE001 - one repository failing must not stop the others; logged in full
            log(
                "knowledge_failed",
                project=project.get("id"),
                error=f"{type(error).__name__}: {error}",
            )
    state_file.parent.mkdir(parents=True, exist_ok=True)
    state_file.write_text(json.dumps(state, indent=1))
    return pushed


if __name__ == "__main__":
    import sys

    sys.path.insert(0, str(Path(__file__).parent))
    import rt_watcher  # noqa: E402 - reuse its MCP credentials and log

    print(
        sync(
            rt_watcher.rt_call,
            rt_watcher.STATE_DIR / "knowledge.json",
            rt_watcher.log,
            force="--force" in sys.argv,
        )
    )
