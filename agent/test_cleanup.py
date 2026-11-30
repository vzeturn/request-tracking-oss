"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

import cleanup

DAY = cleanup.DAY


def age(path: Path, days: float) -> None:
    t = time.time() - days * DAY
    os.utime(path, (t, t))


def git(*args: str, cwd: Path) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@t",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@t",
    }
    return subprocess.run(
        ["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True
    ).stdout


class FilesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name)

    def tearDown(self) -> None:
        self.dir.cleanup()

    def test_delete_older_keeps_recent_files_and_fresh_folders(self) -> None:
        (self.root / "a").mkdir()
        old, new = self.root / "a" / "old.bin", self.root / "a" / "new.bin"
        old.write_bytes(b"x" * 10)
        new.write_bytes(b"y")
        age(old, 10)
        empty = self.root / "scratch"
        empty.mkdir()  # fresh and empty: a live session's scratchpad
        files, freed = cleanup.delete_older(self.root, 7, time.time())
        self.assertEqual((files, freed), (1, 10))
        self.assertTrue(new.exists() and empty.exists())

    def test_only_build_output(self) -> None:
        self.assertTrue(
            cleanup.only_build_output("!! node_modules/\n!! apps/web/.next/\n")
        )
        self.assertTrue(cleanup.only_build_output(""))
        self.assertTrue(
            cleanup.only_build_output(
                "!! .gates-cache.json\n!! web/tsconfig.app.tsbuildinfo\n"
            )
        )
        self.assertFalse(
            cleanup.only_build_output("!! node_modules/\n!! .env\n")
        )  # may exist nowhere else
        self.assertFalse(cleanup.only_build_output("!! deploy/secrets/key.pem\n"))
        self.assertFalse(cleanup.only_build_output("?? notes.txt\n"))
        self.assertFalse(cleanup.only_build_output(" M src/a.ts\n"))

    def test_projects_junk_goes_to_the_trash(self) -> None:
        saved = (cleanup.PROJECTS, cleanup.HOME)
        cleanup.PROJECTS, cleanup.HOME = self.root / "Projects", self.root
        try:
            cleanup.PROJECTS.mkdir()
            for name in ("g1-gates.log", "g1-pr.md", "README.md", "fresh-gates.log"):
                (cleanup.PROJECTS / name).write_text("x")
            for name in ("g1-gates.log", "g1-pr.md", "README.md"):
                age(cleanup.PROJECTS / name, 8)
            self.assertEqual(cleanup.projects_junk(time.time()), {"moved_to_trash": 2})
            left = sorted(p.name for p in cleanup.PROJECTS.iterdir())
            self.assertEqual(left, ["README.md", "fresh-gates.log"])
        finally:
            cleanup.PROJECTS, cleanup.HOME = saved


class WorktreeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.root = Path(self.dir.name).resolve()
        self.repo = self.root / "repo"
        self.repo.mkdir()
        git("init", "-q", "-b", "master", cwd=self.repo)
        (self.repo / ".gitignore").write_text("node_modules/\n.env\n")
        git("add", ".", cwd=self.repo)
        git("commit", "-qm", "init", cwd=self.repo)
        self.saved = cleanup.machine.live_cwds
        cleanup.machine.live_cwds = lambda: []

    def tearDown(self) -> None:
        cleanup.machine.live_cwds = self.saved
        self.dir.cleanup()

    def add(self, name: str, merge: bool) -> Path:
        path = self.root / name
        git("worktree", "add", "-q", "-b", name, str(path), cwd=self.repo)
        (path / "f.txt").write_text(name)
        git("add", ".", cwd=path)
        git("commit", "-qm", name, cwd=path)
        if merge:
            git("merge", "-q", "--no-ff", "-m", f"merge {name}", name, cwd=self.repo)
        (path / "node_modules").mkdir()
        (path / "node_modules" / "x.js").write_text("x")
        return path

    def test_removes_only_old_merged_clean_worktrees(self) -> None:
        done = self.add("done", merge=True)
        open_ = self.add("open", merge=False)
        secret = self.add("secret", merge=True)
        (secret / ".env").write_text("TOKEN=1")
        later = time.time() + 2 * DAY
        result = cleanup.worktrees(later, roots=[self.repo])
        self.assertEqual(result["removed"], ["repo:done"])
        self.assertFalse(done.exists())
        self.assertTrue(open_.exists() and secret.exists())
        self.assertNotIn("done", git("branch", "--list", cwd=self.repo))

    def test_recent_worktree_is_kept(self) -> None:
        self.add("fresh", merge=True)
        self.assertEqual(
            cleanup.worktrees(time.time(), roots=[self.repo])["removed"], []
        )


if __name__ == "__main__":
    unittest.main()
