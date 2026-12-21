{
  pkgs,
  vigilo,
  mkJobPlan,
}:
let
  inherit (pkgs) lib;
  snapshot = {
    unit = "nightly-backup";
    interval = "6h";
    reportWithin = "8h";
    successWithin = "24h";
  };
  plan = mkJobPlan {
    sources = {
      nas.jobs.snapshot = snapshot;
      lab.jobs.snapshot = removeAttrs snapshot [ "reportWithin" ];
      lab.jobs.archive = removeAttrs snapshot [ "successWithin" ] // {
        id = "offsite";
        unit = "watch@nginx.service";
      };
    };
  };
  rejects =
    sources:
    let
      result = mkJobPlan { inherit sources; };
    in
    !(builtins.tryEval result.checks).success && !(builtins.tryEval result.reporters).success;

  config =
    reportWithin:
    (pkgs.formats.toml { }).generate "jobs.toml" {
      server = {
        auth = "none";
        sources.nas.token_credential = "nas";
        inherit
          (mkJobPlan {
            sources.nas.jobs.snapshot = snapshot // {
              inherit reportWithin;
            };
          })
          checks
          ;
      };
    };
in
assert
  plan.checks.nas-snapshot == {
    kind = "reported";
    source = "nas";
    interval = "6h";
    report_within = "8h";
    success_within = "24h";
  };
assert
  plan.reporters == {
    nas.jobs.nas-snapshot = "nightly-backup";
    lab.jobs = {
      lab-snapshot = "nightly-backup";
      offsite = "watch@nginx.service";
    };
  };
assert plan.checks.lab-snapshot.source == "lab" && !(plan.checks.lab-snapshot ? report_within);
assert plan.checks.offsite.source == "lab" && !(plan.checks.offsite ? success_within);
assert rejects {
  a-b.jobs.c = snapshot;
  a.jobs.b-c = snapshot;
};
assert rejects {
  nas.jobs.snapshot = snapshot;
  lab.jobs.copy = snapshot // {
    id = "nas-snapshot";
  };
};
assert rejects { server.jobs.snapshot = snapshot; };
assert rejects { nas.jobs.${lib.strings.replicate 128 "a"} = snapshot; };
assert rejects {
  nas.jobs.snapshot = removeAttrs snapshot [
    "reportWithin"
    "successWithin"
  ];
};
assert lib.all (override: rejects { nas.jobs.snapshot = snapshot // override; }) [
  { id = "bad/id"; }
  {
    id = "_type";
    unit = "merge";
  }
  { unit = "backup@"; }
  { unit = "backup-"; }
  { interval = 6; }
  { successWithin = null; }
];
pkgs.runCommand "vigilo-job-plan" { } ''
  ${lib.getExe vigilo} config check ${config "6h"}
  if ${lib.getExe vigilo} config check ${config "5h"} >log 2>&1; then
    exit 1
  fi
  grep 'report_within must be at least' log
  touch "$out"
''
