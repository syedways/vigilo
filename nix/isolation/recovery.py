"""Exercise crash recovery and launch refusals on one persistent guest disk."""

import sqlite3
import subprocess
import sys
import time
from pathlib import Path

from guest import (
    attempt,
    check,
    cleaned,
    command,
    journal,
    launcher,
    prepare,
    roots,
    wait_for,
)


def recover_after(trigger):
    command(launcher, "recover")
    command(launcher, "recover")
    command(launcher, "run", "probe", "ok", trigger, success=False)


def crash(phase):
    result = subprocess.run(
        [launcher, "run", "probe", phase, phase], timeout=45, check=False
    )
    assert result.returncode == 77, phase
    row = attempt(phase)
    marker = roots / row["run"] / "tmp" / "started"
    if phase in ("committed", "sent", "orphan"):
        assert row["launch"] == "released"
    if phase in ("setup", "lost", "committed"):
        wait_for(
            lambda: not (Path("/sys/fs/cgroup/system.slice") / row["unit"]).exists()
        )
        assert not marker.exists()
    else:
        wait_for(marker.exists)
    return row


if sys.argv[1:] == ["after-reboot"]:
    recover_after("reboot")
    cleaned("reboot", "uncertain")
    assert (
        attempt("reboot")["boot"]
        != Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    )
    # Recreate volatile grants only after proving that the old run was recovered.
    prepare()
    started = time.monotonic()
    for fault in (
        "silent",
        "empty",
        "malformed",
        "oversize",
        "duplicate",
        "version",
        "stale",
        "limits",
        "device",
        "user",
        "extra-mount",
        "undeclared",
        "privileges",
        "revoked",
        "ineligible",
        "revised",
    ):
        check(fault, "refused")
    print("refusal checks", f"completed in {time.monotonic() - started:.2f}s")
    # a silent helper has a one-second budget. an explicit setup failure
    # should return promptly even with the normal thirty-second task budget.
    for scenario, expected in (("short-silent", "timeout"), ("socket-error", "refused")):
        started = time.monotonic()
        check(scenario, expected)
        elapsed = time.monotonic() - started
        assert elapsed < 4, (scenario, elapsed)
        print(scenario, f"completed in {elapsed:.2f}s")
        assert attempt(scenario)["launch"] == "reserved"
    sys.exit(0)

prepare()
check("cancel", "canceled")
check("expired", "timeout")

for phase, outcome in (
    ("setup", "refused"),
    ("lost", "refused"),
    ("committed", "uncertain"),
    ("interrupted", "exit"),
    ("orphan", "uncertain"),
):
    crashed = crash(phase)
    if phase == "interrupted":
        command("umount", str(roots / crashed["run"] / "tmp"))
        # an unrelated unit has since reused the name. leave it untouched.
        unit = crashed["unit"]
        command(
            "systemd-run",
            "--collect",
            "--unit",
            unit,
            "/run/current-system/sw/bin/sleep",
            "60",
        )
        command(launcher, "recover", success=False)
        command("systemctl", "is-active", unit)
        assert attempt(phase)["cleanup"] == "quarantined"
        command("systemctl", "stop", unit)
    if phase == "orphan":
        wait_for((roots / crashed["run"] / "tmp/children").exists)
        group = Path("/sys/fs/cgroup/system.slice") / crashed["unit"]
        wait_for(lambda group=group: not group.exists())
    recover_after(phase)
    cleaned(phase, outcome)

# simulate a recycled process identity while the real run is still live.
row = crash("sent")
with sqlite3.connect(journal) as db:
    db.execute("UPDATE attempts SET start = start + 1 WHERE run = ?", (row["run"],))
assert (
    subprocess.run(
        [launcher, "run", "sibling", "interrupted", "other"], check=False, timeout=45
    ).returncode
    == 77
)
command(launcher, "recover", success=False)
cleaned("other", "exit")
assert attempt("sent")["cleanup"] == "quarantined"
assert Path(f"/proc/{row['pid']}").is_dir()
with sqlite3.connect(journal) as db:
    db.execute(
        "UPDATE attempts SET start = ? WHERE run = ?", (row["start"], row["run"])
    )
recover_after("sent")
cleaned("sent", "uncertain")

assert (
    subprocess.run(
        [launcher, "run", "probe", "sent", "reboot"], timeout=45, check=False
    ).returncode
    == 77
)
wait_for(lambda: (roots / attempt("reboot")["run"] / "tmp" / "started").exists())
assert attempt("reboot")["launch"] == "released"
