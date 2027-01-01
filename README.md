<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/vigilo-night.webp">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/vigilo-day.webp">
    <img src=".github/assets/vigilo-day.webp" alt="Vigilo" width="100%">
  </picture>
</h1>

<p align="center"><strong>Self-hosted monitoring for Linux</strong></p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-you-can-monitor">What you can monitor</a> ·
  <a href="https://vigilo.syed.page/start/introduction/">Docs</a> ·
  <a href="https://vigilo.syed.page/reference/cli/">CLI</a> ·
  <a href="https://vigilo.syed.page/start/nixos/">NixOS</a> ·
  <a href="https://vigilo.syed.page/api/">API</a>
</p>

Vigilo checks websites and TCP ports, tracks Linux resource usage, and
alerts you when a service fails or a backup misses its deadline. Follow
an incident from the first failed check through recovery in the
[live dashboard](https://vigilo.syed.page/operate/dashboard/).

One binary includes the server, dashboard, agent, and CLI. The server
reads TOML, stores history in SQLite, and exposes a
[read-only monitoring API](https://vigilo.syed.page/reference/monitoring-api/).
You can monitor a website without installing anything on the host that
serves it.

**Before v1.0.0**, keep the server, reporting hosts, and configuration
on the same revision. The docs track `main`. Plan for fresh databases
at the first stable release. See [Versions and compatibility](https://vigilo.syed.page/reference/compatibility/).

## Quick start

On `x86_64` Linux with Nix flakes enabled, run the
[local demo](https://vigilo.syed.page/start/try-locally/) on a trusted machine.
It listens on loopback without a password. Anyone on the machine can read it.

```sh
nix run github:syedways/vigilo -- demo
```

Open [the dashboard](http://127.0.0.1:8080/), select **Checks** and open
`homepage`. This check requests the dashboard every 30 seconds. Look for
**Up** and HTTP `200`.

If port 8080 is busy, run `nix run github:syedways/vigilo -- demo 8081`
and open [port 8081](http://127.0.0.1:8081/). Press **Ctrl+C** to stop
the demo and remove its temporary database.

The demo runs a single check. This screenshot shows the
[development demo](CONTRIBUTING.md#run-the-development-server) with sample incidents and agents.

![Vigilo dashboard showing check health, open incidents and agent status with sample data](.github/assets/dashboard.png)

## Monitor your first website

Stop the demo first. Run `nix shell github:syedways/vigilo` if you need
the `vigilo` command. Choose a new directory and replace the example URL
with the final URL of a public page you operate. Keep the quotes around
the whole argument. By default, the check expects a 2xx response and
doesn't follow redirects.

```sh
vigilo init monitor 'homepage=https://example.com/' &&
  vigilo server monitor/vigilo.toml
```

To monitor several pages, pass more [`ID=URL` arguments](https://vigilo.syed.page/reference/cli/#create-a-server)
to `init`. Keep each ID stable to preserve its history when the URL changes.
If port 8080 is in use, [change the listener](https://vigilo.syed.page/start/first-website/#start-the-server)
in `monitor/vigilo.toml` and run `vigilo server monitor/vigilo.toml` again.
Leave the server running to keep monitoring.

Open the address Vigilo prints. Sign in as `admin` with the password in
`monitor/admin.password` and look for the first **homepage** result.
Keep the password file private. Your configuration and check history stay
in `monitor/` across restarts.

In **Checks**, open `homepage` and compare two results in **History**.
Expand a failed request to see the reason and any diagnostic detail.
From another shell with Vigilo installed, run
[`vigilo ready`](https://vigilo.syed.page/operate/readiness/) to check the
monitor itself. Pass the origin if you changed the address. A ready
server can still be monitoring a site that's down.

## What you can monitor

| What to watch | What Vigilo can tell you |
| --- | --- |
| [Websites and ports](https://vigilo.syed.page/monitor/http-tcp/) | Check HTTP status codes and TCP connections, compare response times, and see uptime alongside gaps in coverage. |
| [Linux resources](https://vigilo.syed.page/monitor/resources/) | Compare CPU, memory, disk and network activity, temperatures, filesystem capacity, and Btrfs quota usage across machines. |
| [Machines](https://vigilo.syed.page/monitor/machines/) | See the last agent heartbeat and alert when a machine stops checking in. |
| [Services](https://vigilo.syed.page/monitor/systemd/) and [storage](https://vigilo.syed.page/monitor/files-and-mounts/) | Check systemd units, file age, and whether the expected volume is mounted and writable. |
| [Scheduled jobs](https://vigilo.syed.page/monitor/jobs/) | Distinguish a failed backup, a missing report, and a job that keeps reporting without succeeding. |
| [NixOS MicroVMs](https://vigilo.syed.page/monitor/microvms/) | Compare the runner's state on the host with HTTP or TCP probes of the guest's services. |
| [Custom checks](https://vigilo.syed.page/monitor/scripts/) | Run a script in isolation and report one outcome from its exit status or [structured results](https://vigilo.syed.page/reference/integration-protocol/). |

An **agent** sends heartbeats. A **source** reports named results and
can [queue them locally](https://vigilo.syed.page/operate/queues/) during
an outage. Either can run on its own. Use one
[source plan](https://vigilo.syed.page/reference/source-plans/) to configure
local collection and tell the server which reports to expect. Schedule
collection with [systemd](https://vigilo.syed.page/reference/source-plans/#install-systemd-units)
or the [NixOS module](https://vigilo.syed.page/start/nixos/).

## Alerts and recovery

Set [alert policies](https://vigilo.syed.page/reference/server/#reuse-an-alert-policy)
for expiring HTTPS certificates, low disk space, overdue backups, or
missing heartbeats. Choose how many consecutive failures open an incident
and how many successes confirm recovery. A missed [reporting deadline](https://vigilo.syed.page/concepts/deadlines/)
opens an incident immediately.

Route alerts and reminders by check or group to [ntfy](https://vigilo.syed.page/notify/ntfy/)
or a [webhook](https://vigilo.syed.page/notify/webhooks/).
[Send a test notification](https://vigilo.syed.page/notify/first-notification/),
[trace delivery attempts](https://vigilo.syed.page/operate/investigate/),
or [silence alerts during maintenance](https://vigilo.syed.page/notify/silences/).

An incident can also trigger an [HTTP GET automation](https://vigilo.syed.page/notify/automations/).
Vigilo makes at most one attempt per automation when the incident opens.
[Check dependencies](https://vigilo.syed.page/reference/server/#incident-policy-and-maintenance)
can suppress notifications and automations during an upstream outage.
An [independent monitor](https://vigilo.syed.page/notify/independent-monitoring/)
can alert you if Vigilo stops making progress.

## Read monitoring data

These requests use the [local demo](#quick-start) on port 8080.
Run them in a second terminal while the demo is running.

```sh
curl --fail-with-body 'http://127.0.0.1:8080/api/v1'
curl --fail-with-body 'http://127.0.0.1:8080/api/v1/status?view=summary'
```

The first lists the endpoints you can read. The second shows the latest
results, including `homepage` once its first probe finishes. For a script,
[configure a scoped reader token](https://vigilo.syed.page/reference/monitoring-api/#authentication).
Use the same API to [query resource history](https://vigilo.syed.page/reference/monitoring-api/#read-a-history-window)
or [export incident changes](https://vigilo.syed.page/reference/monitoring-api/#export-incident-changes).
The [OpenAPI spec](https://vigilo.syed.page/openapi.json) describes the read endpoints.

## Contributing

The [contributor guide](CONTRIBUTING.md) covers local development, tests and
documentation previews. Vigilo is available under the [MIT license](LICENSE).
