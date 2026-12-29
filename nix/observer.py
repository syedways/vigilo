"""Guest daemons and fast local polling helpers for the observer VM test."""

import base64
import json
import os
import signal
import sqlite3
import ssl
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import StreamRequestHandler, UnixStreamServer

ADMIN_AUTH = "Basic " + base64.b64encode(b"admin:test-admin-password").decode()
BASE_URL = "https://127.0.0.1:8443"
EVENTS_PATH = Path("/run/observer-events.jsonl")
READERS = (
    "/run/vigilo-reader-monitoring",
    "/run/vigilo-reader-incidents",
    "/run/vigilo-reader-actions",
    "/run/vigilo-reader-all",
)
SSL_CTX = ssl.create_default_context()


def request(url, *, method="GET", headers=None, data=None):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    ctx = SSL_CTX if url.startswith("https://") else None
    try:
        with urllib.request.urlopen(req, timeout=5, context=ctx) as resp:
            return resp.status, resp.read().decode("utf-8")
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode("utf-8")


def api_get(path):
    code, body = request(f"{BASE_URL}{path}", headers={"Authorization": ADMIN_AUTH})
    assert code == 200, (path, code, body)
    return json.loads(body)


def read_events():
    if not EVENTS_PATH.exists():
        return []
    return [json.loads(line) for line in EVENTS_PATH.read_text().splitlines() if line.strip()]


def wait_until(predicate, label, limit=80, interval=0.1):
    deadline = time.monotonic() + limit
    last = None
    while time.monotonic() < deadline:
        try:
            value = predicate()
            if value is not None and value is not False:
                return value
        except (AssertionError, OSError, urllib.error.URLError, json.JSONDecodeError) as exc:
            last = exc
        time.sleep(interval)
    raise AssertionError(f"timed out waiting for {label}: {last}")


def run_receiver():
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/alert":
                self.send_response(404)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b""
            if self.headers.get("Authorization") != "Bearer observer-webhook-secret":
                self.send_response(401)
                self.end_headers()
                return
            record = {
                "event_id": self.headers.get("X-Vigilo-Event-Id"),
                "payload": json.loads(raw.decode()) if raw else None,
            }
            with lock, EVENTS_PATH.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(record) + "\n")
            self.send_response(204)
            self.end_headers()

        def log_message(self, format, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 9090), Handler)
    signal.signal(
        signal.SIGTERM,
        lambda *_: threading.Thread(target=server.shutdown, daemon=True).start(),
    )
    server.serve_forever()


def run_lock_holder():
    db = sqlite3.connect("/var/lib/vigilo/vigilo.db", isolation_level=None)
    try:
        db.execute("BEGIN IMMEDIATE")
        Path("/tmp/lock-ready").touch()
        while not os.path.exists("/tmp/lock-release"):
            time.sleep(0.05)
        db.execute("ROLLBACK")
    finally:
        db.close()


def run_control():
    lock = threading.Lock()
    state = {"stalled": False, "provider_down": False}
    release = threading.Event()
    release.set()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/blocker":
                with lock:
                    wait = state["stalled"]
                if wait:
                    release.wait()
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.end_headers()
                self.wfile.write(b"ok\n")
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            if length > 0:
                self.rfile.read(length)
            match self.path:
                case "/control/stall":
                    with lock:
                        state["stalled"] = True
                        release.clear()
                    self.send_response(204)
                case "/control/release":
                    with lock:
                        state["stalled"] = False
                        release.set()
                    self.send_response(204)
                case "/control/fail-provider":
                    with lock:
                        state["provider_down"] = True
                    self.send_response(204)
                case "/notify":
                    with lock:
                        down = state["provider_down"]
                    self.send_response(503 if down else 204)
                case _:
                    self.send_response(404)
            self.end_headers()

        def log_message(self, format, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 9091), Handler)

    def stop(*_):
        release.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    server.serve_forever()


def check_readiness_access(ready_code, ready_body):
    code, body = request(f"{BASE_URL}/healthz")
    assert (code, body) == (200, "ok\n"), (code, body)
    code, body = request(f"{BASE_URL}/readyz")
    assert (code, body) == (ready_code, ready_body), (code, body)
    code, body = request(f"{BASE_URL}/api/v1/readiness")
    assert code == 401, (code, body)
    for token_path in READERS:
        token = Path(token_path).read_text().strip()
        code, body = request(
            f"{BASE_URL}/api/v1/readiness",
            headers={"Authorization": f"Bearer {token}"},
        )
        assert code == 403, (token_path, code, body)
    return api_get("/api/v1/readiness")


def wait_readiness(mode, arg=None):
    threshold = int(arg) if arg is not None else None

    first_evaluation = None
    started_ms = time.time_ns() // 1_000_000
    local_seen_ms = None

    def match_state():
        nonlocal first_evaluation, local_seen_ms
        # Storage can recover just before the old local probe deadline expires.
        # Wait for a fresh result, then a readiness sample taken after we saw it.
        if mode == "recovered" and local_seen_ms is None:
            latest = api_get("/api/v1/checks/local")["latest"]
            if latest and latest["checked_at_ms"] > started_ms:
                local_seen_ms = time.time_ns() // 1_000_000
            return None
        s = api_get("/api/v1/readiness")
        match mode:
            case "stalled":
                ok = (
                    (not s["ready"])
                    and s["storage"] == "writable"
                    and s["overdue_probes"] == ["local"]
                    and s["active_probes"] == 2
                )
            case "stalled-next":
                ok = (not s["ready"]) and s["sampled_at_ms"] > threshold
            case "recovered":
                ok = (
                    s["sampled_at_ms"] > local_seen_ms
                    and s["ready"]
                    and s["storage"] == "writable"
                    and s["overdue_probes"] == []
                )
            case "blocked":
                ok = (
                    (not s["ready"])
                    and s["storage"] == "failed"
                    and s["actions"] is None
                    and s["overdue_reports"] is None
                )
            case "blocked-next":
                ok = (
                    (not s["ready"])
                    and s["storage"] == "failed"
                    and s["sampled_at_ms"] > threshold
                )
            case "provider-failed":
                actions = s.get("actions")
                ok = bool(
                    actions
                    and actions["pending_notifications"] == 1
                    and actions["last_attempt_outcome"] == "retryable_error"
                    and actions["last_attempt_at_ms"] is not None
                )
            case "sampled-after":
                ok = s["sampled_at_ms"] > threshold
            case "evaluated-at":
                # An evaluation finishing after the clock step may have started before it.
                evaluated = s.get("last_evaluation_at_ms") or 0
                if evaluated >= threshold and first_evaluation is None:
                    first_evaluation = evaluated
                ok = first_evaluation is not None and evaluated > first_evaluation
            case _:
                raise ValueError(f"unknown mode: {mode}")
        return s if ok else None

    return wait_until(match_state, f"readiness {mode}")


def wait_reachability(outcome, status_code=None):
    expected_code = int(status_code) if status_code is not None else None

    def match():
        latest = api_get("/api/v1/checks/reachability")["latest"]
        if not latest or latest["outcome"] != outcome:
            return None
        if expected_code is not None and latest.get("status_code") != expected_code:
            return None
        return latest

    return wait_until(match, f"reachability {outcome}")


def wait_heartbeat(after_ms=None):
    cutoff = int(after_ms) if after_ms is not None else None

    def match():
        latest = api_get("/api/v1/sources/primary")["checks"][0]["latest"]
        at = latest["observed_at_ms"] if latest else None
        if at is None:
            return None
        if cutoff is not None and at <= cutoff:
            return None
        return at

    return wait_until(match, f"heartbeat after {cutoff}")


def heartbeat_failures():
    proc = subprocess.run(
        [
            "journalctl",
            "-u",
            "vigilo-server.service",
            "--no-pager",
            "-o",
            "cat",
        ],
        timeout=5,
        capture_output=True,
        text=True,
        check=True,
    )
    return sum(1 for line in proc.stdout.splitlines() if "server heartbeat:" in line)


def query(args):
    match args:
        case ["readiness-access", ready_code, ready_body]:
            return check_readiness_access(int(ready_code), ready_body)
        case ["get", path]:
            return api_get(path)
        case ["post-result", token, payload]:
            code, body = request(
                f"{BASE_URL}/api/v1/report/results",
                method="POST",
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                },
                data=payload.encode("utf-8"),
            )
            assert code == 204, (code, body)
        case ["control-post", action]:
            code, body = request(f"http://127.0.0.1:9091/control/{action}", method="POST")
            assert code == 204, (code, body)
        case ["events"]:
            return read_events()
        case ["wait-events", count]:
            target = int(count)
            return wait_until(
                lambda: ev if len(ev := read_events()) >= target else None,
                f"{target} observer events",
            )
        case ["wait-readiness", mode, *rest]:
            return wait_readiness(mode, rest[0] if rest else None)
        case ["wait-reachability", outcome, *rest]:
            return wait_reachability(outcome, rest[0] if rest else None)
        case ["wait-heartbeat", *rest]:
            return wait_heartbeat(rest[0] if rest else None)
        case ["heartbeat-failures"]:
            return heartbeat_failures()
        case ["wait-heartbeat-failure", target]:
            want = int(target)
            return wait_until(
                lambda: n if (n := heartbeat_failures()) >= want else None,
                f"{want} heartbeat failures",
                interval=0.25,
            )
        case _:
            raise ValueError(f"unknown command: {args}")


class QueryHandler(StreamRequestHandler):
    def handle(self):
        self.request.settimeout(5)
        result = query(json.load(self.rfile))
        self.wfile.write(json.dumps({"result": result}).encode())


class QueryServer(UnixStreamServer):
    def handle_error(self, request, client_address):
        # Preserve the original traceback even for an unexpected API response.
        # A disconnected driver cannot receive the diagnostic.
        with suppress(OSError):
            request.sendall(json.dumps({"error": traceback.format_exc()}).encode())


def serve(daemon):
    # Reuse the guest's Python interpreter and TLS context for every driver query.
    # Only root in this guest may query the authenticated APIs through this socket.
    path = Path("/run/vigilo-drill.sock")
    path.unlink(missing_ok=True)
    os.umask(0o077)
    with QueryServer(str(path), QueryHandler) as queries:
        worker = threading.Thread(target=queries.serve_forever, daemon=True)
        worker.start()
        try:
            daemon()
        finally:
            queries.shutdown()
            worker.join()


if __name__ == "__main__":
    match sys.argv[1:]:
        case ["receiver"]:
            serve(run_receiver)
        case ["control"]:
            serve(run_control)
        case ["lock-holder"]:
            run_lock_holder()
        case _:
            raise ValueError("unknown observer fixture")
