lib:
{ sources }:
let
  inherit (import ./job-types.nix lib) jobUnit validId validSource;

  compileJob =
    source: name:
    job@{
      id ? "${source}-${name}",
      unit,
      interval,
      reportWithin ? null,
      successWithin ? null,
    }:
    let
      path = "sources.${source}.jobs.${name}";
      durations = removeAttrs job [
        "id"
        "unit"
      ];
    in
    if !validId name || !validId id then
      throw "Invalid Vigilo job name or check ID at ${path}"
    else if id == "_type" then
      throw "NixOS reserves _type in reporter jobs. Choose a different check ID at ${path}.id"
    else if !jobUnit.check unit then
      throw "Expected a concrete service name without .service at ${path}.unit"
    else if
      !(job ? reportWithin || job ? successWithin)
      || !lib.all builtins.isString (builtins.attrValues durations)
    then
      throw "Expected duration strings for interval and at least one freshness deadline at ${path}"
    else
      {
        inherit id unit;
        check = {
          kind = "reported";
          inherit source interval;
        }
        // lib.optionalAttrs (job ? reportWithin) { report_within = reportWithin; }
        // lib.optionalAttrs (job ? successWithin) { success_within = successWithin; };
      };

  bySource = lib.mapAttrs (
    source:
    { jobs }:
    if !validSource source then
      throw "Invalid Vigilo source ID ${source}"
    else
      lib.mapAttrsToList (compileJob source) jobs
  ) sources;
  byId = builtins.groupBy (job: job.id) (lib.concatLists (builtins.attrValues bySource));
  duplicates = builtins.attrNames (lib.filterAttrs (_: jobs: builtins.length jobs > 1) byId);
in
if duplicates != [ ] then
  throw "Duplicate Vigilo check IDs: ${lib.concatStringsSep ", " duplicates}"
else
  {
    checks = lib.mapAttrs (_: jobs: (builtins.head jobs).check) byId;
    reporters = lib.mapAttrs (_: jobs: {
      jobs = builtins.listToAttrs (map (job: lib.nameValuePair job.id job.unit) jobs);
    }) bySource;
  }
