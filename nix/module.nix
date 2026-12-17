{ defaultPackage }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.vigilo;
  toml = pkgs.formats.toml { };
  absPath = lib.types.strMatching "/[^\r\n]*";
  credential = id: path: "${id}:${lib.replaceStrings [ "%" ] [ "%%" ] path}";
  registrations =
    description:
    lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options.tokenFile = lib.mkOption {
            type = absPath;
            example = "/run/secrets/vigilo-web-01";
            description = "absolute runtime token path loaded as a systemd credential";
          };
        }
      );
      default = { };
      inherit description;
    };
  roleOptions = role: {
    enable = lib.mkEnableOption "vigilo ${role}";
    package = lib.mkOption {
      type = lib.types.package;
      default = defaultPackage;
      description = "the vigilo package used to validate config and run the service";
    };
    settings = lib.mkOption {
      type = toml.type;
      default = { };
      description = "TOML settings for this service";
    };
  };
  readerRegistrations = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule {
        options = {
          tokenFile = lib.mkOption {
            type = absPath;
            example = "/run/secrets/vigilo-reader";
            description = "absolute runtime token path loaded as a systemd credential";
          };
          previousTokenFile = lib.mkOption {
            type = lib.types.nullOr absPath;
            default = null;
            example = "/run/secrets/vigilo-reader-previous";
            description = "optional previous runtime token path accepted during key rotation";
          };
          scopes = lib.mkOption {
            type = lib.types.nullOr (
              lib.types.listOf (
                lib.types.enum [
                  "monitoring"
                  "incidents"
                  "deliveries"
                ]
              )
            );
            default = null;
            description = "optional read scopes granted to this reader token";
          };
          revoked = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "revoke all tokens for this reader without interrupting other clients";
          };
        };
      }
    );
    default = { };
    description = "read-only API clients whose tokens are loaded as systemd credentials";
  };
  passwordFile = cfg.server.admin.passwordFile;
  serverAdmin = cfg.server.settings.admin or { };
  serverReaders = cfg.server.settings.readers or { };
  readerPrimaryCred = name: "vigilo-reader-primary-${name}";
  readerPreviousCred = name: "vigilo-reader-previous-${name}";
  managedReaders = lib.mapAttrs (
    name: reader:
    {
      token_credential = readerPrimaryCred name;
    }
    // lib.optionalAttrs (reader.previousTokenFile != null) {
      previous_token_credential = readerPreviousCred name;
    }
    // lib.optionalAttrs (reader.scopes != null) {
      inherit (reader) scopes;
    }
    // lib.optionalAttrs reader.revoked {
      inherit (reader) revoked;
    }
  ) cfg.server.readers;
  serverAgents = cfg.server.settings.agents or { };
  managedAgents = lib.mapAttrs (name: _: {
    token_credential = "vigilo-agent-${name}";
  }) cfg.server.agents;
  serverSettings =
    cfg.server.settings
    // lib.optionalAttrs (passwordFile != null) {
      admin = serverAdmin // {
        password_credential = "vigilo-admin-password";
      };
    }
    // lib.optionalAttrs (cfg.server.readers != { }) {
      readers = serverReaders // managedReaders;
    }
    // lib.optionalAttrs (cfg.server.agents != { }) {
      agents = serverAgents // managedAgents;
    };
  tokenFile = cfg.agent.tokenFile;
  agentSettings =
    cfg.agent.settings
    // lib.optionalAttrs (tokenFile != null) { token_credential = "vigilo-agent-token"; };
  checkedConfig =
    role: service: settings:
    pkgs.runCommand "vigilo-${role}.toml" { } ''
      cp ${toml.generate "vigilo-${role}-unchecked.toml" settings} "$out"
      ${lib.getExe service.package} config check "$out"
    '';
  mkRole =
    {
      role,
      service,
      settings,
      after ? [ ],
      serviceConfig ? { },
      assertions ? [ ],
    }:
    let
      configFile = checkedConfig role service { ${role} = settings; };
      name = "vigilo-${role}";
    in
    lib.mkIf service.enable {
      assertions = [
        {
          assertion = lib.meta.availableOn pkgs.stdenv.hostPlatform service.package;
          message = "services.vigilo.${role}.package does not support ${pkgs.stdenv.hostPlatform.system}";
        }
      ]
      ++ assertions;
      users.groups.${name} = { };
      users.users.${name} = {
        isSystemUser = true;
        group = name;
      };
      systemd.services.${name} = {
        description = "vigilo ${role}";
        wantedBy = [ "multi-user.target" ];
        after = [ "network.target" ] ++ after;
        serviceConfig = {
          Type = "simple";
          ExecStart = "${lib.getExe service.package} ${role} ${configFile}";
          User = name;
          Group = name;
          Restart = "on-failure";
          RestartSec = "2s";
          TimeoutStopSec = "10s";
          UMask = "0077";
          NoNewPrivileges = true;
          ProtectSystem = "strict";
          ProtectHome = true;
          PrivateTmp = true;
          PrivateDevices = true;
          ProtectKernelTunables = true;
          ProtectKernelModules = true;
          ProtectControlGroups = true;
          RestrictSUIDSGID = true;
          MemoryDenyWriteExecute = true;
          LockPersonality = true;
          SystemCallArchitectures = "native";
          CapabilityBoundingSet = "";
        }
        // serviceConfig;
      };
    };
in
{
  options.services.vigilo = {
    server = roleOptions "server" // {
      admin.passwordFile = lib.mkOption {
        type = lib.types.nullOr absPath;
        default = null;
        example = "/run/secrets/vigilo-admin-password";
        description = "absolute runtime secret path loaded as a systemd credential; restart server after rotation";
      };
      agents = registrations "registered agents whose tokens are loaded as systemd credentials";
      readers = readerRegistrations;
    };
    agent = roleOptions "agent" // {
      tokenFile = lib.mkOption {
        type = lib.types.nullOr absPath;
        default = null;
        example = "/run/secrets/vigilo-agent-token";
        description = "absolute runtime token path loaded as a systemd credential";
      };
    };
  };

  config = lib.mkMerge [
    (mkRole {
      role = "server";
      service = cfg.server;
      settings = serverSettings;
      assertions = [
        {
          assertion =
            passwordFile == null || (!(serverAdmin ? password_file) && !(serverAdmin ? password_credential));
          message = "services.vigilo.server.admin.passwordFile conflicts with settings.admin password selectors";
        }
      ]
      ++ lib.mapAttrsToList (name: _: {
        assertion = !(serverAgents ? ${name});
        message = "services.vigilo.server.agents.${name} conflicts with settings.agents.${name}";
      }) cfg.server.agents
      ++ lib.mapAttrsToList (name: _: {
        assertion = !(serverReaders ? ${name});
        message = "services.vigilo.server.readers.${name} conflicts with settings.readers.${name}";
      }) cfg.server.readers;
      serviceConfig = {
        ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
        StateDirectory = "vigilo";
        StateDirectoryMode = "0700";
        LoadCredential =
          lib.optional (passwordFile != null) (credential "vigilo-admin-password" passwordFile)
          ++ lib.mapAttrsToList (
            name: agent: credential "vigilo-agent-${name}" agent.tokenFile
          ) cfg.server.agents
          ++ lib.concatLists (
            lib.mapAttrsToList (
              name: reader:
              lib.optionals (!reader.revoked) (
                [ (credential (readerPrimaryCred name) reader.tokenFile) ]
                ++ lib.optional (reader.previousTokenFile != null) (
                  credential (readerPreviousCred name) reader.previousTokenFile
                )
              )
            ) cfg.server.readers
          );
      };
    })
    (mkRole {
      role = "agent";
      service = cfg.agent;
      settings = agentSettings;
      after = lib.optional cfg.server.enable "vigilo-server.service";
      assertions = [
        {
          assertion = cfg.agent.settings ? server_url;
          message = "services.vigilo.agent.settings.server_url is required";
        }
        {
          assertion =
            tokenFile == null
            || (!(cfg.agent.settings ? token_file) && !(cfg.agent.settings ? token_credential));
          message = "services.vigilo.agent.tokenFile conflicts with settings token selectors";
        }
      ];
      serviceConfig = {
        InaccessiblePaths = [ "-/var/lib/vigilo" ];
        LoadCredential = lib.optional (tokenFile != null) (credential "vigilo-agent-token" tokenFile);
      };
    })
  ];
}
