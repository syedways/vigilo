{
  pkgs,
  module,
  mkPlan,
}:
let
  inherit (pkgs) lib;
  plan = mkPlan {
    sources.nas = {
      tokenFile = "/run/report-token";
      serverUrl = "http://127.0.0.1:8080";
      checks.ready = {
        id = "ready";
        failureThreshold = 1;
        reportWithin = "2m";
        interval = "4s";
        timeout = "4s";
        script = "true";
      };
    };
  };
  stub =
    { lib, ... }:
    let
      attrsOption = lib.mkOption {
        type = lib.types.attrsOf lib.types.unspecified;
        default = { };
      };
    in
    {
      options = {
        assertions = lib.mkOption {
          type = lib.types.listOf lib.types.unspecified;
          default = [ ];
        };
        users.users = attrsOption;
        users.groups = attrsOption;
        environment.etc = attrsOption;
        systemd.packages = lib.mkOption {
          type = lib.types.listOf lib.types.package;
          default = [ ];
        };
        systemd.tmpfiles.rules = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
        };
        systemd.services = attrsOption;
        systemd.timers = attrsOption;
      };
    };
  eval =
    cfg:
    lib.evalModules {
      specialArgs = {
        inherit pkgs;
        utils.escapeSystemdExecArgs = lib.escapeShellArgs;
      };
      modules = [
        stub
        module
        cfg
      ];
    };
  sections = [
    "agents"
    "sources"
    "readers"
    "notifications"
    "automations"
  ];
  serverConflicts =
    suffix:
    let
      # use distinct names across sections and leave the registration values unevaluated.
      entries =
        tag:
        lib.genAttrs sections (section: {
          ${section + tag} = { };
        });
      host = eval {
        services.vigilo.server = entries "-key" // {
          enable = true;
          settings = entries suffix;
        };
      };
    in
    map (a: a.message) (builtins.filter (a: !a.assertion) host.config.assertions);
  managed = {
    heartbeat.tokenFile = "/data/./heartbeat";
    agents.host.tokenFile = "/data/agent%token";
    readers.ops = {
      tokenFile = "/data/reader";
      previousTokenFile = "/data/reader-old";
    };
    sources.other = {
      tokenFile = "/data/current";
      previousTokenFile = "/data/previous";
      revoked = true;
    };
    notifications.notice = {
      kind = "webhook";
      headerSecrets."X-Auth".file = "/data/auth";
      querySecrets.token.file = "/data/query";
    };
  };
  server =
    (eval {
      services.vigilo.server = managed // {
        enable = true;
      };
    }).config.systemd.services.vigilo-server.serviceConfig;
  conflicts =
    checks: reporter:
    let
      host = eval {
        services.vigilo = {
          inherit checks;
          reporters.nas = plan.reporters.nas // reporter;
          agent.settings.token_file = "/data/agent";
          server = managed // {
            settings.admin.password_file = "/data/admin";
            settings.notifications.raw.header_secrets.auth.value_file = "/data/header";
          };
        };
      };
    in
    lib.any (
      a:
      !a.assertion
      && (
        lib.hasPrefix "Vigilo script checks" a.message || lib.hasPrefix "services.vigilo.checks." a.message
      )
    ) host.config.assertions;
  bound = plan.scripts.nas.ready;
  scheduled =
    (eval {
      services.vigilo.checks.ready = bound;
      services.vigilo.reporters = plan.reporters;
    }).config.systemd;
  timer = scheduled.timers.vigilo-check-ready.timerConfig;
  check = scheduled.services.vigilo-check-ready;
  delivery = scheduled.services.vigilo-deliver-nas.serviceConfig;
  rejects =
    id: cfg:
    let
      host = eval {
        services.vigilo.checks.${id} = cfg;
      };
    in
    !(builtins.tryEval host.config.environment.etc."vigilo/checks/${id}".source.drvPath).success;
in
assert serverConflicts "-other" == [ ];
assert lib.assertMsg (
  server.LoadCredential == [
    "vigilo-heartbeat-token:/data/./heartbeat"
    "vigilo-agent-host:/data/agent%%token"
    "vigilo-reader-primary-ops:/data/reader"
    "vigilo-reader-previous-ops:/data/reader-old"
    "vigilo-notif.notice.hdr.eeec55609384:/data/auth"
    "vigilo-notif.notice.qry.3c469e9d6c58:/data/query"
  ]
) "Load active credentials in order, escape systemd paths and skip revoked sources";
assert
  serverConflicts "-key" == map (
    section:
    "services.vigilo.server.${section}.${section}-key conflicts with settings.${section}.${section}-key"
  ) sections;
assert lib.assertMsg (
  timer.OnBootSec == bound.interval
  && timer.OnUnitInactiveSec == bound.interval
  && timer.AccuracySec == "100ms"
  && timer.RandomizedDelaySec == "2s"
  && timer.FixedRandomDelay
) "Scheduled checks must preserve their interval and spread starts with stable jitter";
assert lib.assertMsg (
  check.onSuccess == [ plan.summary.nas.units.delivery.service ] && check.onFailure == check.onSuccess
) "A completed script check must trigger its source's delivery service";
assert lib.assertMsg (
  delivery.User == "vigilo-r-047de0f543c7e359"
  && delivery.Group == delivery.User
  && delivery.StateDirectory == "vigilo-reports-nas"
  && lib.hasInfix "--source nas --queue /var/lib/vigilo-reports-nas/queue.db" delivery.ExecStart
  && builtins.elem "d /var/lib/vigilo-reports-nas 0700 ${delivery.User} ${delivery.Group} -" scheduled.tmpfiles.rules
) "The reporter and script supervisor must agree on the queue and its owner";
assert lib.assertMsg (
  !conflicts {
    local = {
      script = "true";
      readOnlyPaths = [ "/data/safe" ];
    };
  } { }
  && !rejects "valid" { script = "true"; }
) "Valid script checks must pass module evaluation without conflicts";
assert lib.assertMsg (lib.all
  (
    path:
    conflicts {
      local = {
        script = "true";
        readOnlyPaths = [ path ];
      };
    } { }
  )
  [
    "/data/heartbeat"
    "/data/agent%token"
    "/data/reader"
    "/data/reader-old"
    "/data/current"
    "/data/previous"
    "/data/admin"
    "/data/header"
    "/data/agent"
    "/data/auth"
    "/data/query"
  ]
) "Local scripts must not read active, rotated or revoked credentials";
assert lib.assertMsg (
  conflicts {
    a = bound;
    b = bound;
  } { }
  && conflicts { a = bound; } { jobs.ready = "backup"; }
  && conflicts {
    local = {
      script = "true";
      readOnlyPaths = [ "/data/report-token" ];
    };
  } { tokenFile = "/data/./report-token"; }
) "Direct bindings cannot shadow another script or job";
assert lib.assertMsg (
  rejects "../other" { script = "true"; }
  && rejects "_name" { script = "true"; }
  && rejects (lib.strings.replicate 65 "a") { script = "true"; }
  && rejects "both" {
    script = "true";
    command = [ "/bin/true" ];
  }
  && rejects "empty" { }
  && rejects "host" { command = [ "/home/local/check" ]; }
) "Script checks require valid names and exactly one script or packaged command";
pkgs.runCommand "vigilo-module-checks" { } "touch $out"
