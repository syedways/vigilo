{ defaultPackage, checkedConfig }:
{
  config,
  lib,
  pkgs,
  utils,
  ...
}:
let
  inherit (lib) types mkOption;
  checks = config.services.vigilo.checks;
  check = types.submodule {
    # allow importing a standalone [checks.id] table directly with builtins.fromTOML
    imports = [ (lib.mkAliasOptionModule [ "read_only_paths" ] [ "readOnlyPaths" ]) ];
    options = {
      report = mkOption {
        type = types.nullOr (
          types.submodule {
            options = {
              source = mkOption { type = types.nonEmptyStr; };
              id = mkOption { type = types.nonEmptyStr; };
            };
          }
        );
        default = null;
        description = "Source and check ID for scheduled observations. Omit for local checks.";
      };
      script = mkOption {
        type = types.nullOr types.nonEmptyStr;
        default = null;
        description = "Bash script for this check. Specify either script or command.";
      };
      command = mkOption {
        type = types.nullOr (types.nonEmptyListOf types.str);
        default = null;
        description = "Absolute executable in the check runtime followed by its arguments.";
      };
      runtimeInputs = mkOption {
        type = types.listOf types.package;
        default = [ ];
        description = "Packages providing programs in the check's private /bin.";
      };
      readOnlyPaths = mkOption {
        type = types.listOf types.str;
        default = [ ];
        description = "Absolute host file paths copied into this check for each run.";
      };
      interval = mkOption {
        type = types.strMatching "[1-9][0-9]*[smh]";
        default = "5m";
        description = "Delay after boot and after each completed run.";
      };
      timeout = mkOption {
        type = types.str;
        default = "10s";
        description = "Execution time limit within the interval.";
      };
      settings = mkOption {
        type = types.nullOr (types.attrsOf types.str);
        default = null;
        description = "Non-secret string settings for a structured check.";
      };
      outputs = mkOption {
        type = types.nullOr (types.attrsOf (types.attrsOf (pkgs.formats.toml { }).type));
        default = null;
        description = "Output IDs mapped to measurement declarations. Omit to use exit status.";
      };
    };
  };
  account = id: "vigilo-c-${builtins.substring 0 20 (builtins.hashString "sha256" id)}";
  unit = id: "vigilo-check-${id}";
  installed =
    id: cfg:
    let
      name = unit id;
      scripted = cfg.script != null;
      script = pkgs.writeShellScriptBin name ''
        set -euo pipefail
        ${cfg.script}
      '';
      command = if scripted then [ "/bin/${name}" ] else cfg.command;
      program = builtins.head command;
      direct = lib.hasPrefix "/nix/store/" program;
      runtime = pkgs.buildEnv {
        name = "${name}-runtime";
        paths = map lib.getBin cfg.runtimeInputs ++ lib.optional scripted script;
        pathsToLink = [ "/bin" ];
        # keep a direct store executable and its dependencies in the runtime closure
        postBuild = ''
          mkdir -p "$out/bin"
          ${lib.optionalString direct ''ln -s ${lib.escapeShellArg program} "$out/entry"''}
        '';
      };
      closure = pkgs.closureInfo { rootPaths = [ runtime ]; };
      file = checkedConfig "check-${id}" { package = defaultPackage; } (
        {
          checks.${id} = lib.filterAttrs (_: v: v != null) {
            inherit command;
            id = if cfg.report == null then null else cfg.report.id;
            inherit (cfg)
              interval
              timeout
              settings
              outputs
              ;
            read_only_paths = cfg.readOnlyPaths;
          };
        }
        // lib.optionalAttrs (cfg.report != null) { source.id = cfg.report.source; }
      );
    in
    assert lib.assertMsg (
      scripted != (cfg.command != null)
    ) "services.vigilo.checks.${id} needs exactly one nonempty script or command";
    assert lib.assertMsg (
      direct || lib.hasPrefix "/bin/" program
    ) "services.vigilo.checks.${id} needs an executable in /bin or /nix/store";
    pkgs.runCommand name
      {
        executable = if direct then program else "${runtime}${program}";
      }
      ''
        if [[ ! -f "$executable" || ! -x "$executable" ]]; then
          echo "missing executable in ${name} runtime" >&2
          exit 1
        fi
        mkdir "$out"
        cp ${file} "$out/check.toml"
        cp ${closure}/store-paths "$out/closure"
        echo ${runtime}/bin > "$out/bin"
        echo ${account id} > "$out/account"
      '';
  # pid 1 needs to see the staging mounts when it creates the isolated service
  supervisor = args: {
    Type = "oneshot";
    UMask = "0077";
    NoNewPrivileges = true;
    ExecStart = utils.escapeSystemdExecArgs (
      [
        (lib.getExe defaultPackage)
        "check"
      ]
      ++ args
    );
  };
in
{
  options.services.vigilo.checks = mkOption {
    type = types.attrsOf check;
    apply =
      entries:
      assert lib.assertMsg (lib.all (id: builtins.match "[a-z0-9][a-z0-9_-]{0,63}" id != null) (
        builtins.attrNames entries
      )) "services.vigilo.checks requires valid check IDs";
      entries;
    default = { };
    description = "Opt-in isolated script checks, indexed by local check ID.";
  };
  config = lib.mkIf (checks != { }) {
    assertions =
      let
        reporters = config.services.vigilo.reporters;
        normalize = path: toString (/. + path);
        inherit (config.services.vigilo) server agent;
        registered = builtins.attrValues server.sources ++ builtins.attrValues server.readers;
        actions = builtins.attrValues server.notifications ++ builtins.attrValues server.automations;
        settingsFiles =
          value:
          if builtins.isList value then
            lib.concatMap settingsFiles value
          else if builtins.isAttrs value && !lib.isDerivation value then
            lib.concatLists (
              lib.mapAttrsToList (
                key: field:
                if lib.hasSuffix "_file" key && (builtins.isString field || builtins.isPath field) then
                  [ (toString field) ]
                else
                  settingsFiles field
              ) value
            )
          else
            [ ];
        # include inactive credentials so staging a rotation never grants access.
        secrets = [
          server.admin.passwordFile
          agent.tokenFile
        ]
        ++ settingsFiles server.settings
        ++ settingsFiles agent.settings
        ++ (map (entry: entry.tokenFile) (
          builtins.attrValues reporters ++ builtins.attrValues server.agents
        ))
        ++ lib.concatMap (entry: [
          entry.tokenFile
          entry.previousTokenFile
        ]) registered
        ++ lib.concatMap (entry: [
          entry.topicFile
          entry.tokenFile
        ]) (builtins.attrValues server.notifications)
        ++ lib.concatMap (
          entry:
          map (v: v.file) (builtins.attrValues entry.headerSecrets ++ builtins.attrValues entry.querySecrets)
        ) actions;
        tokens = map normalize (builtins.filter (path: path != null) secrets);
        bindings = lib.filterAttrs (_: cfg: cfg.report != null) checks;
      in
      [
        {
          assertion = lib.all (cfg: lib.all (path: !(lib.elem (normalize path) tokens)) cfg.readOnlyPaths) (
            builtins.attrValues checks
          );
          message = "Vigilo script checks cannot read managed credentials";
        }
        {
          assertion = lib.allUnique (lib.mapAttrsToList (_: cfg: cfg.report) bindings);
          message = "Vigilo script checks require unique reporting destinations";
        }
      ]
      ++ lib.mapAttrsToList (
        id: cfg:
        let
          inherit (cfg.report) source;
          reporter = reporters.${source};
        in
        {
          assertion =
            reporters ? ${source} && !(reporter.jobs ? ${cfg.report.id} || reporter.checks ? ${cfg.report.id});
          message = "services.vigilo.checks.${id}.report needs a configured reporter and distinct ID";
        }
      ) bindings;
    users.users = lib.mapAttrs' (
      id: _:
      lib.nameValuePair (account id) {
        isSystemUser = true;
        group = account id;
      }
    ) checks;
    users.groups = lib.mapAttrs' (id: _: lib.nameValuePair (account id) { }) checks;
    environment.etc = lib.mapAttrs' (
      id: cfg:
      lib.nameValuePair "vigilo/checks/${id}" {
        source = installed id cfg;
      }
    ) checks;
    systemd.tmpfiles.rules = [
      "d /var/lib/vigilo-checks 0700 root root -"
      "d /run/vigilo-checks 0700 root root -"
    ];
    systemd.services = {
      vigilo-recover-checks = {
        description = "Recover interrupted Vigilo checks";
        serviceConfig = supervisor [ "recover" ];
        after = [ "systemd-tmpfiles-setup.service" ];
        wantedBy = [ "multi-user.target" ];
      };
    }
    // lib.mapAttrs' (
      id: cfg:
      let
        deliver = lib.optional (cfg.report != null) "vigilo-deliver-${cfg.report.source}.service";
      in
      lib.nameValuePair (unit id) {
        onSuccess = deliver;
        onFailure = deliver;
        description = "Supervise Vigilo check ${id}";
        serviceConfig =
          supervisor [
            "schedule"
            id
          ]
          // {
            ExecStopPost = "-" + (supervisor [ "recover" ]).ExecStart;
          };
        after = [ "vigilo-recover-checks.service" ];
        startLimitIntervalSec = 0;
      }
    ) checks;
    systemd.timers = lib.mapAttrs' (
      id: cfg:
      lib.nameValuePair (unit id) {
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnBootSec = cfg.interval;
          OnUnitInactiveSec = cfg.interval;
          # keep the fixed delays from coalescing into one-second bursts
          AccuracySec = "100ms";
          RandomizedDelaySec = "2s";
          FixedRandomDelay = true;
        };
      }
    ) checks;
  };
}
