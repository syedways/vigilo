"""Run inside the disposable guest as root. Never use a host reporting token."""

import os
import sqlite3
import subprocess
import time
from pathlib import Path

journal = Path("/var/lib/vigilo-vm/attempts.db")
roots = Path("/run/vigilo-launch")
grants = Path("/run/vigilo-grants")
launcher = "/etc/launcher"
release = "/etc/release"
os.environ["REPORTING_TOKEN"] = "host-canary"
for directory in (journal.parent, roots, grants):
    directory.mkdir(mode=0o700, exist_ok=True)


def command(*args, success=True):
    proc = subprocess.run(args, capture_output=True, text=True, timeout=75, check=False)
    assert (proc.returncode == 0) == success, (
        args,
        proc.returncode,
        proc.stdout,
        proc.stderr,
    )
    return proc.stdout


def wait_for(test):
    until = time.monotonic() + 20
    while not test():
        assert time.monotonic() < until, "guest condition timed out"
        time.sleep(0.05)


def attempt(trigger):
    with sqlite3.connect(journal) as db:
        db.row_factory = sqlite3.Row
        return db.execute(
            "SELECT * FROM attempts WHERE trigger_id = ?", (trigger,)
        ).fetchone()


def cleaned(trigger, expected, code=0):
    row = attempt(trigger)
    assert (row["outcome"], row["code"], row["cleanup"]) == (
        expected,
        code,
        "cleaned",
    ), dict(row)
    assert not (roots / row["run"]).exists()
    assert not (Path("/sys/fs/cgroup/system.slice") / row["unit"]).exists()
    assert not (Path("/run/netns") / row["unit"]).exists()
    print(trigger, expected, code)


def check(scenario, expected="exit", code=0, *, name="probe", trigger=None):
    trigger = trigger or scenario
    report = command(launcher, "run", name, scenario, trigger)
    cleaned(trigger, expected, code)
    marker = (
        name in ("probe", "sibling")
        and expected != "refused"
        and scenario not in ("cancel", "expired", "short-silent")
    )
    lines = [f"started {str(marker).lower()}"]
    if expected == "exit":
        status = "healthy" if code == 0 else "unhealthy"
        output = {"bash": "nonempty", "python": "size"}.get(name, "probe")
        lines.append(f"{output} {status}")
    assert report.splitlines() == lines, (trigger, report, lines)


def background(scenario, name="probe", trigger=None):
    return subprocess.Popen(
        [launcher, "run", name, scenario, trigger or scenario],
        text=True,
        stdout=subprocess.PIPE,
    )


def completed(process, *lines):
    output, _ = process.communicate(timeout=25)
    assert process.returncode == 0 and output.splitlines() == list(lines), output


def prepare():
    command("sysctl", "-w", "vm.panic_on_oom=0")
    for name in ("probe", "sibling"):
        path = grants / name
        path.write_text("task-" + name)
        path.chmod(0o400)
    for path in ("/tmp/host", "/run/reporting-token"):
        Path(path).touch()
