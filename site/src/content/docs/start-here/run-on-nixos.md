---
title: Manage Vigilo on NixOS
slug: docs/run-on-nixos
description: Schedule checks, report job results, connect agents and rotate credentials on NixOS.
sidebar:
  order: 2
---

The NixOS module runs the server and agent as separate hardened systemd
services. If you haven't set up the server yet, start with
[Getting started](/docs/introduction/).

## Connect an agent

HTTP and TCP checks run on the server. To track a machine's
[check-in status](/reference/configuration/#set-up-agent-reporting), run
the Vigilo agent on that machine. If it's a separate host,
[import the module](/docs/introduction/#add-the-flake-input) there too.

Generate a unique token for each agent.

```sh
umask 077
openssl rand -hex 32 > vigilo-web-01
```

Save the same token on both machines as `/run/secrets/vigilo-web-01`
(owner `root:root`, mode `0600`). Register `web-01` on the server.

```nix title="Server configuration"
services.vigilo.server.agents.web-01 = {
  tokenFile = "/run/secrets/vigilo-web-01";
  offlineAfter = "90s";
};
```

Use the same name in the agent configuration.

```nix title="Agent configuration"
services.vigilo.agent = {
  enable = true;
  tokenFile = "/run/secrets/vigilo-web-01";
  settings = {
    name = "web-01";
    heartbeat_interval = "30s";
    server_url = "http://127.0.0.1:8080";
  };
};
```

:::tip[Agents on separate hosts]
The example uses loopback HTTP for an agent on the server itself. For a
remote agent, set `server_url` to the server's HTTPS origin, such as
`https://vigilo.example.com`. Configure
[TLS directly in Vigilo](/reference/configuration/#https-directly-from-vigilo)
or use an HTTPS reverse proxy.
:::

### Deploy and verify

Apply the server configuration first so the server recognizes the agent's
token when it checks in. If the agent runs on another machine, rebuild that
host next. Replace `my-host` with the name of the host you're rebuilding.

```sh
sudo nixos-rebuild switch --flake .#my-host
```

Open <http://127.0.0.1:8080/> on the server and select **Agents**.
You should see `web-01` marked **Online**. If it still says **Never seen**,
check `systemctl status vigilo-agent` on the monitored machine and
`systemctl status vigilo-server` on the server.

## Monitor a scheduled job

Register a [reporting source](/reference/configuration/#register-a-reporting-source)
and its expected checks before connecting the job host. Provision a separate
64-character hex token at the same root-only path on both machines.

### Share a job declaration

If you configure both machines in one flake, define the job once with
`vigilo.lib.mkPlan`. Pass the same `plan` to both NixOS configurations,
for example through `specialArgs`.

```nix title="Shared flake binding"
plan = vigilo.lib.mkPlan {
  sources.nas.serverUrl = "https://vigilo.example.com";
  sources.nas.tokenFile = "/run/secrets/vigilo-nas";
  sources.nas.jobs.snapshot = {
    unit = "nightly-backup.service";
    interval = "6h";
    reportWithin = "8h";
    successWithin = "24h";
  };
};
```

```nix title="Server configuration"
services.vigilo.server = {
  inherit (plan) sources;
  settings.checks = plan.checks;
};
```

```nix title="Job host configuration"
services.vigilo.reporters.nas = plan.reporters.nas;
```

This binds `nightly-backup.service` to the reported check `nas-snapshot`.
Add another entry under `sources.nas.jobs` to monitor another service on
that host. The job keeps its existing schedule. The checks inherit server
incident defaults. Override `failureThreshold`, `recoveryThreshold`,
`reminderInterval` or `dependsOn` on an individual job or check.

Source names, job names and check IDs use 1–128 lowercase ASCII letters,
digits, underscores or hyphens. The source name `server` is reserved.
Check IDs default to `<source>-<job>` and must be unique across the plan.
The helper rejects the check ID `_type` because the NixOS module system
reserves that key in the reporter's `jobs` map.
Set `id` on the job to resolve a collision or keep an existing check ID
on the same source. Set `interval` and at least one of `reportWithin` and
`successWithin`. The server configuration build validates each deadline
against the expected interval.

### Configure each machine directly

You can keep hand-written checks and bindings alongside the generated ones.
Use separate NixOS modules with distinct check IDs so NixOS merges them.
For example, to monitor the same job without the helper and customize
its incident thresholds, use these settings instead.

```nix title="Server configuration"
services.vigilo.server = {
  sources.nas.tokenFile = "/run/secrets/vigilo-nas";
  settings.checks.snapshot = {
    kind = "reported";
    source = "nas";
    interval = "6h";
    report_within = "8h";
    success_within = "24h";
    failure_threshold = 1;
    recovery_threshold = 1;
  };
};
```

On the job host, map the check ID to an existing oneshot service name.
Omit only the final `.service` suffix and use at most 245 characters so the
`.service.d` directory name fits the filesystem limit. Use `nightly-backup` for
`nightly-backup.service`. For a template, give each instance its own check ID
and keep the full instance name. For example, use `watch@nginx.service`
for `watch@nginx.service.service`. Vigilo rejects bare
templates like `backup@` and service prefixes like `backup-`. Their drop-ins
can match several services, causing systemd to omit completion metadata.

```nix title="Job host configuration"
services.vigilo.reporters.nas = {
  serverUrl = "https://vigilo.example.com";
  tokenFile = "/run/secrets/vigilo-nas";
  jobs.snapshot = "nightly-backup";
  retryInterval = "1min";
};
```

The job keeps its existing schedule, permissions, cleanup and exit status.
After it stops, a separate unit records the result in
`/var/lib/vigilo-reports-nas/queue.db`. Only `vigilo-deliver-nas.service`
loads the token. Its timer attempts delivery every minute by default, so
allow for the timer interval when choosing deadlines. No agent is required.

Start the delivery unit to retry pending batches now. After 32 failed requests,
the unit skips that batch even when started manually. Fix the delivery error,
then [retry exhausted batches with `--retry-exhausted`](/reference/reporting-cli/#resolve-delivery-errors).
Inspect the unit's journal and compare the run ID under **Sources** with the
job's invocation ID.

Use this integration when the unit's final state describes the whole job.
An `ExecCondition` skip is recorded as skipped. A unit whose start condition
prevents activation can produce no completion event. The reporting deadline
still applies.

If a quick retry triggers the same handler before it finishes, systemd can
combine the starts and lose the second report. To capture every attempt, use
the [reporting CLI](/reference/reporting-cli/) after each run's cleanup instead
of mapping the job to a handler. Also use the CLI for services that remain
active or produce several independent outcomes.
See [Monitor a systemd job](/guides/job-completion/) to generate units on another Linux host.

## Schedule local checks

Use `vigilo.lib.mkPlan` to generate both ends of a local check.
Use the [shared job and check example](/guides/source-plan/) as your
starting point. To extend the job example above, add these fields inside
the same `mkPlan` call. No resident agent is required.

```nix
sources.nas.checks = {
  scrub = {
    service = "scrub.service";
    expect = "on-demand";
  };
  last-snapshot = {
    file = "/srv/data/last-snapshot";
    maxAge = "12h";
  };
  storage = {
    mount = "/srv/data";
    sentinel = ".ready";
    writable = true;
  };
};
```

Register the source on the server first. Provision the same reporting token
on the two machines as a protected file outside the Nix store.

```nix title="Server configuration"
services.vigilo.server = {
  inherit (plan) sources;
  settings.checks = plan.checks;
};
```

```nix title="Source configuration"
services.vigilo.reporters.nas = plan.reporters.nas;
```

Both generated configurations pass through `vigilo config check` at build
time. Each check uses the [TOML collector settings](/reference/configuration/#define-local-checks).
IDs default to `<source>-<name>`. Set `id` on a check to override it.
Use valid [job IDs](#share-a-job-declaration) and at most 64 local checks
per source, including runners. The helper rejects duplicate IDs across
checks, runners and jobs. Keep secrets out of collector settings because
the generated TOML is readable in the Nix store.

### Inspect the collection plan

Expose `collectionSummary = plan.summary;` in your flake outputs to review
the intended checks and units before deployment.

```sh
nix eval --json .#collectionSummary
nix eval --json .#collectionSummary.nas.checks.nas-storage
```

The second command shows the mount check from the example above.

```json
{ "type": "mount", "interval": "120s", "report_within": "300s" }
```

Each source lists its `checks` by stable ID, with the collector type or
`job`, interval and configured deadlines (`report_within`, `success_within`
or both). Jobs include the bound service and generated handler template.
Runner checks include the guest name, runner unit and expected state.
`maintenance` maps paused guest names to units without creating checks.
Excluded guests are absent.

Compare `units.delivery` and `units.collection` with systemd on the source.
Every configured reporter gets a delivery service and timer. Only sources
with local checks or runners get a collection service and timer.

The summary omits collector settings, guest configurations, paths,
credentials and server addresses. Keep IDs and unit names safe to share.
Use plain duration strings for jobs. The summary rejects malformed
duration syntax and strings with Nix store dependencies. The server
still validates the timing rules. With `mkPlan`, `plan.checks` carries per-check policy
overrides. The redacted `plan.summary` omits them. Configure notification
routes on the server.

### Timing and delivery

`vigilo-collect-nas.timer` starts the first run two minutes after boot
and waits two minutes after each run finishes. A successful run queues
the observations, including failures, and starts `vigilo-deliver-nas.service`.
Only delivery loads the credential. If the server is unavailable, the
[delivery timer](#configure-each-machine-directly) retries the same source queue.

The server expects a report within five minutes, even before the first
observation. To change the schedule, set `interval` (default `2m`) and
`reportWithin` (default `5m`) on `sources.nas`. Use whole seconds, minutes
or hours and leave time beyond the interval for timer accuracy, checks,
delivery and retries. A fresh unavailable result counts as a failure and
satisfies the report deadline. A missed deadline fires immediately.

Start a run now and compare the result in **Sources** with the journal.
Open **Checks** for history or **Incidents** for the firing and recovery
timeline.

```sh
sudo systemctl start vigilo-collect-nas.service
sudo journalctl -u vigilo-collect-nas.service -u vigilo-deliver-nas.service
```

### Filesystem access

Collection runs without network access under the source's unprivileged
reporter account. It sees the host paths and mount permissions. Grant the
collector only the access it needs, for example by adding an existing group
to the collection unit.

```nix
systemd.services.vigilo-collect-nas.serviceConfig.SupplementaryGroups = [
  "storage-readers"
];
```

Use `systemctl show -p User --value vigilo-collect-nas.service` to identify
the account for an ACL. A [writable mount](/reference/local-checks/#mounts)
passes if that identity has write and search access. The check creates no
files. A read-only bind, additional filesystem sandboxing or a different
service identity can change the result.

## Schedule a script

Use the [built-in checks](#schedule-local-checks) for systemd units, file
freshness and mounts. For a custom condition, declare a check on the host
that owns the data. This one tests whether a backup index is nonempty.

```nix title="configuration.nix"
services.vigilo.checks.nonempty = {
  script = "[[ -s /data/backup/index ]]";
  readOnlyPaths = [ "/data/backup/index" ];
};
```

Bash runs with `set -euo pipefail`. A normal exit of 0 means healthy and
any other normal exit means unhealthy. For an existing Bash script, use
`script = builtins.readFile ./backup.sh;` and list any tools it needs, for
example `runtimeInputs = [ pkgs.jq ];` for a script that parses JSON.

On a test machine where this file doesn't exist, create a sample index.
[Rebuild the host](/docs/introduction/#deploy-and-verify), run the check
once and inspect its timer and result.

```sh
sudo mkdir -p /data/backup
printf '%s\n' snapshot | sudo tee /data/backup/index
sudo nixos-rebuild switch --flake .#my-host
sudo systemctl start vigilo-check-nonempty.service
systemctl list-timers vigilo-check-nonempty.timer
sudo journalctl -u vigilo-check-nonempty.service -n 10
```

Look for `"status":"healthy"`. Empty the sample file and start the service
again. Expect a failed unit and `"status":"unhealthy"`. If the file is
missing, the launcher refuses to start the script and reports `unavailable`.
Restore the sample and rerun the service to verify recovery.

The timer waits five minutes after boot and after each run. Set
`interval = "1m";` to run more frequently. The default `timeout = "10s";`
must fit within the interval. Use a positive whole number and one of
`s`, `m` or `h` for either setting.

The timer adds a stable delay of up to two seconds to spread starts.
Manual and scheduled script checks share eight slots per host. Each run
holds its slot until cleanup finishes. Scheduled checks wait up to five
seconds for capacity within the execution timeout. A busy host
can still refuse a run. Check the unit journal for the reason.

The launcher keeps the latest 128 settled attempts in full, compacting
older ones into replay records. Uncertain, quarantined and pending runs
retain their details. Monitor disk usage under `/var/lib/vigilo-checks/`
since the replay records grow over time.

### What the check can access

Script execution is off until you add a check. The module validates and
installs each declaration at build time. A root supervisor launches the
named check offline under its own unprivileged account. It supplies the
declared programs and their Nix dependencies, a private scratch directory
and read-only copies of the specified files. Use up to 16 regular files
of at most 1 MiB each on the root filesystem, without links or intervening
mounts. The launcher requires `vm.panic_on_oom = 0` and leaves this host
setting unchanged. See [installed scripts](/reference/local-checks/#installed-scripts)
for CLI usage and recovery.

Only grant trusted input paths. Root can read files the script's account
couldn't otherwise access. Keep secrets out of these files and out of
scripts, arguments and settings in the world-readable Nix store. Neither a
server nor a reporting token is required.

### Use a command or package

For a standalone declaration, put the command and its literal arguments
in TOML. This is equivalent to the inline example.

```toml title="checks.toml"
[checks.nonempty]
command = ["/bin/test", "-s", "/data/backup/index"]
read_only_paths = ["/data/backup/index"]
```

Import the table and supply its executable. Choose one declaration per ID.

```nix
services.vigilo.checks.nonempty =
  (builtins.fromTOML (builtins.readFile ./checks.toml)).checks.nonempty
  // { runtimeInputs = [ pkgs.coreutils ]; };
```

`/bin/test` resolves inside this check's runtime. To call a packaged
program directly in Nix, use
`command = [ "${pkgs.coreutils}/bin/test" "-s" "/data/backup/index" ];`
with the same `readOnlyPaths`. Arbitrary host paths aren't available.
The [script reference](/reference/integration-protocol/) covers offline
validation and declaring structured outputs.

A package can supply the entire check. With the `vigilo` flake input in
scope, try the bundled Python collector.

```nix
services.vigilo.checks.sample =
  let collector = pkgs.callPackage "${vigilo}/site/src/examples/integrations/python" { };
  in collector.check;
```

### Report the result to a server

For a connected check, put the declaration in a [source plan](/guides/source-plan/).
This example sets a ten-minute deadline for a five-minute script.

```nix title="plan.nix"
{ vigilo }:
vigilo.lib.mkPlan {
  sources.nas = {
    serverUrl = "https://monitor.example.org";
    tokenFile = "/run/secrets/vigilo-nas";
    checks.nonempty = {
      script = "[[ -s /data/backup/index ]]";
      readOnlyPaths = [ "/data/backup/index" ];
      reportWithin = "10m";
    };
  };
}
```

On the check host, use the generated declaration in place of the local
example. Install the token at the configured path on each host.

```nix title="Check host"
services.vigilo.checks = plan.scripts.nas;
services.vigilo.reporters.nas = plan.reporters.nas;
```

```nix title="Server"
services.vigilo.server.sources = plan.sources;
services.vigilo.server.settings.checks = plan.checks;
```

Look for `nas-nonempty` in **Sources**. Only delivery reads the token.
The supervisor records a single healthy, unhealthy or unavailable result.
Both successful and failed runs trigger delivery. The delivery timer
continues retrying during an outage.
A delivered failure still satisfies the reporting deadline. A refused
launch and an uncertain execution have distinct reasons. A missing
observation can trigger a missed deadline.

If the queue fills, fix delivery and run `sudo vigilo check recover`.
The journal holds up to 256 pending reports per source. Once full it
refuses new connected runs until there is space. Recovery retries up to
16 results per pass with a one-second forwarding budget. Retries use
the original run IDs and observation times.

To retire the check, stop `vigilo-check-nonempty.timer`, let any active run
finish and repeat `sudo vigilo check recover` until it succeeds. Check
the source queue and flush delivery before removing the declarations on
both hosts. Keep the reporter account and credentials until both drains
finish.

## Inspect microvm.nix runners

On the hypervisor, pass the evaluated host declarations to
`vigilo.lib.mkPlan`. The helper reads only guest names and boolean
`autostart` values. It needs no microvm.nix input of its own.

```nix
plan = vigilo.lib.mkPlan {
  sources.hypervisor.vms = config.microvm.vms;
  sources.hypervisor.overrides = {
    archive = "include";
    experimental = "exclude";
    maintenance-vm = "maintenance";
  };
};
```

Use the same source naming rules as for [jobs](#share-a-job-declaration).
Guest names accept 1–239 ASCII letters, digits and `-_.:`. Only declared
guests can have overrides. If a guest is named `outPath` or `__toString`,
rename it or set its override to `"exclude"`. Nix treats those names specially
when converting the guest list to JSON.

Inspect `plan.summary.hypervisor.checks`. For example, the `runner` field
of `hypervisor-runner-archive` includes the guest name,
`unit = "microvm@archive.service"` and `expected = "expected-running"`.

| Declaration | Expected state | [Offline check](/reference/local-checks/) |
| --- | --- | --- |
| Autostart enabled or omitted, or override `include` | `expected-running` | `--expect active` |
| Autostart disabled | `stopped-by-design` | `--expect on-demand` accepts idle or running and flags failure |
| Override `maintenance` | `maintenance` | Skip the check |
| Override `exclude` | Omitted from the plan | Skip the check |

Overrides take precedence over autostart. For example, check the archive runner
on the host with `vigilo check systemd --expect active microvm@archive.service`.
A running unit tells you nothing about the health of services inside the guest.
Reading the guest plan alone schedules no checks.

### Monitor runners from the host

The plan adds a systemd check for every
enabled runner. Use the [server and source settings](#schedule-local-checks)
above with `hypervisor` in place of `nas`. The host needs no per-guest
publisher. Leave out `vms` on machines without microvm.nix.

```nix
plan = vigilo.lib.mkPlan {
  sources.hypervisor = {
    serverUrl = "https://vigilo.example.com";
    tokenFile = "/run/secrets/vigilo-hypervisor";
    vms = config.microvm.vms;
    overrides.archive = "maintenance";
  };
};
```

Check IDs use `<source>-runner-<guest>` when valid. For example,
`hypervisor-runner-app` checks `microvm@app.service`. Names with uppercase
letters, dots, colons or excessive length use `runner-` followed by the
SHA-256 digest of the JSON pair `[source, guest]`. Find the binding under
`plan.reporters.hypervisor.checks`. Changing autostart changes the
expectation and keeps the same ID.

Before removing or pausing a guest, stop the source's collection timer, finish any
active collection and flush the source queue while the old server still
accepts every check in each batch. Apply the new plan on both machines.
If the source still has local checks, start `vigilo-collect-<source>.timer`
and verify that it is active with `systemctl is-active`.

Maintenance keeps the guest in the inventory but omits its collection and
server expectation, so no missing report fires during the pause. Exclusion
also omits the inventory entry. When resuming, register the expectation
first. An already open incident still needs fresh healthy observations
to recover.

### Link guest services

Use `guestProbes` on the hypervisor source to link a guest to HTTP or TCP
checks. Each key under the guest name is a unique server check ID. Use the
same settings as under `server.settings.checks`. For example, given an
`app` guest, add these settings to the [runner plan](#monitor-runners-from-the-host).

```nix
sources.hypervisor.guestProbes.app = {
  homepage.url = "https://app.example.org/health";
  ssh.address = "app.example.org:22";
};
```

The server runs these probes through `plan.checks`. Avoid declaring them
again on the server. Only the host collects runner state. The summary
lists the service IDs under `runner.services` and leaves out the probe
destinations. You can derive both `vms` and `guestProbes` from the same
inventory so removing a guest removes its bindings too. An unknown guest
name is an error.

Turning off autostart omits both probes and keeps the on-demand runner
check. An `include` override restores both probes. Maintenance and
exclusion omit the runner and its probes. Follow the drain and resume
steps above when changing the inventory.

In **Checks**, open **homepage**. Compare the service result with the
runner state and observation time. Select the runner to see its history
or follow a service link to inspect a different probe. See
[guest status in the API](/reference/http-api/#compare-a-guest-and-its-services)
for the meaning of each state.

## Give an API client read access

Generate a separate token for each client and provision a protected file on
both the server and client. Use the same 64-character hex token in both files.
On the server, provision `/run/secrets/vigilo-dashboard` with owner
`root:root` and mode `0600`.

```nix title="Server configuration"
services.vigilo.server.readers.dashboard.tokenFile = "/run/secrets/vigilo-dashboard";
```

Apply the updated server configuration, then pass the client’s token file to the
[example reader](/reference/http-api/#example-client).

## Customize settings

Use the keys from [All settings](/reference/configuration/#all-settings)
under `services.vigilo.server.settings` or `services.vigilo.agent.settings`.
For an example, see [Add your first HTTP check](/docs/introduction/#add-your-first-http-check).

Put secret file paths under `services.vigilo` using the module options
`server.admin.passwordFile`, `server.heartbeat.tokenFile`, `server.agents.<name>.tokenFile`,
`server.sources.<id>.tokenFile`, `server.readers.<name>.tokenFile`, `server.notifications.<name>.topicFile` /
`tokenFile` / `headerSecrets` / `querySecrets`, `server.automations.<name>.headerSecrets` /
`querySecrets`, and `agent.tokenFile`. The module passes these secrets through
systemd credentials. A matching entry in `settings` causes the NixOS build to fail.

Use `services.vigilo.server.settings.actions.dry_run = true;` to record
notifications and automations without contacting the destinations under
`services.vigilo.server.notifications` and `services.vigilo.server.automations`.
[Server heartbeats](/guides/monitor-vigilo/) continue in dry-run mode.
Before starting a test copy, omit both `server.settings.heartbeat` and
`server.heartbeat.tokenFile` or use a separate observer and test token.

See [Send ntfy notifications](/guides/ntfy-notifications/) and
[Pair notifications with an automation](/guides/incident-automations/) for working
NixOS examples.

## Rotate secrets

Vigilo reads secrets when it starts.

- To change the admin password, replace the password file and run
  `sudo systemctl restart vigilo-server`.
- To rotate an agent token, replace the token file on both hosts, then restart
  `vigilo-server` and `vigilo-agent`.
- To rotate a reporting token, configure the new `server.sources.<id>.tokenFile`
  and point `previousTokenFile` at the old token during the switch. Remove
  the previous selector once the sender has switched. Use `revoked = true;`
  to disable both credentials.
- To rotate a reader token, replace the token file on the server, restart
  `vigilo-server`, and update the client’s token file.
