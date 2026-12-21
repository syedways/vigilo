{
  pkgs,
  vigilo,
  mkCollectionPlan,
}:
let
  inherit (pkgs) lib;
  mount = {
    collector = "mount";
    path = "/srv/private";
    mount_source = "remote:/export";
    sentinel = "ready";
    writable = true;
  };
  job = {
    unit = "copy";
    interval = "1h";
    reportWithin = "2h";
  };
  base = {
    checks.data = mount;
    jobs.copy = job;
    vms.app.config = throw "guest configuration evaluated";
  };
  plan = spec: mkCollectionPlan { sources.host = spec; };
  current = plan base;
  added = plan (
    base
    // {
      vms = base.vms // {
        spare.autostart = false;
        hold = { };
        skip = { };
      };
      overrides = {
        hold = "maintenance";
        skip = "exclude";
      };
    }
  );
  stopped = plan { vms.app.autostart = false; };
  runners =
    source: guest:
    (mkCollectionPlan {
      sources.${source}.vms.${guest} = { };
    }).reporters.${source}.checks;
  id = source: guest: builtins.head (builtins.attrNames (runners source guest));
  longest = lib.strings.replicate 239 "a";
  rejects =
    sources:
    let
      result = mkCollectionPlan { inherit sources; };
    in
    !(builtins.tryEval result.checks).success && !(builtins.tryEval result.reporters).success;
  inherit (pkgs.formats.toml { }) generate;
  localConfig = generate "collect.toml" {
    collect = {
      source = "host";
      inherit (added.reporters.host) checks;
    };
  };
  serverConfig = generate "server.toml" {
    server = {
      auth = "none";
      sources.host.token_credential = "test";
      inherit (added) checks;
    };
  };
in
assert
  current.checks.host-data == {
    kind = "reported";
    collector = "mount";
    source = "host";
    interval = "120s";
    report_within = "300s";
  };
assert current.reporters.host.checks.host-data == mount;
assert current.reporters.host.jobs.host-copy == "copy";
assert current.reporters.host.intervalSec == 120;
assert
  builtins.attrNames added.checks == [
    "host-copy"
    "host-data"
    "host-runner-app"
    "host-runner-spare"
  ];
assert
  builtins.attrNames added.reporters.host.checks == [
    "host-data"
    "host-runner-app"
    "host-runner-spare"
  ];
assert
  added.reporters.host.checks.host-runner-app == {
    collector = "systemd";
    unit = "microvm@app.service";
    expect = "active";
  };
assert added.checks.host-runner-app == stopped.checks.host-runner-app;
assert stopped.reporters.host.checks.host-runner-app.expect == "on-demand";
assert (plan { checks.data = mount; }).checks == { inherit (current.checks) host-data; };
assert
  (plan {
    vms.app = { };
    overrides.app = "maintenance";
  }).reporters.host.checks == { };
assert
  (plan {
    vms.app.autostart = false;
    overrides.app = "include";
  }).reporters.host.checks.host-runner-app.expect == "active";
assert builtins.match "runner-[a-f0-9]{64}" (id "host" longest) != null;
assert id "host" "A.b:1" != id "host" "a.b:1";
assert id "host" "A.b:1" != id "other" "A.b:1";
assert rejects {
  host = base // {
    checks.runner-app = mount;
  };
};
assert rejects {
  host = base // {
    jobs.runner-app = job;
  };
};
assert rejects {
  host = base;
  backup.checks.duplicate = mount // {
    id = "host-data";
  };
};
assert rejects { server = base; };
assert rejects {
  host.jobs.a = job;
  remote.jobs.b = job // {
    id = "host-a";
  };
};
assert rejects {
  host = base // {
    intervalSec = 300;
  };
};
assert rejects {
  host = base // {
    intervalSec = 0;
  };
};
assert rejects {
  host.checks.data = mount // {
    id = "_type";
  };
};
assert rejects {
  host.checks.data = mount // {
    collector = "other";
  };
};
assert rejects { host.vms = lib.genAttrs (builtins.genList toString 65) (_: { }); };
pkgs.runCommand "vigilo-collection-plan" { } ''
  ${lib.getExe vigilo} config check ${localConfig}
  ${lib.getExe vigilo} config check ${serverConfig}
  touch "$out"
''
