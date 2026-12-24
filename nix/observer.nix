{ module, vigilo }:
{ lib, pkgs, ... }:
let
  certs = pkgs.runCommand "vigilo-observer-certs" { nativeBuildInputs = [ pkgs.openssl ]; } ''
    mkdir -p "$out"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
      -subj "/CN=vigilo-test-ca" \
      -addext "basicConstraints=critical,CA:TRUE" \
      -addext "keyUsage=critical,keyCertSign,cRLSign" \
      -keyout ca.key -out "$out/ca.crt"
    for role in observer primary; do
      cat > "$role.ext" <<EOF
    subjectAltName=DNS:$role,IP:127.0.0.1
    extendedKeyUsage=serverAuth
    EOF
      openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
        -subj "/CN=$role" -keyout "$out/$role.key" -out "$role.csr"
      openssl x509 -req -in "$role.csr" -CA "$out/ca.crt" -CAkey ca.key -CAcreateserial \
        -days 3650 -extfile "$role.ext" -out "$out/$role.crt"
    done
  '';
  tlsSetup = role: {
    wantedBy = [ "multi-user.target" ];
    before = [ "vigilo-server.service" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = pkgs.writeShellScript "vigilo-tls-setup-${role}" ''
        set -eu
        install -d -m 0755 /run/vigilo-tls
        install -m 0600 -o vigilo-server -g vigilo-server ${certs}/${role}.key /run/vigilo-tls/server.key
      '';
    };
  };
  receiverScript = pkgs.writeScript "vigilo-observer-receiver" ''
    #!${pkgs.python3}/bin/python3 -u
    import json
    import signal
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    lock = threading.Lock()
    PATHS = {
        "/alert": ("/run/observer-events.jsonl", "Bearer observer-webhook-secret"),
        "/rehearsal": ("/run/rehearsal-events.jsonl", None),
    }

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            entry = PATHS.get(self.path)
            if entry is None:
                self.send_response(404)
                self.end_headers()
                return
            out_path, auth = entry
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b""
            if auth is not None and self.headers.get("Authorization") != auth:
                self.send_response(401)
                self.end_headers()
                return
            record = {
                "event_id": self.headers.get("X-Vigilo-Event-Id"),
                "payload": json.loads(raw.decode()) if raw else None,
            }
            with lock:
                with open(out_path, "a", encoding="utf-8") as handle:
                    handle.write(json.dumps(record) + "\n")
            self.send_response(204)
            self.end_headers()

        def log_message(self, format, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 9090), Handler)
    server.daemon_threads = True

    def stop(signum, frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    server.serve_forever()
  '';
  rehearsalExitScript = pkgs.writeShellScript "vigilo-rehearsal-exit" ''
    printf '%s:%s:%s' "$SERVICE_RESULT" "$EXIT_CODE" "$EXIT_STATUS" > /run/rehearsal/exit-status
  '';
  lockHolderScript = pkgs.writeScript "vigilo-lock-holder" ''
    #!${pkgs.python3}/bin/python3 -u
    import os
    import sqlite3
    import time

    db = sqlite3.connect("/var/lib/vigilo/vigilo.db", isolation_level=None)
    try:
        db.execute("BEGIN IMMEDIATE")
        open("/tmp/lock-ready", "w").close()
        while not os.path.exists("/tmp/lock-release"):
            time.sleep(0.1)
        db.execute("ROLLBACK")
    finally:
        db.close()
  '';
  controlScript = pkgs.writeScript "vigilo-drill-control" ''
    #!${pkgs.python3}/bin/python3 -u
    import json
    import signal
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    lock = threading.Lock()
    stalled = False
    provider_down = False
    release = threading.Event()
    release.set()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/blocker":
                with lock:
                    wait = stalled
                if wait:
                    release.wait()
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.end_headers()
                self.wfile.write(b"ok\n")
                return
            if self.path == "/control/state":
                with lock:
                    body = json.dumps({"stalled": stalled, "provider_down": provider_down}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            global stalled, provider_down
            length = int(self.headers.get("Content-Length", "0"))
            if length > 0:
                self.rfile.read(length)
            if self.path == "/control/stall":
                with lock:
                    stalled = True
                    release.clear()
                self.send_response(204)
            elif self.path == "/control/release":
                with lock:
                    stalled = False
                    release.set()
                self.send_response(204)
            elif self.path == "/control/fail-provider":
                with lock:
                    provider_down = True
                self.send_response(204)
            elif self.path == "/control/restore-provider":
                with lock:
                    provider_down = False
                self.send_response(204)
            elif self.path == "/notify":
                with lock:
                    down = provider_down
                self.send_response(503 if down else 204)
            else:
                self.send_response(404)
            self.end_headers()

        def log_message(self, format, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 9091), Handler)
    server.daemon_threads = True

    def stop(signum, frame):
        release.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    server.serve_forever()
  '';
in
{
  name = "vigilo-observer";
  nodes = {
    observer = {
      imports = [ module ];
      system.stateVersion = "26.11";
      documentation.enable = false;
      virtualisation = {
        cores = 1;
        memorySize = 512;
      };
      security.pki.certificateFiles = [ "${certs}/ca.crt" ];
      networking.firewall.allowedTCPPorts = [ 8443 ];
      environment.systemPackages = [
        pkgs.curl
        pkgs.python3
        vigilo
      ];
      systemd.tmpfiles.rules = [
        "f /run/vigilo-observer-admin 0600 root root - test-admin-password"
        "f /run/vigilo-heartbeat-token 0600 root root - ${lib.concatStrings (lib.replicate 32 "ac")}"
        "f /run/vigilo-observer-webhook 0600 root root - observer-webhook-secret"
      ];
      systemd.services = {
        vigilo-tls-setup = tlsSetup "observer";
        vigilo-observer-receiver = {
          wantedBy = [ "multi-user.target" ];
          before = [ "vigilo-server.service" ];
          serviceConfig = {
            ExecStart = receiverScript;
            Restart = "on-failure";
          };
        };
        vigilo-server = {
          after = [
            "vigilo-tls-setup.service"
            "vigilo-observer-receiver.service"
          ];
          requires = [
            "vigilo-tls-setup.service"
            "vigilo-observer-receiver.service"
          ];
        };
      };
      services.vigilo.server = {
        enable = true;
        admin.passwordFile = "/run/vigilo-observer-admin";
        settings = {
          listen = "0.0.0.0:8443";
          admin.username = "admin";
          tls = {
            certificate_file = "${certs}/observer.crt";
            key_file = "/run/vigilo-tls/server.key";
          };
          checks = {
            progress = {
              kind = "reported";
              source = "primary";
              interval = "5s";
              report_within = "5m";
              failure_threshold = 1;
              recovery_threshold = 1;
              reminder_interval = "6h";
            };
            reachability = {
              url = "https://primary:8443/readyz";
              expected_status = [ 200 ];
              interval = "5s";
              timeout = "2s";
            };
          };
        };
        sources.primary.tokenFile = "/run/vigilo-heartbeat-token";
        notifications.independent = {
          kind = "webhook";
          method = "POST";
          url = "http://127.0.0.1:9090/alert";
          checks = [ "progress" ];
          on = [
            "open"
            "reminder"
            "recover"
          ];
          headerSecrets.authorization = {
            file = "/run/vigilo-observer-webhook";
            prefix = "Bearer ";
          };
        };
      };
    };

    primary = {
      imports = [ module ];
      system.stateVersion = "26.11";
      documentation.enable = false;
      virtualisation = {
        cores = 1;
        memorySize = 512;
      };
      security.pki.certificateFiles = [ "${certs}/ca.crt" ];
      networking.firewall.allowedTCPPorts = [ 8443 ];
      environment.systemPackages = [
        pkgs.curl
        pkgs.python3
      ];
      systemd.tmpfiles.rules = [
        "f /run/vigilo-primary-admin 0600 root root - test-admin-password"
        "f /run/vigilo-heartbeat-token 0600 root root - ${lib.concatStrings (lib.replicate 32 "ac")}"
        "f /run/vigilo-source-host 0600 root root - ${lib.concatStrings (lib.replicate 32 "bc")}"
        "f /run/vigilo-reader-monitoring 0600 root root - ${lib.concatStrings (lib.replicate 32 "ab")}"
        "f /run/vigilo-reader-incidents 0600 root root - ${lib.concatStrings (lib.replicate 32 "cd")}"
        "f /run/vigilo-reader-actions 0600 root root - ${lib.concatStrings (lib.replicate 32 "ef")}"
        "f /run/vigilo-reader-all 0600 root root - ${lib.concatStrings (lib.replicate 32 "12")}"
      ];
      systemd.services = {
        vigilo-tls-setup = tlsSetup "primary";
        vigilo-drill-control = {
          wantedBy = [ "multi-user.target" ];
          before = [ "vigilo-server.service" ];
          serviceConfig = {
            ExecStart = controlScript;
            Restart = "on-failure";
          };
        };
        vigilo-server = {
          after = [
            "vigilo-tls-setup.service"
            "vigilo-drill-control.service"
          ];
          requires = [
            "vigilo-tls-setup.service"
            "vigilo-drill-control.service"
          ];
        };
      };
      services.vigilo.server = {
        enable = true;
        admin.passwordFile = "/run/vigilo-primary-admin";
        heartbeat.tokenFile = "/run/vigilo-heartbeat-token";
        readers = {
          monitoring.tokenFile = "/run/vigilo-reader-monitoring";
          incidents = {
            tokenFile = "/run/vigilo-reader-incidents";
            scopes = [ "incidents" ];
          };
          actions = {
            tokenFile = "/run/vigilo-reader-actions";
            scopes = [ "actions" ];
          };
          all = {
            tokenFile = "/run/vigilo-reader-all";
            scopes = [
              "monitoring"
              "incidents"
              "actions"
            ];
          };
        };
        sources.host.tokenFile = "/run/vigilo-source-host";
        notifications.primary_alerts = {
          kind = "webhook";
          method = "POST";
          url = "http://127.0.0.1:9091/notify";
          checks = [ "service" ];
          on = [
            "open"
            "recover"
          ];
        };
        settings = {
          listen = "0.0.0.0:8443";
          admin.username = "admin";
          max_concurrent_probes = 1;
          actions.initial_backoff = "1h";
          tls = {
            certificate_file = "${certs}/primary.crt";
            key_file = "/run/vigilo-tls/server.key";
          };
          heartbeat = {
            server_url = "https://observer:8443";
            source = "primary";
            check = "progress";
            interval = "5s";
          };
          checks = {
            blocker = {
              url = "http://127.0.0.1:9091/blocker";
              interval = "5s";
              timeout = "10m";
            };
            local = {
              url = "https://127.0.0.1:8443/healthz";
              interval = "5s";
              timeout = "2s";
            };
            service = {
              kind = "reported";
              source = "host";
              interval = "1m";
              report_within = "168h";
              failure_threshold = 1;
              recovery_threshold = 1;
            };
          };
        };
      };
    };
  };

  testScript = ''
    import json
    import time
    from datetime import timedelta

    timeout = timedelta(seconds=90)
    ADMIN = "admin:test-admin-password"
    READERS = [
        "/run/vigilo-reader-monitoring",
        "/run/vigilo-reader-incidents",
        "/run/vigilo-reader-actions",
        "/run/vigilo-reader-all",
    ]
    HEARTBEAT_TOKEN = "${lib.concatStrings (lib.replicate 32 "ac")}"
    HOST_TOKEN = "${lib.concatStrings (lib.replicate 32 "bc")}"

    def wait_until(predicate, label, limit=90):
        deadline = time.monotonic() + limit
        last = None
        while time.monotonic() < deadline:
            try:
                value = predicate()
                if value:
                    return value
            except Exception as exc:
                last = exc
            time.sleep(0.5)
        raise AssertionError(f"timed out waiting for {label}: {last}")

    def curl_raw(node, url, args=""):
        output = node.succeed(
            f"curl -sS --max-time 5 {args} -w '\\n%{{http_code}}' '{url}'",
            timeout=timeout,
        )
        body, code = output.rsplit("\n", 1)
        return int(code), body

    def api_get(node, base, path):
        code, body = curl_raw(node, f"{base}{path}", f"-u '{ADMIN}'")
        assert code == 200, (path, code, body)
        return json.loads(body)

    def assert_readiness_access(ready_code, ready_body):
        code, body = curl_raw(primary, "https://127.0.0.1:8443/healthz")
        assert (code, body) == (200, "ok\n"), (code, body)
        code, body = curl_raw(primary, "https://127.0.0.1:8443/readyz")
        assert (code, body) == (ready_code, ready_body), (code, body)
        code, body = curl_raw(primary, "https://127.0.0.1:8443/api/v1/readiness")
        assert code == 401, (code, body)
        for token_path in READERS:
            token = primary.succeed(f"cat {token_path}", timeout=timeout).strip()
            code, body = curl_raw(
                primary,
                "https://127.0.0.1:8443/api/v1/readiness",
                f"-H 'Authorization: Bearer {token}'",
            )
            assert code == 403, (token_path, code, body)
        return api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness")

    def observer_events():
        raw = observer.succeed(
            "if [ -f /run/observer-events.jsonl ]; then cat /run/observer-events.jsonl; fi",
            timeout=timeout,
        )
        return [json.loads(line) for line in raw.splitlines() if line.strip()]

    def rehearsal_events():
        raw = observer.succeed(
            "if [ -f /run/rehearsal-events.jsonl ]; then cat /run/rehearsal-events.jsonl; fi",
            timeout=timeout,
        )
        return [json.loads(line) for line in raw.splitlines() if line.strip()]

    def observer_progress_ms():
        latest = api_get(observer, "https://127.0.0.1:8443", "/api/v1/sources/primary")["checks"][0]["latest"]
        return latest["observed_at_ms"] if latest else None

    def observer_reachability():
        return api_get(observer, "https://127.0.0.1:8443", "/api/v1/checks/reachability")["latest"]

    def sync_for_recovery():
        obs_now = int(observer.succeed("date +%s", timeout=timeout).strip())
        observer.succeed(f"date -s '@{obs_now + 4}'", timeout=timeout)
        primary.succeed(f"date -s '@{obs_now + 2}'", timeout=timeout)

    def assert_event(event, inc_id, kind):
        assert event["payload"]["incident"]["check_id"] == "progress", event
        expected_id = f"incident:{inc_id}:{kind}:independent"
        assert event["event_id"] == expected_id, (expected_id, event)

    def wait_fresh_heartbeat(after_ms):
        def check():
            at = observer_progress_ms()
            return at if at is not None and at > after_ms else None
        return wait_until(check, f"fresh heartbeat after {after_ms}")

    start_all()
    for node in (observer, primary):
        node.wait_for_unit("vigilo-server.service", timeout=timeout)
        node.wait_for_open_port(8443, timeout=timeout)

    obs_now = int(observer.succeed("date +%s", timeout=timeout).strip())
    observer.succeed(f"date -s '@{obs_now + 2}'", timeout=timeout)
    primary.succeed(f"date -s '@{obs_now}'", timeout=timeout)

    baseline = assert_readiness_access(200, "ok\n")
    assert baseline["ready"] is True, baseline
    wait_until(lambda: observer_progress_ms() is not None, "initial heartbeat")
    wait_until(
        lambda: (r := observer_reachability()) and r["outcome"] == "up",
        "initial reachability probe",
    )
    assert observer_events() == []

    with subtest("stalled probe scheduler while HTTP still answers"):
        primary.succeed("curl -fsS -X POST http://127.0.0.1:9091/control/stall", timeout=timeout)
        stalled = wait_until(
            lambda: (s := api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness"))
            and (not s["ready"])
            and s["storage"] == "writable"
            and s["overdue_probes"] == ["local"]
            and s["active_probes"] == 2
            and s,
            "stalled probe readiness",
        )
        assert_readiness_access(503, "not ready\n")
        wait_until(
            lambda: (s := api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness"))
            and (not s["ready"])
            and s["sampled_at_ms"] > stalled["sampled_at_ms"],
            "second stalled sample",
        )
        last_obs_ms = observer_progress_ms()
        time.sleep(6)
        assert observer_progress_ms() == last_obs_ms
        wait_until(
            lambda: (r := observer_reachability()) and r["outcome"] == "down" and r["status_code"] == 503,
            "reachability reports 503",
        )

        observer.succeed(f"date -s '@{(last_obs_ms + 290_000) // 1000}'", timeout=timeout)
        time.sleep(2.5)
        assert observer_events() == []

        observer.succeed(f"date -s '@{(last_obs_ms + 305_000) // 1000}'", timeout=timeout)
        wait_until(lambda: len(observer_events()) == 1, "observer alert for stalled scheduler")
        ev = observer_events()[0]
        inc1 = ev["payload"]["incident"]["id"]
        assert_event(ev, inc1, "open")
        assert ev["payload"]["incident"]["reason"] == "missing_report", ev

        sync_for_recovery()
        primary.succeed("curl -fsS -X POST http://127.0.0.1:9091/control/release", timeout=timeout)
        wait_until(
            lambda: (s := api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness"))
            and s["ready"]
            and s["overdue_probes"] == [],
            "primary recovers from stall",
        )
        assert_readiness_access(200, "ok\n")
        wait_until(lambda: (r := observer_reachability()) and r["outcome"] == "up", "reachability recovers")
        wait_until(lambda: len(observer_events()) == 2, "observer recovery after stall")
        assert_event(observer_events()[1], inc1, "recover")

    with subtest("blocked database writes while HTTP still answers"):
        prev_obs = observer_progress_ms()
        wait_fresh_heartbeat(prev_obs)
        primary.succeed(
            "rm -f /tmp/lock-ready /tmp/lock-release && "
            "systemd-run --unit=vigilo-lock-holder -p User=vigilo-server -p Group=vigilo-server "
            "${lockHolderScript}",
            timeout=timeout,
        )
        primary.wait_for_file("/tmp/lock-ready", timeout=timeout)
        blocked = wait_until(
            lambda: (s := api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness"))
            and (not s["ready"])
            and s["storage"] == "failed"
            and s["actions"] is None
            and s["overdue_reports"] is None
            and s,
            "blocked write readiness",
        )
        assert_readiness_access(503, "not ready\n")
        wait_until(
            lambda: (s := api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness"))
            and (not s["ready"])
            and s["storage"] == "failed"
            and s["sampled_at_ms"] > blocked["sampled_at_ms"],
            "second failed storage sample",
        )
        last_obs_ms = observer_progress_ms()
        time.sleep(6)
        assert observer_progress_ms() == last_obs_ms

        observer.succeed(f"date -s '@{(last_obs_ms + 305_000) // 1000}'", timeout=timeout)
        wait_until(lambda: len(observer_events()) == 3, "observer alert for blocked writes")
        inc2 = observer_events()[2]["payload"]["incident"]["id"]
        assert_event(observer_events()[2], inc2, "open")

        sync_for_recovery()
        primary.succeed("touch /tmp/lock-release", timeout=timeout)
        wait_until(
            lambda: primary.execute("systemctl is-active vigilo-lock-holder", timeout=timeout)[0] != 0,
            "lock holder exits",
        )
        wait_until(
            lambda: (s := api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness"))
            and s["ready"]
            and s["storage"] == "writable"
            and s["overdue_probes"] == [],
            "primary recovers from blocked writes",
        )
        assert_readiness_access(200, "ok\n")
        wait_until(lambda: len(observer_events()) == 4, "observer recovery after blocked writes")
        assert_event(observer_events()[3], inc2, "recover")

    with subtest("primary notification provider failure keeps progress advancing"):
        prev_obs = observer_progress_ms()
        wait_fresh_heartbeat(prev_obs)
        primary.succeed("curl -fsS -X POST http://127.0.0.1:9091/control/fail-provider", timeout=timeout)
        primary_now_ms = int(primary.succeed("date +%s%3N", timeout=timeout).strip())
        payload = json.dumps({
            "source": "host",
            "check": "service",
            "run_id": "provider-fail-1",
            "observed_at_ms": primary_now_ms - 1000,
            "outcome": "failure",
        })
        code, body = curl_raw(
            primary,
            "https://127.0.0.1:8443/api/v1/report/results",
            f"-X POST -H 'Authorization: Bearer {HOST_TOKEN}' -H 'Content-Type: application/json' -d '{payload}'",
        )
        assert code == 204, (code, body)
        diag = wait_until(
            lambda: (s := api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness"))
            and s["actions"]
            and s["actions"]["pending_notifications"] == 1
            and s["actions"]["last_attempt_outcome"] == "retryable_error"
            and s["actions"]["last_attempt_at_ms"] is not None
            and s,
            "recorded primary provider failure",
        )
        assert diag["ready"] is True and diag["storage"] == "writable", diag
        assert_readiness_access(200, "ok\n")
        wait_fresh_heartbeat(diag["actions"]["last_attempt_at_ms"])
        assert len(observer_events()) == 4

    with subtest("stopped primary VM triggers five-minute outage, six-hour reminder limit, and recovery"):
        primary.shutdown()
        wait_until(lambda: (r := observer_reachability()) and r["outcome"] == "down", "reachability down after stop")
        last_obs_ms = observer_progress_ms()
        observer.succeed(f"date -s '@{(last_obs_ms + 290_000) // 1000}'", timeout=timeout)
        time.sleep(2.5)
        assert len(observer_events()) == 4

        observer.succeed(f"date -s '@{(last_obs_ms + 305_000) // 1000}'", timeout=timeout)
        wait_until(lambda: len(observer_events()) == 5, "observer alert for stopped VM")
        inc3 = observer_events()[4]["payload"]["incident"]["id"]
        assert_event(observer_events()[4], inc3, "open")

        inc3_row = api_get(observer, "https://127.0.0.1:8443", f"/api/v1/incidents/{inc3}")
        opened_at = inc3_row["opened_at_ms"]
        assert inc3_row["next_reminder_at_ms"] == opened_at + 21_600_000, inc3_row

        observer.succeed(f"date -s '@{(opened_at + 21_600_000 - 30_000) // 1000}'", timeout=timeout)
        time.sleep(2.5)
        assert len(observer_events()) == 5

        observer.succeed(f"date -s '@{(opened_at + 21_600_000 + 5_000) // 1000}'", timeout=timeout)
        wait_until(lambda: len(observer_events()) == 6, "observer six-hour reminder")
        assert_event(observer_events()[5], inc3, "reminder:1")

        inc3_after = api_get(observer, "https://127.0.0.1:8443", f"/api/v1/incidents/{inc3}")
        next_rem = inc3_after["next_reminder_at_ms"]
        assert next_rem is not None and next_rem >= opened_at + 43_200_000, inc3_after
        # boot primary before approaching the next reminder deadline so cold boot cannot trigger reminder:2.
        primary.start()
        primary.wait_for_unit("vigilo-server.service", timeout=timeout)
        primary.wait_for_open_port(8443, timeout=timeout)
        observer.succeed(f"date -s '@{(next_rem - 30_000) // 1000}'", timeout=timeout)
        time.sleep(2.5)
        assert len(observer_events()) == 6

        sync_for_recovery()
        wait_until(lambda: len(observer_events()) == 7, "observer recovery after VM restart")
        assert_event(observer_events()[6], inc3, "recover")
        wait_until(lambda: (r := observer_reachability()) and r["outcome"] == "up", "reachability up after VM restart")

    with subtest("network disconnect alerts independently without backlog replay"):
        prev_obs = observer_progress_ms()
        wait_fresh_heartbeat(prev_obs)
        primary.block()
        assert_readiness_access(200, "ok\n")
        last_obs_ms = observer_progress_ms()
        wait_until(
            lambda: api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness")["sampled_at_ms"] > last_obs_ms,
            "primary generates a disconnected sample",
        )

        observer.succeed(f"date -s '@{(last_obs_ms + 305_000) // 1000}'", timeout=timeout)
        wait_until(lambda: len(observer_events()) == 8, "observer alert for network disconnect")
        inc4 = observer_events()[7]["payload"]["incident"]["id"]
        assert_event(observer_events()[7], inc4, "open")
        wait_until(lambda: (r := observer_reachability()) and r["outcome"] == "down", "reachability down on disconnect")
        inc4_opened = api_get(observer, "https://127.0.0.1:8443", f"/api/v1/incidents/{inc4}")["opened_at_ms"]

        sync_for_recovery()
        wait_until(
            lambda: api_get(primary, "https://127.0.0.1:8443", "/api/v1/readiness")["sampled_at_ms"] > inc4_opened,
            "primary samples post-outage timestamp before reconnect",
        )
        # wait past the 5s HTTP client timeout after sampled_at_ms advances so no disconnected attempt remains in flight.
        time.sleep(8)
        primary.unblock()
        wait_until(lambda: len(observer_events()) == 9, "observer recovery after reconnect")
        assert_event(observer_events()[8], inc4, "recover")
        wait_until(lambda: (r := observer_reachability()) and r["outcome"] == "up", "reachability up after reconnect")

        history = api_get(observer, "https://127.0.0.1:8443", "/api/v1/checks/progress/history?limit=100")["samples"]
        for sample in history:
            result = sample.get("result")
            if result is not None:
                obs = result["observed_at_ms"]
                assert not (last_obs_ms < obs < inc4_opened), (last_obs_ms, obs, inc4_opened)

        expected = [
            f"incident:{inc1}:open:independent",
            f"incident:{inc1}:recover:independent",
            f"incident:{inc2}:open:independent",
            f"incident:{inc2}:recover:independent",
            f"incident:{inc3}:open:independent",
            f"incident:{inc3}:reminder:1:independent",
            f"incident:{inc3}:recover:independent",
            f"incident:{inc4}:open:independent",
            f"incident:{inc4}:recover:independent",
        ]
        assert [e["event_id"] for e in observer_events()] == expected, observer_events()

    with subtest("dry-run promotion on the observer cannot release stale alerts"):
        observer.succeed("mkdir -p /run/rehearsal && chmod 0700 /run/rehearsal", timeout=timeout)
        observer.succeed(f"printf '%s' '{HEARTBEAT_TOKEN}' > /run/rehearsal/token && chmod 0600 /run/rehearsal/token", timeout=timeout)
        observer.succeed("rm -f /run/rehearsal-events.jsonl", timeout=timeout)

        def write_rehearsal_config(dry_run):
            mode = "true" if dry_run else "false"
            cfg = f"""
    [server]
    listen = "127.0.0.1:18082"
    auth = "none"
    storage.path = "/run/rehearsal/observer.db"
    actions.dry_run = {mode}
    sources.primary.token_file = "/run/rehearsal/token"

    [server.checks.progress]
    kind = "reported"
    source = "primary"
    interval = "5s"
    report_within = "5s"
    failure_threshold = 1
    recovery_threshold = 1
    reminder_interval = "6h"

    [server.notifications.independent]
    kind = "webhook"
    method = "POST"
    url = "http://127.0.0.1:9090/rehearsal"
    checks = ["progress"]
    on = ["open", "reminder", "recover"]
    """
            observer.succeed(f"cat > /run/rehearsal/server.toml <<'EOF'\n{cfg}EOF", timeout=timeout)

        def start_rehearsal(dry_run):
            write_rehearsal_config(dry_run)
            observer.succeed("rm -f /run/rehearsal/exit-status", timeout=timeout)
            observer.succeed(
                "systemd-run --unit=vigilo-rehearsal --service-type=simple "
                "-p ExecStopPost=${rehearsalExitScript} "
                "${lib.getExe vigilo} server /run/rehearsal/server.toml",
                timeout=timeout,
            )
            observer.wait_for_open_port(18082, addr="127.0.0.1", timeout=timeout)

        def stop_rehearsal():
            observer.succeed("systemctl stop vigilo-rehearsal", timeout=timeout)
            status = observer.succeed("cat /run/rehearsal/exit-status", timeout=timeout).strip()
            assert status == "success:exited:0", status

        def rehearsal_api(path):
            code, body = curl_raw(observer, f"http://127.0.0.1:18082{path}")
            assert code == 200, (path, code, body)
            return json.loads(body)

        def send_rehearsal_success(after_ms, run_id):
            now_ms = int(observer.succeed("date +%s%3N", timeout=timeout).strip())
            if now_ms - 100 <= after_ms:
                time.sleep(((after_ms + 150) - now_ms) / 1000.0 + 0.5)
                now_ms = int(observer.succeed("date +%s%3N", timeout=timeout).strip())
            body = json.dumps({
                "source": "primary",
                "check": "progress",
                "run_id": run_id,
                "observed_at_ms": now_ms - 100,
                "outcome": "success",
            })
            code, resp = curl_raw(
                observer,
                "http://127.0.0.1:18082/api/v1/report/results",
                f"-X POST -H 'Authorization: Bearer {HEARTBEAT_TOKEN}' -H 'Content-Type: application/json' -d '{body}'",
            )
            assert code == 204, (code, resp)

        start_rehearsal(True)
        wait_until(
            lambda: any(i["id"] == 1 and i["state"] == "firing" for i in rehearsal_api("/api/v1/incidents")["incidents"]),
            "rehearsal incident 1 opens",
        )
        notifs = rehearsal_api("/api/v1/notifications")["notifications"]
        assert any(n["event_id"] == "incident:1:open:independent" and n["status"] == "dry_run" and n["attempt_count"] == 0 for n in notifs), notifs
        assert rehearsal_events() == []

        inc1_open = rehearsal_api("/api/v1/incidents/1")["opened_at_ms"]
        send_rehearsal_success(inc1_open, "reh-recover-1")
        wait_until(
            lambda: rehearsal_api("/api/v1/incidents/1")["state"] == "recovered",
            "rehearsal incident 1 recovers",
        )
        notifs = rehearsal_api("/api/v1/notifications")["notifications"]
        assert any(n["event_id"] == "incident:1:recover:independent" and n["status"] == "dry_run" for n in notifs), notifs
        assert rehearsal_events() == []

        wait_until(
            lambda: any(i["id"] == 2 and i["state"] == "firing" for i in rehearsal_api("/api/v1/incidents")["incidents"]),
            "rehearsal incident 2 opens",
        )
        notifs = rehearsal_api("/api/v1/notifications")["notifications"]
        assert any(n["event_id"] == "incident:2:open:independent" and n["status"] == "dry_run" for n in notifs), notifs
        assert rehearsal_events() == []
        inc2_open = rehearsal_api("/api/v1/incidents/2")["opened_at_ms"]
        stop_rehearsal()

        start_rehearsal(False)
        time.sleep(2)
        assert rehearsal_events() == []
        notifs = rehearsal_api("/api/v1/notifications")["notifications"]
        assert any(n["event_id"] == "incident:2:open:independent" and n["status"] == "dry_run" and n["attempt_count"] == 0 for n in notifs), notifs
        send_rehearsal_success(inc2_open, "reh-recover-2")
        wait_until(
            lambda: rehearsal_api("/api/v1/incidents/2")["state"] == "recovered",
            "rehearsal incident 2 recovers silently",
        )
        time.sleep(1)
        notifs = rehearsal_api("/api/v1/notifications")["notifications"]
        assert any(n["event_id"] == "incident:2:open:independent" and n["status"] == "dry_run" and n["attempt_count"] == 0 for n in notifs), notifs
        assert not any(n["event_id"] == "incident:2:recover:independent" for n in notifs), notifs
        assert rehearsal_events() == []

        wait_until(
            lambda: any(i["id"] == 3 and i["state"] == "firing" for i in rehearsal_api("/api/v1/incidents")["incidents"]),
            "rehearsal incident 3 opens",
        )
        wait_until(lambda: len(rehearsal_events()) == 1, "rehearsal live opening")
        assert rehearsal_events()[0]["event_id"] == "incident:3:open:independent"
        inc3_open = rehearsal_api("/api/v1/incidents/3")["opened_at_ms"]
        send_rehearsal_success(inc3_open, "reh-recover-3")
        wait_until(lambda: len(rehearsal_events()) == 2, "rehearsal live recovery")
        assert [e["event_id"] for e in rehearsal_events()] == [
            "incident:3:open:independent",
            "incident:3:recover:independent",
        ]
        stop_rehearsal()
  '';
}
