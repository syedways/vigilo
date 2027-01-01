{
  module,
  mkPlan,
  vigilo,
  requireKvm,
}:
{ pkgs, lib, ... }:
let
  collector = pkgs.callPackage ../site/src/examples/integrations/python { };
  tokenFile = "/run/report-token";
  status = "/data/status.json";
  index = "/data/backup/index";
  plan = mkPlan {
    sources.nas = {
      inherit tokenFile;
      serverUrl = "http://127.0.0.1:8080";
      checks.ready = {
        id = "ready";
        failureThreshold = 1;
        reportWithin = "2m";
        # software emulation needs more time for the real service and its supervisor.
        interval = if requireKvm then "4s" else "20s";
        timeout = if requireKvm then "4s" else "15s";
        runtimeInputs = [
          pkgs.jq
          pkgs.coreutils
        ];
        readOnlyPaths = [ status ];
        script = ''
          [[ $EUID != 0 && -r ${status} && ! -w ${status} ]]
          [[ ! -e /data/other && ! -e /bin/collector && ! -e ${tokenFile} ]]
          [[ ! -e /run/current-system && ! -e /var/lib/vigilo-checks ]]
          echo private-output
          echo private-error >&2
          if jq -e '.block' ${status}; then
            : > /tmp/blocked
            exec sleep 30
          fi
          jq -e '.ready' ${status}
        '';
      };
    };
  };
  offline = mkPlan {
    sources.machine = {
      serverUrl = "http://127.0.0.1:8080";
      tokenFile = "/run/unit-report-token";
      checks.portable = {
        command = [ "/bin/probe" ];
        runtimeInputs = [ (pkgs.writeShellScriptBin "probe" (builtins.readFile ./isolation/offline.sh)) ];
        # Match the standalone fixture and keep the full default 10s timeout.
        interval = "10s";
        # keep both unsampled checks current through the emulated timer cycles
        reportWithin = "15m";
        failureThreshold = 2;
        readOnlyPaths = [ index ];
      };
    };
  };
  standalone = builtins.fromTOML ''
    [checks.standalone]
    command = ["/bin/test", "-s", "${index}"]
    read_only_paths = ["${index}"]
  '';
in
{
  name = "vigilo-scheduled-checks";
  nodes.machine = {
    imports = [ module ];
    system.stateVersion = "26.11";
    documentation.enable = false;
    virtualisation = {
      diskImage = null;
      cores = 2;
    };
    boot.kernel.sysctl."vm.panic_on_oom" = lib.mkForce 0;
    # Exercise the real recurring timer without adding fleet jitter to each transition.
    # The module check covers the production scheduling settings.
    systemd.timers.vigilo-check-ready.timerConfig = {
      RandomizedDelaySec = lib.mkForce "0";
      AccuracySec = lib.mkForce "1ms";
    };
    # compare both server projections before the first offline observation
    systemd.timers.vigilo-check-portable.wantedBy = lib.mkForce [ ];
    environment.systemPackages = [
      pkgs.python3
      pkgs.util-linux
    ];
    systemd.tmpfiles.rules = [
      "d /data 0700 root root -"
      "d /data/backup 0700 root root -"
      "f ${index} 0600 root root - snapshot"
      ''f ${status} 0600 root root - {"ready":true}''
      "f /data/other 0644 root root - private"
      "f /run/test-admin 0600 root root - test-admin-password"
      "f /run/unit-report-token 0600 root root - ${lib.strings.replicate 32 "cd"}"
      "f ${tokenFile} 0600 root root - ${lib.strings.replicate 32 "ab"}"
    ];
    services.vigilo = {
      checks = {
        ready = plan.scripts.nas.ready;
        portable = offline.scripts.machine.portable;
        blocked = {
          script = "true";
          report = {
            source = "other";
            id = "blocked";
          };
        };
        nonempty = {
          script = "[[ -s /data/backup/index ]]";
          readOnlyPaths = [ index ];
        };
        standalone = standalone.checks.standalone // {
          runtimeInputs = [ pkgs.coreutils ];
        };
        packaged = collector.check;
        direct = {
          command = [
            "${pkgs.coreutils}/bin/test"
            "-s"
            index
          ];
          readOnlyPaths = [ index ];
        };
        invalid = {
          outputs.status = { };
          script = "echo invalid-json";
        };
      };
      reporters.other = {
        serverUrl = "http://127.0.0.1:1";
        tokenFile = "/run/absent-token";
        retryInterval = "1h";
      };
      reporters.nas = plan.reporters.nas;
      reporters.machine = offline.reporters.machine;
      server = {
        enable = true;
        admin.passwordFile = "/run/test-admin";
        settings.admin.username = "admin";
        sources = plan.sources // offline.sources;
        settings.checks = plan.checks // offline.checks;
      };
    };
  };
  testScript = ''
    import json
    from datetime import timedelta

    timeout = timedelta(seconds=${if requireKvm then "40" else "90"})
    launcher = "${lib.getExe vigilo} check"
    unit = "vigilo-check-ready"
    source = "${lib.getExe pkgs.curl} -fsS -u admin:test-admin-password http://127.0.0.1:8080/api/v1/sources/nas"
    jq = "${lib.getExe pkgs.jq}"

    def reported(outcome: str, reason: str) -> str:
        expected = (
            f'.checks[0].latest | select(.outcome == "{outcome}" and .reason == "{reason}" '
            'and .collector == "script" and .evidence == null) | .run_id'
        )
        return machine.wait_until_succeeds(f"{source} | {jq} -er '{expected}'", timeout=timeout).strip()

    def check_siblings(siblings):
        accounts = []
        for name in siblings:
            output = "size" if name == "packaged" else name
            result = json.loads(machine.succeed(f"{launcher} run {name}"))
            assert result == {"status": "healthy", "outputs": {output: "healthy"}}, result
            account = machine.succeed(f"cat /etc/vigilo/checks/{name}/account").strip()
            accounts.append(machine.succeed(f"id -u {account}").strip())
        assert len(set(accounts)) == len(accounts) and "0" not in accounts, accounts
        code, result = machine.execute(f"{launcher} run invalid")
        assert code == 2 and json.loads(result)["status"] == "unavailable", (code, result)

        # manually start the documented check with a readable but empty index
        machine.succeed("truncate -s 0 ${index}")
        machine.fail("systemctl start vigilo-check-nonempty.service")
        machine.succeed("systemctl show -p ExecMainStatus --value vigilo-check-nonempty.service | grep -x 1")

    machine.start()
    machine.wait_for_unit("multi-user.target")
    machine.wait_for_unit(f"{unit}.timer")
    recovery = "vigilo-recover-checks.service"
    machine.succeed(
        f"test $(systemctl show -p ExecMainStartTimestampMonotonic --value {recovery}) -gt 0",
        f"systemctl show -p Result --value {recovery} | grep -x success",
    )
    machine.succeed("test $(stat -c %a /var/lib/vigilo-checks) = 700")
    machine.fail(f"systemctl cat {unit}.service | grep LoadCredential")
    machine.fail("systemctl cat vigilo-collect-nas.service")
    machine.fail(f"systemctl cat {unit}.service | grep vigilo-record")
    for name, expected in [("unknown", "not installed"), ("../ready", "invalid check name")]:
        code, diagnostic = machine.execute(f"{launcher} run {name} 2>&1")
        assert code == 2 and expected in diagnostic, (name, code, diagnostic)

    # a blocked reporter must not replace its check's result or a sibling's
    machine.succeed("mkdir /var/lib/vigilo-reports-other/queue.db", "systemctl start vigilo-check-blocked")
    machine.succeed("journalctl -u vigilo-check-blocked | grep 'script reports pending'")
    code, diagnostic = machine.execute(f"{launcher} recover 2>&1")
    assert code == 2 and "cannot queue script report" in diagnostic, diagnostic

    # The timer must keep scheduling after both kinds of failure.
    reported("healthy", "passed")
    machine.succeed("""echo '{"ready":false}' > ${status}""")

    # Run sibling services together while the timer checks its separate status file.
    siblings = ["nonempty", "standalone", "packaged", "direct"]
    machine.succeed("systemctl start " + " ".join(f"vigilo-check-{name}.service" for name in siblings))
    reported("unhealthy", "failed")

    # A denied host input prevents observation, even if its contents would pass.
    machine.succeed("""echo '{"ready":true}' > /data/moved""", "ln -sf /data/moved ${status}")
    check_siblings(siblings)
    reported("unavailable", "refused")
    machine.succeed("mv -Tf /data/moved ${status}")
    before = reported("healthy", "passed")
    machine.succeed("rmdir /var/lib/vigilo-reports-other/queue.db", f"{launcher} recover")

    # interrupt only the timer's supervisor after the script starts
    machine.succeed("""echo '{"block":true}' > ${status}""")
    db = "${lib.getExe pkgs.sqlite} -readonly /var/lib/vigilo-checks/attempts.db"
    running = (
        "SELECT run, unit, trigger_id FROM attempts "
        "WHERE task_id='ready' AND launch='running' AND cleanup='pending'"
    )
    row = machine.wait_until_succeeds(
        f'test -f /run/vigilo-checks/*/tmp/blocked && {db} "{running}" | grep .', timeout=timeout
    )
    run, transient, trigger = row.strip().split("|")
    machine.succeed(
        f"systemctl is-active {transient}",
        f"systemctl kill --kill-whom=main --signal=KILL {unit}.service",
        """echo '{"ready":true}' > ${status}""",
    )
    assert reported("unavailable", "uncertain") == trigger

    # recovery must reconcile the orphan before admitting another run
    assert reported("healthy", "passed") not in (before, trigger)
    machine.succeed(f"systemctl stop {unit}.timer")
    result = machine.succeed(f"""{db} "SELECT outcome, cleanup FROM attempts WHERE run='{run}'" """)
    assert result.strip() == "uncertain|cleaned", result
    machine.succeed(
        f"test ! -e /run/vigilo-checks/{run}",
        f"test ! -e /sys/fs/cgroup/system.slice/{transient}",
        f"systemctl show -p LoadState --value {transient} | grep -x not-found",
    )
    journal = machine.succeed(f"journalctl -b -u {unit}.service -o cat")
    assert '"status":"unavailable"' in journal
    assert "private-output" not in journal and "private-error" not in journal
    machine.succeed(
        "python -u ${./isolation/offline.py} ${lib.getExe vigilo} ${./isolation/offline.toml} "
        "${pkgs.writeText "checks.json" (builtins.toJSON offline.checks)}",
        timeout=timedelta(seconds=150),
    )
  '';
}
