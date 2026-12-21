{
  lib,
  mkJobPlan,
  mkGuestPlan,
}:
{ sources }:
let
  inherit (import ./job-types.nix lib) validId;

  runner =
    source: name: guest:
    let
      id = "${source}-runner-${name}";
      key = builtins.toJSON [
        source
        name
      ];
    in
    {
      id = if validId id then id else "runner-${builtins.hashString "sha256" key}";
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
      overrides ? { },
      intervalSec ? 120,
      reportWithinSec ? 300,
    }:
    let
      inventory = mkGuestPlan { inherit source vms overrides; };
      enabled = lib.filterAttrs (_: guest: guest.expected != "maintenance") inventory.guests;
      entries =
        lib.mapAttrsToList (name: check: {
          id = check.id or "${source}-${name}";
          settings = removeAttrs check [ "id" ];
        }) checks
        ++ lib.mapAttrsToList (runner source) enabled;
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
          ]
        then
          throw "Expected a systemd, mount or file collector for ${id}"
        else
          {
            inherit id settings;
            check = {
              kind = "reported";
              inherit source;
              inherit (settings) collector;
              interval = "${toString intervalSec}s";
              report_within = "${toString reportWithinSec}s";
            };
          };
    in
    if source == "_type" then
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
        local = map project entries;
      };

  bySource = lib.mapAttrs compile sources;
  jobPlan = mkJobPlan {
    sources = lib.mapAttrs (_: plan: { inherit (plan) jobs; }) bySource;
  };
  byId = builtins.groupBy (entry: entry.id) (
    lib.concatMap (plan: plan.local) (builtins.attrValues bySource)
  );
  duplicates = builtins.attrNames (
    lib.filterAttrs (id: entries: builtins.length entries > 1 || jobPlan.checks ? ${id}) byId
  );
in
if duplicates != [ ] then
  throw "Duplicate Vigilo check IDs: ${lib.concatStringsSep ", " duplicates}"
else
  {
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
