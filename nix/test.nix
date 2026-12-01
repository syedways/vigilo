{
  module,
  requireKvm ? true,
}:
{ pkgs, ... }:
let
  guestTests = pkgs.runCommand "vigilo-bun-tests" { } ''
    mkdir -p "$out"
    cp ${../tests/fixtures.ts} "$out/fixtures.ts"
    cp ${./services.test.ts} "$out/services.test.ts"
  '';
in
{
  name = "vigilo";
  requiredFeatures.kvm = requireKvm;
  nodes.machine = {
    imports = [ module ];
    system.stateVersion = "26.11";
    documentation.enable = false;
    virtualisation.memorySize = 1024;
    virtualisation.cores = 2;
    environment.systemPackages = [ pkgs.util-linux ];
    systemd.tmpfiles.rules = [
      "f /run/vigilo-admin-test 0600 root root - test-admin-password"
      "f /run/vigilo-token-test 0600 root root - 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    ];
    services.vigilo = {
      server = {
        enable = true;
        admin.passwordFile = "/run/vigilo-admin-test";
        settings.admin.username = "admin";
        agents.vm-agent.tokenFile = "/run/vigilo-token-test";
      };
      agent = {
        enable = true;
        tokenFile = "/run/vigilo-token-test";
        settings = {
          name = "vm-agent";
          server_url = "http://127.0.0.1:8080";
        };
      };
    };
  };
  testScript = ''
    start_all()
    machine.wait_for_unit("vigilo-server.service")
    machine.wait_for_unit("vigilo-agent.service")
    machine.succeed("${pkgs.lib.getExe pkgs.bun} test ${guestTests}/services.test.ts")
  '';
}
