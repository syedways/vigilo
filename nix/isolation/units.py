import hashlib
import json
import sqlite3
import subprocess
import time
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

root = Path("/run/systemd/system")
config = Path("/run/machine.toml")
config.write_text("""[source]
id = "machine"
server_url = "http://127.0.0.1:1"
token_file = "/run/no-report-token"
[jobs.complete]
unit = "work.service"
interval = "1h"
report_within = "2h"
[checks.marker]
file = "/tmp/host-marker"
""")
Path("/tmp/host-marker").write_text("ready")
account = "vigilo-r-" + hashlib.sha256(b"machine").hexdigest()[:16]
call("systemd-sysusers", "--inline", f"u {account} -")
job = root / "work.service"
job.write_text("[Service]\nType=oneshot\nExecStart=/bin/sh -c 'exit 0'\n")
command = ("/etc/release", "config", "systemd", "--directory", str(root))
preview = json.loads(call(*command, str(config)))
assert len(preview) == 7
assert json.loads(call(*command, "--apply", str(config))) == preview
assert json.loads(call(*command, "--apply", str(config))) == []
call("systemctl", "daemon-reload")
call("systemctl", "start", job.name)
collect = next(item["path"] for item in preview if item["path"].endswith("-collect.service"))
call("systemctl", "start", collect)
queue = Path("/var/lib/vigilo-reports-machine/queue.db")
for _ in range(100):
    if queue.exists():
        with sqlite3.connect(f"file:{queue}?mode=ro", uri=True) as db:
            results = {
                item["check"]: item
                for row in db.execute("SELECT payload FROM batches")
                for payload in [json.loads(row[0])]
                for item in (payload if isinstance(payload, list) else [payload])
            }
        if len(results) == 2:
            break
    time.sleep(0.1)
else:
    raise AssertionError("missing completion or local observation")
assert results["machine-complete"]["outcome"] == "success"
assert results["machine-marker"]["collector"] == "file"
assert results["machine-marker"]["outcome"] == "healthy"
