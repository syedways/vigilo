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

If you configure checks or register agents, create the parent directory for
`server.storage.path` and restrict read and write access to the server's service
user.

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
and marks overdue checks as stale. As it records new results, it removes
samples older than seven days.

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
30 seconds after that. Each attempt times out after five seconds. Open
**Agents** to see when the server last heard from each machine (in UTC).

| Status | Meaning |
| --- | --- |
| **Never seen** | The server hasn't received a check-in yet. |
| **Online** | The server received a check-in within the last 90 seconds. |
| **Offline** | More than 90 seconds have passed since the last check-in. |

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
Reusing a token across readers, agents or the admin password prevents startup,
even if the hex case differs. Use HTTPS for remote requests.
See [Using the HTTP API](/reference/http-api/) for an example client.

## Reloading access and silences

Send `SIGHUP` to the server to reread admin credentials, reader grants, agent
tokens and maintenance silences together. A failed reload preserves the last
working settings. Changing the listen address, TLS paths, authentication mode,
`server.storage.path` or agent names causes the server to reject the reload.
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
as it processes results. This version does not send notifications.

Set the same thresholds or reminder interval under a check to override the
defaults. A firing dependency marks the observation as suppressed. Silences
match any listed check or group. Omitting both lists or leaving both empty
matches **every check**. Silences and suppression preserve probe history.

## All settings

Check, reader and agent names use lowercase ASCII letters, digits, hyphens,
or underscores.

### Server

| Key | Default | Accepted values |
| --- | --- | --- |
| `server.listen` | `"127.0.0.1:8080"` | Host and a decimal port from 0 to 65535. A non-loopback address requires both TLS and password auth. Use brackets for IPv6, as in `"[::1]:8080"`. |
| `server.auth` | `"password"` | `"password"` for one configured admin, or `"none"` to disable built-in authentication |
| `server.tls.certificate_file` | None | Absolute path to the PEM certificate chain. Required if `server.tls` is present. |
| `server.tls.key_file` | None | Absolute path to the matching PEM private key. Required if `server.tls` is present. |
| `server.storage.path` | `"/var/lib/vigilo/vigilo.db"` | Absolute SQLite database path for check history, agent contacts, incident state and transitions. |
| `server.startup_grace` | `"0s"` | Non-negative duration to wait after server start before probes and staleness start, such as `"10s"`. |
| `server.max_concurrent_probes` | `16` | Integer from `1` to `1024` bounding concurrent active probes. |
| `server.checks.<name>.kind` | Inferred from target | `"http"` or `"tcp"`. Optional when only `url` or `address` is set. |
| `server.checks.<name>.url` | Required for HTTP checks | HTTP or HTTPS URL without credentials or a fragment. |
| `server.checks.<name>.address` | Required for TCP checks | `host:port` target with port from `1` to `65535`; wrap IPv6 hosts in brackets, such as `"[::1]:22"`. |
| `server.checks.<name>.name` | Check key (`<name>`) | Optional non-empty single-line display label up to 128 bytes. |
| `server.checks.<name>.group` | None | Optional non-empty single-line group label up to 64 bytes. |
| `server.checks.<name>.link` | None | Optional HTTP or HTTPS reference URL without credentials up to 2,048 bytes. |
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
| `server.readers.<name>.scopes` | `["monitoring"]` | Nonempty list of unique scopes. Choose from `monitoring`, `incidents` and `deliveries` (reserved). |
| `server.readers.<name>.revoked` | `false` | Disable the reader. |
| `server.readers.<name>.previous_token_file` | None | Absolute path to the previous token. Choose at most one previous source. |
| `server.readers.<name>.previous_token_credential` | None | systemd credential for the previous token. |
| `server.readers.<name>.token_file` | None | Absolute path to the reader token file. Choose one source per reader. |
| `server.readers.<name>.token_credential` | None | systemd credential name for the reader token. |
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
| `agent.server_url` | None | HTTPS origin or HTTP origin with a literal loopback IP. |
| `agent.token_file` | None | Absolute path to the machine's token file. |
| `agent.token_credential` | None | systemd credential name for the machine's token. |

To start an agent, supply `server_url` and choose one token source. A section with
only `name` passes `vigilo config check`, but the agent won't start.
Each token is 64 hexadecimal characters with an optional final newline
(LF or CRLF).
