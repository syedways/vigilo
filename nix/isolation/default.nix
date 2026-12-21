{ vigilo, requireKvm }:
{ pkgs, lib, ... }:
let
  # only the test binary links the launcher or recognizes its entry points.
  launcher = vigilo.overrideAttrs {
    pname = "vigilo-isolation-test";
    postPatch = "cp ${./main.lis} src/main.lis";
  };
  examples = ../../examples/integrations;
  collector = pkgs.callPackage (examples + "/python") { };
  runtime =
    name: paths:
    let
      bin = pkgs.buildEnv {
        name = "check-${name}";
        inherit paths;
      };
      closure = pkgs.closureInfo { rootPaths = [ bin ]; };
    in
    pkgs.runCommand "check-${name}-runtime" { } ''
      mkdir "$out"
      echo "${bin}/bin" > "$out/bin"
      ln -s "${closure}/store-paths" "$out/closure"
    '';
  script = file: pkgs.writeTextDir "bin/${baseNameOf file}" (builtins.readFile file);
  accounts = {
    check-bash = 1201;
    check-python = 1202;
    check-probe = 1203;
    check-sibling = 1204;
  };
in
{
  name = "vigilo-isolation";
  requiredFeatures.kvm = requireKvm;
  nodes.machine = {
    system.stateVersion = "26.11";
    documentation.enable = false;
    virtualisation = {
      cores = 2;
      memorySize = 2048;
    };
    users.users = lib.mapAttrs (group: uid: {
      inherit uid group;
      isSystemUser = true;
    }) accounts;
    users.groups = lib.mapAttrs (_: gid: { inherit gid; }) accounts;
    networking.firewall.allowedUDPPorts = [
      53
      8443
    ];
    networking.firewall.allowedTCPPorts = [
      8443
      8444
    ];
    networking.dhcpcd.denyInterfaces = [ "vigilo-peer" ];
    environment.systemPackages = [
      pkgs.python3
      pkgs.iproute2
      pkgs.nftables
      pkgs.openssl
      pkgs.util-linux
    ];
    environment.etc = {
      "runtime/bash".source = runtime "bash" [
        pkgs.bash
        (script (examples + "/bash/check.sh"))
      ];
      "runtime/python".source = runtime "python" [
        pkgs.bash
        collector
      ];
      "runtime/probe".source = runtime "probe" [
        pkgs.coreutils
        pkgs.python3
        (script ./probe.py)
      ];
      "bash".source = examples + "/bash";
      "python".source = examples + "/python";
      "probe/manifest.json".text = builtins.toJSON {
        id = "example.probe";
        mode = "exit-status";
        protocol = {
          min = 1;
          max = 1;
        };
        credentials = [ "key" ];
        outputs.probe.measurements = { };
      };
      "launcher".source = "${launcher}/bin/vigilo";
      "release".source = "${vigilo}/bin/vigilo";
      "isolation.py".source = ./test.py;
    };
  };
  testScript = ''
    machine.start()
    machine.wait_for_unit("multi-user.target")
    print(machine.succeed("python -u /etc/isolation.py"))
    machine.crash()
    machine.start()
    machine.wait_for_unit("multi-user.target")
    print(machine.succeed("python -u /etc/isolation.py after-reboot"))
  '';
}
