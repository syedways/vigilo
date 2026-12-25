import hashlib
import json
import pwd
import queue
import secrets
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


def call(*args):
    return subprocess.check_output(args, timeout=20, text=True).strip()


# compare the read interface to the service manager on the pinned release
socket = Path("/run/systemd/io.systemd.Manager")
if socket.exists():
    description = call("varlinkctl", "introspect", str(socket))
    if "interface io.systemd.Unit" in description:
        interface = call("varlinkctl", "introspect", str(socket), "io.systemd.Unit")
        unit = "systemd-journald.service"
        if "method List(" in interface:
            response = call(
                "varlinkctl",
                "--json=short",
                "call",
                "--more",
                str(socket),
                "io.systemd.Unit.List",
                json.dumps({"name": unit}),
            )
            runtime = json.loads(response.strip("\x1e"))["runtime"]
            for key in ("ActiveState", "InvocationID"):
                assert runtime[key].replace("-", "") == call("systemctl", "show", "--value", "-p", key, unit).replace("-", "")
            assert runtime["Service"]["MainPID"]["pid"] == int(
                call("systemctl", "show", "--value", "-p", "MainPID", unit)
            )
        # a property name alone cannot prove support for passing both control fds
        print("Varlink unit controls", {
            key: key in interface
            for key in ("method List(", "method StartTransient(", "ExtraFileDescriptors:", "StandardErrorFileDescriptor:")
        })
    else:
        print("Varlink unit control unavailable")
else:
    print("Varlink manager unavailable")

received = queue.Queue()
reply = threading.Event()
reply.set()
waiting = threading.Event()
token = secrets.token_hex(32)
credential = Path("/run/unit-report-token")
credential.write_text(token)
credential.chmod(0o600)


class Receiver(BaseHTTPRequestHandler):
    def do_POST(self):
        assert self.headers["Authorization"] == f"Bearer {token}"
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if not reply.is_set():
            waiting.set()
            assert reply.wait(timeout=12)
        self.send_response(204)
        self.end_headers()
        for observation in data if isinstance(data, list) else [data]:
            received.put(observation)


receiver = HTTPServer(("127.0.0.1", 0), Receiver)
threading.Thread(target=receiver.serve_forever, daemon=True).start()
# give the disposable guest a writable unit directory for the live installer
root = Path("/etc/systemd/system")
original = root.with_name("system-original")
if root.is_symlink():
    root.rename(original)
    shutil.copytree(original, root, symlinks=True)

config = Path("/run/machine.toml")
config.write_text(f"""[source]
id = "machine"
interval = "10s"
server_url = "http://127.0.0.1:{receiver.server_port}"
token_file = "{credential}"
[jobs.complete]
unit = "work.service"
interval = "10s"
report_within = "30s"
[checks.marker]
file = "/tmp/host-marker"
""")
Path("/tmp/host-marker").write_text("ready")
account = "vigilo-r-" + hashlib.sha256(b"machine").hexdigest()[:16]

job = root / "work.service"
job.write_text("[Service]\nType=oneshot\nExecStart=/bin/sh -c 'exit 0'\n")
command = ("/etc/release", "config", "systemd")
secret = credential.with_suffix(".secret")
credential.rename(secret)
for target in [secret.parent, secret]:
    secret.chmod(0o644)
    credential.symlink_to(target)
    result = subprocess.run([*command, "--apply", str(config)], check=False, capture_output=True, text=True)
    assert result.returncode != 0 and "private regular token file" in result.stderr, result
    assert account not in {entry.pw_name for entry in pwd.getpwall()}
    assert not list(root.glob("vigilo-*.timer"))
    credential.unlink()
secret.chmod(0o600)
credential.symlink_to(secret)
preview = json.loads(call(*command, str(config)))
assert len(preview) == 8 and {"action": "create-user", "path": account} in preview
assert json.loads(call(*command, "--apply", str(config))) == preview
assert pwd.getpwnam(account).pw_uid != 0
assert json.loads(call(*command, "--apply", str(config))) == []
call("systemctl", "daemon-reload")
def delivered(check, outcome):
    item = received.get(timeout=15)
    assert item["check"] == "machine-" + check and item["outcome"] == outcome, item
    # wait for the flush to finish before triggering another transition
    deliver = next(item["path"] for item in preview if item["path"].endswith("-deliver.service"))
    call("systemctl", "start", deliver)
    return item


call("systemctl", "start", job.name)
delivered("complete", "success")
job.write_text("[Service]\nType=oneshot\nExecStart=/bin/sh -c 'exit 1'\n")
call("systemctl", "daemon-reload")
assert subprocess.run(["systemctl", "start", job.name], check=False, timeout=15).returncode != 0
delivered("complete", "failure")
timers = [item["path"] for item in preview if item["path"].endswith(".timer")]
assert len(timers) == 2
call("systemctl", "start", *timers)
assert delivered("marker", "healthy")["collector"] == "file"
call("systemctl", "stop", *timers)
# a connected portable timer must run only the approved deployment
bundle = Path("/etc/vigilo/checks/portable")
probe = bundle / "bin/probe"
probe.write_text("#!/bin/sh\n[ ! -e /nix ] && [ ! -e /run/unit-report-token ] && [ -s /data/backup/index ]\n")
plan = bundle / "check.toml"
local = """[checks.portable]
command = ["/bin/probe"]
interval = "15s"
read_only_paths = ["/data/backup/index"]
"""
connected = config.read_text().split("[jobs.")[0] + local
alias = Path("/run/portable-alias")
alias.symlink_to("/data/backup")
plan.write_text(connected.replace(str(credential), str(alias / "index")))
pin = ["/etc/release", "check", "install", "portable"]
call(*pin)
result = subprocess.run(["/etc/release", "check", "run", "portable"], check=False, timeout=20)
assert result.returncode == 2
# a retargeted credential must never appear as a staged program
token_alias = Path("/run/portable-token")
token_alias.symlink_to(credential)
plan.write_text(connected.replace(str(credential), str(token_alias)))
call(*pin)
token_alias.unlink()
token_alias.symlink_to(probe)
assert subprocess.run(["/etc/release", "check", "run", "portable"], check=False, timeout=20).returncode == 2
plan.write_text(connected)
call(*pin)
changes = json.loads(call(*command, "--apply", str(plan)))
timer = next(item["path"] for item in changes if item["path"].endswith("-check-portable.timer"))
call("systemctl", "daemon-reload")
# the first script run must not depend on the earlier job and native queues
state = Path("/var/lib/vigilo-reports-machine")
state.rename(state.with_name("previous-machine-reports"))
assert not state.exists()
call("systemctl", "start", timer)
assert delivered("portable", "healthy")["collector"] == "script"
call("systemctl", "stop", timer)
# the supervisor must complete another observation while delivery is blocked
service = timer.removesuffix(".timer") + ".service"
reply.clear()
try:
    call("systemctl", "start", service)
    assert waiting.wait(timeout=10)
    call("systemctl", "start", service)
    count = call(
        "runuser", "-u", account, "--", "python", "-c",
        "import sqlite3; db = sqlite3.connect('file:/var/lib/vigilo-reports-machine/queue.db?mode=ro', uri=True); "
        "print(db.execute('SELECT count(*) FROM batches').fetchone()[0])",
    )
    assert count == "2", count
finally:
    reply.set()
first = delivered("portable", "healthy")
second = delivered("portable", "healthy")
assert first["run_id"] != second["run_id"]
for replacement in [connected.replace('id = "machine"', 'id = "new"'), local]:
    plan.write_text(replacement)
    call(*pin)
    logs = ("journalctl", "-u", service, "--no-pager")
    previous = call(*logs).count("stale check timer")
    assert subprocess.run(["systemctl", "start", service], check=False, timeout=20).returncode != 0
    call("journalctl", "--sync")
    assert call(*logs).count("stale check timer") == previous + 1
assert received.empty()
receiver.shutdown()
if original.is_symlink():
    root.rename(root.with_name("system-installed"))
    original.rename(root)
    call("systemctl", "daemon-reload")
