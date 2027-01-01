"""Look for a successful KVM build of this exact check group on the merged base."""

import json
import os
import re
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path


def read(*args):
    return subprocess.run(args, capture_output=True, text=True, timeout=30, check=True).stdout.strip()


def api(path):
    return json.loads(read("gh", "api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"))


def previous_job(repo, base, group):
    # Only a merged change from this repository can supply evidence. Never use
    # an artifact or cache uploaded by the candidate, a sibling PR or a fork.
    [pr] = [
        p for p in api(f"commits/{base}/pulls")
        if p["merge_commit_sha"] == base and p["merged_at"] and p["base"]["ref"] == "main"
        and p["head"]["repo"]["full_name"] == repo
    ]
    head = pr["head"]["sha"]
    runs = api(f"actions/workflows/ci.yml/runs?event=pull_request&head_sha={head}&per_page=1")
    [run] = runs["workflow_runs"]
    age = datetime.now(UTC) - datetime.fromisoformat(run["created_at"])
    if not (
        run["head_sha"] == head and run["head_repository"]["full_name"] == repo
        and run["event"] == "pull_request" and run["path"] == ".github/workflows/ci.yml"
        and run["conclusion"] == "success" and run["run_attempt"] == 1
        and timedelta(0) <= age <= timedelta(days=7)
    ):
        return None
    [job] = [
        j for j in api(f"actions/runs/{run['id']}/attempts/1/jobs")["jobs"]
        if j["name"] == group and j["conclusion"] == "success" and j["head_sha"] == head
        and j["labels"] == ["ubuntu-26.04"]
    ]
    # A reuse decision is never itself evidence of a full run.
    if any(s["name"] == "Build flake checks" and s["conclusion"] == "success" for s in job["steps"]):
        return job["id"]
    return None


def verified(log, tree, image, selected):
    # Only accept the actual build's inputs. Ignore earlier evaluation output.
    headers = re.split(r"^[0-9T:Z.-]+ KVM build (\S+) (\S+)$", log, flags=re.MULTILINE)
    if len(headers) != 4 or headers[1:3] != [tree, image] or not selected:
        return False
    inputs = re.findall(r"^[0-9T:Z.-]+ trace: CI input (\S+): (/nix/store/\S+\.drv)$", headers[3], re.MULTILINE)
    return sorted(inputs) == sorted(selected.items())


def match():
    repo = os.environ["GITHUB_REPOSITORY"]
    group = os.environ["CHECK"]
    base = os.environ["BASE_SHA"]
    image = os.environ["ImageVersion"]
    if not image or read("git", "rev-parse", "HEAD^1") != base:
        return None
    # Cheap rejection before querying GitHub. This filter can only force a
    # full build. Even changes limited to tests must pass the derivation check.
    if read("git", "diff", "--name-only", base, "HEAD", "--", ".github/workflows/ci.yml",
            "flake.nix", "flake.lock", "nix", "web", "assets", "tools/build-web.ts",
            "src", ":(exclude,glob)src/**/*.test.lis"):
        return None
    job = previous_job(repo, base, group)
    if job is None:
        return None
    log = read("gh", "api", "--allow-escape-sequences", f"repos/{repo}/actions/jobs/{job}/logs")
    selector = Path("nix/ci.nix").read_text()
    expr = f"checks: builtins.mapAttrs (_: c: c.drvPath) (({selector}) {json.dumps(group)} checks)"
    selected = json.loads(read("nix", "eval", "--no-write-lock-file", "--json",
                               ".#checks.x86_64-linux", "--apply", expr))
    if verified(log, read("git", "rev-parse", f"{base}^{{tree}}"), image, selected):
        return job
    return None


def main():
    try:
        job = match()
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError) as exc:
        print(f"VM evidence unavailable ({type(exc).__name__})")
        job = None
    if job:
        print(f"Reusing identical KVM check inputs from job {job}")
        with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
            print("reuse=true", file=output)
    else:
        print("No matching full KVM build. Running checks.")


if __name__ == "__main__":
    main()
