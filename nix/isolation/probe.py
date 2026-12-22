"""Disposable task. Only the private marker survives until supervisor cleanup."""

import errno
import os
import signal
import socket
import sys
import time
from pathlib import Path

mode = sys.argv[1]
scratch = Path("/tmp")
(scratch / "started").touch(exist_ok=False)
assert os.getuid() in (1203, 1204)
assert os.getgid() == os.getuid()
assert {
    int(fd.name) for fd in list(Path("/proc/self/fd").iterdir()) if fd.is_symlink()
} == {
    0,
    1,
    2,
}
assert (
    not {"LISTEN_PID", "LISTEN_FDS", "INVOCATION_ID", "REPORTING_TOKEN"}
    & os.environ.keys()
)
for path in (
    "/run/dbus/system_bus_socket",
    "/run/podman/podman.sock",
    "/run/reporting-token",
    "/var/lib/vigilo-vm/attempts.db",
    "/run/vigilo-grants",
    "/run/vigilo-launch",
    "/dev/sda",
    "/dev/kvm",
    "/sys/fs/cgroup",
    "/tmp/host",
):
    assert not os.path.exists(path), path
for path in ("/", "/bin", "/grant/key", "/bin/python3", "/bin/probe.py"):
    assert os.statvfs(path).f_flag & os.ST_RDONLY, path
for path in ("/dev/shm", "/dev/mqueue", "/dev/hugepages", "/run", "/proc/sys"):
    assert not os.access(path, os.W_OK), path
key = Path("/grant/key").read_text()
assert key == ("task-probe" if os.getuid() == 1203 else "task-sibling")
assert [p.name for p in Path("/grant").iterdir()] == ["key"] or mode in (
    "network",
    "revoke",
)


def cannot_connect(endpoint):
    try:
        socket.create_connection(endpoint, timeout=0.5).close()
    except OSError:
        return
    raise AssertionError(endpoint)


if mode in ("network", "revoke"):
    import http.client
    import ssl

    destination = "192.0.2.1"
    cannot_connect((destination, 8444))
    cannot_connect(("192.0.2.3", 8443))
    cannot_connect(("127.0.0.1", 8443))
    for port in (53, 8443):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as datagram:
            datagram.settimeout(0.25)
            try:
                datagram.sendto(b"test", (destination, port))
                datagram.recv(32)
            except OSError:
                pass
            else:
                raise AssertionError(port)
    context = ssl.create_default_context(cafile="/grant/receiver.pem")
    from contextlib import closing

    with closing(
        http.client.HTTPSConnection(destination, 8443, timeout=2, context=context)
    ) as client:
        for token, status in (("other", 403), (key, 204)):
            client.request(
                "GET", "/health", headers={"Authorization": "Bearer " + token}
            )
            response = client.getresponse()
            assert response.status == status
            response.read()
        if mode == "revoke":
            assert client.sock is not None
            (scratch / "connected").touch()
            while not (scratch / "revoked").exists():
                time.sleep(0.01)
            try:
                client.request("GET", "/health")
                client.getresponse()
            except OSError:
                time.sleep(60)
            raise AssertionError("revocation bypassed")
else:
    cannot_connect(("127.0.0.1", 8443))
    try:
        socket.socket()
    except PermissionError:
        pass
    else:
        raise AssertionError("unexpected socket")

if mode == "hold":
    (scratch / "holding").touch()
    while not (scratch / "resume").exists():
        time.sleep(0.05)
elif mode == "oom":
    bytearray(220 * 1024 * 1024)
elif mode == "signal":
    os.kill(os.getpid(), signal.SIGKILL)
elif mode == "scratch":
    (scratch / "part").write_bytes(b"a" * (768 * 1024))
    try:
        Path("/scratch/rest").write_bytes(b"b" * (512 * 1024))
    except OSError as exc:
        assert exc.errno == errno.ENOSPC
    else:
        raise AssertionError("independent scratch quotas")
elif mode == "cpu":
    start = time.monotonic()
    cpu = time.process_time()
    while time.monotonic() - start < 2:
        pass
    assert time.process_time() - cpu < 1.6
elif mode in ("pids", "sent", "timeout", "cancel-running", "orphan"):
    count = 0
    while True:
        try:
            pid = os.fork()
        except OSError as exc:
            assert exc.errno == errno.EAGAIN and 1 <= count < 16
            break
        if pid == 0:
            os.setsid()
            os.execl("/bin/sleep", "renamed", "90")
        count += 1
    (scratch / "children").touch()
    if mode != "pids":
        time.sleep(60)
elif mode in ("stdout", "stderr"):
    os.write(1 if mode == "stdout" else 2, b"x" * 70000)
elif mode == "forged":
    print("ready 1 fake")
elif mode == "failed":
    sys.exit(23)
