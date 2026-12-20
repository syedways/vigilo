{ defaultPackage, credential }:
{
  config,
  lib,
  pkgs,
  utils,
  ...
}:
let
  cfg = config.services.vigilo.reporters;
  id = lib.types.strMatching "[a-z0-9_-]{1,128}";
  # drop-ins for backup- and backup@ would also match other services.
  concreteUnit = lib.types.either
    (lib.types.strMatching "[a-zA-Z0-9_.:-]*[a-zA-Z0-9_.:]")
    (lib.types.strMatching "[a-zA-Z0-9_.:-]+@[a-zA-Z0-9_.@:-]+");
  dropInDir = unit: "${unit}.service.d";
  jobUnit = lib.types.addCheck concreteUnit (unit: builtins.stringLength (dropInDir unit) <= 255);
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
        description = "Vigilo package used by the completion and delivery services";
      };
    };
  };
  prefix = source: builtins.substring 0 16 (builtins.hashString "sha256" source);
  account = source: "vigilo-r-${prefix source}";
  delivery = source: "vigilo-deliver-${source}";
  units =
    source: sender:
    let
      user = account source;
      name = delivery source;
      state = "vigilo-reports-${source}";
      common = {
        Type = "oneshot";
        User = user;
        Group = user;
        StateDirectory = state;
        StateDirectoryMode = "0700";
        UMask = "0077";
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
        NoNewPrivileges = true;
        CapabilityBoundingSet = "";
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
            "/var/lib/${state}/queue.db"
          ]
        );
      job =
        check: unit:
        let
          # systemd omits MONITOR_* when a handler has two incoming trigger edges.
          handler = "vigilo-record-${prefix source}-${check}";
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
            serviceConfig = common // {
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
          timers.${name} = {
            wantedBy = [ "timers.target" ];
            timerConfig = {
              OnBootSec = sender.retryInterval;
              OnUnitInactiveSec = sender.retryInterval;
              AccuracySec = "1s";
            };
          };
          services.${name} = {
            description = "Deliver queued Vigilo results for ${source}";
            after = [ "network.target" ];
            serviceConfig = common // {
              LoadCredential = [ (credential "vigilo-token" sender.tokenFile) ];
              ExecStart = command [
                "collect"
                "--flush"
                "--server-url"
                sender.serverUrl
                "--token-credential"
                "vigilo-token"
              ];
            };
          };
        }
      ]
      ++ lib.mapAttrsToList job sender.jobs
    );
in
{
  options.services.vigilo.reporters = lib.mkOption {
    type = lib.types.attrsOf reporter;
    default = { };
    description = "one-shot job reporters by registered source ID";
  };
  config = {
    assertions = lib.mapAttrsToList (source: sender: {
      assertion =
        id.check source && source != "server" && lib.all id.check (builtins.attrNames sender.jobs);
      message = "Vigilo reporters require valid source and check IDs";
    }) cfg;
    users.users = lib.mapAttrs' (
      source: _:
      lib.nameValuePair (account source) {
        isSystemUser = true;
        group = account source;
      }
    ) cfg;
    users.groups = lib.mapAttrs' (source: _: lib.nameValuePair (account source) { }) cfg;
    systemd = lib.mkMerge (lib.mapAttrsToList units cfg);
  };
}
