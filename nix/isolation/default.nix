{
  vigilo,
  launcher,
  suite,
}:
{ pkgs, lib, ... }:
let
  admission = suite == "admission";
  scripts = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions (
      [
        ./guest.py
        ./${suite}.py
      ]
      ++ lib.optionals admission [
        ./installed.py
        ./units.py
        ./offline.py
        ./offline.sh
        ./offline.toml
      ]
    );
  };
  examples = ../../site/src/examples/integrations;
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
  runtimes = {
    bash = runtime "bash" [
      pkgs.bash
      (script (examples + "/bash/check.sh"))
    ];
    python = runtime "python" [
      pkgs.bash
      collector
    ];
    probe = runtime "probe" [
      pkgs.coreutils
      pkgs.python3
      (script ./probe.py)
    ];
  };
  account = id: "vigilo-c-${builtins.substring 0 20 (builtins.hashString "sha256" id)}";
  install =
    id: environment: config:
    pkgs.runCommand "installed-${id}" { } ''
      mkdir "$out"
      cp ${environment}/{bin,closure} "$out/"
      cp ${config} "$out/check.toml"
      echo "${account id}" >"$out/account"
    '';
  broken = pkgs.writeText "broken.toml" ''
    [checks.broken]
    command = ["/bin/check.sh"]
  '';
  block = pkgs.writeText "blocking.toml" ''
    [checks.block]
    command = ["/bin/python3", "-I", "-c", """
    import time
    from pathlib import Path
    print('private-canary', flush=True)
    Path('/tmp/ready').touch()
    while not Path('/tmp/finish').exists():
        time.sleep(0.05)
    """]
    timeout = "45s"
  '';
  accounts = {
    "${account "nonempty"}" = 1205;
    "${account "sample"}" = 1206;
    "${account "block"}" = 1207;
    "${account "broken"}" = 1208;
    check-bash = 1201;
    check-python = 1202;
    check-probe = 1203;
    check-sibling = 1204;
  };
in
{
  name = "vigilo-${suite}";
  nodes.machine = {
    system.stateVersion = "26.11";
    documentation.enable = false;
    virtualisation = {
      # Execution exercises CPU quotas. The three guests together use four vCPUs.
      cores = if suite == "execution" then 2 else 1;
      diskImage = lib.mkIf (suite != "recovery") null;
    };
    users.users = lib.mapAttrs (group: uid: {
      inherit uid group;
      isSystemUser = true;
    }) accounts;
    users.groups = lib.mapAttrs (_: uid: { gid = if uid == 1205 then 1215 else uid; }) accounts;
    networking.firewall.allowedUDPPorts = [
      53
      8443
    ];
    networking.firewall.allowedTCPPorts = [
      8443
      8444
    ];
    environment.systemPackages = [
      pkgs.python3
      pkgs.iproute2
      pkgs.nftables
      pkgs.openssl
      pkgs.util-linux
    ];
    environment.etc =
      lib.optionalAttrs admission {
        "release".source = "${vigilo}/bin/vigilo";
        "runtime/bash".source = runtimes.bash;
        "runtime/python".source = runtimes.python;
        "static-sh".source = "${pkgs.busybox-sandbox-shell}/bin/sh";
        "vigilo/checks/nonempty".source = install "nonempty" runtimes.bash (examples + "/bash/checks.toml");
        "vigilo/checks/sample".source = install "sample" runtimes.python (examples + "/python/checks.toml");
        "vigilo/checks/block".source = install "block" runtimes.probe block;
        "vigilo/checks/broken".source = install "broken" runtimes.bash broken;
        "bash".source = examples + "/bash";
        "python".source = examples + "/python";
      }
      // {
        "isolation".source = scripts;
        "launcher".source = "${launcher}/bin/vigilo";
        "runtime/probe".source = runtimes.probe;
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
      };
  };
  testScript = ''
    machine.start()
    machine.wait_for_unit("multi-user.target")
  ''
  + lib.optionalString admission ''
    machine.succeed("mkdir -p /usr/bin && ln -s $(command -v systemd-sysusers) /usr/bin/systemd-sysusers")
  ''
  + ''
    print(machine.succeed("python -u /etc/isolation/${suite}.py"))
  ''
  + lib.optionalString (suite == "recovery") ''
    machine.crash()
    machine.start()
    machine.wait_for_unit("multi-user.target")
    print(machine.succeed("python -u /etc/isolation/recovery.py after-reboot"))
  '';
}
