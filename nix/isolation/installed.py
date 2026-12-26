"""Exercise the release binary with installed, offline checks."""

import json
import os
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path

release = "/etc/release"
state = Path("/var/lib/vigilo-checks")
runtime = Path("/run/vigilo-checks")
os.umask(0o077)
index = Path("/data/backup/index")
index.parent.mkdir(parents=True)


def run(name, code, key=None):
    result = subprocess.run(
        [release, "check", "run", name],
        check=False,
        capture_output=True,
        timeout=30,
        text=True,
    )
    assert result.returncode == code, (name, result)
    status = ["healthy", "unhealthy", "unavailable"][code]
    assert json.loads(result.stdout) == {
        "status": status,
        "outputs": {key: status} if key else {},
    }
    assert "private-canary" not in result.stderr
    print(name, status)


def recover():
    subprocess.run([release, "check", "recover"], check=True, timeout=30)


def last():
    with sqlite3.connect(state / "attempts.db") as db:
        db.row_factory = sqlite3.Row
        return db.execute(
            "SELECT * FROM attempts WHERE task_id = 'block' ORDER BY rowid DESC LIMIT 1"
        ).fetchone()


def start():
    proc = subprocess.Popen(
        [release, "check", "run", "block"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    until = time.monotonic() + 20
    while time.monotonic() < until:
        row = last()
        if (
            row
            and row["launch"] == "running"
            and row["outcome"] == ""
            and (runtime / row["run"] / "tmp/ready").exists()
        ):
            return proc
        assert proc.poll() is None, proc.communicate()
        time.sleep(0.05)
    raise AssertionError("check did not start")


def stopped(proc, outcome, code=0):
    out, err = proc.communicate(timeout=15)
    assert proc.returncode == 2 and b"private-canary" not in out + err, (out, err)
    assert json.loads(out) == {"status": "unavailable", "outputs": {}}
    row = last()
    assert (row["outcome"], row["code"], row["cleanup"]) == (
        outcome,
        code,
        "cleaned",
    ), dict(row)
    assert not list(runtime.iterdir())


def recovered(run_id):
    row = last()
    assert row["run"] == run_id, dict(row)
    assert (row["outcome"], row["cleanup"]) == ("uncertain", "cleaned"), dict(row)
    assert not (Path("/sys/fs/cgroup/system.slice") / row["unit"]).exists()
    assert not list(runtime.iterdir())


denied = subprocess.run(
    ["runuser", "-u", "check-bash", "--", release, "check", "run", "sample"],
    check=False,
    capture_output=True,
    timeout=10,
)
assert denied.returncode == 2 and not (state / "attempts.db").exists()
installed = Path("/etc/vigilo/checks")
permissions = installed.stat().st_mode
installed.chmod(0o775)
try:
    run("sample", 2)
    assert not (state / "attempts.db").exists()
finally:
    installed.chmod(permissions)
run("unknown", 2)
run("../sample", 2)
# use only ordinary files and a static interpreter inside the private root
bundle = installed / "portable"
programs = bundle / "bin"
programs.mkdir(parents=True)
shutil.copyfile("/etc/static-sh", programs / "sh")
script = programs / "probe"
script.write_text("#!/bin/sh\n[ ! -e /nix ] && [ ! -e /etc/vigilo ] && [ -s /data/backup/index ]\n")
declaration = bundle / "check.toml"
declaration.write_text("""[checks.portable]
command = ["/bin/probe"]
read_only_paths = ["/data/backup/index"]
""")
index.write_text("private-canary")
pin = [release, "check", "install", "portable"]
run("portable", 2)
assert not state.exists() and not runtime.exists()
subprocess.run(pin, check=True, timeout=10)
for directory in (state, runtime):
    assert directory.stat().st_mode & 0o777 == 0o700
run("portable", 0, "portable")
index.unlink()

run("nonempty", 2)
index.write_text("private-canary")
run("nonempty", 0, "nonempty")
index.write_text("")
run("nonempty", 1, "nonempty")
index.write_bytes(b"x" * 1048577)
run("nonempty", 2)
index.unlink()
other = index.parent / "other"
other.write_text("private-canary")
index.symlink_to(other)
run("nonempty", 2)
index.unlink()
index.hardlink_to(other)
run("nonempty", 2)
index.unlink()
index.touch()
subprocess.run(["mount", "--bind", str(other), str(index)], check=True)
run("nonempty", 2)
subprocess.run(["umount", str(index)], check=True)
other.replace(index)
run("sample", 0, "size")
# a packaged, non-executable file fails exec after the gate opens.
run("broken", 2)
with sqlite3.connect(state / "attempts.db") as db:
    row = db.execute(
        "SELECT launch, outcome, cleanup FROM attempts WHERE task_id = 'broken'"
    ).fetchone()
    assert row == ("running", "signal", "cleaned"), row
assert not list(runtime.iterdir())

live = start()
run("block", 2)
recover()
run("sample", 0, "size")
assert live.poll() is None
live.terminate()
stopped(live, "canceled")

# sigterm sent to the task is a signal even if systemd considers it clean.
live = start()
subprocess.run(["systemctl", "kill", "--signal=TERM", last()["unit"]], check=True)
stopped(live, "signal", 15)

# let the task exit zero while the supervisor cannot commit its result.
# the launcher holds a reference to the unit until it has drained the output.
live = start()
row = last()
with sqlite3.connect(state / "attempts.db") as writer:
    writer.execute("BEGIN IMMEDIATE")
    (runtime / row["run"] / "tmp/finish").touch()
    until = time.monotonic() + 4
    while True:
        state_query = subprocess.run(
            ["systemctl", "show", "--property=LoadState", "--value", row["unit"]],
            check=False,
            text=True,
            capture_output=True,
            timeout=3,
        )
        if state_query.stdout.strip() == "not-found":
            break
        assert time.monotonic() < until, state_query
        time.sleep(0.05)
    assert live.poll() is None
    live.terminate()
    # allow the supervisor's signal handler to run while the writer still waits.
    time.sleep(0.1)
stopped(live, "canceled")

for automatic in (True, False):
    abandoned = start()
    run_id = last()["run"]
    abandoned.kill()
    abandoned.communicate(timeout=15)
    if automatic:
        run("nonempty", 0, "nonempty")
    else:
        recover()
    recovered(run_id)
    recover()
    recovered(run_id)

script.write_text("#!/bin/sh\nexit 1\n")
run("portable", 2)
subprocess.run(pin, check=True, timeout=10)
run("portable", 1, "portable")
declaration.write_text(declaration.read_text() + "interval = '3m'\n")
run("portable", 2)
script.unlink()
script.symlink_to("/etc/static-sh")
assert subprocess.run(pin, check=False, timeout=10).returncode == 2
run("portable", 2)
script.unlink()
