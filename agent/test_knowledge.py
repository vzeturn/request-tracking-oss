"""Tests for knowledge.py: the snapshot lists which of a map's expected terms really occur in the source files."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import knowledge  # noqa: E402


def make_repo(root: Path) -> None:
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    (root / "src").mkdir()
    (root / "src" / "auth.rs").write_text("fn requireSignedAgent() { let key-shares=3; }\n")
    (root / "node_modules").mkdir()
    (root / "node_modules" / "dep.js").write_text("vendoredOnly\n")
    (root / "image.png").write_bytes(b"pngOnly")
    subprocess.run(["git", "-C", str(root), "add", "-A", "-f"], check=True)
    subprocess.run(
        ["git", "-C", str(root), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
        check=True,
    )


class VerifiedTermsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name)
        make_repo(self.repo)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_reports_only_terms_found_in_source_files(self) -> None:
        found = knowledge.verified_terms(
            self.repo, ["requireSignedAgent", "KEY-SHARES=3", "missingTerm", "vendoredOnly", "pngOnly"]
        )
        self.assertEqual(found, ["requireSignedAgent", "KEY-SHARES=3"])

    def test_snapshot_carries_the_section_only_with_terms(self) -> None:
        _, plain = knowledge.snapshot(self.repo)
        self.assertNotIn("Từ khoá có trong mã", plain)
        _, with_terms = knowledge.snapshot(self.repo, ["requireSignedAgent", "missingTerm"])
        self.assertIn("- requireSignedAgent", with_terms)
        self.assertNotIn("missingTerm", with_terms)

    def test_map_terms_reads_questions_and_tolerates_no_map(self) -> None:
        answer = {"map": {"version": 6, "map": {"questions": [{"q": "x", "expect": ["a", "b"]}, {"q": "y", "expect": ["c"]}]}}}
        self.assertEqual(knowledge.map_terms(answer), (6, ["a", "b", "c"]))
        self.assertEqual(knowledge.map_terms({"map": None}), (0, []))
        self.assertEqual(knowledge.map_terms(None), (0, []))

    def test_sync_pushes_the_snapshot_with_the_found_terms(self) -> None:
        pushed: list[dict] = []
        version = {"v": 1}

        def rt_call(tool: str, args: dict) -> object:
            if tool == "list_projects":
                return [{"id": "p", "repo_path": str(self.repo), "active": True}]
            if tool == "get_project_map":
                return {"map": {"version": version["v"], "map": {"questions": [{"q": "q", "expect": ["requireSignedAgent"]}]}}}
            pushed.append(args)
            return {}

        state = self.repo.parent / f"{self.repo.name}-state.json"
        self.addCleanup(lambda: state.unlink(missing_ok=True))
        self.assertEqual(knowledge.sync(rt_call, state, lambda *a, **k: None, force=True), 1)
        self.assertEqual(knowledge.sync(rt_call, state, lambda *a, **k: None, force=True), 1)
        self.assertEqual(len(pushed), 2)
        self.assertIn("- requireSignedAgent", pushed[0]["snapshot"])


if __name__ == "__main__":
    unittest.main()
