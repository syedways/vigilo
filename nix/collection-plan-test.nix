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
  guests = count: lib.genAttrs (builtins.genList toString count) (_: { });
  stopped = plan { vms.app.autostart = false; };
  runners =
    source: guest:
    (mkCollectionPlan {
      sources.${source}.vms.${guest} = { };
    }).reporters.${source}.checks;
  id = source: guest: builtins.head (builtins.attrNames (runners source guest));
  longest = lib.strings.replicate 239 "a";
  summary = builtins.fromJSON (builtins.toJSON added.summary);
  other = mkCollectionPlan {
    sources = {
      empty = { };
      local = {
        intervalSec = 5;
        reportWithinSec = 45;
        checks.private = {
          id = "custom";
          collector = "file";
          path = throw "private collector setting evaluated";
          package = pkgs.hello;
          tokenFile = "/run/private";
          serverUrl = "https://private.invalid";
        };
        vms.${longest} = { };
      };
      jobs.jobs = {
        both = job // {
          id = "custom-job";
          successWithin = "2h30m";
        };
        success = {
          unit = "sync@disk";
          interval = "+1.5h";
          successWithin = "2h.5s";
        };
      };
    };
  };
  encoded = builtins.toJSON other.summary;
  decoded = builtins.fromJSON encoded;
  withContext = value: builtins.appendContext value (builtins.getContext "${pkgs.hello}");
  rejectsSummary =
    spec:
    let
      result = plan spec;
    in
    builtins.deepSeq result.checks (
      builtins.deepSeq result.reporters (!(builtins.tryEval (builtins.toJSON result.summary)).success)
    );
  rejectsJobSummary = fields: rejectsSummary { jobs.copy = job // fields; };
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
  added.checks.host-data == {
    kind = "reported";
    collector = "mount";
    source = "host";
    interval = "120s";
    report_within = "300s";
  };
assert
  summary.host == {
    checks = {
      host-copy = {
        type = "job";
        service = "copy.service";
        handler = "vigilo-record-4740ae6347b0172c-host-copy@.service";
        interval = "1h";
        report_within = "2h";
      };
      host-data = {
        type = "mount";
        interval = "120s";
        report_within = "300s";
      };
      host-runner-app = {
        type = "systemd";
        interval = "120s";
        report_within = "300s";
        runner = {
          name = "app";
          services = [ ];
          unit = "microvm@app.service";
          expected = "expected-running";
        };
      };
      host-runner-spare = {
        type = "systemd";
        interval = "120s";
        report_within = "300s";
        runner = {
          name = "spare";
          services = [ ];
          unit = "microvm@spare.service";
          expected = "stopped-by-design";
        };
      };
    };
    maintenance.hold = "microvm@hold.service";
    units = {
      collection = {
        service = "vigilo-collect-host.service";
        timer = "vigilo-collect-host.timer";
      };
      delivery = {
        service = "vigilo-deliver-host.service";
        timer = "vigilo-deliver-host.timer";
      };
    };
  };
assert stopped.summary.host.checks.host-runner-app.runner.expected == "stopped-by-design";
assert
  decoded.empty == {
    checks = { };
    maintenance = { };
    units.delivery = {
      service = "vigilo-deliver-empty.service";
      timer = "vigilo-deliver-empty.timer";
    };
  };
assert !builtins.hasContext encoded && !lib.hasInfix "private" encoded;
assert
  decoded.local.checks.custom == {
    type = "file";
    interval = "5s";
    report_within = "45s";
  };
assert decoded.local.checks.${id "local" longest}.runner.name == longest;
assert builtins.attrNames decoded.jobs.units == [ "delivery" ];
assert decoded.jobs.checks.jobs-success.interval == "+1.5h";
assert decoded.jobs.checks.custom-job.report_within == "2h";
assert decoded.jobs.checks.custom-job.success_within == "2h30m";
assert !(decoded.jobs.checks.jobs-success ? report_within);
assert decoded.jobs.checks.jobs-success.success_within == "2h.5s";
assert lib.all rejectsJobSummary [
  { interval = "https://private.invalid"; }
  { interval = "/run/private"; }
  { interval = withContext "1h"; }
  { reportWithin = withContext "2h"; }
  { successWithin = withContext "3h"; }
  { unit = withContext "copy"; }
];
assert rejectsSummary {
  checks.data = mount // {
    collector = withContext "mount";
  };
};
assert added.reporters.host.checks.host-data == mount;
assert added.reporters.host.jobs.host-copy == "copy";
assert added.reporters.host.intervalSec == 120;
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
assert
  added.checks.host-runner-app.guest == {
    name = "app";
    expected = "expected-running";
    services = [ ];
  };
assert stopped.checks.host-runner-app.guest.expected == "stopped-by-design";
assert stopped.reporters.host.checks.host-runner-app.expect == "on-demand";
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
assert lib.all (extra: rejects { host = base // extra; }) [
  { checks.runner-app = mount; }
  { jobs.runner-app = job; }
  { intervalSec = 300; }
  { intervalSec = 0; }
];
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
assert lib.all (fields: rejects { host.checks.data = mount // fields; }) [
  { id = "_type"; }
  { collector = "other"; }
];
assert builtins.length (builtins.attrNames (plan { vms = guests 64; }).reporters.host.checks) == 64;
assert rejects { host.vms = guests 65; };
pkgs.runCommand "vigilo-collection-plan" { } ''
  ${lib.getExe vigilo} config check ${localConfig}
  ${lib.getExe vigilo} config check ${serverConfig}
  touch "$out"
''
