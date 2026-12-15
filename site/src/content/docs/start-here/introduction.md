---
title: Introduction
slug: docs/introduction
description: Self-hosted uptime and resource monitoring with a single binary.
sidebar:
  order: 1
---

Vigilo is a self-hosted uptime and resource monitor designed to keep
infrastructure monitoring simple, lightweight, and self-contained. A single
binary runs both roles: a central **server** that tracks service availability,
collects reports from your machines, and serves the web dashboard, and a
lightweight **agent** that runs on each host you monitor.

Configuration stays in plain TOML and data stays in SQLite. Defaults favor
safety: the server binds to loopback until you enable TLS, and secrets are
loaded from files or systemd credentials rather than written into config.

:::tip[Using NixOS?]
Follow [Run on NixOS](/docs/run-on-nixos/) to deploy hardened systemd services
from the Vigilo flake with build-time config validation.
:::

## Quick start

If you already have the `vigilo` binary, you can start a local server in three
steps.

1. Write an admin password (at least 6 characters) to a file readable only by
   the user running Vigilo, then create `/etc/vigilo/vigilo.toml`:

   ```toml title="/etc/vigilo/vigilo.toml"
   [server.admin]
   username = "admin"
   password_file = "/run/secrets/vigilo-admin"
   ```

   For systemd credentials, direct HTTPS, or reverse-proxy setups, see
   [Configure the server](/reference/configuration/#configure-the-server).

2. Validate the configuration and start the server:

   ```sh
   vigilo config check
   vigilo server
   ```

   Pass a file path to both commands (or set `VIGILO_CONFIG_PATH`) if your
   config lives outside `/etc/vigilo/vigilo.toml`.

3. Open <http://127.0.0.1:8080/> in your browser and sign in with your admin
   credentials.

## Next steps

- [Monitor an HTTP endpoint](/reference/configuration/#monitor-an-http-endpoint)
  to track availability and recent check history.
- [Set up agent reporting](/reference/configuration/#set-up-agent-reporting)
  to register machines and track when each host is online.
- [Enable HTTPS](/reference/configuration/#https-directly-from-vigilo) before
  exposing the server beyond loopback.
- Try the [example client](/reference/http-api/#example-client) or explore the
  [monitoring API reference](/api/).
