"""Check docs deployment selection without credentials or a live site."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import docs_inputs


class Deployment(unittest.TestCase):
    def test_only_successful_main_deployments_count(self):
        item = {"id": 3, "sha": "a" * 40, "ref": "main", "environment": "docs-production",
                "performed_via_github_app": {"slug": "github-actions"}}
        for state in ("success", "failure", "pending", "inactive"):
            with patch.object(docs_inputs, "latest", side_effect=[item, {"state": state}]):
                self.assertEqual(docs_inputs.deployed(), item["sha"] if state == "success" else None)
        with patch.object(docs_inputs, "latest", return_value={**item, "ref": "topic"}):
            self.assertIsNone(docs_inputs.deployed())

    def test_compare_everything_since_the_deployment(self):
        config = b'[tools]\nnode="1"\n[tasks.docs]\nrun="check"\n[tasks.dev]\nrun="serve"'
        for before, after, skip in (
            (config, config.replace(b"serve", b"start"), True),
            (config, config.replace(b"check", b"preview"), False),
            (config, config.replace(b'node="1"', b'node="2"'), False),
        ):
            with patch.object(docs_inputs, "read", side_effect=[b"", before, after]):
                self.assertEqual(docs_inputs.unchanged("deployed", "HEAD"), skip)
        with patch.object(docs_inputs, "read", return_value=b"site/page.md") as diff:
            self.assertFalse(docs_inputs.unchanged("deployed", "HEAD"))
            self.assertEqual(diff.call_args.args[3:5], ("deployed", "HEAD"))
        self.assertFalse(docs_inputs.unchanged(None, "HEAD"))

    def test_unavailable_history_or_invalid_config_still_builds(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            with patch.dict(os.environ, GITHUB_OUTPUT=str(output)):
                for failure in (subprocess.TimeoutExpired("gh", 10), ValueError(), KeyError()):
                    with patch.object(docs_inputs, "deployed", side_effect=failure):
                        docs_inputs.main()
                self.assertFalse(output.exists())
                with patch.object(docs_inputs, "unchanged", return_value=True), patch.object(
                    docs_inputs, "deployed", return_value="base"
                ):
                    docs_inputs.main()
                self.assertEqual(output.read_text(), "unchanged=true\n")


if __name__ == "__main__":
    unittest.main()
