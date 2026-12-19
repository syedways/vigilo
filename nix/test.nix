{ module, requireKvm }:
{ lib, pkgs, ... }:
let
  tokenFile = "/run/vigilo-token-%n";
in
{
  name = "vigilo";
  requiredFeatures.kvm = requireKvm;
  nodes.machine = {
    imports = [ module ];
    system.stateVersion = "26.11";
    documentation.enable = false;
    virtualisation.cores = 2;
    environment.systemPackages = [ pkgs.util-linux ];
    systemd.tmpfiles.rules = [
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
    services.vigilo = {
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
        settings.checks.local = {
          url = "http://127.0.0.1:8080/healthz";
          name = "Local health";
          group = "core";
          expected_status = [ 200 ];
        };
        settings.checks.local_tcp = {
          address = "127.0.0.1:8080";
          group = "core";
        };
        sources.backup.tokenFile = "/run/vigilo-reporter";
        sources.disabled = {
          tokenFile = "/run/missing";
          revoked = true;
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
  testScript = ''
    from datetime import timedelta

    server, agent = "vigilo-server.service", "vigilo-agent.service"
    state = "/var/lib/vigilo"
    db = f"{state}/vigilo.db"
    timeout = timedelta(seconds=30)

    def unit_property(unit: str, field: str) -> str:
        return machine.succeed(f"systemctl show -p {field} --value {unit}", timeout=timeout).strip()

    start_all()
    for unit in (server, agent):
        machine.wait_for_unit(unit, timeout=timeout)
    machine.wait_for_open_port(8080, addr="127.0.0.1", timeout=timeout)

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
    assert "/assets/app.js?v=" in response, response
    assert "/assets/app.css?v=" in response, response

    for asset in ("app.js", "app.css"):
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
