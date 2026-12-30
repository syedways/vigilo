"""Run the same offline contract in the standalone and NixOS guests."""

import base64
import hashlib
import json
import sqlite3
import subprocess
import sys
import time
import tomllib
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path

index = Path("/data/backup/index")
credential = Path("/run/unit-report-token")
journal = Path("/var/lib/vigilo-checks/attempts.db")
reporter = "vigilo-r-" + hashlib.sha256(b"machine").hexdigest()[:16]


def call(*args):
    return subprocess.check_output(args, text=True, timeout=20).strip()


def redacted(text):
    for marker in (
        credential.read_text().strip(), str(credential), str(index), "/bin/probe",
        "private-probe", "http://127.0.0.1:", "/nix/store/", "test-admin-password",
    ):
        assert marker not in text, "private check data disclosed"


def queued():
    # read as the reporter so SQLite sidecars retain the correct ownership
    return call(
        "runuser", "-u", reporter, "--", sys.executable, "-c",
        "import sqlite3; db = sqlite3.connect('file:/var/lib/vigilo-reports-machine/queue.db?mode=ro', uri=True); "
        "print(*[row[0] for row in db.execute('SELECT payload FROM batches ORDER BY id')], sep='\\n')",
    ).splitlines()


def latest():
    with closing(sqlite3.connect(journal)) as db:
        db.row_factory = sqlite3.Row
        return db.execute(
            "SELECT * FROM attempts WHERE task_id = 'portable' ORDER BY rowid DESC LIMIT 1"
        ).fetchone()


def cleaned(row, previous, outcome):
    assert row["run"] != previous and row["cleanup"] == "cleaned"
    assert (row["outcome"], row["code"]) == (outcome, 0)
    assert not (Path("/run/vigilo-checks") / row["run"]).exists()
    assert not (Path("/sys/fs/cgroup/system.slice") / row["unit"]).exists()
    assert call("systemctl", "show", "-p", "LoadState", "--value", row["unit"]) == "not-found"


def run_pair(binary, timer, service, *, refused):
    outcome, status, code = ("refused", "unavailable", 2) if refused else ("exit", "healthy", 0)
    previous = latest()
    last = previous["run"] if previous else None
    call("systemctl", "start", timer)
    deadline = time.monotonic() + 45
    while True:
        row = latest()
        if row and row["run"] != last and row["cleanup"] == "cleaned":
            state = call("systemctl", "show", "--value", "-p", "ActiveState", service)
            if state in ("inactive", "failed"):
                assert state == ("failed" if refused else "inactive"), state
                break
        assert time.monotonic() < deadline, "offline timer did not complete"
        time.sleep(0.1)
    call("systemctl", "stop", timer)
    cleaned(row, last, outcome)
    reports = queued()
    assert len(reports) == (2 if refused else 1), len(reports)
    redacted(reports[-1])
    [report] = json.loads(reports[-1])
    assert report["run_id"] == row["trigger_id"] and report["check"] == "machine-portable"
    assert report["outcome"] == status and report["collector"] == "script"
    assert report["reason"] == ("refused" if refused else "passed")

    proc = subprocess.run(
        [binary, "check", "run", "portable"], check=False, capture_output=True, timeout=30, text=True
    )
    redacted(proc.stdout + proc.stderr)
    assert proc.returncode == code
    assert json.loads(proc.stdout) == {"status": status, "outputs": {} if refused else {"portable": status}}
    manual = latest()
    cleaned(manual, row["run"], outcome)
    assert manual["revision"] == row["revision"]
    assert queued() == reports


def offline(binary, timer):
    service = timer.removesuffix(".timer") + ".service"
    index.write_text("snapshot")
    index.chmod(0o600)
    index.with_name("other").write_text("ungranted")
    run_pair(binary, timer, service, refused=False)

    # even a link to the previously approved file must fail closed
    saved = index.rename(index.with_name("saved"))
    try:
        index.symlink_to(saved)
        run_pair(binary, timer, service, refused=True)
    finally:
        saved.replace(index)
    call("journalctl", "--sync")
    redacted(call("journalctl", "-b", "-u", service, "-o", "cat"))


def detail(headers):
    with closing(HTTPConnection("127.0.0.1", 8080, timeout=5)) as client:
        client.request("GET", "/api/v1/checks/machine-portable", headers=headers)
        response = client.getresponse()
        assert response.status == 200
        body = response.read().decode()
        redacted(body)
        return json.loads(body)


def projections(binary, declaration, checks):
    exported = call(binary, "config", "export", declaration)
    redacted(exported)
    expected = Path(checks).read_text()
    redacted(expected)
    assert tomllib.loads(exported) == {"server": {"checks": json.loads(expected)}}

    password = Path("/run/test-admin").read_text().strip()
    auth = base64.b64encode(f"admin:{password}".encode()).decode()
    nix = detail({"Authorization": "Basic " + auth})
    assert nix["latest"] is None and not nix["stale"]
    assert nix["failure_threshold"] == 2 and nix["report_within_ms"] == 900_000
    call("systemctl", "stop", "vigilo-server.service")
    config = Path("/run/exported.toml")
    config.write_text(exported.replace("[server]", f"""[server]
auth = "none"
storage.path = "/run/exported.db"
sources.machine.token_file = "{credential}"
"""))
    with subprocess.Popen([binary, "server", config], stdout=subprocess.DEVNULL) as server:
        try:
            deadline = time.monotonic() + 15
            while True:
                assert server.poll() is None
                try:
                    assert detail({}) == nix
                    break
                except ConnectionRefusedError:
                    assert time.monotonic() < deadline, "exported server did not start"
                    time.sleep(0.1)
        finally:
            server.terminate()
            try:
                assert server.wait(timeout=10) == 0
            except subprocess.TimeoutExpired:
                server.kill()
                raise


if __name__ == "__main__":
    _, binary, declaration, checks = sys.argv
    projections(binary, declaration, checks)
    offline(binary, "vigilo-check-portable.timer")
