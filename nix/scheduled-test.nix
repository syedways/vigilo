{
  module,
  vigilo,
  requireKvm,
}:
{ pkgs, lib, ... }:
let
  collector = pkgs.callPackage ../examples/integrations/python { };
  tokenFile = "/run/report-token";
  status = "/data/status.json";
  index = "/data/backup/index";
  standalone = builtins.fromTOML ''
    [checks.standalone]
    command = ["/bin/test", "-s", "${index}"]
    read_only_paths = ["${index}"]
  '';
  rejects =
    id: cfg:
    let
      host = pkgs.nixos {
        imports = [ module ];
        system.stateVersion = "26.11";
        services.vigilo.checks.${id} = cfg;
      };
    in
    !(builtins.tryEval host.config.environment.etc."vigilo/checks/${id}".source.drvPath).success;
in
{
  name = "vigilo-scheduled-checks";
  requiredFeatures.kvm = requireKvm;
  nodes.machine = {
    imports = [ module ];
    assertions = [
      {
        assertion =
          rejects "../other" { script = "true"; }
          && rejects "both" {
            script = "true";
            command = [ "/bin/true" ];
          }
          && rejects "empty" { }
          && rejects "host" { command = [ "/home/local/check" ]; };
        message = "Script checks require valid names and exactly one script or packaged command";
      }
    ];
    system.stateVersion = "26.11";
    documentation.enable = false;
    virtualisation = {
      cores = 2;
      memorySize = 2048;
    };
    boot.kernel.sysctl."vm.panic_on_oom" = lib.mkForce 0;
    systemd.tmpfiles.rules = [
      "d /data 0700 root root -"
      "d /data/backup 0700 root root -"
      "f ${index} 0600 root root - snapshot"
      ''f ${status} 0600 root root - {"ready":true}''
      "f /data/other 0644 root root - private"
      "f /run/test-admin 0600 root root - test-admin-password"
      "f ${tokenFile} 0600 root root - ${lib.strings.replicate 32 "ab"}"
    ];
    services.vigilo = {
      checks = {
        ready = {
          interval = "15s";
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
      reporters.nas = {
        inherit tokenFile;
        serverUrl = "http://127.0.0.1:8080";
        jobs.ready = "vigilo-check-ready";
        retryInterval = "2s";
      };
      server = {
        enable = true;
        admin.passwordFile = "/run/test-admin";
        settings.admin.username = "admin";
        sources.nas = { inherit tokenFile; };
        settings.checks.ready = {
          kind = "reported";
          source = "nas";
          interval = "15s";
          report_within = "2m";
          failure_threshold = 1;
        };
      };
    };
  };
  testScript = ''
    import json
    from datetime import timedelta

    timeout = timedelta(seconds=90)
    launcher = "${lib.getExe vigilo} check"
    unit = "vigilo-check-ready"
    source = "${lib.getExe pkgs.curl} -fsS -u admin:test-admin-password http://127.0.0.1:8080/api/v1/sources/nas"
    jq = "${lib.getExe pkgs.jq}"

    def reported(code: int | None) -> str:
        outcome = "success" if code == 0 else "failure"
        evidence = '.stage == "signal"' if code is None else f'.exit_status == {code}'
        expected = f'.checks[0].latest | select(.outcome == "{outcome}" and {evidence}) | .run_id'
        return machine.wait_until_succeeds(f"{source} | {jq} -er '{expected}'", timeout=timeout).strip()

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
    machine.fail(f"{launcher} run unknown")
    machine.fail(f"{launcher} run ../ready")

    # the timer must keep scheduling after both kinds of failure
    reported(0)
    machine.succeed("""echo '{"ready":false}' > ${status}""")
    reported(1)
    # a denied host input prevents observation, even if its contents would pass
    machine.succeed("""echo '{"ready":true}' > /data/moved""", "ln -sf /data/moved ${status}")
    reported(2)
    machine.succeed("mv -Tf /data/moved ${status}")
    before = reported(0)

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
    assert reported(None) == trigger

    # the next timer invocation must reconcile the orphan before admitting another run
    assert reported(0) not in (before, trigger)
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

    accounts = []
    for name in ("nonempty", "standalone", "packaged", "direct"):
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
  '';
}
