---
title: Pair notifications with an automation
description: Trigger a credential-protected failure-only GET automation alongside ntfy notifications without replaying side effects.
sidebar:
  order: 2
---

Use an automation to wake a host after three consecutive SSH failures while ntfy
reports the outage and recovery. Notifications can retry with a stable event
ID. Automations make **at most one attempt per opening** because another request
could repeat the side effect.

## Dual-destination configuration

List the check IDs that can trigger the automation. Only an opening can trigger
it. Give the receiver a dedicated credential and protect the connection with
HTTPS. If the device supports header authentication, prefer it to a query
token that might appear in access logs.

```toml title="/etc/vigilo/vigilo.toml"
[server.checks.host_ssh]
address = "192.0.2.10:22"
interval = "30s"
timeout = "5s"
failure_threshold = 3
recovery_threshold = 2

[server.notifications.alerts]
kind = "ntfy"
base_url = "https://ntfy.example.com"
topic_file = "/run/secrets/vigilo-ntfy-topic"
priority = 4
click_url = "https://monitor.example.com"

[server.automations.recover_host]
kind = "http_get"
checks = ["host_ssh"]
url = "https://device.example.com/script/webhook"
[server.automations.recover_host.query_secrets.token]
value_file = "/run/secrets/vigilo-automation-token"
```

On NixOS, declare `services.vigilo.server.automations` with `querySecrets` or
`headerSecrets`:

```nix
services.vigilo.server.automations.recover_host = {
  checks = [ "host_ssh" ];
  url = "https://device.example.com/script/webhook";
  querySecrets.token.file = "/run/secrets/vigilo-automation-token";
};
```

## Expected incident lifecycle

With `failure_threshold = 3`, `recovery_threshold = 2`, and a `30s` interval:

1. **Three consecutive failures** transition the incident to `firing`, send one
   opening notification to `alerts`, and queue `recover_host` with
   `GET https://device.example.com/script/webhook?token=<secret>` and header
   `X-Vigilo-Event-Id: automation:<id>:recover_host`.
2. **Server restart while firing** preserves the incident. A pending
   notification can resume within its retry budget. A queued automation becomes
   `abandoned`. An automation that started without saving a result becomes
   `uncertain`. Neither automation is replayed.
3. **Two consecutive successes** recover the incident and cancel a queued
   automation. An automation already in flight can finish. Recovery sends no new GET.
4. **A second outage** opens a new incident and makes the automation eligible again.

## Investigate an incident

Open **Incidents**, enter the exact check ID (for example, `host_ssh`) and
choose **Apply filters**. Select an incident to see the evidence at each
transition in chronological order. Copy the incident link to share the
selection with another admin. Each browser shows local times. Compare the UTC
offsets when two people see different times for the same event.

Expand a notification’s attempt count to see each request and its outcome.
Compare any suppression reason with the upstream check and maintenance windows.
Look at the automation separately. An `uncertain` outcome means the receiver
might have acted. Check the receiver before taking manual action.

The page refreshes every five seconds while visible. Select **Pause** to hold
the current view, **Refresh** to update it once or **Resume** to follow new
events. Without JavaScript, reload the page for the latest records.

## Verify against a mock receiver

Point **both** destinations at disposable receivers. Use a test check you can
stop and start. Inspect **Incidents** as an admin or `/api/v1/automations` with a
reader granted `actions`.

1. Set `dry_run = true` under `[server.actions]` and restart the server.
   Trigger an outage. Confirm both records show `dry_run` and neither
   receiver saw a request. Restore the check and wait for recovery.
2. Keep the disposable receivers connected. Set `dry_run = false` and restart.
   Confirm no simulated requests arrive. Configure the automation receiver to
   return HTTP 403 and trigger a **new outage**. Expect one GET, a `failed`
   automation with status 403 and no retry. Check that the token and response
   body are absent from Vigilo logs and automation records.
3. Restore the check and wait for recovery. Have the automation receiver stall
   past `timeout`, then trigger another outage. Expect one GET and an
   `uncertain` automation with `error_code = "timeout"`. Check the receiver
   before taking manual action because the request may have succeeded.
