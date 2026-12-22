{
  module,
  requireKvm,
  mkPlan,
}:
{ lib, pkgs, ... }:
let
  jobs = {
    upload = {
      script = "echo ran >> /run/job-runs; exit 23";
      serviceConfig.ExecStopPost = "${pkgs.coreutils}/bin/touch /run/job-cleaned";
    };
    timed = {
      script = "sleep 30";
      serviceConfig.TimeoutStartSec = "2s";
    };
    interrupted.script = "kill -KILL $$";
    skipped = {
      script = "exit 1";
      serviceConfig.ExecCondition = "${pkgs.coreutils}/bin/false";
    };
  };
  bindings = lib.mapAttrs (name: _: name) jobs // {
    snapshot = "backup@east";
    replica = "backup@west";
  };
  plan = mkPlan {
    sources.backup.tokenFile = "/run/vigilo-reporter";
    sources.backup.serverUrl = "http://127.0.0.1:8080";
    sources.backup.jobs = lib.mapAttrs (id: unit: {
      inherit id;
      unit = "${unit}.service";
      interval = "6h";
      reportWithin = "8h";
      successWithin = "24h";
    }) bindings;
    sources.hypervisor = {
      tokenFile = "/run/vigilo-host";
      serverUrl = "http://127.0.0.1:8080";
      interval = "1s";
      reportWithin = "20s";
      checks.data = {
        mount = "/mnt/data";
        writable = true;
      };
      vms = {
        running.autostart = true;
        stopped.autostart = false;
        broken.autostart = false;
        paused = { };
        excluded = { };
      };
      guestProbes = {
        broken.web = {
          address = "127.0.0.1:9";
          interval = "2s";
        };
        stopped.quiet.address = "127.0.0.1:9";
        paused.suspended.address = "127.0.0.1:9";
      };
      overrides = {
        broken = "include";
        paused = "maintenance";
        excluded = "exclude";
      };
    };
  };
  # exercise both projections of the same guest inventory without a microvm.nix input.
  inventory =
    guests:
    let
      projected = mkPlan {
        sources.host = {
          checks.base.service = "vigilo-server.service";
          vms = guests;
          guestProbes = lib.mapAttrs (_: vm: vm.probes) guests;
        };
      };
      inherit (pkgs.formats.toml { }) generate;
    in
    {
      server = generate "server.toml" {
        server = {
          auth = "none";
          sources.host.token_credential = "test";
          inherit (projected) checks;
        };
      };
      host = generate "host.toml" {
        collect = {
          source = "host";
          inherit (projected.reporters.host) checks;
        };
      };
    };
  app.probes.homepage.url = "http://127.0.0.1:8080/healthz";
  inventories = {
    plain = inventory { };
    running = inventory { inherit app; };
    stopped = inventory {
      app = app // {
        autostart = false;
      };
    };
  };
  tokenFile = "/run/vigilo-token-%n";
in
{
  name = "vigilo";
  requiredFeatures.kvm = requireKvm;
  nodes.machine = { config, options, ... }: {
    assertions = [
      {
        assertion =
          !(config.systemd.services ? vigilo-recover-checks)
          && !lib.any (lib.hasPrefix "vigilo-check-") (builtins.attrNames config.systemd.timers)
          && !lib.any (lib.hasPrefix "vigilo-c-") (builtins.attrNames config.users.users);
        message = "Built-in checks and job reporting must leave script execution disabled";
      }
      {
        assertion =
          let
            installed = name: config.systemd.units ? ${name};
            timers = units: installed units.service && installed units.timer;
            inherit (plan.summary) hypervisor backup;
          in
          timers hypervisor.units.collection
          && timers hypervisor.units.delivery
          && timers backup.units.delivery
          && !(backup.units ? collection)
          && !installed "vigilo-collect-backup.timer"
          && !installed "vigilo-collect-backup.service"
          && lib.all (job: installed job.handler) (builtins.attrValues backup.checks);
        message = "Collection summary must match the installed reporter units";
      }
      {
        assertion =
          let
            reporter = options.services.vigilo.reporters.type.getSubOptions [ ];
            accepts = reporter.jobs.type.nestedTypes.elemType.check;
            fits = unit: accepts unit && !accepts "${unit}x";
          in
          !accepts "backup@"
          && !accepts "backup-"
          && fits (lib.strings.replicate 245 "a")
          && fits ("backup@" + lib.strings.replicate 238 "a");
        message = "Vigilo job names must identify one service and fit its drop-in directory";
      }
    ];
    imports = [ module ];
    system.stateVersion = "26.11";
    documentation.enable = false;
    virtualisation.cores = 2;
    environment.systemPackages = [ pkgs.util-linux ];
    environment.etc."vigilo-fixtures".source = pkgs.linkFarm "guest-plans" (
      lib.concatMapAttrs (name: files: {
        "${name}-host.toml" = files.host;
        "${name}-server.toml" = files.server;
      }) inventories
    );
    systemd.targets.multi-user.wants = [
      "microvm@running.service"
      "microvm@broken.service"
    ];
    systemd.mounts = [
      {
        wantedBy = [ "multi-user.target" ];
        what = "tmpfs";
        where = "/mnt/data";
        type = "tmpfs";
        options = "mode=1777,size=1m";
      }
    ];
    systemd.tmpfiles.rules = [
      "f /run/vigilo-observer 0600 root root - ${lib.concatStrings (lib.replicate 32 "ac")}"
      "f /run/vigilo-host 0600 root root - bcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbc"
      "f /run/vigilo-reporter 0600 root root - bebebebebebebebebebebebebebebebebebebebebebebebebebebebebebebebe"
      "f /run/vigilo-reader 0600 root root - abababababababababababababababababababababababababababababababab"
      "f /run/vigilo-ops-primary 0600 root root - cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"
      "f /run/vigilo-ops-prev 0600 root root - efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef"
      "f /run/vigilo-ops-other 0600 root root - 1212121212121212121212121212121212121212121212121212121212121212"
      "f /run/vigilo-actions 0600 root root - fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
      "f /run/vigilo-ntfy-topic 0600 root root - vm-test-alerts"
      "f /run/vigilo-wake-token 0600 root root - vm-wake-secret"
      "f /run/vigilo-admin-test 0600 root root - test-admin-password"
      "f /run/vigilo-token-%%n 0600 root root - 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    ];
    environment.etc."observer.toml".text = ''
      [server]
      auth = "none"
      listen = "127.0.0.1:8081"
      storage.path = "/run/observer/state.db"
      sources.monitor.token_credential = "primary"
      [server.checks.progress]
      kind = "reported"
      source = "monitor"
      interval = "5s"
      report_within = "5m"
    '';
    environment.etc."vigilo-stalled.toml".text = ''
      [collect]
      source = "machine"
      [collect.checks.volume]
      collector = "mount"
      path = "/"
      [collect.checks.service]
      collector = "systemd"
      unit = "vigilo-server.service"
      expect = "active"
    '';
    systemd.timers.offline = {
      wantedBy = [ "timers.target" ];
      timerConfig.OnBootSec = "24h";
    };
    systemd.services =
      lib.mapAttrs (
        _: job:
        lib.recursiveUpdate {
          serviceConfig.Type = "oneshot";
        } job
      ) jobs
      // {
        observer = {
          wantedBy = [ "multi-user.target" ];
          serviceConfig = {
            DynamicUser = true;
            RuntimeDirectory = "observer";
            LoadCredential = "primary:/run/vigilo-observer";
            ExecStart = "${lib.getExe config.services.vigilo.server.package} server /etc/observer.toml";
          };
        };
        offline = {
          serviceConfig.Type = "oneshot";
          script = "true";
        };
        "microvm@" = {
          serviceConfig = {
            Type = "oneshot";
            RemainAfterExit = true;
            ExecStart = "${pkgs.coreutils}/bin/test ! -e /run/fail-%i";
          };
        };
        "backup@" = {
          serviceConfig.Type = "oneshot";
          script = ''
            echo "$INVOCATION_ID" > "/run/$1-id"
            # opening the fifo blocks until both instances are running.
            if [ "$1" = east ]; then
              echo ready > /run/backup-ready
            else
              read -r ready < /run/backup-ready
              test "$ready" = ready
            fi
          '';
          scriptArgs = "%i";
        };
        # a single disposable job with two independent results and no network access.
        trial = {
          serviceConfig = {
            Type = "oneshot";
            User = config.systemd.services.vigilo-deliver-backup.serviceConfig.User;
            StateDirectory = "vigilo-reports-backup";
            StateDirectoryMode = "0700";
            PrivateNetwork = true;
            UMask = "0077";
          };
          script =
            let
              vigilo = lib.getExe config.services.vigilo.reporters.backup.package;
            in
            ''
              cd "$STATE_DIRECTORY"
              echo ran >> trial-runs
              status=23
              touch cleaned
              observed=$(date +%s%3N)
              result() {
                ${vigilo} report --source backup --run-id "$INVOCATION_ID" --observed-at-ms "$observed" "$@"
              }
              {
                echo '['
                result --check local_copy --outcome success
                echo ','
                result --check remote_copy --outcome failure --stage upload --exit-status "$status"
                echo ']'
              } | ${vigilo} collect --source backup --queue "$STATE_DIRECTORY/queue.db" > evidence.json || echo 'could not queue results' >&2
              exit "$status"
            '';
        };
      };
    services.vigilo = {
      reporters = lib.mapAttrs (_: sender: sender // { retryInterval = "1s"; }) plan.reporters;
      server = {
        enable = true;
        admin.passwordFile = "/run/vigilo-admin-test";
        settings.admin.username = "admin";
        readers = {
          dashboard.tokenFile = "/run/vigilo-reader";
          ops = {
            tokenFile = "/run/vigilo-ops-primary";
            previousTokenFile = "/run/vigilo-ops-prev";
          };
          ops-previous.tokenFile = "/run/vigilo-ops-other";
          actions = {
            tokenFile = "/run/vigilo-actions";
            scopes = [ "actions" ];
          };
        };
        settings.actions.dry_run = true;
        heartbeat.tokenFile = "/run/vigilo-observer";
        settings.heartbeat = {
          server_url = "http://127.0.0.1:8081";
          source = "monitor";
          check = "progress";
          interval = "5s";
        };
        notifications.alerts = {
          kind = "ntfy";
          baseUrl = "http://127.0.0.1:9";
          topicFile = "/run/vigilo-ntfy-topic";
          priority = 4;
        };
        automations.wake = {
          checks = [ "local" ];
          url = "http://127.0.0.1:9/wake";
          querySecrets.token.file = "/run/vigilo-wake-token";
        };
        settings.checks = {
          local = {
            url = "http://127.0.0.1:8080/healthz";
            name = "Local health";
            group = "core";
            expected_status = [ 200 ];
          };
          local_tcp = {
            address = "127.0.0.1:8080";
            group = "core";
          };
        }
        // plan.checks
        // lib.genAttrs [ "local_copy" "remote_copy" ] (_: {
          kind = "reported";
          source = "backup";
          interval = "6h";
          report_within = "8h";
          success_within = "24h";
          failure_threshold = 1;
        });
        sources = plan.sources // {
          disabled = {
            tokenFile = "/run/missing";
            revoked = true;
          };
        };
        agents.vm-agent = {
          inherit tokenFile;
          offlineAfter = "45s";
        };
      };
      agent = {
        enable = true;
        inherit tokenFile;
        settings = {
          name = "vm-agent";
          heartbeat_interval = "15s";
          server_url = "http://127.0.0.1:8080";
        };
      };
    };
  };
  testScript = { nodes, ... }: ''
    import json
    import tomllib
    from datetime import timedelta

    server, agent = "vigilo-server.service", "vigilo-agent.service"
    state = "/var/lib/vigilo"
    db = f"{state}/vigilo.db"
    timeout = timedelta(seconds=30)

    def unit_property(unit: str, field: str) -> str:
        return machine.succeed(f"systemctl show -p {field} --value {unit}", timeout=timeout).strip()

    def check_unit(unit: str, expectation: str, outcome: str, reason: str) -> None:
        status, stdout = machine.execute(
            f"${lib.getExe nodes.machine.services.vigilo.server.package} check systemd"
            f" --expect {expectation} {unit} 2>/dev/null",
            timeout=timeout,
        )
        assert status == (0 if outcome == "healthy" else 1), (unit, status, stdout)
        result = json.loads(stdout)
        assert result["unit"] == unit and result["expectation"] == expectation, result
        assert result["outcome"] == outcome and result["reason"] == reason, result

    start_all()
    for unit in (server, agent):
        machine.wait_for_unit(unit, timeout=timeout)
    machine.wait_for_open_port(8080, addr="127.0.0.1", timeout=timeout)

    with subtest("loaded service accounting reaches local evidence"):
        usage = json.loads(machine.succeed(
            f"${lib.getExe nodes.machine.services.vigilo.server.package} check systemd --expect active {server}",
            timeout=timeout,
        ))["evidence"]
        assert usage["cpu_usage_ms"] >= 0 and usage["memory_current_bytes"] > 0, usage

    with subtest("adding, stopping and removing a guest changes both configurations"):
        binary = "${lib.getExe nodes.machine.services.vigilo.server.package}"
        for mode, expected in (("plain", None), ("running", "active"), ("stopped", "on-demand"), ("plain", None)):
            host = f"/etc/vigilo-fixtures/{mode}-host.toml"
            machine.succeed(f"{binary} config check {host}", timeout=timeout)
            inventory = json.loads(machine.succeed(
                f"{binary} config show /etc/vigilo-fixtures/{mode}-server.toml", timeout=timeout
            ))
            assert ("host-runner-app" in inventory) == bool(expected)
            assert ("homepage" in inventory) == (mode == "running")
            settings = tomllib.loads(machine.succeed(f"cat {host}", timeout=timeout))["collect"]["checks"]
            assert ("host-runner-app" in settings) == bool(expected)
            if expected:
                assert settings["host-runner-app"]["unit"] == "microvm@app.service"
                assert settings["host-runner-app"]["expect"] == expected
            assert "homepage" not in settings

    with subtest("offline file and mount checks as an unprivileged user"):
        def check_storage(args: str, outcome: str, reason: str) -> None:
            status, stdout = machine.execute(
                "runuser -u vigilo-agent -- ${lib.getExe nodes.machine.services.vigilo.server.package}"
                f" check {args} 2>/dev/null",
                timeout=timeout,
            )
            assert status == (0 if outcome == "healthy" else 1), (args, status, stdout)
            result = json.loads(stdout)
            assert result["outcome"] == outcome and result["reason"] == reason, result
            assert "private" not in stdout, result
            if outcome == "unavailable":
                assert result["evidence"] is None, result

        machine.succeed("mkdir -p -m 777 /mnt/private /mnt/bind")
        check_storage("mount --writable /mnt/private", "unhealthy", "not_mounted")
        machine.succeed("mount -t tmpfs -o mode=0755 'private disk#1' /mnt/private")
        check_storage("mount --writable /mnt/private", "unhealthy", "not_writable")
        check_storage("mount --fs-type nfs4 /mnt/private", "unhealthy", "wrong_fs_type")
        check_storage("mount --mount-source private /mnt/private", "unhealthy", "wrong_source")
        check_storage("mount --sentinel ready /mnt/private", "unhealthy", "missing")
        machine.succeed("touch /mnt/private/ready && ln -s ready /mnt/private/link")
        check_storage("mount --sentinel link /mnt/private", "unhealthy", "unsafe_path")
        machine.succeed("touch /mnt/other && mount --bind /mnt/other /mnt/private/ready")
        check_storage("mount --sentinel ready /mnt/private", "unhealthy", "unsafe_path")
        machine.succeed("umount /mnt/private/ready")
        machine.succeed("chmod 700 /mnt/private")
        check_storage("file --expect absent /mnt/private/ready", "unavailable", "query_failed")
        machine.succeed("chmod 777 /mnt/private && mount --bind /mnt/private /mnt/bind")
        check_storage("file --expect present /mnt/private/ready", "healthy", "present")
        check_storage(
            "mount --fs-type tmpfs --mount-source 'private disk#1' --sentinel ready --writable /mnt/bind",
            "healthy",
            "mounted",
        )
        machine.succeed("mount -o remount,bind,ro /mnt/bind")
        check_storage("mount --writable /mnt/bind", "unhealthy", "not_writable")
        check_storage("mount --writable /mnt/private", "healthy", "mounted")
        machine.succeed("umount /mnt/bind && umount /mnt/private")
        check_storage("mount --writable /mnt/private", "unhealthy", "not_mounted")

    with subtest("a stalled mount check ends on timeout or parent death"):
        # hold the real worker in a mountinfo read inside a private mount namespace.
        machine.succeed(
            "mkdir -p /run/stalled/self /run/stalled/1 && mkfifo /run/stalled/self/mountinfo"
            " && ln -s ${lib.getExe nodes.machine.services.vigilo.server.package} /run/stalled/self/exe"
        )
        for command, expected in (
            ("check mount /", 1),
            ("check mount /", 137),
            ("collect --source machine --config /etc/vigilo-stalled.toml", 0),
        ):
            status, stdout = machine.execute(
                # keep pid 1 visible to systemctl during its chroot check.
                "unshare --mount sh -c 'mount --bind /proc/1 /run/stalled/1 && "
                f"mount --rbind /run/stalled /proc && exec /proc/self/exe {command}' "
                "2>/dev/null & parent=$!; "
                "exec 3>/run/stalled/self/mountinfo; "
                "while true; do kill -0 $parent || exit 2; "
                "for pid in $(cat /proc/$parent/task/*/children); do "
                "grep -aq __filesystem /proc/$pid/cmdline 2>/dev/null || continue; "
                "kill -STOP $pid && echo $pid >/run/worker-pid || exit 2; break 2; "
                "done; sleep 0.02; done; "
                + ("kill -KILL $parent; " if expected == 137 else "")
                + "wait $parent",
                timeout=timedelta(seconds=8),
            )
            assert status == expected, (status, stdout)
            if expected == 1:
                assert json.loads(stdout)["reason"] == "timeout", stdout
            if expected == 0:
                batch = {item["check"]: item for item in json.loads(stdout)}
                assert batch["volume"]["outcome"] == "unavailable", batch
                assert batch["volume"]["reason"] == "timeout", batch
                assert batch["service"]["reason"] == "active", batch
                assert batch["service"]["observed_at_ms"] < batch["volume"]["observed_at_ms"], batch
            machine.wait_until_succeeds(
                "test ! -e /proc/$(cat /run/worker-pid)", timeout=timedelta(seconds=3)
            )

    # retry the initial heartbeat with the server listening.
    machine.succeed(f"systemctl restart {agent}", timeout=timeout)
    pid = unit_property(agent, "MainPID")
    assert int(pid) > 0, pid
    machine.wait_until_succeeds(
        f"journalctl --no-pager _SYSTEMD_UNIT={agent} _PID={pid}"
        " | grep -F 'agent: heartbeat acknowledged'",
        timeout=timeout,
    )
    response = machine.succeed(
        "${lib.getExe pkgs.curl} -fsS -u admin:test-admin-password"
        " -w '\\n%{http_code}' http://127.0.0.1:8080/agents",
        timeout=timeout,
    )
    assert response.rstrip().endswith("\n200"), response
    assert ">vm-agent</th><td>Online</td>" in response, response
    assert "/assets/agents.js?v=" in response, response
    assert "/assets/app.css?v=" in response, response

    for asset in ("agents.js", "sources.js", "app.js", "checks.js", "incidents.js", "app.css"):
        unauth = machine.succeed(
            f"${lib.getExe pkgs.curl} -sS -o /dev/null -w '%{{http_code}}' http://127.0.0.1:8080/assets/{asset}",
            timeout=timeout,
        ).strip()
        assert unauth == "401", f"expected 401 for unauthenticated /assets/{asset}, got {unauth}"
        asset_body = machine.succeed(
            f"${lib.getExe pkgs.curl} -fsS -u admin:test-admin-password http://127.0.0.1:8080/assets/{asset}",
            timeout=timeout,
        )
        assert len(asset_body) > 0, asset

    machine.succeed(
        "${lib.getExe pkgs.curl} -fsS -H \"Authorization: Bearer $(cat /run/vigilo-reader)\""
        " http://127.0.0.1:8080/api/v1/checks/local/history",
        timeout=timeout,
    )
    for token_path in ("/run/vigilo-reader", "/run/vigilo-ops-primary", "/run/vigilo-ops-prev", "/run/vigilo-ops-other"):
        status = machine.succeed(
            f"${lib.getExe pkgs.curl} -fsS -H \"Authorization: Bearer $(cat {token_path})\""
            " http://127.0.0.1:8080/api/v1/status",
            timeout=timeout,
        )
        for token in ('"captured_at_ms"', '"local"', '"local_tcp"', '"vm-agent"'):
            assert token in status, (token_path, token, status)
    for path, expected in (
        ("/api/v1/notifications", '"notifications"'),
        ("/api/v1/automations", '"automations"'),
    ):
        actions_resp = machine.succeed(
            f"${lib.getExe pkgs.curl} -fsS -H \"Authorization: Bearer $(cat /run/vigilo-actions)\""
            f" http://127.0.0.1:8080{path}",
            timeout=timeout,
        )
        assert expected in actions_resp, (path, actions_resp)
        denied = machine.succeed(
            f"${lib.getExe pkgs.curl} -sS -o /dev/null -w '%{{http_code}}' -H \"Authorization: Bearer $(cat /run/vigilo-reader)\""
            f" http://127.0.0.1:8080{path}",
            timeout=timeout,
        ).strip()
        assert denied == "403", (path, denied)
    for denied_path in ("/api/v1/status", "/api/v1/incidents"):
        actions_denied = machine.succeed(
            f"${lib.getExe pkgs.curl} -sS -o /dev/null -w '%{{http_code}}' -H \"Authorization: Bearer $(cat /run/vigilo-actions)\""
            f" http://127.0.0.1:8080{denied_path}",
            timeout=timeout,
        ).strip()
        assert actions_denied == "403", (denied_path, actions_denied)
    with subtest("server reports progress with a dedicated systemd credential"):
        machine.wait_until_succeeds(
            "${lib.getExe pkgs.curl} -fsS http://127.0.0.1:8081/api/v1/sources/monitor | grep -E '\"last_report_at_ms\":[0-9]+'",
            timeout=timeout,
        )
    with subtest("scheduled runner observations survive a delivery outage"):
        collector = "vigilo-collect-hypervisor"
        delivery = "vigilo-deliver-hypervisor"
        runner = "hypervisor-runner-broken"
        api = "${lib.getExe pkgs.curl} -fsS -u admin:test-admin-password http://127.0.0.1:8080/api/v1/"
        read_host = api + "sources/hypervisor"

        def detail(check: str) -> dict:
            return json.loads(machine.succeed(api + "checks/" + check, timeout=timeout))

        def observations() -> dict:
            host = json.loads(machine.succeed(read_host, timeout=timeout))
            return {item["id"]: item["latest"] for item in host["checks"]}

        def collect() -> dict:
            machine.succeed(f"systemctl start {collector} && systemctl start {delivery}", timeout=timeout)
            return observations()

        def incidents_for_runner() -> list:
            response = machine.succeed(api + "incidents?state=firing", timeout=timeout)
            return [i for i in json.loads(response)["incidents"] if i["check_id"] == runner]

        machine.wait_for_unit(f"{collector}.timer", timeout=timeout)
        machine.wait_for_unit(f"{delivery}.timer", timeout=timeout)
        # exercise both timers beyond systemd's default burst of five starts.
        machine.wait_until_succeeds(
            f"{api}checks/{runner}/history?limit=6 | ${lib.getExe pkgs.jq} -e "
            "'(.samples | length == 6) and all(.samples[]; .result.outcome == \"healthy\")'",
            timeout=timeout,
        )
        machine.succeed(f"systemctl stop {collector}.timer {delivery}.timer", timeout=timeout)
        # stopping timers leaves already started oneshots running. collection can start delivery.
        for unit in (collector, delivery):
            machine.wait_until_succeeds(
                f'test "$(systemctl show -P ActiveState {unit})" = inactive', timeout=timeout
            )
        assert "LoadCredential=" not in machine.succeed(f"systemctl cat {collector}", timeout=timeout)
        user = unit_property(collector, "User")
        assert user == unit_property(delivery, "User")
        machine.succeed(f"runuser -u {user} -- test ! -r /run/vigilo-host", timeout=timeout)
        observed = observations()
        assert {key: value["reason"] for key, value in observed.items()} == {
            "hypervisor-runner-running": "active",
            "hypervisor-runner-stopped": "idle",
            runner: "active",
            "hypervisor-data": "mounted",
        }, observed
        web = detail("web")
        assert web["latest"]["reason"] == "connect", web
        assert web["guest"] == detail(runner)["guest"]
        assert web["guest"]["state"] == "running" and web["guest"]["services"] == ["web"]
        idle = detail("hypervisor-runner-stopped")
        assert idle["guest"]["state"] == "stopped" and idle["latest"]["outcome"] == "up"
        assert idle["guest"]["services"] == []
        for absent in ("quiet", "suspended"):
            machine.fail(api + "checks/" + absent, timeout=timeout)
        machine.succeed("chmod 0555 /mnt/data", timeout=timeout)
        assert collect()["hypervisor-data"]["reason"] == "not_writable"
        machine.succeed("chmod 1777 /mnt/data", "touch /run/fail-broken", timeout=timeout)
        machine.fail("systemctl restart microvm@broken.service", timeout=timeout)
        checks = json.loads('${builtins.toJSON plan.reporters.hypervisor.checks}')
        for name, outcome, reason in (
            ("running", "healthy", "active"),
            ("stopped", "healthy", "idle"),
            ("broken", "unhealthy", "failed"),
        ):
            guest = checks["hypervisor-runner-" + name]
            check_unit(guest["unit"], guest["expect"], outcome, reason)
        for _ in range(2):
            assert collect()[runner]["reason"] == "failed"
            assert not incidents_for_runner()
        assert collect()[runner]["reason"] == "failed"
        assert detail("web")["guest"]["state"] == "failed"
        opening, = incidents_for_runner()
        assert opening["reason"] == "local_unhealthy", opening

        machine.succeed(f"systemctl stop {server}", f"systemctl start {collector}", timeout=timeout)
        machine.wait_until_succeeds(f"systemctl is-failed {delivery}", timeout=timeout)
        machine.succeed(f"systemctl start {server}", timeout=timeout)
        machine.wait_for_open_port(8080, addr="127.0.0.1", timeout=timeout)
        machine.wait_until_succeeds(
            f"systemctl start {delivery} && {api}checks/{runner}/history?limit=4 | ${lib.getExe pkgs.jq} -e "
            "'(.samples | length == 4) and all(.samples[]; .result.reason == \"failed\")'",
            timeout=timeout,
        )
        history = json.loads(machine.succeed(api + f"checks/{runner}/history", timeout=timeout))
        assert [s["result"]["reason"] for s in history["samples"][:4]] == ["failed"] * 4
        machine.succeed("rm /run/fail-broken", "systemctl start microvm@broken.service", timeout=timeout)
        assert collect()[runner]["reason"] == "active"
        assert [i["id"] for i in incidents_for_runner()] == [opening["id"]]
        assert collect()[runner]["reason"] == "active"
        assert not incidents_for_runner()

        # stopping the reporting timer leaves the healthy runner untouched.
        machine.wait_until_succeeds(
            f"{api}incidents?state=firing | ${lib.getExe pkgs.jq} -e "
            f"'any(.incidents[]; .check_id == \"{runner}\" and .reason == \"missing_report\")'",
            timeout=timeout,
        )
        machine.succeed("systemctl is-active microvm@broken.service", timeout=timeout)
        assert detail("web")["guest"]["state"] == "missing"
        collect()
        assert incidents_for_runner()
        collect()
        assert not incidents_for_runner()
        machine.succeed(f"systemctl start {collector}.timer {delivery}.timer", timeout=timeout)

    # stop delivery, then check that job cleanup and status are independent of it.
    sender = "vigilo-deliver-backup"
    machine.succeed(f"systemctl stop {server}", timeout=timeout)
    check_unit(agent, "active", "healthy", "active")
    check_unit(server, "active", "unhealthy", "unexpected_state")
    machine.fail("systemctl start upload", timeout=timeout)
    check_unit("upload.service", "oneshot", "unhealthy", "failed")
    assert unit_property("upload", "ExecMainStatus") == "23"
    machine.succeed("test -e /run/job-cleaned", timeout=timeout)
    # exercise the offline checks while the timeout and delivery timer run.
    machine.succeed("systemctl start --no-block timed", timeout=timeout)
    check_unit("offline.timer", "active", "healthy", "active")
    check_unit("offline.service", "on-demand", "healthy", "idle")
    check_unit("offline.service", "oneshot", "unhealthy", "never_started")
    machine.succeed("systemctl start offline.service", timeout=timeout)
    check_unit("offline.service", "oneshot", "healthy", "completed")
    check_unit("absent.service", "active", "unhealthy", "missing")
    queue = "/var/lib/vigilo-reports-backup"
    reporter = unit_property(sender, "User")
    status = (
        f"runuser -u {reporter} -- ${lib.getExe nodes.machine.services.vigilo.server.package}"
        f" collect --status --source backup --queue {queue}/queue.db"
    )
    machine.wait_until_succeeds(
        f"{status} | ${lib.getExe pkgs.jq} -e '.queued > 0 and .next_attempt_ms > 0'", timeout=timeout
    )
    machine.succeed("systemctl start --no-block interrupted", timeout=timeout)
    machine.fail("systemctl start trial", timeout=timeout)
    assert unit_property("trial", "ExecMainStatus") == "23"
    machine.succeed(f"test -e {queue}/cleaned", timeout=timeout)
    local = json.loads(machine.succeed(f"cat {queue}/evidence.json", timeout=timeout))
    assert len(local) == 2 and local[0]["run_id"] == local[1]["run_id"]
    assert local[0]["observed_at_ms"] == local[1]["observed_at_ms"]
    held = json.loads(machine.succeed(status, timeout=timeout))
    assert held["queued"] >= 2 and not held["rejected"], held
    machine.succeed(
        "mkfifo /run/backup-ready",
        "systemctl start backup@east backup@west skipped",
        timeout=timeout,
    )
    for name in ("timed", "interrupted"):
        machine.wait_until_succeeds(f"systemctl is-failed {name}", timeout=timeout)
    machine.succeed(f"systemctl start {server}", timeout=timeout)
    machine.wait_for_open_port(8080, addr="127.0.0.1", timeout=timeout)
    read_source = "${lib.getExe pkgs.curl} -fsS -u admin:test-admin-password http://127.0.0.1:8080/api/v1/sources/backup"
    # delivery can enter a five-minute backoff just before the server restarts
    machine.wait_until_succeeds(
        f"{read_source} | ${lib.getExe pkgs.jq} -e 'all(.checks[]; .latest != null)'",
        timeout=timedelta(minutes=5) + timeout,
    )
    actual = json.loads(machine.succeed(read_source, timeout=timeout))
    results = {job["id"]: job["latest"] for job in actual["checks"]}
    for name, outcome, stage in (
        ("snapshot", "success", "success"),
        ("replica", "success", "success"),
        ("upload", "failure", "exit-code"),
        ("timed", "failure", "timeout"),
        ("interrupted", "failure", "signal"),
        ("skipped", "skipped", "exec-condition"),
    ):
        result = results[name]
        assert result and result["outcome"] == outcome and result["stage"] == stage, results
    for check, instance in (("snapshot", "east"), ("replica", "west")):
        run = machine.succeed(f"cat /run/{instance}-id", timeout=timeout).strip()
        assert results[check]["run_id"] == run
    assert results["upload"]["exit_status"] == 23
    assert machine.succeed("cat /run/job-runs", timeout=timeout).strip() == "ran"
    assert "LoadCredential=" not in machine.succeed("systemctl cat upload", timeout=timeout)
    assert machine.succeed(f"cat {queue}/trial-runs", timeout=timeout).strip() == "ran"
    for item in local:
        check = item["check"]
        assert results[check] == item
        history = read_source.replace("sources/backup", f"checks/{check}/history")
        samples = json.loads(machine.succeed(history, timeout=timeout))["samples"]
        assert [sample["result"] for sample in samples] == [item]
    incidents = read_source.replace("sources/backup", "incidents?state=firing")
    firing = json.loads(machine.succeed(incidents, timeout=timeout))["incidents"]
    assert any(i["check_id"] == "remote_copy" and i["reason"] == "job_failed" for i in firing)
    assert all(i["check_id"] != "local_copy" for i in firing)
    page = machine.succeed(read_source.replace("/api/v1/sources/backup", "/sources"), timeout=timeout)
    assert "/assets/sources.js?v=" in page and "data-vigilo-sources" in page
    assert local[0]["run_id"] in page and "upload exit 23" in page
    mount = f"nsenter -t {pid} -m --"
    machine.succeed(
        "test \"$(stat -c %u:%a ${tokenFile})\" = 0:600",
        f'test "$(stat -c %a {state})" = 700',
        f'test "$(stat -c %a {db})" = 600',
        f"runuser -u vigilo-agent -- test ! -r {db}",
        f"{mount} test -d {state}",
        f"{mount} test ! -e {db}",
        timeout=timeout,
    )
    assert unit_property(server, "User") == "vigilo-server"
    assert unit_property(agent, "User") == "vigilo-agent"
    machine.succeed(f"systemctl stop {agent} {server}", timeout=timeout)
    for unit in (agent, server):
        assert unit_property(unit, "ActiveState") == "inactive"
        assert unit_property(unit, "Result") == "success"
        assert unit_property(unit, "ExecMainStatus") == "0"
  '';
}
