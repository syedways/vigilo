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
          options.offlineAfter = optionalSetting lib.types.str "time after which this machine goes offline";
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
  tokenRegistrations =
    reader:
    lib.mkOption {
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
            revoked = lib.mkOption {
              type = lib.types.bool;
              default = false;
              description = "revoke all tokens for this registration without interrupting other clients";
            };
          }
          // lib.optionalAttrs reader {
            scopes = optionalSetting (lib.types.listOf (
              lib.types.enum [
                "monitoring"
                "incidents"
                "actions"
              ]
            )) "optional read scopes granted to this reader token";
          };
        }
      );
      default = { };
      description =
        if reader then "read-only API clients" else "reporting sources with independent credentials";
    };
  headerSecretsOption = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule {
        options = {
          file = lib.mkOption {
            type = absPath;
            example = "/run/secrets/vigilo-webhook-auth";
            description = "absolute runtime secret path loaded as a systemd credential";
          };
          prefix = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            example = "Bearer ";
            description = "optional printable ASCII prefix prepended to the secret header value";
          };
        };
      }
    );
    default = { };
    description = "secret header values loaded as systemd credentials";
  };
  querySecretsOption = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule {
        options.file = lib.mkOption {
          type = absPath;
          example = "/run/secrets/vigilo-query-token";
          description = "absolute runtime secret path loaded as a systemd credential";
        };
      }
    );
    default = { };
    description = "secret query parameters loaded as systemd credentials";
  };
  optionalSetting =
    type: description:
    lib.mkOption {
      type = lib.types.nullOr type;
      default = null;
      inherit description;
    };
  notificationRegistrations = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule {
        options = {
          kind = lib.mkOption {
            type = lib.types.enum [
              "ntfy"
              "webhook"
            ];
            description = "notification destination kind";
          };
          baseUrl = optionalSetting lib.types.str "ntfy base URL";
          topicFile = optionalSetting absPath "absolute runtime path for the ntfy topic loaded as a systemd credential";
          tokenFile = optionalSetting absPath "optional runtime path for an ntfy bearer token loaded as a systemd credential";
          priority = optionalSetting lib.types.int "optional ntfy message priority from 1 to 5";
          clickUrl = optionalSetting lib.types.str "optional dashboard origin used for ntfy click links";
          url = optionalSetting lib.types.str "webhook destination URL";
          method = optionalSetting (lib.types.enum [
            "GET"
            "POST"
            "PUT"
          ]) "explicit HTTP method for webhook notifications";
          headers = lib.mkOption {
            type = lib.types.attrsOf lib.types.str;
            default = { };
            description = "optional non-secret webhook HTTP headers";
          };
          headerSecrets = headerSecretsOption;
          querySecrets = querySecretsOption;
          checks = optionalSetting (lib.types.listOf lib.types.str) "optional check IDs matched by this notification";
          groups = optionalSetting (lib.types.listOf lib.types.str) "optional group names matched by this notification";
          on = optionalSetting (lib.types.listOf (
            lib.types.enum [
              "open"
              "recover"
              "reminder"
            ]
          )) "optional incident lifecycle events delivered by this destination";
          cooldown = optionalSetting lib.types.str "optional per-check cooldown duration";
          timeout = optionalSetting lib.types.str "optional per-attempt request timeout duration";
        };
      }
    );
    default = { };
    description = "incident notification destinations with credentials loaded via systemd";
  };
  automationRegistrations = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule {
        options = {
          kind = lib.mkOption {
            type = lib.types.enum [ "http_get" ];
            default = "http_get";
            description = "failure-only automation kind";
          };
          checks = lib.mkOption {
            type = lib.types.listOf lib.types.str;
            description = "explicit list of check IDs allowed to trigger this automation";
          };
          url = lib.mkOption {
            type = lib.types.str;
            description = "automation target HTTP or HTTPS URL";
          };
          headerSecrets = headerSecretsOption;
          querySecrets = querySecretsOption;
          timeout = optionalSetting lib.types.str "optional request timeout duration";
        };
      }
    );
    default = { };
    description = "failure-only automations with credentials loaded via systemd";
  };
  heartbeatToken = cfg.server.heartbeat.tokenFile;
  serverHeartbeat = cfg.server.settings.heartbeat or { };
  passwordFile = cfg.server.admin.passwordFile;
  serverAdmin = cfg.server.settings.admin or { };
  loadTokens =
    primary: previous: entries:
    lib.concatLists (
      lib.mapAttrsToList (
        name: entry:
        lib.optionals (!entry.revoked) (
          [ (credential (primary name) entry.tokenFile) ]
          ++ lib.optional (entry.previousTokenFile != null) (
            credential (previous name) entry.previousTokenFile
          )
        )
      ) entries
    );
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
  serverSources = cfg.server.settings.sources or { };
  sourcePrimaryCred = name: "vigilo-source-primary-${name}";
  sourcePreviousCred = name: "vigilo-source-previous-${name}";
  managedSources = lib.mapAttrs (
    name: source:
    {
      token_credential = sourcePrimaryCred name;
      inherit (source) revoked;
    }
    // lib.optionalAttrs (source.previousTokenFile != null) {
      previous_token_credential = sourcePreviousCred name;
    }
  ) cfg.server.sources;
  serverAgents = cfg.server.settings.agents or { };
  managedAgents = lib.mapAttrs (
    name: agent:
    {
      token_credential = "vigilo-agent-${name}";
    }
    // lib.optionalAttrs (agent.offlineAfter != null) {
      offline_after = agent.offlineAfter;
    }
  ) cfg.server.agents;
  notifTopicCred = name: "vigilo-notif-topic.${name}";
  notifTokenCred = name: "vigilo-notif-token.${name}";
  secretCredSuffix = key: builtins.substring 0 12 (builtins.hashString "sha256" key);
  mkSecretAttrs =
    credPrefix: entry:
    lib.optionalAttrs (entry.headerSecrets != { }) {
      header_secrets = lib.mapAttrs (
        key: hs:
        {
          value_credential = "${credPrefix}.hdr.${secretCredSuffix key}";
        }
        // lib.optionalAttrs (hs.prefix != null) { inherit (hs) prefix; }
      ) entry.headerSecrets;
    }
    // lib.optionalAttrs (entry.querySecrets != { }) {
      query_secrets = lib.mapAttrs (key: _: {
        value_credential = "${credPrefix}.qry.${secretCredSuffix key}";
      }) entry.querySecrets;
    };
  mkSecretCredentials =
    credPrefix: entry:
    lib.mapAttrsToList (
      key: hs: credential "${credPrefix}.hdr.${secretCredSuffix key}" hs.file
    ) entry.headerSecrets
    ++ lib.mapAttrsToList (
      key: qs: credential "${credPrefix}.qry.${secretCredSuffix key}" qs.file
    ) entry.querySecrets;
  serverNotifications = cfg.server.settings.notifications or { };
  managedNotifications = lib.mapAttrs (
    name: notif:
    lib.filterAttrs (_: value: value != null) {
      inherit (notif)
        kind
        priority
        url
        method
        checks
        groups
        on
        cooldown
        timeout
        ;
      base_url = notif.baseUrl;
      click_url = notif.clickUrl;
    }
    // lib.optionalAttrs (notif.topicFile != null) { topic_credential = notifTopicCred name; }
    // lib.optionalAttrs (notif.tokenFile != null) { token_credential = notifTokenCred name; }
    // lib.optionalAttrs (notif.headers != { }) { inherit (notif) headers; }
    // mkSecretAttrs "vigilo-notif.${name}" notif
  ) cfg.server.notifications;
  serverAutomations = cfg.server.settings.automations or { };
  managedAutomations = lib.mapAttrs (
    name: automation:
    {
      inherit (automation) kind checks url;
    }
    // mkSecretAttrs "vigilo-automation.${name}" automation
    // lib.optionalAttrs (automation.timeout != null) { inherit (automation) timeout; }
  ) cfg.server.automations;
  serverSettings =
    cfg.server.settings
    // lib.optionalAttrs (passwordFile != null) {
      admin = serverAdmin // {
        password_credential = "vigilo-admin-password";
      };
    }
    // lib.optionalAttrs (heartbeatToken != null) {
      heartbeat = serverHeartbeat // {
        token_credential = "vigilo-heartbeat-token";
      };
    }
    // lib.optionalAttrs (cfg.server.readers != { }) {
      readers = serverReaders // managedReaders;
    }
    // lib.optionalAttrs (cfg.server.sources != { }) {
      sources = serverSources // managedSources;
    }
    // lib.optionalAttrs (cfg.server.agents != { }) {
      agents = serverAgents // managedAgents;
    }
    // lib.optionalAttrs (cfg.server.notifications != { }) {
      notifications = serverNotifications // managedNotifications;
    }
    // lib.optionalAttrs (cfg.server.automations != { }) {
      automations = serverAutomations // managedAutomations;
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
  imports = [
    (import ./checks.nix { inherit defaultPackage checkedConfig; })
    (import ./reporter.nix { inherit defaultPackage credential checkedConfig; })
  ];
  options.services.vigilo = {
    server = roleOptions "server" // {
      admin.passwordFile = lib.mkOption {
        type = lib.types.nullOr absPath;
        default = null;
        example = "/run/secrets/vigilo-admin-password";
        description = "absolute runtime secret path loaded as a systemd credential; restart server after rotation";
      };
      heartbeat.tokenFile = optionalSetting absPath "absolute runtime reporting token path for the independent observer";
      agents = registrations "registered agents whose tokens are loaded as systemd credentials";
      readers = tokenRegistrations true;
      sources = tokenRegistrations false;
      notifications = notificationRegistrations;
      automations = automationRegistrations;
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
        {
          assertion =
            heartbeatToken == null
            || (!(serverHeartbeat ? token_file) && !(serverHeartbeat ? token_credential));
          message = "services.vigilo.server.heartbeat.tokenFile conflicts with settings.heartbeat token selectors";
        }
      ]
      ++ lib.mapAttrsToList (name: _: {
        assertion = !(serverAgents ? ${name});
        message = "services.vigilo.server.agents.${name} conflicts with settings.agents.${name}";
      }) cfg.server.agents
      ++ lib.mapAttrsToList (name: _: {
        assertion = !(serverSources ? ${name});
        message = "services.vigilo.server.sources.${name} conflicts with settings.sources.${name}";
      }) cfg.server.sources
      ++ lib.mapAttrsToList (name: _: {
        assertion = !(serverReaders ? ${name});
        message = "services.vigilo.server.readers.${name} conflicts with settings.readers.${name}";
      }) cfg.server.readers
      ++ lib.mapAttrsToList (name: _: {
        assertion = !(serverNotifications ? ${name});
        message = "services.vigilo.server.notifications.${name} conflicts with settings.notifications.${name}";
      }) cfg.server.notifications
      ++ lib.mapAttrsToList (name: _: {
        assertion = !(serverAutomations ? ${name});
        message = "services.vigilo.server.automations.${name} conflicts with settings.automations.${name}";
      }) cfg.server.automations;
      serviceConfig = {
        ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
        StateDirectory = "vigilo";
        StateDirectoryMode = "0700";
        LoadCredential =
          lib.optional (passwordFile != null) (credential "vigilo-admin-password" passwordFile)
          ++ lib.optional (heartbeatToken != null) (credential "vigilo-heartbeat-token" heartbeatToken)
          ++ lib.mapAttrsToList (
            name: agent: credential "vigilo-agent-${name}" agent.tokenFile
          ) cfg.server.agents
          ++ loadTokens readerPrimaryCred readerPreviousCred cfg.server.readers
          ++ loadTokens sourcePrimaryCred sourcePreviousCred cfg.server.sources
          ++ lib.concatLists (
            lib.mapAttrsToList (
              name: notif:
              lib.optional (notif.topicFile != null) (credential (notifTopicCred name) notif.topicFile)
              ++ lib.optional (notif.tokenFile != null) (credential (notifTokenCred name) notif.tokenFile)
              ++ mkSecretCredentials "vigilo-notif.${name}" notif
            ) cfg.server.notifications
          )
          ++ lib.concatLists (
            lib.mapAttrsToList (
              name: automation: mkSecretCredentials "vigilo-automation.${name}" automation
            ) cfg.server.automations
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
