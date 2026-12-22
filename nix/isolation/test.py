"""Run inside the disposable guest as root. Never use a host reporting token."""

import os
import socketserver
import sqlite3
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPSServer
from pathlib import Path
from threading import Thread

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


def change_limit(scenario, phase, outcome):
    process = background(scenario)
    wait_for(lambda: (row := attempt(scenario)) is not None and row["launch"] == phase)
    row = attempt(scenario)
    limit = Path("/sys/fs/cgroup") / row["cgroup"].lstrip("/") / "pids.max"
    assert limit.read_text().strip() == "16"
    limit.write_text("32")
    assert limit.read_text().strip() == "32"
    (roots / row["run"] / "resume").touch()
    completed(process, "started false")
    cleaned(scenario, outcome)
    assert attempt(scenario)["launch"] == phase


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
    sys.exit(0)

for name in ("probe", "sibling"):
    path = grants / name
    path.write_text("task-" + name)
    path.chmod(0o400)
for path in ("/tmp/host", "/run/reporting-token"):
    Path(path).touch()

command(release, "run", "probe", "ok", "production", success=False)
command(release, "helper", "invalid", success=False)
assert not journal.exists()
for name, flags in (
    ("bash", ["--exit-status", "0"]),
    ("python", ["--response", "/etc/python/response.json"]),
):
    output = command(
        release,
        "integration",
        "check",
        "--config",
        f"/etc/{name}/checks.toml",
        *flags,
    )
    assert output.strip() == "valid results: 1 healthy, 0 unhealthy, 0 unavailable"
unhealthy = command(
    release,
    "integration",
    "check",
    "--manifest",
    "/etc/probe/manifest.json",
    "--exit-status",
    "23",
)
assert unhealthy.strip() == "valid results: 0 healthy, 1 unhealthy, 0 unavailable"

command("sysctl", "-w", "vm.panic_on_oom=2")
check("incompatible", "refused")
assert Path("/proc/sys/vm/panic_on_oom").read_text().strip() == "2"
command("sysctl", "-w", "vm.panic_on_oom=0")
subprocess.run(["python", "-u", "/etc/installed.py"], timeout=120, check=True)
subprocess.run(["python", "-u", "/etc/units.py"], timeout=120, check=True)
check("bash", name="bash")
check("python", name="python")
check("malformed-json", "invalid", name="python")
check("missing-json", "invalid", name="python")
check("failed-json", "invalid", 23, name="python")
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
# a silent helper has a one-second budget. an explicit setup failure
# should return promptly even with the normal thirty-second task budget.
for scenario, expected in (("short-silent", "timeout"), ("socket-error", "refused")):
    started = time.monotonic()
    check(scenario, expected)
    elapsed = time.monotonic() - started
    assert elapsed < 4, (scenario, elapsed)
    print(scenario, f"completed in {elapsed:.2f}s")
    assert attempt(scenario)["launch"] == "reserved"
check("cancel", "canceled")
check("expired", "timeout")

key = grants / "probe"
saved = grants / "original"
key.rename(saved)
key.symlink_to(saved)
check("symlink", "refused")
key.unlink()
key.hardlink_to(saved)
check("hardlink", "refused")
key.unlink()
key.touch(mode=0o400)
command("mount", "--bind", str(saved), str(key))
check("bind", "refused")
command("umount", str(key))
saved.replace(key)
blocked = background("replace")
wait_for(
    lambda: (ready := attempt("replace")) is not None and ready["launch"] == "ready"
)
root = roots / attempt("replace")["run"]
key.rename(saved)
key.symlink_to(grants / "sibling")
command(launcher, "run", "probe", "ok", "overlap", success=False)
command(launcher, "recover", success=False)
check("sibling", name="sibling")
(root / "resume").touch()
completed(blocked, "started true", "probe healthy")
cleaned("replace", "exit")
saved.replace(key)

# the same drift blocks permission on both sides of the durable decision.
change_limit("changed", "ready", "refused")
change_limit("changed-after-commit", "released", "uncertain")

# hold both collectors open together, with distinct scratch and credentials.
held = {name: background("hold", name, "hold-" + name) for name in ("probe", "sibling")}
wait_for(lambda: len(list(roots.glob("*/tmp/holding"))) == 2)
for name in held:
    held_root = roots / attempt("hold-" + name)["run"]
    for reader in ("check-bash", "check-sibling" if name == "probe" else "check-probe"):
        for path in ("grant/key", "tmp/holding"):
            command(
                "runuser",
                "-u",
                reader,
                "--",
                "cat",
                str(held_root / path),
                success=False,
            )
    (held_root / "tmp/resume").touch()
for name, process in held.items():
    completed(process, "started true", "probe healthy")
    cleaned("hold-" + name, "exit")

for scenario in ("scratch", "cpu", "pids", "forged"):
    check(scenario)
check("failed", code=23)
check("oom", "oom")
check("signal", "signal", 9)
for stream in ("stdout", "stderr"):
    check(stream, "invalid")
check("timeout", "timeout")
check("cancel-running", "canceled")
check("cancel-complete", "canceled")
check("late", "timeout")
check("survivor", name="sibling")


# a trusted tls endpoint and reachable negative controls in this guest only.
requests = []


class Receiver(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def handle(self):
        try:
            super().handle()
        except ConnectionResetError:
            # killing the cgroup can reset a keepalive connection.
            pass

    def do_GET(self):
        authorized = self.headers.get("Authorization") == "Bearer task-probe"
        requests.append(authorized)
        self.send_response(204 if authorized else 403)
        self.send_header("Content-Length", "0")
        self.end_headers()


class Echo(socketserver.BaseRequestHandler):
    def handle(self):
        data, sock = self.request
        sock.sendto(data, self.client_address)


command("ip", "address", "add", "192.0.2.3/32", "dev", "lo")
command(
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=receiver",
    "-addext",
    "subjectAltName=IP:192.0.2.1",
    "-keyout",
    "/run/receiver.key",
    "-out",
    "/run/receiver.pem",
)
for port in (8443, 8444):
    server = ThreadingHTTPSServer(
        ("", port), Receiver, certfile="/run/receiver.pem", keyfile="/run/receiver.key"
    )
    Thread(target=server.serve_forever, daemon=True).start()
for port in (8443, 53):
    server = socketserver.UDPServer(("", port), Echo)
    Thread(target=server.serve_forever, daemon=True).start()
check("missing-rules", "refused")
check("network")
revoked = background("revoke")
wait_for(lambda: any(roots.glob("*/tmp/connected")))
unit = attempt("revoke")["unit"]
command("ip", "netns", "exec", unit, "nft", "flush", "chain", "inet", "grant", "out")
# if the supervisor already killed the work, there is no further release.
try:
    (roots / attempt("revoke")["run"] / "tmp" / "revoked").touch()
except FileNotFoundError:
    pass
completed(revoked, "started true")
assert requests == [False, True, False, True]
cleaned("revoke", "canceled")
assert attempt("revoke")["launch"] == "running"
wait_for(lambda: not Path("/sys/class/net/vigilo-peer").exists())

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
