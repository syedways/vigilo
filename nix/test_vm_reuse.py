"""Exercise the decision to reuse a previous KVM build without using GitHub."""

import os
import subprocess
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import vm_reuse


class Evidence(unittest.TestCase):
    def test_build_section_must_match_exactly(self):
        inputs = {"nixos": "/nix/store/a.drv", "scheduled": "/nix/store/b.drv"}
        header = "2027-01-01T00:00:00.000Z KVM build tree image\n"
        first = "2027-01-01T00:00:01.000Z trace: CI input nixos: /nix/store/a.drv\n"
        second = "2027-01-01T00:00:02.000Z trace: CI input scheduled: /nix/store/b.drv\n"
        log = header + second + first
        self.assertTrue(vm_reuse.verified(first + log, "tree", "image", inputs))
        for invalid in (first + second, header + first, log + first, log + log,
                        log.replace("a.drv", "c.drv"), log.replace("image", "old"),
                        log.replace("tree", "other")):
            with self.subTest(log=invalid):
                self.assertFalse(vm_reuse.verified(invalid, "tree", "image", inputs))
        self.assertFalse(vm_reuse.verified(header, "tree", "image", {}))

    def test_missing_or_interrupted_lookup_runs_the_full_build(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            output.touch()
            env = {"GITHUB_OUTPUT": str(output), "GITHUB_REPOSITORY": "org/repo",
                   "BASE_SHA": "base", "ImageVersion": "image", "CHECK": "group"}
            with patch.dict(os.environ, env):
                for failure in (FileNotFoundError(), subprocess.TimeoutExpired("gh", 30),
                                ValueError("missing metadata")):
                    with patch.object(vm_reuse, "read", side_effect=["base", "", failure]):
                        vm_reuse.main()
                with patch.object(vm_reuse, "read", side_effect=["base", "src/main.lis"]):
                    vm_reuse.main()
                self.assertEqual(output.read_text(), "")
                with patch.object(vm_reuse, "match", return_value=8):
                    vm_reuse.main()
                self.assertEqual(output.read_text(), "matched=true\n")

    def test_only_a_recent_full_success_on_the_merged_head_is_evidence(self):
        now = datetime.now(UTC)
        repo = {"full_name": "org/repo"}
        pr = {"merge_commit_sha": "base", "merged_at": "date", "base": {"ref": "main"},
              "head": {"repo": repo, "sha": "head"}}
        run = {"id": 42, "head_sha": "head", "head_repository": repo, "event": "pull_request",
               "path": ".github/workflows/ci.yml", "run_attempt": 1, "conclusion": "success",
               "created_at": now.isoformat()}
        build = {"name": "Build flake checks", "conclusion": "success"}
        job = {"id": 8, "name": "group", "labels": ["ubuntu-26.04"], "head_sha": "head",
               "conclusion": "success", "steps": [build]}

        def lookup():
            replies = [[pr], {"workflow_runs": [run]}, {"jobs": [job]}]
            with patch.object(vm_reuse, "api", side_effect=replies):
                return vm_reuse.previous_job("org/repo", "base", "group")

        self.assertEqual(lookup(), 8)
        with patch.dict(build, conclusion="skipped"):
            self.assertIsNone(lookup())
        for change in ({"conclusion": "failure"}, {"head_sha": "other"}, {"run_attempt": 2},
                       {"created_at": (now - timedelta(days=8)).isoformat()}):
            with patch.dict(run, change):
                self.assertIsNone(lookup())
        with patch.dict(pr, merge_commit_sha="different"), self.assertRaises(ValueError):
            lookup()


if __name__ == "__main__":
    unittest.main()
