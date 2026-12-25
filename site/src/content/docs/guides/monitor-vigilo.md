---
title: Monitor Vigilo from another network
description: Have a second Vigilo server alert you when your primary monitor stops making progress.
---

Run a small observer on another host with independent power, networking and
delivery. Give it a route to an email gateway that works even if the primary
monitor and its notification provider both disappear. Keep the clocks on
both servers synchronized.

The primary sends a successful [job result](/reference/agent-protocol/#named-results)
while it can write to storage and keep up with its scheduled work. The observer
owns the deadline and sends the alert. An ordinary agent heartbeat only
updates machine contact.

## Set a deadline on the observer

Start with two [configured servers](/reference/configuration/#configure-the-server).
Use HTTPS for the observer. [Create a reporting token](/reference/configuration/#issue-and-rotate-a-bearer-token)
just for this source. Install a protected copy on each machine. Keep the
email gateway credential on the observer alone.

Add these tables to the observer’s configuration. Replace the gateway URL
with one that accepts [Vigilo webhooks](/reference/configuration/#webhook-requests)
and routes them to an independently hosted mailbox.

```toml
[server.sources.primary]
token_file = "/run/secrets/primary-monitor"

[server.checks.progress]
kind = "reported"
source = "primary"
interval = "30s"
report_within = "5m"
failure_threshold = 1
recovery_threshold = 1
reminder_interval = "6h"

[server.notifications.email]
kind = "webhook"
method = "POST"
url = "https://mail-gateway.example.org/vigilo"
checks = ["progress"]
on = ["open", "reminder", "recover"]

[server.notifications.email.header_secrets.authorization]
value_file = "/run/secrets/mail-gateway"
prefix = "Bearer "
```

The five minutes start at registration if no report ever arrives, then at
each observation time. The first expired deadline opens the incident.
During a continuing outage, the observer waits six hours between reminder
events, even after a delayed check. Deduplicate retries by
`X-Vigilo-Event-Id` at the gateway. One new success observed after
detection recovers the incident.

Allow space on the observer for [job records](/reference/agent-protocol/#named-results).
At 30 seconds per heartbeat, one primary can add about 1.05 million records
per year. Sample history expires after seven days. The observer keeps a
record for each distinct run indefinitely to recognize retries.

## Enable the primary heartbeat

Add this table on the primary. Use the observer’s origin and the source
and check IDs you registered there.

```toml
[server.heartbeat]
server_url = "https://observer.example.org"
source = "primary"
check = "progress"
token_file = "/run/secrets/primary-monitor"
interval = "30s"
```

On NixOS the equivalent settings load the token through systemd.

```nix
services.vigilo.server = {
  heartbeat.tokenFile = "/run/secrets/primary-monitor";
  settings.heartbeat = {
    server_url = "https://observer.example.org";
    source = "primary";
    check = "progress";
    interval = "30s";
  };
};
```

Run `vigilo config check` with each TOML path and restart both servers.
On the observer, open **Sources** and confirm that **primary** advances.
On the primary, signed-in admins can also inspect the same
[readiness sample](/reference/http-api/#server-health) under **Monitor**
on **Overview**. The primary reports the time of the last successful
readiness sample. A failed probe or notification delivery can coexist with
a healthy monitor. Stalled work, failed writes and stale samples stop new
reports. A failed send is logged and discarded. Recovery never flushes a
backlog of old heartbeats.

:::caution[Use isolated receivers for drills]
The heartbeat is an outbound report. It runs even when the primary has
`server.actions.dry_run = true`. Use a test observer and a private test
mailbox during rehearsal. Dry-run mode on the observer suppresses delivery.
:::

## Check the inbound path separately

If the primary already exposes a public HTTPS health endpoint, add this
probe on the observer outside the private network. Publish only the
intended route through your proxy. The email rule above stays scoped to
**progress**, so this probe provides a separate diagnostic signal.

```toml
[server.checks.reachability]
url = "https://monitor.example.org/readyz"
expected_status = [200]
interval = "30s"
timeout = "5s"
```

If reports continue while this probe fails, investigate inbound DNS,
TLS and routing. If reports stop but the probe succeeds, check the
primary’s logs, token and outbound route to the observer.

## Rehearse loss and recovery

1. Stop the primary on a disposable installation. Verify one opening
   after five minutes of silence and a recovery after restart. Repeat
   with the whole primary host disconnected. Confirm delivery without
   using any service on that host.
2. Fail the primary notification provider alone. Confirm reports still
   advance, then repeat the outage with that provider unavailable.
   For a long drill, check reminder spacing and gateway deduplication.
3. Keep the previous watchdog active until the independent path passes.
   To withdraw the trial, disable its notification rule on the observer
   first, remove `[server.heartbeat]` on the primary and restart it.
   Retire the observer check and revoke its dedicated source token.
