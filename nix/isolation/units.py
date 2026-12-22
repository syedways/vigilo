import hashlib
import json
import queue
import secrets
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
import subprocess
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
token = secrets.token_hex(32)
credential = Path("/run/unit-report-token")
credential.write_text(token)
credential.chmod(0o600)


class Receiver(BaseHTTPRequestHandler):
    def do_POST(self):
        assert self.headers["Authorization"] == f"Bearer {token}"
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.send_response(204)
        self.end_headers()
        for observation in data if isinstance(data, list) else [data]:
            received.put(observation)


receiver = HTTPServer(("127.0.0.1", 0), Receiver)
threading.Thread(target=receiver.serve_forever, daemon=True).start()
root = Path("/run/systemd/system")
config = Path("/run/machine.toml")
config.write_text(f"""[source]
id = "machine"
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
call("systemd-sysusers", "--inline", f"u {account} -")
job = root / "work.service"
job.write_text("[Service]\nType=oneshot\nExecStart=/bin/sh -c 'exit 0'\n")
command = ("/etc/release", "config", "systemd", "--directory", str(root))
preview = json.loads(call(*command, str(config)))
assert len(preview) == 7
assert json.loads(call(*command, "--apply", str(config))) == preview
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
assert subprocess.run(["systemctl", "start", job.name], timeout=15).returncode != 0
delivered("complete", "failure")
collect = next(item["path"] for item in preview if item["path"].endswith("-collect.service"))
call("systemctl", "start", collect)
assert delivered("marker", "healthy")["collector"] == "file"
receiver.shutdown()
