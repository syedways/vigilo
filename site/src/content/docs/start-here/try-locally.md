---
title: Try Vigilo locally
slug: docs/try-locally
description: Run Vigilo with Nix, check a website, and verify the result in the dashboard.
sidebar:
  order: 3
---

Check `example.com` from a temporary Nix shell. You'll need Nix on
`x86_64-linux` with flakes and the Nix CLI enabled. You'll also need `curl`
for the API request.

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
demo=$(mktemp -d)
cat > "$demo/vigilo.toml" <<EOF
[server]
auth = "none"

[server.storage]
path = "$demo/vigilo.db"

[server.checks.homepage]
url = "https://example.com/"
interval = "30s"
EOF

vigilo config check "$demo/vigilo.toml"
vigilo server "$demo/vigilo.toml"
```

## Verify the result

Open <http://127.0.0.1:8080/> for the **Overview** dashboard, which shows a
status summary, groups checks by status (`Needs attention`, `Pending`,
`Healthy`) or configured group, and lets you filter or pause live refreshes.
Select **Checks**, then **homepage** to inspect its configuration, availability
strip, latency chart, diagnostic details, and paginated history.
Vigilo checks the site as soon as it starts. You should see **up** and a
200 response. Wait 30 seconds and the page refreshes automatically (or reload the
page with JavaScript disabled) to see a second result.
If you see **down** with a 301 or 302, use the final URL because Vigilo
doesn't follow redirects.

In another terminal, fetch the latest result through the
[monitoring API](/api/operations/getcheckhistory/). Look for `status_code` and
`duration_ms` in the first entry under `samples`.

```sh
curl --fail 'http://127.0.0.1:8080/api/v1/checks/homepage/history?limit=1'
```

## Stop the demo

Press Ctrl+C in the server terminal, then run `exit` to leave the Nix shell.
The configuration and database stay in `$demo` until you or your system
remove them.

To keep monitoring after a reboot, [set up the server on NixOS](/docs/introduction/).
To use the API with a reader token, follow [Using the HTTP API](/reference/http-api/).
