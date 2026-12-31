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
  resources = mkPlan {
    sources.host.checks = {
      machine.resource = "host";
      uplink = {
        resource = "network";
        device = "private0";
      };
      drive = {
        resource = "disk";
        device = "sda";
      };
      sensor = {
        resource = "temperature";
        sensor = "hwmon0/temp1_input";
      };
      root = {
        resource = "filesystem";
        path = "/private";
        btrfsQgroup = "12345678-90ab-cdef-0123-456789abcdef/0_5";
      };
    };
  };
  resourceSettings = resources.reporters.host.checks;
  collector = (pkgs.formats.toml { }).generate "collect.toml" {
    collect = {
      source = "host";
      checks = resourceSettings;
    };
  };
  long = lib.strings.replicate 64 "a";
  names = mkPlan {
    sources.local.checks = {
      ${long}.script = "true";
      index = {
        script = "true";
        id = lib.strings.replicate 128 "b";
      };
    };
  };
  local = mkPlan {
    sources.host = {
      checks.index = {
        failureThreshold = 2;
        script = throw "private script evaluated";
        readOnlyPaths = [ "/private" ];
      };
      vms.app.config = throw "guest evaluated";
    };
  };
  guestPlan =
    guests: overrides:
    mkPlan {
      sources.host = {
        inherit overrides;
        vms = lib.mapAttrs (_: vm: { inherit (vm) autostart; }) guests;
        guestProbes = lib.mapAttrs (_: vm: vm.probes) guests;
      };
    };
  app = {
    autostart = true;
    probes.web.url = "https://private.example.org";
    probes.ssh.address = "127.0.0.1:22";
  };
  running = guestPlan { inherit app; } { };
  stopped = guestPlan {
    app = app // {
      autostart = false;
    };
  } { };
  rejects =
    spec: !(builtins.tryEval (builtins.deepSeq (mkPlan { sources.host = spec; }) true)).success;
in
assert resources.checks.host-machine.collector == "host";
assert resourceSettings.host-drive.device == "sda";
assert resourceSettings.host-uplink.device == "private0";
assert resourceSettings.host-sensor.sensor == "hwmon0/temp1_input";
assert resourceSettings.host-root.path == "/private";
assert resourceSettings.host-root.btrfs_qgroup == "12345678-90ab-cdef-0123-456789abcdef/0_5";
assert lib.all (view: !(lib.hasInfix "private" (builtins.toJSON view))) [
  resources.summary
  resources.checks
  running.summary
  local.summary
];
assert lib.all (fields: rejects { checks.foo = fields; }) [
  { resource = "systemd"; }
  { resource = "temperature"; }
  {
    resource = "host";
    device = "sda";
  }
  {
    resource = "network";
    device = "lo";
    btrfsQgroup = "0_5";
  }
];
assert lib.all (spec: spec.tokenFile == "/run/secrets/vigilo-nas") [
  example.sources.nas
  reporter
];
assert reporter.serverUrl == "https://monitor.example.org";
assert reporter.checks.nas-nginx.expect == "active";
assert reporter.checks.nas-snapshot.expect == "present";
assert reporter.checks.nas-snapshot.max_age == "12h";
assert reporter.jobs.nas-backup == "backup";
assert names.reporters == { } && names.summary.local.units == { };
assert names.scripts.local ? ${long} && names.scripts.local ? index;
assert names.summary.local.checks ? ${"local-" + long};
assert names.summary.local.checks ? ${lib.strings.replicate 128 "b"};
assert lib.all rejects [
  { checks._index.script = "true"; }
  { checks.${long + "a"}.script = "true"; }
  {
    checks.index = {
      script = "true";
      id = lib.strings.replicate 129 "b";
    };
  }
];
assert
  running.checks.host-runner-app.guest.services == [
    "ssh"
    "web"
  ];
assert running.checks.web == app.probes.web;
assert running.checks.ssh == app.probes.ssh;
assert builtins.attrNames running.reporters.host.checks == [ "host-runner-app" ];
assert builtins.attrNames stopped.checks == [ "host-runner-app" ];
assert stopped.checks.host-runner-app.guest.services == [ ];
assert lib.all (plan: plan.checks == { } && plan.reporters == { }) [
  (guestPlan { } { })
  (guestPlan { inherit app; } { app = "maintenance"; })
  (guestPlan { inherit app; } { app = "exclude"; })
];
assert rejects { guestProbes.app = app.probes; };
assert rejects {
  vms.app = { };
  guestProbes.app.host-runner-app = app.probes.web;
};
assert rejects {
  vms.app = { };
  vms.second = { };
  guestProbes.app = app.probes;
  guestProbes.second = app.probes;
};
assert local.sources == { };
assert local.summary.host.checks.host-index.type == "script";
assert !(lib.hasInfix "/srv" (builtins.toJSON example.checks));
assert local.checks.host-runner-app.collector == "systemd";
assert local.checks.host-index.failure_threshold == 2;
assert local.checks.host-index.collector == "script";
assert local.checks.host-index.report_within == "900s";
assert rejects {
  checks.x.script = "true";
  checks.x.reportWithin = "5m";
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
assert lib.all
  (
    unit:
    rejects {
      jobs.test = {
        inherit unit;
        interval = "1h";
        reportWithin = "2h";
      };
    }
  )
  [
    "backup@east@.service"
    "test"
  ];
pkgs.runCommand "vigilo-plan" { } ''
  set -e
  ${lib.getExe vigilo} config check ${collector}
  ${lib.getExe vigilo} config show ${generated} > nix.json
  ${lib.getExe vigilo} config show ${../site/src/examples/source.toml} > standalone.json
  diff -u nix.json standalone.json
  touch "$out"
''
