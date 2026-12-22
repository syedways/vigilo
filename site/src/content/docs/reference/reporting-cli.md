---
title: Reporting CLI
description: Collect local checks and job outcomes and retry delivery after an outage.
---

Use `vigilo report` after a job finishes. Use `vigilo collect` to run declared
local checks, read existing results or retry a queue. Both commands work
without a running agent. They never launch the job.

## Record one outcome

```sh
vigilo report --source nas --check backup --outcome failure \
  --stage copy --exit-status 23
```

This writes one JSON object to standard output. Without delivery options,
neither a configuration file nor a credential is needed.

| Option | Meaning |
| --- | --- |
| `--source` | Reporting source ID. Required on both commands, including retries. |
| `--check` | Reported check ID. Required on `report`. |
| `--outcome` | `success`, `failure` or `skipped`. Required unless using `--systemd`. |
| `--run-id` | Identifier shared by outcomes of one execution. Defaults to a fresh random ID. |
| `--observed-at-ms` | Positive Unix timestamp in decimal milliseconds. Leading zeros are allowed. Defaults to the current time. |
| `--stage` | Optional stage identifier, such as `copy` or `verify`. |
| `--exit-status` | Optional integer between 0 and 255. |
| `--systemd` | Derive the outcome and evidence from the unit's completion metadata. |

Use up to 128 lowercase ASCII letters, digits, hyphens or underscores for each
source and check ID. The source name `server` is reserved. Stages use the same
characters with a limit of 64. Run IDs allow up to 128 characters and also
accept uppercase ASCII letters and periods. Keep command lines, secrets and
raw output out of every field.

With `--systemd`, the service result becomes the stage. Vigilo reports
`success` as success, `exec-condition` as skipped and other results as
failure. It records a numeric exit status for a normal exit. It uses the
invocation ID when available unless you specify a run ID. If
`MONITOR_SERVICE_RESULT` is present and nonempty, Vigilo uses the monitored
unit's `MONITOR_*` variables together. Otherwise it reads `SERVICE_RESULT`,
`EXIT_CODE`, `EXIT_STATUS` and `INVOCATION_ID`.

For an [isolated script](/docs/run-on-nixos/#report-the-result-to-a-server),
use the script's source binding. The scheduler queues a single `script`
observation for each admitted run. Per-output states and measurements stay
local. Reserve job bindings for existing systemd services.

## Run local checks

Use `--config PATH` to run all [declared checks](/reference/configuration/#define-local-checks)
once. `--source` must match the source in the file. This mode ignores standard
input and cannot be combined with `--flush` or `--retry-exhausted`.

For example, check that a snapshot marker is a regular file updated within
the last 12 hours. Save this configuration on the reporting machine.

```toml title="/etc/vigilo/collect.toml"
[collect]
source = "nas"

[collect.checks.snapshot]
collector = "file"
path = "/srv/data/last-snapshot"
expect = "present"
max_age = "12h"
```

Run as the user whose access you want to test. Check the paths and mount
namespace visible to that user when scheduling under a service manager.

```sh
vigilo config check /etc/vigilo/collect.toml
vigilo collect --config /etc/vigilo/collect.toml --source nas
```

The command runs up to eight checks concurrently, giving each three seconds
from the start of its turn. A timed-out check keeps its slot until cleanup
finishes. If all slots stay occupied for a check's entire turn, that check
reports `timeout` without starting a process.

Results share a fresh run ID and retain their individual observation times.
Match them by check ID in the JSON array. If any `observed_at_ms` is zero
or negative, Vigilo rejects the entire batch before printing or queueing it.
Correct the host clock and run the command again.

An unhealthy or unavailable result is valid evidence and exits successfully.
Use [`vigilo check`](/reference/local-checks/) for a local prerequisite that
must exit with a failure status. Neither command takes corrective action.

### Deliver the observations

On the server, [register the source](/reference/configuration/#register-a-reporting-source)
and specify the expected check ID, source and collector. Add the following
to the server configuration, validate it and restart the server.

```toml
[server.sources.nas]
token_file = "/run/secrets/vigilo-nas"

[server.checks.snapshot]
kind = "reported"
source = "nas"
collector = "file"
interval = "2m"
report_within = "5m"
```

On the reporting machine, schedule this command every two minutes. Use an
existing private state directory. The command stores the batch in the
[queue](#queue-and-retry) without needing a credential or a working network.

```sh
vigilo collect --config /etc/vigilo/collect.toml --source nas \
  --queue /var/lib/vigilo-nas/results.db
```

Schedule delivery separately, for example once a minute. Use the same queue
and reporting token as configured for the source. Replace the HTTPS origin
with your server's address.

```sh
vigilo collect --flush --due-only --source nas --queue /var/lib/vigilo-nas/results.db \
  --server-url https://monitor.example.org --token-file /run/secrets/vigilo-nas
```

In **Sources**, compare the observed time, run ID and reason with the original
output. A missing file and a missing report are separate conditions. Five
minutes without a report opens an incident immediately. Retrying a batch
preserves the original evidence without counting a check twice.
Before removing or renaming a check, stop collection and drain the queue
while the server still accepts that check ID.

## Collect several outcomes

Pass one object or an array of up to 64 objects on standard input, with a
total size of at most 64 KiB. Every result must match `--source`. Each
check and run ID pair may occur once per batch. The command validates the
input and prints a JSON array.

```sh
vigilo collect --source nas <<'JSON'
[
  {"source":"nas","check":"backup","run_id":"daily-42","observed_at_ms":1797600000000,"outcome":"failure","stage":"copy","exit_status":23},
  {"source":"nas","check":"cleanup","run_id":"daily-42","observed_at_ms":1797600000000,"outcome":"success"}
]
JSON
```

Use actual observation times and unique run IDs for live data. To deliver an
existing observation, feed the original JSON into `collect`. Running `report`
again with defaults would create a new observation.

## Queue and retry

[Register a source](/reference/configuration/#register-a-reporting-source)
and assign the expected checks to it. Choose an absolute path in an existing
private directory writable by the reporter. Use separate files for the server
database and each source’s queue. Vigilo rejects a queue as server storage
and rejects a server database as a queue. Each queue belongs to one source,
including when empty. The SQLite file starts with mode `0600`.

```sh
vigilo report --source nas --check backup --outcome success \
  --queue /var/lib/vigilo-nas/results.db
```

Omit the delivery options to print without storing a result. Empty values
for `--queue`, `--server-url`, `--token-file` or `--token-credential` are errors.
With only `--queue`, the command stores the result locally without contacting
the server. Run the following command from a timer to retry pending deliveries
without reading standard input.

```sh
vigilo collect --source nas --flush --due-only \
  --queue /var/lib/vigilo-nas/results.db \
  --server-url https://monitor.example.org \
  --token-file /run/secrets/vigilo-nas
```

Use the same `--queue` path in the job and the timer. If the file does
not exist, `collect --flush` creates an empty queue so the timer can run
before the first report. A typo in the filename can therefore make the
flush succeed while results remain in the original queue.

You can also add these queue, server and token options to a normal `report`
or `collect` invocation. Vigilo stores the new evidence first and tries to
deliver pending batches in insertion order. Each request has a five-second
timeout. Making space and resuming delivery share one 15-second network
deadline and one credential read per invocation. Only HTTPS origins and
loopback IP addresses over HTTP are accepted. Redirects are disabled.

Use a token file with an absolute path or `--token-credential NAME` for a
systemd credential. Each invocation reads the current token. Neither the
token nor its location is written to the queue.

## Diagnose a missing report

Inspect the queue as its owner. This command needs no credential or network.
A missing or mismatched queue is an error. Use the queue path configured
for this source.

```sh
vigilo collect --status --source nas --queue /var/lib/vigilo-nas/results.db
```

Compare `queued` to `capacity`. Look for exhausted or rejected batches and
the HTTP status of the most recent rejected batch. `next_attempt_ms` is the
Unix time in milliseconds when the head becomes eligible again. Zero means
no delay or no eligible batch. If the queue is empty and the server still
shows a missing result, check the job, collector or supervisor journal.
For scripts run `sudo vigilo check recover` to finish forwarding durable
results. Check the source and deadline in the Sources view.

Before retiring an expectation, stop its producers and wait for running jobs.
For scripts, run recovery until the journal is drained. Then run the command
above with `--quiesce` in place of `--status`. This freezes new writes for the
whole source, including after a restart. Keep delivery enabled. Flush and
resolve any rejected or exhausted batches. Only remove the server expectation
once `--status` shows `drained: true` (quiesced and empty). Keep the database
and incident history. A check ID stays bound to its source and collector.
Use `--resume` before restarting any remaining producers or rolling back.

A conflicting run ID cannot be fixed by retrying the same payload. If the
only remaining batches are irrecoverable, keep the source quiesced. Check
that `queued` equals `rejected` and verify each rejected run against server
history. Keep any unresolved expectation active. Stop delivery and all
writers before archiving the entire queue and sidecars together in private
storage. Retain this evidence with the incident records. Never reuse a run
ID for different evidence. Initialize a fresh queue at the configured path
by running a flush as its owner, quiesce it and confirm it is drained.
Only retire expectations once all evidence has been reconciled. Resume
the new queue before restarting any remaining producers and delivery.

The queue schema changed. Before upgrading, stop producers, flush with the
previous release and retain the old file. Use a fresh path for the new queue.
For a fixed path on NixOS or systemd, stop all writers and delivery after
draining. Move the old database and any SQLite sidecars together into a
private archive. Let the new release initialize the configured path.

## Resolve delivery errors

A nonzero exit status indicates a CLI or delivery error. A successfully
recorded failure outcome returns zero. Run reporting after cleanup, preserve
the job's original exit status and check the reporter's errors separately.

- Automatic timers pass `--due-only` with `--flush`. After a transport
  failure or temporary rejection, retry delays start at five seconds and
  double up to five minutes. Delivery resumes on the first eligible timer
  tick. A manual flush without that flag can retry immediately.
- A future observation returns HTTP 400 with `Retry-After: 1`. Vigilo
  retries automatically after backoff. Check the clocks on both machines.
- Other HTTP 400 responses and HTTP 409, 413 and 422 isolate the rejected batch and allow later
  batches through. They remain queued until explicitly retried. Other
  errors retain the head batch and stop the flush. A crash
  during delivery can leave a claim active for 15 seconds. Retry the same
  queue after the claim expires. The original run IDs and timestamps let the
  server recognize a replay even if the acknowledgement was lost. A
  superseded claim means another worker took over the batch. Even if the
  server accepted the original request, the first worker reports the
  superseded claim and leaves the new worker’s queue entry alone. Check
  Sources for the outcome before retrying.
- After 32 failed requests for a batch, automatic retries skip it. The queue
  retains it and reports an error until resolved. Correct the destination,
  source grants or credentials, then add `--retry-exhausted` to `collect
  --flush` to retry exhausted and rejected batches.
- The queue holds at most 256 batches, including rejected and exhausted ones. If it
  fills up and delivery is configured, Vigilo tries to deliver one batch,
  save the new result and then resume delivery. If the queue stays full,
  the command prints the new result and reports an error. Save that JSON
  and pass it to `collect` once space is available.
