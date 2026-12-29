{
  lib,
  mkJobPlan,
  mkGuestPlan,
}:
{ sources }:
let
  inherit (import ./job-types.nix lib) validId reporterNames;

  plain =
    value:
    if builtins.hasContext value then
      throw "Collection summary strings must not depend on store paths"
    else
      value;

  # job durations remain unchecked strings until server configuration validation.
  duration =
    field: value:
    if
      builtins.match "[+-]?(0|(([0-9]+([.][0-9]*)?|[.][0-9]+)(h|m|s|ms|us|µs|μs|ns))+)" value == null
    then
      throw "Invalid job duration in collection summary: ${field}"
    else
      plain value;

  runner =
    source: guestProbes: name: guest:
    let
      id = "${source}-runner-${name}";
      probes = if guest.expected == "expected-running" then guestProbes.${name} or { } else { };
      key = builtins.toJSON [
        source
        name
      ];
    in
    {
      id = if validId id then id else "runner-${builtins.hashString "sha256" key}";
      inherit probes;
      runner = {
        services = builtins.attrNames probes;
        inherit name;
        inherit (guest) expected unit;
      };
      settings = {
        collector = "systemd";
        inherit (guest) unit;
        expect = if guest.expected == "expected-running" then "active" else "on-demand";
      };
    };

  compile =
    source:
    {
      checks ? { },
      jobs ? { },
      vms ? { },
      guestProbes ? { },
      overrides ? { },
      intervalSec ? 120,
      reportWithinSec ? 300,
    }:
    let
      inventory = mkGuestPlan { inherit source vms overrides; };
      unknown = builtins.attrNames (removeAttrs guestProbes (builtins.attrNames vms));
      enabled = lib.filterAttrs (_: guest: guest.expected != "maintenance") inventory.guests;
      runners = lib.mapAttrsToList (runner source guestProbes) enabled;
      entries =
        lib.mapAttrsToList (name: check: {
          id = check.id or "${source}-${name}";
          settings = removeAttrs check [ "id" ];
        }) checks
        ++ runners;
      project =
        entry:
        let
          inherit (entry) id settings;
        in
        if !validId id || id == "_type" then
          throw "Invalid Vigilo collection check ID for source ${source}"
        else if
          !builtins.elem (settings.collector or null) [
            "systemd"
            "mount"
            "file"
            "host"
            "disk"
            "network"
            "filesystem"
            "temperature"
          ]
        then
          throw "Unknown local collector for ${id}"
        else
          {
            inherit id settings;
            runner = entry.runner or null;
            check = {
              kind = "reported";
              inherit source;
              inherit (settings) collector;
              interval = "${toString intervalSec}s";
              report_within = "${toString reportWithinSec}s";
            }
            // lib.optionalAttrs (entry ? runner) {
              guest = {
                inherit (entry.runner) name expected services;
              };
            };
          };
    in
    if unknown != [ ] then
      throw "Probes for undeclared Vigilo guests on ${source}: ${lib.concatStringsSep ", " unknown}"
    else if source == "_type" then
      throw "NixOS reserves _type in Vigilo reporters"
    else if
      !lib.all lib.types.ints.positive.check [
        intervalSec
        reportWithinSec
      ]
      || reportWithinSec <= intervalSec
    then
      throw "Expected positive seconds and reportWithinSec greater than intervalSec for ${source}"
    else if builtins.length entries > 64 then
      throw "At most 64 checks can be collected on source ${source}"
    else
      {
        inherit intervalSec jobs;
        probes = lib.concatMap (
          entry:
          lib.mapAttrsToList (
            id: check:
            if !validId id || id == "_type" then
              throw "Invalid Vigilo guest probe ID on ${source}"
            else
              { inherit id check; }
          ) entry.probes
        ) runners;
        maintenance = lib.mapAttrs (_: guest: guest.unit) (
          removeAttrs inventory.guests (builtins.attrNames enabled)
        );
        local = map project entries;
      };

  bySource = lib.mapAttrs compile sources;
  jobPlan = mkJobPlan {
    sources = lib.mapAttrs (_: plan: { inherit (plan) jobs; }) bySource;
  };
  byId = builtins.groupBy (entry: entry.id) (
    lib.concatMap (plan: plan.local ++ plan.probes) (builtins.attrValues bySource)
  );
  duplicates = builtins.attrNames (
    lib.filterAttrs (id: entries: builtins.length entries > 1 || jobPlan.checks ? ${id}) byId
  );
in
if duplicates != [ ] then
  throw "Duplicate Vigilo check IDs: ${lib.concatStringsSep ", " duplicates}"
else
  {
    summary = lib.mapAttrs (
      source: plan:
      let
        inherit (reporterNames source) delivery collect record;
        scheduled = name: {
          service = "${name}.service";
          timer = "${name}.timer";
        };
        local =
          entry:
          lib.nameValuePair entry.id (
            {
              type = plain entry.check.collector;
              inherit (entry.check) interval report_within;
            }
            // lib.optionalAttrs (entry.runner != null) { inherit (entry) runner; }
          );
        job =
          id: unit:
          {
            type = "job";
            service = "${plain unit}.service";
            handler = "${record id}@.service";
          }
          // lib.mapAttrs duration (
            builtins.intersectAttrs {
              interval = null;
              report_within = null;
              success_within = null;
            } jobPlan.checks.${id}
          );
      in
      {
        inherit (plan) maintenance;
        checks =
          builtins.listToAttrs (map local plan.local) // lib.mapAttrs job jobPlan.reporters.${source}.jobs;
        units = {
          delivery = scheduled delivery;
        }
        // lib.optionalAttrs (plan.local != [ ]) { collection = scheduled collect; };
      }
    ) bySource;
    checks = jobPlan.checks // lib.mapAttrs (_: entries: (builtins.head entries).check) byId;
    reporters = lib.mapAttrs (
      source: reporter:
      let
        plan = bySource.${source};
      in
      reporter
      // {
        inherit (plan) intervalSec;
        checks = builtins.listToAttrs (map (entry: lib.nameValuePair entry.id entry.settings) plan.local);
      }
    ) jobPlan.reporters;
  }
