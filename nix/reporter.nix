{ defaultPackage, credential }:
{
  config,
  lib,
  utils,
  ...
}:
let
  cfg = config.services.vigilo.reporters;
  id = lib.types.strMatching "[a-z0-9_-]{1,128}";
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
        type = lib.types.attrsOf (lib.types.strMatching "[a-zA-Z0-9_.@:-]+");
        default = { };
        example = {
          snapshot = "nightly-backup";
        };
        description = "reported check IDs mapped to existing oneshot service names without .service";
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
  services =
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
          handler = "vigilo-record-${prefix source}-${check}@";
        in
        {
          ${unit} = {
            onSuccess = [ "${handler}success.service" ];
            onFailure = [ "${handler}failure.service" ];
          };
          ${handler} = {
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
          ${name} = {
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
    systemd.services = lib.mkMerge (lib.mapAttrsToList services cfg);
    systemd.timers = lib.mapAttrs' (
      source: sender:
      lib.nameValuePair (delivery source) {
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnBootSec = sender.retryInterval;
          OnUnitInactiveSec = sender.retryInterval;
          AccuracySec = "1s";
        };
      }
    ) cfg;
  };
}
