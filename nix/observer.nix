{ module }:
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
  helper = "${pkgs.python3}/bin/python3 -u ${./observer.py}";
in
{
  name = "vigilo-observer";
  nodes = {
    observer = {
      imports = [ module ];
      system.stateVersion = "26.11";
      documentation.enable = false;
      virtualisation = {
        diskImage = null;
        cores = 1;
        memorySize = 512;
      };
      security.pki.certificateFiles = [ "${certs}/ca.crt" ];
      networking.firewall.allowedTCPPorts = [ 8443 ];
      environment.systemPackages = [ pkgs.python3 ];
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
            ExecStart = "${helper} receiver";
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
          storage.busy_timeout = "1s";
          readiness = {
            interval = "1s";
            grace = "3s";
          };
          tls = {
            certificate_file = "${certs}/observer.crt";
            key_file = "/run/vigilo-tls/server.key";
          };
          checks = {
            progress = {
              kind = "reported";
              source = "primary";
              interval = "1s";
              report_within = "5m";
              failure_threshold = 1;
              recovery_threshold = 1;
              reminder_interval = "6h";
            };
            reachability = {
              url = "https://primary:8443/readyz";
              expected_status = [ 200 ];
              interval = "2s";
              timeout = "1s";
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
      environment.systemPackages = [ pkgs.python3 ];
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
            ExecStart = "${helper} control";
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
          storage.busy_timeout = "1s";
          readiness = {
            interval = "1s";
            grace = "3s";
          };
          tls = {
            certificate_file = "${certs}/primary.crt";
            key_file = "/run/vigilo-tls/server.key";
          };
          heartbeat = {
            server_url = "https://observer:8443";
            source = "primary";
            check = "progress";
            interval = "1s";
            timeout = "1s";
          };
          checks = {
            blocker = {
              url = "http://127.0.0.1:9091/blocker";
              interval = "1s";
              timeout = "10m";
            };
            local = {
              url = "https://127.0.0.1:8443/healthz";
              interval = "1s";
              timeout = "1s";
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
    import shlex
    from datetime import timedelta

    timeout = timedelta(seconds=90)
    HELPER = "${helper}"
    HOST_TOKEN = "${lib.concatStrings (lib.replicate 32 "bc")}"

    def run_helper(node, *args):
        payload = shlex.quote(json.dumps([str(arg) for arg in args]))
        cmd = f"printf %s {payload} | ${lib.getExe pkgs.netcat-openbsd} -N -U /run/vigilo-drill.sock"
        reply = json.loads(node.succeed(cmd, timeout=timeout))
        assert "error" not in reply, reply.get("error")
        return reply["result"]

    def observer_progress_ms():
        latest = run_helper(observer, "get", "/api/v1/sources/primary")["checks"][0]["latest"]
        return latest["observed_at_ms"] if latest else None

    def sync_for_recovery():
        obs_now = int(observer.succeed("date +%s", timeout=timeout).strip())
        observer.succeed(f"date -s '@{obs_now + 4}'", timeout=timeout)
        primary.succeed(f"date -s '@{obs_now + 2}'", timeout=timeout)

    def assert_event(event, inc_id, kind):
        assert event["payload"]["incident"]["check_id"] == "progress", event
        expected_id = f"incident:{inc_id}:{kind}:independent"
        assert event["event_id"] == expected_id, (expected_id, event)

    start_all()
    for node in (observer, primary):
        node.wait_for_unit("vigilo-server.service", timeout=timeout)
        node.wait_for_open_port(8443, timeout=timeout)
        node.wait_for_file("/run/vigilo-drill.sock", timeout=timeout)

    obs_now = int(observer.succeed("date +%s", timeout=timeout).strip())
    observer.succeed(f"date -s '@{obs_now + 2}'", timeout=timeout)
    primary.succeed(f"date -s '@{obs_now}'", timeout=timeout)

    baseline = run_helper(primary, "readiness-access", 200, "ok\n")
    assert baseline["ready"] is True, baseline
    run_helper(observer, "wait-heartbeat")
    run_helper(observer, "wait-reachability", "up")
    assert run_helper(observer, "events") == []

    with subtest("stalled probe scheduler while HTTP still answers"):
        run_helper(primary, "control-post", "stall")
        stalled = run_helper(primary, "wait-readiness", "stalled")
        run_helper(primary, "readiness-access", 503, "not ready\n")
        run_helper(observer, "wait-reachability", "down", 503)
        stalled_next = run_helper(primary, "wait-readiness", "stalled-next", stalled["sampled_at_ms"])
        last_obs_ms = observer_progress_ms()
        assert last_obs_ms < stalled["sampled_at_ms"], (last_obs_ms, stalled)
        run_helper(primary, "wait-readiness", "stalled-next", stalled_next["sampled_at_ms"])
        assert observer_progress_ms() == last_obs_ms

        before_deadline_s = (last_obs_ms + 290_000) // 1000
        observer.succeed(f"date -s '@{before_deadline_s}'", timeout=timeout)
        run_helper(observer, "wait-readiness", "evaluated-at", before_deadline_s * 1000)
        assert run_helper(observer, "events") == []

        observer.succeed(f"date -s '@{(last_obs_ms + 305_000) // 1000}'", timeout=timeout)
        events = run_helper(observer, "wait-events", 1)
        inc1 = events[0]["payload"]["incident"]["id"]
        assert_event(events[0], inc1, "open")
        assert events[0]["payload"]["incident"]["reason"] == "missing_report", events[0]

        sync_for_recovery()
        run_helper(primary, "control-post", "release")
        run_helper(primary, "wait-readiness", "recovered")
        run_helper(primary, "readiness-access", 200, "ok\n")
        run_helper(observer, "wait-reachability", "up")
        events = run_helper(observer, "wait-events", 2)
        assert_event(events[1], inc1, "recover")

    with subtest("blocked database writes while HTTP still answers"):
        primary.succeed(
            "rm -f /tmp/lock-ready /tmp/lock-release && "
            f"systemd-run --unit=vigilo-lock-holder -p User=vigilo-server -p Group=vigilo-server {HELPER} lock-holder",
            timeout=timeout,
        )
        primary.wait_for_file("/tmp/lock-ready", timeout=timeout)
        blocked = run_helper(primary, "wait-readiness", "blocked")
        run_helper(primary, "readiness-access", 503, "not ready\n")
        run_helper(primary, "wait-readiness", "blocked-next", blocked["sampled_at_ms"])
        last_obs_ms = observer_progress_ms()
        assert last_obs_ms < blocked["sampled_at_ms"], (last_obs_ms, blocked)

        observer.succeed(f"date -s '@{(last_obs_ms + 305_000) // 1000}'", timeout=timeout)
        events = run_helper(observer, "wait-events", 3)
        inc2 = events[2]["payload"]["incident"]["id"]
        assert_event(events[2], inc2, "open")

        sync_for_recovery()
        primary.succeed("touch /tmp/lock-release", timeout=timeout)
        primary.wait_until_fails("systemctl is-active vigilo-lock-holder", timeout=timeout)
        run_helper(primary, "wait-readiness", "recovered")
        run_helper(primary, "readiness-access", 200, "ok\n")
        events = run_helper(observer, "wait-events", 4)
        assert_event(events[3], inc2, "recover")

    with subtest("primary notification provider failure keeps progress advancing"):
        run_helper(primary, "control-post", "fail-provider")
        primary_now_ms = int(primary.succeed("date +%s%3N", timeout=timeout).strip())
        payload = json.dumps({
            "source": "host",
            "check": "service",
            "run_id": "provider-fail-1",
            "observed_at_ms": primary_now_ms - 1000,
            "outcome": "failure",
        })
        run_helper(primary, "post-result", HOST_TOKEN, payload)
        diag = run_helper(primary, "wait-readiness", "provider-failed")
        assert diag["ready"] is True and diag["storage"] == "writable", diag
        run_helper(primary, "readiness-access", 200, "ok\n")
        run_helper(observer, "wait-heartbeat", diag["actions"]["last_attempt_at_ms"])
        assert len(run_helper(observer, "events")) == 4

    with subtest("stopped primary VM triggers five-minute outage, six-hour reminder limit, and recovery"):
        primary.shutdown()
        run_helper(observer, "wait-reachability", "down")
        last_obs_ms = observer_progress_ms()
        before_deadline_s = (last_obs_ms + 290_000) // 1000
        observer.succeed(f"date -s '@{before_deadline_s}'", timeout=timeout)
        run_helper(observer, "wait-readiness", "evaluated-at", before_deadline_s * 1000)
        assert len(run_helper(observer, "events")) == 4

        observer.succeed(f"date -s '@{(last_obs_ms + 305_000) // 1000}'", timeout=timeout)
        events = run_helper(observer, "wait-events", 5)
        inc3 = events[4]["payload"]["incident"]["id"]
        assert_event(events[4], inc3, "open")

        inc3_row = run_helper(observer, "get", f"/api/v1/incidents/{inc3}")
        opened_at = inc3_row["opened_at_ms"]
        assert inc3_row["next_reminder_at_ms"] == opened_at + 21_600_000, inc3_row

        before_rem_s = (opened_at + 21_600_000 - 30_000) // 1000
        observer.succeed(f"date -s '@{before_rem_s}'", timeout=timeout)
        run_helper(observer, "wait-readiness", "evaluated-at", before_rem_s * 1000)
        assert len(run_helper(observer, "events")) == 5

        observer.succeed(f"date -s '@{(opened_at + 21_600_000 + 5_000) // 1000}'", timeout=timeout)
        events = run_helper(observer, "wait-events", 6)
        assert_event(events[5], inc3, "reminder:1")

        inc3_after = run_helper(observer, "get", f"/api/v1/incidents/{inc3}")
        next_rem = inc3_after["next_reminder_at_ms"]
        assert next_rem is not None and next_rem >= opened_at + 43_200_000, inc3_after
        # boot primary before approaching the next reminder deadline so cold boot cannot trigger reminder:2.
        primary.start()
        primary.wait_for_unit("vigilo-server.service", timeout=timeout)
        primary.wait_for_open_port(8443, timeout=timeout)
        primary.wait_for_file("/run/vigilo-drill.sock", timeout=timeout)
        before_rem2_s = (next_rem - 30_000) // 1000
        observer.succeed(f"date -s '@{before_rem2_s}'", timeout=timeout)
        run_helper(observer, "wait-readiness", "evaluated-at", before_rem2_s * 1000)
        assert len(run_helper(observer, "events")) == 6

        sync_for_recovery()
        events = run_helper(observer, "wait-events", 7)
        assert_event(events[6], inc3, "recover")
        run_helper(observer, "wait-reachability", "up")

    with subtest("network disconnect alerts independently without backlog replay"):
        primary.block()
        run_helper(primary, "readiness-access", 200, "ok\n")
        last_obs_ms = observer_progress_ms()
        run_helper(primary, "wait-readiness", "sampled-after", last_obs_ms)

        observer.succeed(f"date -s '@{(last_obs_ms + 305_000) // 1000}'", timeout=timeout)
        events = run_helper(observer, "wait-events", 8)
        inc4 = events[7]["payload"]["incident"]["id"]
        assert_event(events[7], inc4, "open")
        run_helper(observer, "wait-reachability", "down")
        inc4_opened = run_helper(observer, "get", f"/api/v1/incidents/{inc4}")["opened_at_ms"]

        sync_for_recovery()
        run_helper(primary, "wait-readiness", "sampled-after", inc4_opened)
        # wait for an in-flight or post-cutover heartbeat send to fail while blocked so no stale pre-cutover attempt remains in flight.
        failures = run_helper(primary, "heartbeat-failures")
        run_helper(primary, "wait-heartbeat-failure", failures + 1)
        primary.unblock()
        events = run_helper(observer, "wait-events", 9)
        assert_event(events[8], inc4, "recover")
        run_helper(observer, "wait-reachability", "up")

        history = run_helper(observer, "get", "/api/v1/checks/progress/history?limit=100")["samples"]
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
        assert [e["event_id"] for e in events] == expected, events
  '';
}
