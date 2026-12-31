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
  <a href="https://vigilo.syed.page/start/introduction/">Docs</a> ·
  <a href="https://vigilo.syed.page/reference/cli/">CLI</a> ·
  <a href="https://vigilo.syed.page/start/nixos/">NixOS</a> ·
  <a href="https://vigilo.syed.page/api/">API</a>
</p>

Vigilo monitors websites, services and scheduled jobs. Get an alert when a
site goes down or a backup misses its deadline, then follow the incident
through recovery.

One binary runs the server or the agent. The server reads TOML configuration,
stores results in SQLite and includes a live dashboard and an
[HTTP API](https://vigilo.syed.page/reference/monitoring-api/).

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

## Monitor your first website

Run `nix shell github:syedways/vigilo` if you need the `vigilo` command.
Choose a new directory and replace the example URL with a public page
you operate. Keep the quotes around the whole argument. The name
`homepage` ties the check to its history even if you change the URL later.

```sh
vigilo init monitor 'homepage=https://example.com/' &&
  vigilo server monitor/vigilo.toml
```

If port 8080 is in use, [change the listener](https://vigilo.syed.page/start/first-website/#start-the-server)
in `monitor/vigilo.toml` and run `vigilo server monitor/vigilo.toml` again.
Leave the server running to keep monitoring.

Open the address Vigilo prints. Sign in as `admin` with the password in
`monitor/admin.password` and look for the first **homepage** result.
Keep the password file private. Your configuration
and check history stay in `monitor/` across restarts.

In [the dashboard](https://vigilo.syed.page/operate/dashboard/), open **Checks**
and select the ID from your configuration. Compare two results in **History**.
If a request failed, expand its row to see the reason and any diagnostic detail.

## What you can monitor

- **[Websites and ports](https://vigilo.syed.page/monitor/http-tcp/)** — Check HTTP responses and TCP connections, then compare response times across recent probes.
- **[Linux hosts](https://vigilo.syed.page/reference/source-plans/)** — Track agent check-ins and inspect systemd units, files and mounts.
- **[Scheduled jobs](https://vigilo.syed.page/monitor/jobs/)** — Tell a failed backup apart from a missing completion report.
- **[Custom checks](https://vigilo.syed.page/monitor/scripts/)** — Report a condition on your host using a script’s exit status.

Send alerts to [ntfy](https://vigilo.syed.page/notify/ntfy/) or a
[webhook](https://vigilo.syed.page/notify/webhooks/). The
[incident timeline](https://vigilo.syed.page/operate/investigate/) shows the
original failure and how many successful checks confirmed recovery.

![Vigilo dashboard showing check health, open incidents and agent status with sample data](.github/assets/dashboard.png)

## Read monitoring data

With the [local demo](https://vigilo.syed.page/start/try-locally/) running,
try these requests in a second terminal on the same machine.

```sh
curl --fail-with-body 'http://127.0.0.1:8080/api/v1'
curl --fail-with-body 'http://127.0.0.1:8080/api/v1/status?view=summary'
```

The first lists the endpoints you can read. The second shows the latest
results, including `homepage` once its first probe finishes. For a script,
[configure a reader token](https://vigilo.syed.page/reference/monitoring-api/#authentication)
and use the [OpenAPI spec](https://vigilo.syed.page/openapi.json).

## Contributing

The [contributor guide](CONTRIBUTING.md) covers local development, tests and
documentation previews. Vigilo is available under the [MIT license](LICENSE).
