---
title: Try Vigilo locally
slug: docs/try-locally
description: Run a temporary demo with one command, then set up your own websites.
sidebar:
  order: 3
---

Run a temporary server that checks its own dashboard. Use an installed release binary or start a Nix shell on x86_64 Linux.
The API example uses `curl`.

```sh
nix shell github:syedways/vigilo
```

## Run your first HTTP check

Keep the server running while you explore the dashboard.

:::caution[Use a machine you trust]
This demo skips the password prompt. Anyone who can connect to
`127.0.0.1:8080` on this machine can open the dashboard and read the monitoring API.
:::

```sh
vigilo demo
```

The server listens on the loopback interface and makes no external requests.
To use another port, run `vigilo demo 8081` and change the URLs below.

## Verify the result

1. Open <http://127.0.0.1:8080/>. In **Overview**, look for `homepage` under
   **Needs attention or pending** until the first result arrives.
2. Expand **Ungrouped** under **Healthy groups** and select **homepage**.
   Expect **Up** with HTTP `200`. Without JavaScript, open **Checks** instead.
3. After the next check, compare the response times in the history. The
   demo sets `interval = "30s"`. Reload the page if JavaScript is disabled.

If the check fails, look under **Needs attention**. Stale checks and
overdue reports also appear there. **Open incidents** shows the three
most recent firing incidents. Select one to open its timeline. Search and
filters apply to checks only.

The overview refreshes every five seconds. If the connection drops,
**Updated** still shows the last successful refresh. Use **Refresh** to
retry immediately.

Vigilo uses your browser’s language and time zone for dashboard timestamps.
The offset distinguishes repeated times when daylight saving time ends.
Tap a chart point or focus the chart and use the arrow keys to inspect a
sample. Without JavaScript, the dashboard labels times in UTC.

If the result is **down** with HTTP `301` or `302`, use the final URL in
the configuration and restart the server. Vigilo skips redirects by default.

## Query check history

In another terminal, use the [history endpoint](/api/operations/getcheckhistory/)
to fetch the latest sample. Compare `status_code` and `duration_ms` in
`samples[0]` with the HTTP status and response time in the dashboard.

```sh
curl --fail 'http://127.0.0.1:8080/api/v1/checks/homepage/history?limit=1'
```

## Stop the demo

Press Ctrl+C in the server terminal.
Vigilo removes the temporary database on a normal shutdown. If you used a Nix shell,
keep it open for the next section or run `exit` to finish here.

## Start monitoring websites

Create a new private directory with one URL per site. The command generates
stable check IDs from each URL and writes a password for the `admin` account
to `monitor/admin.password`. Keep that file private. The command refuses to
replace an existing directory.

```sh
vigilo init monitor https://example.com/ https://example.org/
vigilo config show monitor/vigilo.toml
vigilo server monitor/vigilo.toml
```

Sign in at <http://127.0.0.1:8080/>. The configuration and database stay
in `monitor` across restarts. To monitor jobs or local resources, follow
[Monitor a machine](/guides/source-plan/).

To keep monitoring after a reboot, [set up the server on NixOS](/docs/introduction/).
To use the API with a reader token, follow [Using the HTTP API](/reference/http-api/).
