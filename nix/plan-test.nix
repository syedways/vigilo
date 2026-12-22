{
  pkgs,
  vigilo,
  mkPlan,
}:
let
  inherit (pkgs) lib;
  example = import ../site/src/examples/source.nix { vigilo.lib = { inherit mkPlan; }; };
  reporter = example.reporters.nas;
  generated = (pkgs.formats.toml { }).generate "server.toml" {
    server = {
      auth = "none";
      sources.nas.token_credential = "test";
      inherit (example) checks;
    };
  };
  local = mkPlan {
    sources.host = {
      checks.index = {
        script = throw "private script evaluated";
        readOnlyPaths = [ "/private" ];
      };
      vms.app.config = throw "guest evaluated";
    };
  };
  rejects =
    spec: !(builtins.tryEval (builtins.deepSeq (mkPlan { sources.host = spec; }) true)).success;
in
assert example.sources.nas.tokenFile == reporter.tokenFile;
assert reporter.serverUrl == "https://monitor.example.org";
assert reporter.checks.nas-nginx.expect == "active";
assert reporter.checks.nas-snapshot.expect == "present";
assert reporter.checks.nas-snapshot.max_age == "12h";
assert reporter.jobs.nas-backup == "backup";
assert local.sources == { };
assert local.summary.host.checks.host-index.type == "script";
assert !(lib.hasInfix "private" (builtins.toJSON local.summary));
assert !(lib.hasInfix "/srv" (builtins.toJSON example.checks));
assert local.checks.host-runner-app.collector == "systemd";
assert rejects {
  checks.x.script = "true";
  checks.x.failureThreshold = 2;
};
assert rejects {
  checks.x = {
    command = [ "/bin/x" ];
    script = "x";
  };
};
assert rejects {
  checks.x.id = "host-runner-app";
  checks.x.script = "true";
  vms.app = { };
};
assert rejects { serverUrl = "https://example.org"; };
assert rejects {
  interval = "1h";
  reportWithin = "60m";
};
assert rejects {
  jobs.test = {
    unit = "test";
    interval = "1h";
    reportWithin = "2h";
  };
};
pkgs.runCommand "vigilo-plan" { } ''
  set -e
  ${lib.getExe vigilo} config show ${generated} > nix.json
  ${lib.getExe vigilo} config show ${../site/src/examples/source.toml} > standalone.json
  diff -u nix.json standalone.json
  touch "$out"
''
