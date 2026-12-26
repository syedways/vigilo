<h1 align="center">
  <img src="site/public/vigilo.svg" width="80" alt=""><br>
  Vigilo
</h1>

<p align="center">Self-hosted monitoring for websites, servers, and scheduled jobs.</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="https://vigilo.syed.page/">Documentation</a> ·
  <a href="https://vigilo.syed.page/reference/http-api/">HTTP API</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="LICENSE">MIT License</a>
</p>

![Vigilo dashboard showing check health, agent status, and open incidents with sample data](.github/assets/dashboard.png)

## Quick start

On x86_64 Linux, run the demo with Nix (flakes enabled).

```sh
nix run github:syedways/vigilo -- demo
```

Open <http://127.0.0.1:8080/>. The demo runs a single check, `homepage`,
against its own dashboard every 30 seconds. Look for **Up** with HTTP 200.

Anyone on this machine can read the demo without a password. Press Ctrl+C
to stop it and remove the temporary database.

## Features

- Track availability and response times for HTTP endpoints and TCP ports.
- See when agents last checked in and [monitor systemd services, files, and mounts](https://vigilo.syed.page/guides/source-plan/).
- Find out when a [scheduled backup](https://vigilo.syed.page/guides/job-completion/) fails or misses its reporting deadline.
- [Run a custom check](https://vigilo.syed.page/docs/run-on-nixos/#schedule-a-script) using a script’s exit status.
- Follow incidents from failure to recovery and [send notifications](https://vigilo.syed.page/reference/configuration/#actions) via ntfy or webhooks.

The server and agent share one binary. The server includes the live dashboard
and HTTP API, reads its configuration from TOML, and stores results in SQLite.

## Monitor your first website

Run `nix shell github:syedways/vigilo` to put `vigilo` on your path.
Replace the example URL with your own.

```sh
vigilo init monitor https://example.com/
vigilo server monitor/vigilo.toml
```

Open <http://127.0.0.1:8080/> and sign in as `admin` with the password in
`monitor/admin.password`. Keep that file private.

See the [local setup guide](https://vigilo.syed.page/docs/try-locally/)
or [deploy on NixOS](https://vigilo.syed.page/docs/introduction/#deploy-on-nixos).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, tests, and docs previews.
