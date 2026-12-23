---
title: Switch notification delivery to Vigilo
description: Compare monitors silently, rehearse a handoff with private receivers and restore the previous sender if delivery fails.
---

Keep the current monitor responsible for each alert until both monitors
agree on when to send it. Track the owner, destination and rollback
procedure for each rule. Keep an independent watchdog running throughout.

## Compare without sending

1. Give Vigilo its own database. Use [dry-run mode](/reference/configuration/#dry-run-mode)
   by setting `dry_run = true` under `[server.actions]` before starting it.
   This affects **all** notifications and automations. Remove
   `[server.heartbeat]` from rehearsal copies or point them at a test
   observer. Checks and heartbeat reports still run.
2. Compare the [status snapshot](/api/operations/getstatus/) and
   [incident transitions](/api/operations/listincidenttransitions/) with
   the current monitor over the same time window. Match checks by target
   and purpose. Compare thresholds, missing reports, maintenance windows,
   dependencies, opening times and recovery times. Investigate differences
   before switching.
3. In **Incidents**, compare the intended destinations with the current
   sender's delivery log. Check `dry_run`, suppression reasons and attempt
   counts in [notifications](/api/operations/listnotifications/). Confirm
   that the trial receiver saw no requests. A simulated send cannot prove
   that the destination works.

## Rehearse the handoff

Use two disposable monitors with separate databases, credentials and
recording receivers. Use a check you can fail and restore on both.
Subscribe to opening and recovery, remove automations and use a retry
delay long enough to stop the sender after a failed request.

| Step | Expected delivery |
| --- | --- |
| Run the previous sender live and Vigilo in dry-run mode. Fail and restore the check. | Only the previous receiver gets an opening and a recovery. |
| Stop the previous sender. Restart it silently, then restart Vigilo with `dry_run = false`. | Neither receiver gets a replay. A new outage and recovery reach only Vigilo's receiver. |
| Have Vigilo's receiver return HTTP 503 on the next opening. Stop Vigilo during backoff. | One attempt appears with a pending retry. Check the receiver log even if the outcome is unknown. |
| Restart Vigilo in dry-run mode on the same database. Restore the check while both copies are silent. | The pending retry becomes `dry_run` with its attempt history intact. Neither receiver gets a recovery. |
| Return the receiver to HTTP 204. Restore the previous sender, repeat the outage and recovery, then rehearse promotion again. | Only the current sender delivers each new pair. No old retry arrives after its deadline. |

Record `X-Vigilo-Event-Id` alongside the sender. Retries share one ID,
and independent databases can issue the same ID. Reconcile any interrupted
request with its receiver before retrying manually.

## Check the watchdog separately

[Set up an independent observer](/guides/monitor-vigilo/#set-a-deadline-on-the-observer)
on another network with its own delivery provider. With `report_within = "5m"`,
`reminder_interval = "6h"` and `on = ["open", "reminder", "recover"]`, expect
an opening after five minutes without progress, a first reminder six hours
after opening and a recovery on fresh progress. A late evaluation produces
at most one reminder and starts a new six-hour interval. Delivery retries
can occur sooner.

Test a stalled scheduler while HTTP still answers, a blocked database write,
a stopped VM and a disconnected host separately. Compare
[readiness and liveness](/reference/http-api/#server-health) while reachable.
Check the independent mailbox through each outage and recovery. Fail the
primary notification provider alone, confirm progress continues and repeat
the outage with that provider unavailable.

## Transfer one alert at a time

Agree on the policy and rollback conditions with the current owner. Check
disk and memory headroom with both monitors running. Save the previous
generation, configuration and a [consistent database backup](/reference/configuration/#server-storage)
before an upgrade.

Give each route you may need to withdraw separately its own notification
ID and explicit `checks` list. Two IDs can use the same receiver. Check for
overlap with group rules and destinations that match every check. If
several alerts share one ID, switch them together or wait for pending
deliveries to finish before splitting the rule.

Wait for a quiet window. Reconcile pending failures, firing incidents,
outstanding deliveries and queued reports first. Promotion never resends
simulated rows, but an ongoing outage can still generate a **new reminder**.
A live opening attempt before rollback can also qualify for a later live
recovery.

Keep someone watching both monitors during the switch. Disable the previous
route and confirm that its retries have stopped. Enable only the approved
routes in Vigilo's configuration and remove any unapproved automations
before turning off dry-run mode. Restart and verify the active mode and
readiness. Confirm a controlled opening and recovery at the intended
destination. Check the previous receiver for duplicates.

## Roll back

If delivery fails or coverage differs, stop Vigilo's delivery for the
affected route first. Keep its current database. To withdraw the whole
trial, restart in dry-run mode to close pending retries. If Vigilo owns
other alerts, remove the dedicated notification ID and restart. Changing
only `checks`, `groups` or `on` leaves pending retries eligible. Check that
the removed destination's pending notifications have failed and other
routes remain live.

Reconcile in-flight requests and tell the previous owner about any open
outages. Restore the previous route and verify it with a new alert.

If you also need to undo an upgrade, stop the service before switching
generations. Preserve the newer state separately. Restore the saved binary,
configuration and database together in a clean directory before allowing
the old service to start. Reconcile reports and deliveries since the backup
to avoid gaps or repeat sends. Test on an isolated copy first.

After the agreed rollback window, retire unused notification routes,
trial tokens, test receivers and temporary network and reader access.
Verify continuing coverage before removing any previous watchdog.
