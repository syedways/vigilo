---
title: Configuration
description: TOML examples, validation, and accepted values for each setting.
tableOfContents:
  maxHeadingLevel: 4
---

Before the first stable release, configuration keys and database schemas can
change between revisions. Use the reference for your build and back up any
state you need to keep before upgrading.

The server and agent read `/etc/vigilo/vigilo.toml` by default.
[Override the path](#validate-the-file) on the command line or with
`VIGILO_CONFIG_PATH`.

:::tip[Using NixOS?]
[Getting started](/docs/introduction/) walks you through your first check.
For the examples below, put the keys under `[server]` in
`services.vigilo.server.settings` and those under `[agent]` in
`services.vigilo.agent.settings`. The module has
[separate options for secrets](/docs/run-on-nixos/#customize-settings).
:::

## Configure the server

Use lowercase keys in your TOML file. By default, the dashboard requires an
admin username and password. Supply the password through a file or a systemd
credential.

### Password file

```toml title="/etc/vigilo/vigilo.toml"
[server.admin]
username = "admin"
password_file = "/run/secrets/vigilo-admin"
```

Save the password to `/run/secrets/vigilo-admin` and give the server read access.

### systemd credential

```toml title="/etc/vigilo/vigilo.toml"
[server.admin]
username = "admin"
password_credential = "admin-password"
```

Save the password to `/run/secrets/vigilo-admin` and add this drop-in to the
systemd service that runs the server.

```ini
[Service]
LoadCredential=admin-password:/run/secrets/vigilo-admin
```

Use the same credential name in `LoadCredential` and `password_credential`.

### HTTPS directly from Vigilo

```toml title="/etc/vigilo/vigilo.toml"
[server]
listen = "0.0.0.0:8443"

[server.admin]
username = "admin"
password_file = "/run/secrets/vigilo-admin"

[server.tls]
certificate_file = "/run/secrets/vigilo-tls/fullchain.pem"
key_file = "/run/secrets/vigilo-tls/privkey.pem"
```

Use a PEM certificate chain for the hostname clients connect to and its
matching PEM private key. Give the server read access to both files, and
restrict access to the private key. Restart Vigilo to load a renewed
certificate. By default, Vigilo listens on loopback. Set `listen` explicitly
to serve HTTPS on another interface.

### Without built-in authentication

```toml title="/etc/vigilo/vigilo.toml"
[server]
auth = "none"
```

Omit `[server.admin]` in this mode. Any process that can reach Vigilo's loopback
listener can open the dashboard and read the monitoring API. If you proxy
it to other machines, require authentication at the proxy and set the
upstream `Host` header to the loopback address, such as `127.0.0.1:8080`.
Vigilo accepts only `localhost` and loopback IPs in the `Host` header when
built-in authentication is disabled.

### Server storage

If you configure checks, register agents or enable a server heartbeat, create the parent directory for
`server.storage.path` and restrict read and write access to the server's service
user.

On startup, Vigilo upgrades the server database to schema 9. Every
`down` result must have a failure reason. Older binaries reject the
upgraded database.

Before upgrading, stop the server and save a consistent backup of the
database, including any remaining SQLite WAL, with the matching binary
and configuration. Keep the backup private. Run `PRAGMA user_version;`
in SQLite to check the schema version. For versions 3 through 8, check
for missing reasons before starting the new server.

```sql
SELECT id, check_name, checked_at_ms
FROM check_results
WHERE outcome = 'down' AND reason IS NULL
ORDER BY id;
```

If the query returns rows, the upgrade will roll back and startup will
report the first affected ID. Recover the missing reasons from reliable
evidence or restore a known-good backup before retrying. Versions 1 and
2 store the failure type in the outcome and upgrade automatically.

Allow time and extra disk space to rebuild the history table and both
indexes in one transaction. Budget for the working database, its journal
or WAL, the saved backup and a fresh restore alongside the upgraded
database. After a long outage,
[cleanup runs in batches](/reference/agent-protocol/#local-observations).
SQLite can reuse freed pages without shrinking the database file.

To roll back, stop the new server and preserve its state separately. Restore
the saved database and matching files together in a clean directory.
Reconcile missed reports and pending actions before restarting. Deliveries
made since the backup can otherwise repeat.

Rehearse on a disposable copy with `server.actions.dry_run = true`. Before
starting the copy, remove `[server.heartbeat]` or point it at an isolated
observer with a separate test token. Otherwise the copy can conceal a
primary outage or resolve a real incident. Starting in dry-run mode closes
pending notifications, so keep the original backup intact.

## Validate the file

A command-line path takes precedence over `VIGILO_CONFIG_PATH`.
Relative paths start in your working directory.

```sh
vigilo config check
VIGILO_CONFIG_PATH=/path/to/vigilo.toml vigilo config check
vigilo config check ./vigilo.toml
```

The command validates every section without reading secrets, opening TLS files,
or creating a database. Start the roles with `vigilo server [path]` and
`vigilo agent [path]`. Both use the same config lookup order and load their
credentials at startup.

## Monitor HTTP and TCP endpoints

Define each check under `[server.checks.<id>]`. The TOML key identifies the
check, so changing `name`, `group`, or `link` preserves its history. Set
`url` for HTTP checks or `address` for TCP checks.

```toml title="/etc/vigilo/vigilo.toml"
[server]
startup_grace = "10s"
max_concurrent_probes = 16

[server.checks.homepage]
url = "https://example.com/"
name = "Homepage"
group = "public"
link = "https://status.example.com/"
interval = "1m"
timeout = "5s"
expected_status = [200]
follow_redirects = false

[server.checks.ssh]
address = "192.0.2.10:22"
name = "SSH"
group = "infra"
interval = "30s"
timeout = "2s"
```

Open **Checks** for the latest results. Select a check to see its history.

- **Homepage** expects HTTP `200` within five seconds. By default, HTTP
  checks accept any 2xx status. Set `expected_status` to specify the accepted
  codes and `follow_redirects = true` to follow up to 10 redirects.
- **SSH** requires a TCP handshake on port 22 within two seconds. This
  confirms the port accepts connections without testing SSH authentication.

Each sample records `up` or `down`. Failures include diagnostic details
with a size limit and a `reason` (`dns`, `connect`, `tls`, `timeout`,
`unexpected_response`, or `error`). For verified HTTPS connections,
`tls_expires_at_ms` records the certificate expiration time.

Vigilo waits for `server.startup_grace` before running checks or marking
them stale. It records no samples during this period. Vigilo staggers the
first probes, limits concurrent probes to `server.max_concurrent_probes`,
and marks overdue checks as stale. History excludes samples older than
seven days. Vigilo deletes expired samples in batches as it records new results.

## Report server progress

Configure `[server.heartbeat]` to [monitor Vigilo from another network](/guides/monitor-vigilo/).
By default no report is sent. When enabled, Vigilo opens its database even
without local checks. It checks readiness at startup and waits one interval
after each attempt or skipped send. Each new ready sample can produce at most
one report. The request times out after `server.heartbeat.timeout` (default five seconds) and never follows
redirects. Reports run independently of `server.actions.dry_run`.

Use a dedicated token. Vigilo rejects startup or access reload if this token
matches the local admin password or any active agent, reader or reporting
token, including previous tokens. Restart the primary to load a replacement
heartbeat token.

## Set up agent reporting

Run the Vigilo agent on each machine that should check in. Generate a
unique token per agent to authenticate its heartbeats.

```sh
umask 077
openssl rand -hex 32 > vigilo-web-01
```

Install the token at `/run/secrets/vigilo-web-01` on the server and its assigned
machine. Give each service user read access. Add the registration to the server
configuration.

```toml
[server.agents.web-01]
token_file = "/run/secrets/vigilo-web-01"
```

Use the same machine name and token on the agent.

```toml
[agent]
name = "web-01"
server_url = "https://vigilo.example.com"
token_file = "/run/secrets/vigilo-web-01"
```

For a remote server, set `server_url` to its HTTPS origin. The agent uses
the system certificate store. On a single host, you can keep both sections
in one file and use `http://127.0.0.1:8080` if you trust the local listener.

For systemd credentials, replace both `token_file` entries with
`token_credential = "web-01-token"` and set
`LoadCredential=web-01-token:/run/secrets/vigilo-web-01` in both units.

Restart the server so it knows about the new machine, then start the agent.
If you change the token, restart both services.

The agent sends a [heartbeat](/reference/agent-protocol/) immediately and every
30 seconds after that by default. Each attempt times out after five seconds. Open
**Agents** to see when the server last heard from each machine in your browser’s time zone.

Set `heartbeat_interval = "2m"` under `[agent]` for a slower machine and
`offline_after = "5m"` under its server registration. Both durations must
be at least one second. Allow time for retries. Only the server's receipt
of a heartbeat updates machine contact. Job results are independent.

| Status | Meaning |
| --- | --- |
| **Never seen** | The server hasn't received a check-in yet. |
| **Online** | The server received a check-in within the configured window, including the boundary. |
| **Offline** | The last check-in is older than the window (default 90 seconds). |

## Define local checks

For jobs and checks on one machine, start with a
[source declaration](/guides/source-plan/). The lower-level `[collect]`
format below is the input to a single native collection batch.

Use a separate file on the machine that observes the checks. Give it one
source ID and between 1 and 64 check IDs. Use up to 128 lowercase ASCII
letters, digits, hyphens or underscores per ID. The source ID `server` is
reserved. Leave server and agent settings, credentials and delivery options
out of this file.

```toml title="/etc/vigilo/collect.toml"
[collect]
source = "nas"

[collect.checks.scrub]
collector = "systemd"
unit = "scrub.service"
expect = "on-demand"

[collect.checks.snapshot]
collector = "file"
path = "/srv/data/last-snapshot"
expect = "present"
max_age = "12h"

[collect.checks.storage]
collector = "mount"
path = "/srv/data"
fs_type = "nfs4"
mount_source = "volume:/data"
sentinel = ".ready"
writable = true
```

`vigilo config check /etc/vigilo/collect.toml` validates the declaration
without querying a unit, inspecting a path or loading a reporting token.
The [offline checks](/reference/local-checks/) describe the expectations
and how each option affects the result.

The [reporting CLI example](/reference/reporting-cli/#run-local-checks)
registers only `snapshot`. For delivery, [register each local check ID](#expect-local-observations)
on the server with the same `source` and `collector`. If any registration
is missing or mismatched, the server rejects the entire batch with HTTP 403.

| `collector` | Required fields | Optional fields |
| --- | --- | --- |
| `systemd` | `unit`, `expect` (`active`, `oneshot` or `on-demand`) | None |
| `file` | `path`, `expect` (`present` or `absent`) | `max_age` for `present` only |
| `mount` | `path` | `fs_type`, `mount_source`, `sentinel`, `writable` (defaults to `false`) |

## Define a script check

When a built-in check cannot express the condition, give the program a
name in a separate TOML file. A normal exit of 0 means healthy and 1–255
means unhealthy.

```toml title="checks.toml"
[checks.backup]
command = ["/bin/check-backup"]
```

Validate it with `vigilo config check checks.toml`. This reads the
declaration without launching the program or inspecting its inputs.
See [script checks](/reference/integration-protocol/) for file inputs,
timing, structured results and offline testing. Keep these declarations
separate from `[server]`, `[agent]` and `[collect]`.

## Register a reporting source

Generate a separate 32-byte hex token for each source, as for an agent.
A source needs no agent registration. Its ID can contain up to 128 lowercase
ASCII letters, digits, underscores and hyphens. Vigilo reserves `server`.

```toml
[server.sources.backup]
token_file = "/run/secrets/vigilo-backup"
```

For rotation, configure the new token and set `previous_token_file` to the
old path. Reload the server, switch the sender, then remove the previous
selector and reload again. With systemd credentials use `token_credential`
and `previous_token_credential` and restart the service after changes.
Set `revoked = true` and reload to reject both tokens immediately.
Keep the registration and token selectors in place. Revocation skips
reading their contents.

### Expect results from a job

Assign each reported check to its one permitted source. Use a unique check ID
for each observation, including when two sources inspect the same target.
A reported check ID accepts the same characters and length as a source ID.
The database remembers each binding. Use a new check ID to change the
source or switch between a reported job and an HTTP or TCP probe.

```toml
[server.checks.archive]
kind = "reported"
source = "backup"
interval = "6h"
report_within = "8h"
success_within = "24h"
failure_threshold = 2
recovery_threshold = 1
```

The job runs on its existing schedule. Its
[completion result](/reference/agent-protocol/#named-results) can arrive
without an agent. Two consecutive failures open an incident in this example.
A skipped run counts as a report and leaves the failure and recovery counts
unchanged. An agent heartbeat satisfies neither deadline.

The server tracks two independent clocks. An absent report opens a
`missing_report` incident after eight hours. If reports keep coming but
none succeeds within a day, the reason is `stale_success`. Both deadlines
start at registration, survive restarts and apply even before first contact.
Vigilo checks them every second, on startup and when accepting a new run.
Reaching either deadline fires immediately regardless of the failure count.
An incident recovers only after the configured number of fresh successes.

Use **Sources** or the [monitoring API](/api/) to compare the last server
receipt with the original observation and success times. **Checks** shows
the history, including explicit failures, skipped work and deadline events.
Restart the server after changing expected checks or deadlines.

### Expect local observations

Register a [local check](/reference/local-checks/) with its collector type.
The source decides what to inspect. Keep filesystem paths and unit names off
the server. Give each source, collector and check combination a permanent
ID. To change the source or collector, assign a new ID.

```toml
[server.checks.volume]
kind = "reported"
source = "storage"
collector = "mount"
interval = "2m"
report_within = "5m"
failure_threshold = 3
recovery_threshold = 2
```

Register the `storage` source separately. In this example, three consecutive
unhealthy or unavailable reports open an incident. Two fresh healthy results
recover it. An unavailable collector can still report on time. Five minutes
without a report fires immediately. See the
[local reporting protocol](/reference/agent-protocol/#local-observations)
for evidence, retries and retention.

### Link a guest to service checks

On a reported systemd check, set `guest.name` to the guest name on this
source. Use 1–239 ASCII letters, digits or `-_.:`. Only one runner per
source may claim a given name. List the IDs of existing HTTP or TCP checks
in `guest.services`. A service can belong to one runner. The order of the
declarations does not matter.

```toml
[server.checks.app_runner]
kind = "reported"
source = "host"
collector = "systemd"
interval = "2m"
report_within = "5m"
guest.name = "app"
guest.expected = "expected-running"
guest.services = ["homepage"]

[server.checks.homepage]
url = "https://app.example.org/health"
```

[Register the host source](#register-a-reporting-source) and collect
`app_runner` on that host with `expect = "active"`. For a guest that can
stay idle, use `guest.expected = "stopped-by-design"` and `expect = "on-demand"`.
Omit the service probes and the list of IDs in that case. Leaving a
standalone probe configured continues to schedule it. Restart the server
after changing these bindings.

## Read-only access

Create a separate token for each client that needs to read monitoring data.
Generate 32 random bytes with `openssl rand -hex 32` and store the 64 hex
characters in a protected file that the server can read. A final newline is
optional.

```toml
[server.readers.dashboard]
token_file = "/run/secrets/vigilo-dashboard"
```

Choose exactly one source per reader. For systemd, replace `token_file` with
`token_credential = "dashboard"` and set
`LoadCredential=dashboard:/run/secrets/vigilo-dashboard` on the server unit.
Reader names use lowercase ASCII letters, digits, underscores and hyphens.
To rotate a token, set the new primary source and point `previous_token_file`
or `previous_token_credential` at the old token. Reload, migrate clients,
then remove the previous source and reload again. Set `revoked = true` to
disable both tokens without reading either secret.
Reusing a token across readers, reporting sources, agents or the admin password prevents startup,
even if the hex case differs. Use HTTPS for remote requests.
See [Using the HTTP API](/reference/http-api/) for an example client.

## Reloading access and silences

Send `SIGHUP` to the server to reread admin credentials, reader grants, agent
tokens, source credentials and maintenance silences together. A failed reload preserves the last
working settings. Changing the listen address, TLS paths, authentication mode,
storage or readiness settings, heartbeat settings, agent names or offline thresholds, source names, action settings, notifications or
automations causes the server to reject the reload.
Restart for these changes, new certificates, probe settings or changes to
systemd credentials that the service manager supplies at startup.

## Incident policy and maintenance

```toml
[server.incidents]
failure_threshold = 3
recovery_threshold = 2
reminder_interval = "30m"

[server.silences.upgrade]
groups = ["edge"]
starts_at = "2027-01-12T01:00:00Z"
ends_at = "2027-01-12T02:00:00Z"
reason = "Router upgrade"
```

In this example, the first failure starts a pending incident. A success
clears pending failures. Three consecutive failures open the incident
(`firing`), and two consecutive successes mark it as recovered. Set
`failure_threshold = 1` to skip the pending state and open an incident
on the first failure.

Vigilo preserves the counts across restarts and records reminder deadlines
as it processes results. It saves each incident transition and queues matching
notifications and automations in the same database transaction.

Set the same thresholds or reminder interval under a check to override the
defaults. A firing dependency marks the observation as suppressed. Silences
match any listed check or group. Omitting both lists or leaving both empty
matches **every check**. Silences and suppression preserve probe history.

## Actions

An **action** is a response to an incident. A **notification** tells someone
what happened. An **automation** asks another system to do something, such
as wake a host.

Set shared defaults and dry-run mode under `[server.actions]`. Configure
messages under `[server.notifications.<id>]` and failure-only GET requests
under `[server.automations.<id>]`. Retry settings apply only to notifications.

```toml
[server.actions]
dry_run = false
max_attempts = 5
initial_backoff = "2s"
max_backoff = "1m"
timeout = "10s"

[server.notifications.ntfy_primary]
kind = "ntfy"
base_url = "https://ntfy.sh"
topic_file = "/run/secrets/vigilo-ntfy-topic"
priority = 4
click_url = "https://monitor.example.com"
on = ["open", "recover"]

[server.notifications.ops_hook]
kind = "webhook"
url = "https://hooks.example.com/vigilo"
method = "POST"
checks = ["api"]
cooldown = "5m"
[server.notifications.ops_hook.headers]
x-env = "prod"
[server.notifications.ops_hook.header_secrets.authorization]
value_file = "/run/secrets/vigilo-hook-token"
prefix = "Bearer "

[server.automations.recover_host]
kind = "http_get"
checks = ["ssh_node"]
url = "https://device.example.com/script/webhook"
[server.automations.recover_host.query_secrets.token]
value_file = "/run/secrets/vigilo-automation-token"
```

### Choose which events to send

A notification matches any listed check **or** any listed group. If both lists
are empty, it matches every check. Automations always require explicit check IDs.
By default, notifications cover openings and recoveries. To receive reminders,
set a reminder interval and include `"reminder"` in `on`. The first interval
starts at opening. A late evaluation processes one due reminder and waits
a full interval before the next. An upgrade preserves an existing deadline,
so the first reminder after upgrading can arrive sooner. Delivery retries
follow their own backoff.

An active maintenance silence or firing dependency suppresses both types of action,
including recovery. A recovery-only subscription works independently of the
opening.

If a destination subscribes to both opening and recovery, Vigilo sends the
recovery only if it started an opening attempt for the same destination ID
and resolved target. An in-flight, failed or interrupted attempt counts,
even if Vigilo never received a success response. An opening still queued
for its first attempt, or suppressed by a silence, dependency or cooldown,
does not qualify. In dry-run mode, a simulated opening qualifies for a
simulated recovery.

### Webhook requests

Vigilo sends `X-Vigilo-Event-Id` with every request. Use this stable ID to
deduplicate retries at the receiver. A webhook configured with `GET` sends
no body and accepts a custom `content-type`. Both `POST` and `PUT` send JSON
with `Content-Type: application/json`. For these methods, Vigilo rejects
`content-type` in `headers` or `header_secrets`, even if the value is
`application/json`. The same rules apply to `vigilo notification test`.

**Before upgrading**, check `POST` and `PUT` webhooks for a `content-type`
entry, including values read from files or credentials. Earlier versions
accepted these entries but ignored them when sending requests. Let pending
notifications for affected destinations finish before removing the entries.
Removing a header changes the destination fingerprint, so pending deliveries
[fail on a live restart](#retries-and-restarts).

If the webhook receives both openings and recoveries, Vigilo skips the
recovery when the opening used the old fingerprint. For incidents still
firing, wait for Vigilo to deliver the recovery or arrange manual follow-up
before removing the header.

Here is an example opening event.

```json
{
  "event_id": "incident:42:open:ops_hook",
  "event": "open",
  "occurred_at_ms": 1800000000000,
  "incident": {
    "id": 42,
    "check_id": "api",
    "check_name": "Public API",
    "source": "server",
    "state": "firing",
    "opened_at_ms": 1800000000000,
    "recovered_at_ms": null,
    "consecutive_failures": 3,
    "consecutive_successes": 0,
    "reason": "unexpected_response",
    "status_code": 503,
    "detail": "unexpected HTTP status 503"
  }
}
```

The event is `open`, `reminder` or `recover`. Timestamps are Unix milliseconds.
A recovery includes `recovered_at_ms`. Store credentials in files or systemd
credentials and reference them through `header_secrets` or `query_secrets`.
Use HTTPS for requests carrying secrets.

HTTP header values may contain horizontal tabs. Other ASCII control
characters, including DEL, are invalid. Vigilo checks plain headers when
it validates configuration and checks header secrets and ntfy bearer tokens
when the server starts.

### Retries and restarts

A 2xx response succeeds. Notifications retry transient network failures and
HTTP 408, 429 and 5xx responses. The delay doubles from `initial_backoff` up
to `max_backoff`. Neither notifications nor automations follow redirects.

The initial request counts toward `max_attempts`. Vigilo reserves each attempt
before sending. If the server stops before saving the result, the next start
records an `interrupted` attempt with unknown outcome. The receiver may already
have acted on it. Only notifications with budget left can resume.

On a live restart, Vigilo fails pending notifications if a webhook's method,
URL, headers or resolved header or query secrets changed. For ntfy, changing
the base URL or topic has the same effect. Rotating only the ntfy bearer
token preserves retries. See [dry-run mode](#dry-run-mode) for restarts
with delivery disabled.

### Cooldown and cancellation

Cooldown is measured from the event time, separately for each destination ID,
resolved target, check and event kind. Changing a webhook’s method, URL,
headers or resolved secrets starts a separate cooldown window, even if the
ID stays the same. For ntfy, the base URL and topic identify the target.
Vigilo ignores trailing slashes on the base URL. Adding or removing them
preserves retries, paired recoveries and cooldowns, as does rotating only
the bearer token.

For example, with `cooldown = "5m"`, another opening
within five minutes of a pending or sent opening is suppressed. A recovery
has its own cooldown. A failed notification does not start a cooldown.

Recovery cancels queued openings, reminders and automations. A new outage cancels
queued recoveries for that check. If an obsolete request is still in flight,
a newer event within its cooldown can wait for the result. Success suppresses
the waiting event. Failure or restart releases it if it is still relevant.
A blocked reminder leaves the previous reminder's retry schedule intact.

Automations make **at most one attempt per opening**. An automation already in flight
can finish after recovery. Vigilo retries saving its result without repeating
the request. On restart, queued automations become `abandoned` and automations whose
results were never saved become `uncertain`.

### Dry-run mode

With `dry_run = true`, Vigilo records intended notifications and automations
without contacting their destinations. Checks and configured
[server heartbeats](#report-server-progress) continue. Before starting a
test copy, disconnect it from the production observer.

On startup, Vigilo marks pending notifications with attempts left as
`dry_run`. Switching back to live mode never retries those records.
If Vigilo already attempted an opening in live mode, that attempt still
qualifies the same destination and resolved target for a later live
recovery. A purely simulated opening neither qualifies for a
live recovery nor blocks a live opening through cooldown. An incident that
is still firing can generate new reminders after promotion. See
[Switch notification delivery to Vigilo](/guides/switch-notifications/)
for a handoff and rollback drill.

See [Send ntfy notifications](/guides/ntfy-notifications/) and
[Pair notifications with an automation](/guides/incident-automations/) for
setup and verification examples.

## All settings

Check, reader, agent, notification and automation IDs use lowercase ASCII letters, digits, hyphens,
or underscores.

### Server

| Key | Default | Accepted values |
| --- | --- | --- |
| `server.listen` | `"127.0.0.1:8080"` | Host and a decimal port from 0 to 65535. A non-loopback address requires both TLS and password auth. Use brackets for IPv6, as in `"[::1]:8080"`. |
| `server.auth` | `"password"` | `"password"` for one configured admin, or `"none"` to disable built-in authentication |
| `server.tls.certificate_file` | None | Absolute path to the PEM certificate chain. Required if `server.tls` is present. |
| `server.tls.key_file` | None | Absolute path to the matching PEM private key. Required if `server.tls` is present. |
| `server.storage.path` | `"/var/lib/vigilo/vigilo.db"` | Absolute SQLite database path for check history, agent contacts, incident state, transitions and action history. |
| `server.storage.busy_timeout` | `"5s"` | SQLite lock wait duration from `"1s"` to `"1m"`. |
| `server.readiness.interval` | `"5s"` | Self-health refresh cadence from `"1s"` to `"1m"`. Also bounds the readiness storage probe and sets the minimum `server.heartbeat.interval`. |
| `server.readiness.grace` | `3 × server.readiness.interval` (`"15s"`) | Grace window before probes, evaluations or readiness samples count as overdue or stale, from `2 × server.readiness.interval` to `"1h"`. This leaves time for the storage probe and the delay between checks. |
| `server.heartbeat.server_url` | Required when enabled | Observer HTTPS origin, or HTTP on a loopback IP. |
| `server.heartbeat.source` | Required when enabled | Registered reporting source on the observer. |
| `server.heartbeat.check` | Required when enabled | Reported job ID bound to that source. |
| `server.heartbeat.token_file` | None | Absolute path to the source token. Choose exactly one token selector. |
| `server.heartbeat.token_credential` | None | systemd credential name for the source token. Restart after rotating it. |
| `server.heartbeat.interval` | `"30s"` (or `server.readiness.interval` if greater) | Duration of at least `server.readiness.interval` (`"5s"` by default). Leave room for sampling and delivery before the observer’s deadline. |
| `server.heartbeat.timeout` | `"5s"` | Per-attempt HTTP request timeout for outbound server heartbeats, from `"1s"` to `"2m"`. |
| `server.startup_grace` | `"0s"` | Non-negative duration to wait after server start before probes and staleness start, such as `"10s"`. |
| `server.max_concurrent_probes` | `16` | Integer from `1` to `1024` bounding concurrent active probes. |
| `server.checks.<name>.kind` | Inferred from target | `"http"`, `"tcp"` or `"reported"`. Optional when only `url` or `address` is set. |
| `server.checks.<name>.source` | Required for reported checks | Registered source ID. Reported checks exclude probe targets, timeouts and HTTP settings. |
| `server.checks.<name>.guest` | None | [Guest name, expectation and service IDs](#link-a-guest-to-service-checks) for a reported systemd runner. |
| `server.checks.<name>.collector` | Omit for jobs | For reported local checks choose `systemd`, `file`, `mount` or `script`. |
| `server.checks.<name>.report_within` | Required for local checks | Maximum silence since the last observation. Jobs require this or `success_within` or both. Each must be at least the expected interval. |
| `server.checks.<name>.success_within` | None | Maximum age of a successful observation. |
| `server.checks.<name>.url` | Required for HTTP checks | HTTP or HTTPS URL without credentials or a fragment. |
| `server.checks.<name>.address` | Required for TCP checks | `host:port` target with port from `1` to `65535`; wrap IPv6 hosts in brackets, such as `"[::1]:22"`. |
| `server.checks.<name>.name` | Check key (`<name>`) | Optional non-empty display label. The 128-byte limit applies only to an explicit label after trimming whitespace. Vigilo uses it in the ntfy title, so ASCII control characters other than horizontal tabs are invalid. |
| `server.checks.<name>.group` | None | Optional non-empty single-line group label up to 64 bytes after trimming whitespace. |
| `server.checks.<name>.link` | None | Optional HTTP or HTTPS reference URL without credentials, up to 2,048 bytes before Vigilo applies URL escaping. |
| `server.checks.<name>.interval` | `"1m"` | Duration of at least `"1s"`, such as `"30s"` or `"5m"`. |
| `server.checks.<name>.timeout` | `"5s"` | Per-probe timeout duration of at least `"1ms"`, such as `"750ms"` or `"5s"`. |
| `server.checks.<name>.expected_status` | Any 2xx (HTTP only) | Non-empty list of unique HTTP status codes from `100` to `599`. |
| `server.checks.<name>.follow_redirects` | `false` (HTTP only) | Whether HTTP probes follow redirects (up to 10 hops). |
| `server.incidents.failure_threshold` | `3` | Consecutive failures to open, from 1 to 1000. |
| `server.incidents.recovery_threshold` | `2` | Consecutive successes to recover, from 1 to 1000. |
| `server.incidents.reminder_interval` | Disabled | Duration of at least one second or `"0s"` to disable. |
| `server.checks.<name>.failure_threshold` | Inherited from `server.incidents` | Consecutive failures to open, from 1 to 1000. |
| `server.checks.<name>.recovery_threshold` | Inherited from `server.incidents` | Consecutive successes to recover, from 1 to 1000. |
| `server.checks.<name>.reminder_interval` | Inherited from `server.incidents` | Duration of at least one second. Set `"0s"` to disable reminders for this check. |
| `server.checks.<name>.depends_on` | `[]` | Unique check IDs without dependency cycles. |
| `server.silences.<id>.starts_at` | Immediate | Inclusive RFC 3339 timestamp. |
| `server.silences.<id>.ends_at` | Required | Exclusive RFC 3339 timestamp. |
| `server.silences.<id>.checks` | `[]` | Check IDs to silence. |
| `server.silences.<id>.groups` | `[]` | Group names to silence. |
| `server.silences.<id>.reason` | None | Explanation visible to incident readers. |
| `server.actions.dry_run` | `false` | Record notifications and automations without contacting action destinations. Server heartbeats continue. |
| `server.actions.max_attempts` | `5` | Maximum attempts per notification, including the initial request and interrupted attempts, from `1` to `20`. |
| `server.actions.initial_backoff` | `"2s"` | Initial retry backoff duration, from `"100ms"` to `"1h"`. |
| `server.actions.max_backoff` | `"1m"` | Maximum retry delay up to `"24h"`. Defaults to `initial_backoff` if that exceeds one minute. |
| `server.actions.timeout` | `"10s"` | Default per-attempt HTTP timeout for notifications and automations, from `"100ms"` to `"2m"`. |
| `server.notifications.<id>.kind` | Required | `"ntfy"` or `"webhook"`. |
| `server.notifications.<id>.base_url` | Required for `ntfy` | HTTP or HTTPS base URL without credentials, query string, or fragment. |
| `server.notifications.<id>.topic_file` / `topic_credential` | Required for `ntfy` | Single-line ntfy topic (`a-z`, `A-Z`, `0-9`, `-`, `_`) loaded via file or systemd credential. |
| `server.notifications.<id>.token_file` / `token_credential` | None | Optional bearer token for authenticated self-hosted ntfy servers. |
| `server.notifications.<id>.priority` | `3` | Optional ntfy priority from `1` to `5`. |
| `server.notifications.<id>.click_url` | None | Optional HTTP or HTTPS dashboard URL without credentials, a query string or a fragment. Vigilo sets the path to `/incidents` when empty or `/` and appends `?incident=<id>`. |
| `server.notifications.<id>.url` | Required for `webhook` | HTTP or HTTPS URL without credentials or a fragment. |
| `server.notifications.<id>.method` | Required for `webhook` | Explicit HTTP method: `"GET"`, `"POST"`, or `"PUT"`. |
| `server.notifications.<id>.headers` | `{}` | Optional single-line non-secret HTTP headers. Rejects `authorization`, `cookie`, `set-cookie`, `host`, `content-length`, `transfer-encoding`, `x-vigilo-event-id`, and `x-vigilo-test`. `POST` and `PUT` also reject `content-type`. |
| `server.notifications.<id>.header_secrets.<k>` | `{}` | Secret HTTP header table with `value_file` or `value_credential` and optional printable ASCII `prefix`. `POST` and `PUT` reject `content-type`. |
| `server.notifications.<id>.query_secrets.<k>` | `{}` | Secret query parameter table with `value_file` or `value_credential`. Keys cannot collide with `url` query parameters. |
| `server.notifications.<id>.checks` | `[]` | Check IDs to match. Omitting both `checks` and `groups` matches every check. |
| `server.notifications.<id>.groups` | `[]` | Group names to match. |
| `server.notifications.<id>.on` | `["open", "recover"]` | Non-empty list from `"open"`, `"recover"`, and `"reminder"`. |
| `server.notifications.<id>.cooldown` | Disabled | Window from the previous event time for this destination ID, resolved target, check and event kind. Use at least `"1s"` or `"0s"` to disable. |
| `server.notifications.<id>.timeout` | `server.actions.timeout` | Optional per-destination HTTP timeout, from `"100ms"` to `"2m"`. |
| `server.automations.<id>.kind` | `"http_get"` | Failure-only automation kind (`"http_get"`). |
| `server.automations.<id>.checks` | Required | Non-empty list of configured check IDs allowed to trigger this automation. |
| `server.automations.<id>.url` | Required | HTTP or HTTPS target URL without credentials or a fragment. |
| `server.automations.<id>.header_secrets.<k>` | `{}` | Secret HTTP header table (`value_file` or `value_credential` plus optional `prefix`). |
| `server.automations.<id>.query_secrets.<k>` | `{}` | Secret query parameter table (`value_file` or `value_credential`). |
| `server.automations.<id>.timeout` | `server.actions.timeout` | Optional request timeout, from `"100ms"` to `"2m"`. |
| `server.readers.<name>.scopes` | `["monitoring"]` | Nonempty list of unique scopes. Choose from `monitoring`, `incidents`, and `actions`. |
| `server.readers.<name>.revoked` | `false` | Disable the reader. |
| `server.readers.<name>.previous_token_file` | None | Absolute path to the previous token. Choose at most one previous source. |
| `server.readers.<name>.previous_token_credential` | None | systemd credential for the previous token. |
| `server.readers.<name>.token_file` | None | Absolute path to the reader token file. Choose one source per reader. |
| `server.readers.<name>.token_credential` | None | systemd credential name for the reader token. |
| `server.sources.<id>.token_file` / `token_credential` | Required | Choose one absolute token file path or systemd credential name. |
| `server.sources.<id>.previous_token_file` / `previous_token_credential` | None | One previous token during rotation. |
| `server.sources.<id>.revoked` | `false` | Disable both tokens. |
| `server.agents.<name>.offline_after` | `90s` | Maximum time since heartbeat receipt, at least one second. |
| `server.agents.<name>.token_file` | None | Absolute path to the machine's token file. Choose one token source per registration. |
| `server.agents.<name>.token_credential` | None | systemd credential name for the machine's token. |
| `server.admin.username` | Required in password mode | Username on a single line without a colon |
| `server.admin.password_file` | None | Absolute password file path |
| `server.admin.password_credential` | None | Credential name containing ASCII letters, digits, dots, underscores, or hyphens. `.` and `..` are invalid. |

In password mode, choose one password source. The password must have at least
6 characters and at most 1,024 bytes on a single line. Vigilo removes a final
LF or CRLF when reading the file and preserves the other bytes. To rotate the
password, replace the secret and reload access or restart Vigilo.

The server uses HTTP Basic authentication in password mode. For remote
access, configure HTTPS directly in Vigilo or use an HTTPS reverse proxy
in front of its loopback listener.

### Agent

| Key | Default | Accepted values |
| --- | --- | --- |
| `agent.name` | Required | Matches `server.agents.<name>` when reporting. |
| `agent.heartbeat_interval` | `30s` | Time between heartbeats, at least one second. |
| `agent.server_url` | None | HTTPS origin or HTTP origin with a literal loopback IP. |
| `agent.token_file` | None | Absolute path to the machine's token file. |
| `agent.token_credential` | None | systemd credential name for the machine's token. |

To start an agent, supply `server_url` and choose one token source. A section with
only `name` passes `vigilo config check`, but the agent won't start.
Each token is 64 hexadecimal characters with an optional final newline
(LF or CRLF).

## Issue and rotate a bearer token

Use separate files for every reader and reporting source. Run these commands
as the account that owns a private directory. `create` writes a random
32-byte token as hexadecimal text with mode 0600 and never prints it.

```sh
mkdir -m 700 tokens
vigilo token create tokens/nas
```

Configure the absolute path as `token_file`. Provide a separate protected
copy to the reporting host. To change credentials without interrupting reports,
keep the running server on the old credential while preparing the overlap.

```sh
vigilo token rotate tokens/nas
```

Rotation saves the old credential at `tokens/nas.previous` before replacing
`tokens/nas`. It refuses to replace an existing previous generation. Set
`previous_token_file` to the absolute path of that saved file, keep
`token_file` pointing to the new value and reload the server. Verify both
credentials, switch clients and verify delivery before removing
`previous_token_file` and reloading again. Retire the old file only after
confirming the old token is denied. If rotation is interrupted, check both
files privately before retrying. The same procedure works for readers.

## Test a notification

Run the local CLI with permission to read the configuration and the selected
destination's secrets. Test against a disposable receiver first.

```sh
vigilo notification test team /etc/vigilo/vigilo.toml
```

With `server.actions.dry_run` enabled the command sends nothing. Otherwise
it sends one request with `X-Vigilo-Test: true` and a unique event ID. A
POST or PUT webhook receives `event = "test"` and `event_id`. A GET has no body.
The ntfy title is `[TEST] Vigilo`. The command never triggers automations,
creates incidents, reads history or schedules retries. A reader token
with the `actions` scope only grants access to monitoring reads.
