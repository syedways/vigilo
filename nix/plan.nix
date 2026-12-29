{ lib, mkCollectionPlan }:
{ sources }:
let
  inherit (import ./job-types.nix lib) validId;
  seconds =
    value:
    let
      parts = if builtins.isString value then builtins.match "([1-9][0-9]*)(s|m|h)" value else null;
      scale = {
        s = 1;
        m = 60;
        h = 3600;
      };
    in
    if
      parts == null || builtins.hasContext value || builtins.stringLength (builtins.head parts) > 10
    then
      throw "Expected a positive whole number of seconds, minutes or hours"
    else
      let
        n = lib.toInt (builtins.head parts) * scale.${builtins.elemAt parts 1};
      in
      if n > 9223372036 then throw "Duration exceeds the supported range" else n;

  policyNames = {
    failureThreshold = "failure_threshold";
    recoveryThreshold = "recovery_threshold";
    reminderInterval = "reminder_interval";
    dependsOn = "depends_on";
    name = "name";
    group = "group";
    link = "link";
  };
  policy =
    spec:
    lib.mapAttrs' (key: lib.nameValuePair policyNames.${key}) (
      builtins.intersectAttrs policyNames spec
    );
  localSettings = spec: removeAttrs spec ([ "id" ] ++ builtins.attrNames policyNames);

  native =
    spec:
    let
      fields = localSettings spec;
      service =
        {
          service,
          expect ? "active",
        }:
        {
          collector = "systemd";
          unit = service;
          inherit expect;
        };
      file =
        {
          file,
          expect ? "present",
          maxAge ? null,
        }@args:
        {
          collector = "file";
          path = file;
          inherit expect;
        }
        // lib.optionalAttrs (args ? maxAge) { max_age = maxAge; };
      resource =
        let
          inherit (fields) resource;
          selectors = removeAttrs fields [
            "resource"
            "btrfsQgroup"
          ];
          expected =
            {
              host = [ ];
              disk = [ "device" ];
              network = [ "device" ];
              filesystem = [ "path" ];
              temperature = [ "sensor" ];
            }
            .${resource} or null;
        in
        if
          !(builtins.isString resource)
          || builtins.attrNames selectors != expected
          || (fields ? btrfsQgroup && resource != "filesystem")
        then
          throw "Invalid resource selectors"
        else
          {
            collector = resource;
          }
          // selectors
          // lib.optionalAttrs (fields ? btrfsQgroup) { btrfs_qgroup = fields.btrfsQgroup; };
      mount =
        {
          mount,
          writable ? false,
          sentinel ? null,
          fsType ? null,
          mountSource ? null,
        }@args:
        {
          collector = "mount";
          path = mount;
        }
        // lib.optionalAttrs (args ? writable) { inherit writable; }
        // lib.optionalAttrs (args ? sentinel) { inherit sentinel; }
        // lib.optionalAttrs (args ? fsType) { fs_type = fsType; }
        // lib.optionalAttrs (args ? mountSource) { mount_source = mountSource; };
    in
    (
      if fields ? service then
        service fields
      else if fields ? resource then
        resource
      else if fields ? file then
        file fields
      else
        mount fields
    )
    // builtins.intersectAttrs { id = null; } spec;

  job =
    spec:
    if !(lib.hasSuffix ".service" spec.unit) || lib.hasSuffix "@.service" spec.unit then
      throw "Expected a complete job service name"
    else
      removeAttrs spec (builtins.attrNames policyNames)
      // {
        unit = lib.removeSuffix ".service" spec.unit;
      };

  compile =
    source:
    {
      checks ? { },
      jobs ? { },
      interval ? "2m",
      reportWithin ? "5m",
      vms ? { },
      guestProbes ? { },
      overrides ? { },
      serverUrl ? null,
      tokenFile ? null,
    }@spec:
    let
      scripted = _: value: value ? script || value ? command;
      scripts = lib.filterAttrs scripted checks;
      builtinsOnly = removeAttrs checks (builtins.attrNames scripts);
      script =
        name: value:
        let
          id = value.id or "${source}-${name}";
          fields = removeAttrs (localSettings value) [ "reportWithin" ];
          period = seconds (fields.interval or "5m");
          within = if value ? reportWithin then seconds value.reportWithin else period * 3;
          allowed = [
            "command"
            "script"
            "runtimeInputs"
            "readOnlyPaths"
            "settings"
            "outputs"
            "interval"
            "timeout"
          ];
        in
        if
          (fields ? script) == (fields ? command)
          || removeAttrs fields allowed != { }
          || builtins.match "[a-z0-9][a-z0-9_-]{0,63}" name == null
          || within <= period
          || within > 9223372036
          || !validId id
          || id == "_type"
        then
          throw "Invalid script check ${name}"
        else
          {
            inherit name id fields;
            check = {
              inherit source;
              collector = "script";
              kind = "reported";
              interval = "${toString period}s";
              report_within = "${toString within}s";
            };
          };
      overridesFor = name: value: lib.nameValuePair (value.id or "${source}-${name}") (policy value);
    in
    if spec ? serverUrl != spec ? tokenFile then
      throw "Configure serverUrl and tokenFile together"
    else if !(lib.all validId (builtins.attrNames checks)) then
      throw "Invalid local check name"
    else
      {
        connection = lib.optionalAttrs (spec ? serverUrl) { inherit serverUrl tokenFile; };
        collection = {
          inherit vms overrides guestProbes;
          intervalSec = seconds interval;
          reportWithinSec = seconds reportWithin;
          checks = lib.mapAttrs (_: native) builtinsOnly;
          jobs = lib.mapAttrs (_: job) jobs;
        };
        scripts = lib.mapAttrsToList script scripts;
        policy = lib.mapAttrs' overridesFor checks // lib.mapAttrs' overridesFor jobs;
      };
  compiled = lib.mapAttrs compile sources;
  plan = mkCollectionPlan { sources = lib.mapAttrs (_: value: value.collection) compiled; };
  policies = lib.foldl' (acc: value: acc // value.policy) { } (builtins.attrValues compiled);
  scripts = lib.concatMap (value: value.scripts) (builtins.attrValues compiled);
  scriptIds = map (entry: entry.id) scripts;
  expectations =
    plan.checks // builtins.listToAttrs (map (entry: lib.nameValuePair entry.id entry.check) scripts);
  connected = lib.filterAttrs (_: value: value.connection != { }) compiled;
  reporters = lib.filterAttrs (
    source: sender: connected ? ${source} || sender.jobs != { } || sender.checks != { }
  ) plan.reporters;
in
if !(lib.allUnique (builtins.attrNames plan.checks ++ scriptIds)) then
  throw "Duplicate Vigilo check IDs"
else
  {
    checks = lib.mapAttrs (id: check: check // (policies.${id} or { })) expectations;
    sources = lib.mapAttrs (_: value: { inherit (value.connection) tokenFile; }) connected;
    reporters = lib.mapAttrs (source: reporter: reporter // compiled.${source}.connection) reporters;
    scripts = lib.mapAttrs (
      source: value:
      builtins.listToAttrs (
        map (
          entry:
          lib.nameValuePair entry.name (
            entry.fields
            // lib.optionalAttrs (connected ? ${source}) {
              report = {
                inherit source;
                inherit (entry) id;
              };
            }
          )
        ) value.scripts
      )
    ) compiled;
    summary = lib.mapAttrs (
      source: summary:
      summary
      // {
        units = if reporters ? ${source} then summary.units else { };
        checks =
          summary.checks
          // builtins.listToAttrs (
            map (
              entry:
              lib.nameValuePair entry.id {
                type = "script";
                inherit (entry.check) interval report_within;
              }
            ) compiled.${source}.scripts
          );
      }
    ) plan.summary;
  }
