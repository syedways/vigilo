"""In-guest helpers for the NixOS integration VM test."""

import base64
import json
import shlex
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

BASE = "http://127.0.0.1:8080"
ADMIN = {"Authorization": "Basic " + base64.b64encode(b"admin:test-admin-password").decode()}


def run(cmd):
    subprocess.run(cmd, shell=True, check=True, timeout=5)


def check_service_accounting(binary):
    def read(*args):
        result = subprocess.run([binary, *args], text=True, stdout=subprocess.PIPE, check=True, timeout=10)
        return json.loads(result.stdout)

    usage = read("check", "systemd", "--expect", "active", "vigilo-server.service")["evidence"]
    assert usage["cpu_usage_ms"] >= 0 and usage["memory_current_bytes"] > 0, usage
    batch = read("collect", "--source", "host", "--config", "/etc/vigilo-fixtures/plain-host.toml")
    epoch = batch[0]["evidence"]["epoch"]
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip().replace("-", "")
    assert len(epoch) == 32 and epoch != boot, epoch


def check_storage_suite(binary):
    def check_storage(args, outcome, reason):
        proc = subprocess.run(
            ["runuser", "-u", "vigilo-agent", "--", binary, "check", *shlex.split(args)],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            check=False,
            timeout=10,
        )
        assert proc.returncode == (0 if outcome == "healthy" else 1), (
            args,
            proc.returncode,
            proc.stdout,
        )
        result = json.loads(proc.stdout)
        assert result["outcome"] == outcome and result["reason"] == reason, result
        assert "private" not in proc.stdout, result
        if outcome == "unavailable":
            assert result["evidence"] is None, result

    run("mkdir -p /run/vigilo-network")
    run("mount -t tmpfs -o ro,nosuid,nodev,noexec tmpfs /run/vigilo-network")
    check_storage("mount --fs-type tmpfs /run/vigilo-network", "healthy", "mounted")
    run("mkdir -p -m 777 /mnt/private /mnt/bind")
    check_storage("mount --writable /mnt/private", "unhealthy", "not_mounted")
    run("mount -t tmpfs -o mode=0755 'private disk#1' /mnt/private")
    check_storage("mount --writable /mnt/private", "unhealthy", "not_writable")
    check_storage("mount --fs-type nfs4 /mnt/private", "unhealthy", "wrong_fs_type")
    check_storage("mount --mount-source private /mnt/private", "unhealthy", "wrong_source")
    check_storage("mount --sentinel ready /mnt/private", "unhealthy", "missing")
    run("touch /mnt/private/ready && ln -s ready /mnt/private/link")
    check_storage("mount --sentinel link /mnt/private", "unhealthy", "unsafe_path")
    run("touch /mnt/other && mount --bind /mnt/other /mnt/private/ready")
    check_storage("mount --sentinel ready /mnt/private", "unhealthy", "unsafe_path")
    run("umount /mnt/private/ready && chmod 700 /mnt/private")
    check_storage("file --expect absent /mnt/private/ready", "unavailable", "query_failed")
    run("chmod 777 /mnt/private && mount --bind /mnt/private /mnt/bind")
    check_storage("file --expect present /mnt/private/ready", "healthy", "present")
    check_storage(
        "mount --fs-type tmpfs --mount-source 'private disk#1' --sentinel ready --writable /mnt/bind",
        "healthy",
        "mounted",
    )
    run("mount -o remount,bind,ro /mnt/bind")
    check_storage("mount --writable /mnt/bind", "unhealthy", "not_writable")
    check_storage("mount --writable /mnt/private", "healthy", "mounted")
    run("umount /mnt/bind && umount /mnt/private")
    check_storage("mount --writable /mnt/private", "unhealthy", "not_mounted")


def check_credentials():
    def get(path, headers=None):
        req = urllib.request.Request(BASE + path, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, resp.read().decode("utf-8")
        except urllib.error.HTTPError as err:
            return err.code, err.read().decode("utf-8")

    def bearer(path):
        return {"Authorization": "Bearer " + Path(path).read_text().strip()}

    code, page = get("/reporting/agents", ADMIN)
    assert code == 200 and ">vm-agent</th><td>Online</td>" in page, (code, page)
    assert "/assets/agents.js?v=" in page and "/assets/app.css?v=" in page, page

    for asset in (
        "agents.js",
        "sources.js",
        "app.js",
        "checks.js",
        "incidents.js",
        "renderer.js",
        "runtime.js",
        "resources.js",
        "resources.css",
        "app.css",
        "charts.css",
        "metrics.css",
    ):
        code, _ = get(f"/assets/{asset}")
        assert code == 401, (asset, code)
        code, body = get(f"/assets/{asset}", ADMIN)
        assert code == 200 and len(body) > 0, (asset, code)

    reader = bearer("/run/vigilo-reader")
    assert get("/api/v1/checks/local/history", reader)[0] == 200
    for token_path in (
        "/run/vigilo-reader",
        "/run/vigilo-ops-primary",
        "/run/vigilo-ops-prev",
        "/run/vigilo-ops-other",
    ):
        code, status = get("/api/v1/status", bearer(token_path))
        assert code == 200 and all(
            token in status for token in ('"captured_at_ms"', '"local"', '"local_tcp"', '"vm-agent"')
        ), (token_path, code)

    actions = bearer("/run/vigilo-actions")
    for path, expected in (
        ("/api/v1/notifications", '"notifications"'),
        ("/api/v1/automations", '"automations"'),
    ):
        code, body = get(path, actions)
        assert code == 200 and expected in body, (path, code)
        assert get(path, reader)[0] == 403, path
    for denied in ("/api/v1/status", "/api/v1/incidents"):
        assert get(denied, actions)[0] == 403, denied


def main(args):
    match args:
        case ["accounting", binary]:
            check_service_accounting(binary)
        case ["storage", binary]:
            check_storage_suite(binary)
        case ["credentials"]:
            check_credentials()
        case _:
            raise ValueError(f"unknown command: {args}")


if __name__ == "__main__":
    main(sys.argv[1:])
