"""Compare site inputs with the latest production deployment, even across skipped pushes."""

import json
import os
import re
import subprocess
import tomllib
from pathlib import Path


def read(*args):
    return subprocess.run(args, check=True, capture_output=True, timeout=10).stdout


def latest(path):
    [item] = json.loads(read("gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/deployments{path}"))
    return item


def deployed():
    item = latest("?environment=docs-production&per_page=1")
    if (item["ref"] == "main" and item["environment"] == "docs-production"
            and item["performed_via_github_app"]["slug"] == "github-actions"
            and re.fullmatch("[0-9a-f]{40}", item["sha"])
            and latest(f"/{item['id']}/statuses?per_page=1")["state"] == "success"):
        return item["sha"]
    return None


def inputs(revision):
    config = tomllib.loads(read("git", "show", f"{revision}:.mise/config.toml").decode())
    # Both jobs use the root tools and settings. Only the build invokes a task.
    tasks = config["tasks"]
    if not isinstance(tasks, dict) or not isinstance(tasks["docs"], dict):
        raise TypeError("unexpected task definitions")
    if tasks["docs"].keys() - {"dir", "description", "run"}:
        raise ValueError("review the docs task dependencies")
    # Keep unknown tasks, tool versions, aliases, hooks and settings in the comparison.
    config["tasks"] = {
        key: value for key, value in tasks.items()
        if key.split(":")[0] not in {"test", "dev", "web", "ci"}
    }
    return config


def unchanged(base, head):
    if not base:
        return False
    paths = ("site", "assets/lookout", ".mise/mise.lock", ".github/workflows/deploy-docs.yml",
             "tools/docs_inputs.py")
    return (not read("git", "diff", "--name-only", base, head, "--", *paths)
            and inputs(base) == inputs(head))


def main():
    try:
        skip = unchanged(deployed(), "HEAD")
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError) as exc:
        print(f"Cannot compare deployed site ({type(exc).__name__}). Building docs.")
        return
    if skip:
        print("The current docs inputs are already deployed.")
        with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
            print("unchanged=true", file=output)


if __name__ == "__main__":
    main()
