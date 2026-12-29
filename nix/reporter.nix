{
  defaultPackage,
  credential,
  checkedConfig,
}:
{
  config,
  lib,
  pkgs,
  utils,
  ...
}:
let
  cfg = config.services.vigilo.reporters;
  inherit (import ./job-types.nix lib)
    jobUnit
    reporterNames
    dropInDir
    validId
    validSource
    ;
  reporter = lib.types.submodule {
    options = {
      serverUrl = lib.mkOption {
        type = lib.types.str;
        description = "HTTPS origin or loopback HTTP origin of the Vigilo server";
      };
      tokenFile = lib.mkOption {
        type = lib.types.strMatching "/[^\r\n]*";
        description = "absolute runtime path to this source's reporting token";
      };
      retryInterval = lib.mkOption {
        type = lib.types.str;
        default = "1min";
        description = "systemd time between attempts to flush pending results";
      };
      intervalSec = lib.mkOption {
        type = lib.types.ints.positive;
        default = 120;
        description = "seconds between local collection runs";
      };
      checks = lib.mkOption {
        type = lib.types.attrsOf (pkgs.formats.toml { }).type;
        default = { };
        description = "source-local TOML collector settings by reported check ID";
      };
      jobs = lib.mkOption {
        type = lib.types.attrsOf jobUnit;
        default = { };
        example = {
          snapshot = "nightly-backup";
        };
        description = "reported check IDs mapped to concrete oneshot service names of up to 245 characters without .service";
      };
      package = lib.mkOption {
        type = lib.types.package;
        default = defaultPackage;
        description = "Vigilo package used by the reporting services";
      };
    };
  };
  names = lib.mapAttrs (source: _: reporterNames source) cfg;
  units =
    source: sender:
    let
      inherit (names.${source})
        account
        state
        queue
        delivery
        collect
        record
        ;
      configFile = checkedConfig collect sender {
        collect = {
          inherit source;
          inherit (sender) checks;
        };
      };
      settings = builtins.attrValues sender.checks;
      needsFilesystem = lib.any (
        check:
        builtins.elem check.collector [
          "file"
          "mount"
          "filesystem"
        ]
      ) settings;
      # bind the selected host counters before PrivateNetwork replaces /sys.
      interface =
        check:
        let
          name = check.device or null;
        in
        if
          builtins.isString name
          && !builtins.hasContext name
          && builtins.match "[a-zA-Z0-9_.-]{1,15}" name != null
          && name != "."
          && name != ".."
        then
          name
        else
          throw "Invalid Vigilo network interface";
      interfaces = lib.unique (
        map interface (builtins.filter (check: check.collector == "network") settings)
      );
      common = {
        Type = "oneshot";
        User = account;
        Group = account;
        StateDirectory = state;
        StateDirectoryMode = "0700";
        UMask = "0077";
        NoNewPrivileges = true;
        CapabilityBoundingSet = "";
      };
      protected = common // {
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
      };
      timer = interval: {
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnBootSec = interval;
          OnUnitInactiveSec = interval;
          AccuracySec = "1s";
        };
      };
      command =
        args:
        utils.escapeSystemdExecArgs (
          [ (lib.getExe sender.package) ]
          ++ args
          ++ [
            "--source"
            source
            "--queue"
            queue
          ]
        );
      job =
        check: unit:
        let
          # systemd omits MONITOR_* when a handler has two incoming trigger edges.
          handler = record check;
        in
        {
          # a standalone instance unit would shadow the job's template.
          packages = [
            (pkgs.writeTextDir "lib/systemd/system/${dropInDir unit}/${handler}.conf" ''
              [Unit]
              OnSuccess=${handler}@success.service
              OnFailure=${handler}@failure.service
            '')
          ];
          services."${handler}@" = {
            description = "Record completion of ${unit} for ${source}";
            serviceConfig = protected // {
              PrivateNetwork = true;
              ExecStart = command [
                "report"
                "--systemd"
                "--check"
                check
              ];
            };
          };
        };
    in
    lib.mkMerge (
      [
        {
          timers.${delivery} = timer sender.retryInterval;
          services.${delivery} = {
            description = "Deliver queued Vigilo results for ${source}";
            # the retry timer and successful collections both trigger this oneshot.
            startLimitIntervalSec = lib.mkDefault 0;
            after = [ "network.target" ];
            serviceConfig = protected // {
              LoadCredential = [ (credential "vigilo-token" sender.tokenFile) ];
              ExecStart = command [
                "collect"
                "--flush"
                "--due-only"
                "--server-url"
                sender.serverUrl
                "--token-credential"
                "vigilo-token"
              ];
            };
          };
        }
        (lib.mkIf (sender.checks != { }) {
          timers.${collect} = timer "${toString sender.intervalSec}s";
          services.${collect} = {
            description = "Collect local Vigilo observations for ${source}";
            # the timer already waits the configured interval after each run.
            startLimitIntervalSec = lib.mkDefault 0;
            path = [ config.systemd.package ];
            onSuccess = [ "${delivery}.service" ];
            environment = lib.optionalAttrs (interfaces != [ ]) {
              VIGILO_NETWORK_VIEW = "1";
            };
            # filesystem masking or binding a checked path would change the observation.
            serviceConfig =
              (if needsFilesystem then common else protected)
              // {
                PrivateNetwork = true;
                ExecStart = command [
                  "collect"
                  "--config"
                  configFile
                ];
              }
              // lib.optionalAttrs (interfaces != [ ]) {
                TemporaryFileSystem = "/run/vigilo-network:ro,nosuid,nodev,noexec";
                BindReadOnlyPaths = map (
                  name: "-/sys/class/net/${name}:/run/vigilo-network/${name}:norbind"
                ) interfaces;
              };
          };
        })
      ]
      ++ lib.mapAttrsToList job sender.jobs
    );
in
{
  options.services.vigilo.reporters = lib.mkOption {
    type = lib.types.attrsOf reporter;
    default = { };
    description = "one-shot job and local check reporters by registered source ID";
  };
  config = {
    assertions = lib.mapAttrsToList (source: sender: {
      assertion =
        validSource source
        && lib.all validId (builtins.attrNames sender.jobs)
        && builtins.intersectAttrs sender.jobs sender.checks == { };
      message = "Vigilo reporters require valid source IDs and distinct job and local check IDs";
    }) cfg;
    users.users = lib.mapAttrs' (
      _: identity:
      lib.nameValuePair identity.account {
        isSystemUser = true;
        group = identity.account;
      }
    ) names;
    users.groups = lib.mapAttrs' (_: identity: lib.nameValuePair identity.account { }) names;
    systemd = lib.mkMerge (
      (lib.mapAttrsToList units cfg)
      ++ [
        {
          # a script can finish before the delivery timer starts for the first time
          tmpfiles.rules = lib.mapAttrsToList (
            _: identity: "d ${identity.directory} 0700 ${identity.account} ${identity.account} -"
          ) names;
        }
      ]
    );
  };
}
