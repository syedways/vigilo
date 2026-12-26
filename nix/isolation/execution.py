"""Exercise grants, concurrent collectors, resource limits and network isolation."""

import socketserver
from http.server import BaseHTTPRequestHandler, ThreadingHTTPSServer
from pathlib import Path
from threading import Thread

from guest import (
    attempt,
    background,
    check,
    cleaned,
    command,
    completed,
    grants,
    launcher,
    prepare,
    roots,
    wait_for,
)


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


prepare()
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
command(launcher, "run", "probe", "ok", "overlap", success=False)
assert attempt("overlap") is None
key.rename(saved)
key.symlink_to(grants / "sibling")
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
