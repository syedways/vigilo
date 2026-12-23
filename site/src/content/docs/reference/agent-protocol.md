---
title: Agent protocol
description: Send authenticated heartbeats and named results and interpret server responses.
---

[Register the agent](/reference/configuration/#set-up-agent-reporting) before
sending heartbeats. Each agent needs its own token. To read contact times
and online status, use the [monitoring API](/api/) with a reader or admin credential.

Heartbeat reporting is versioned independently of [monitoring reads](/reference/http-api/).
Use an agent built for the reporting protocol supported by your server.

## Agent heartbeat

`POST /api/v1/report/heartbeat` accepts a JSON body of up to 1 KiB with the
configured machine name, such as `{"name":"web-01"}`. Send the machine's token
in the `Authorization: Bearer <token>` header. Vigilo uses the server’s clock to record
contact times. Vigilo can acknowledge retries less than 500 milliseconds after
the same agent’s recorded contact without updating the timestamp again.
Overlapping requests wait for the pending write. If it fails, the next request
can retry immediately.

| Status | Meaning |
| --- | --- |
| `204` | Vigilo accepted the heartbeat. The response body is empty. |
| `400` | Invalid JSON or heartbeat payload. |
| `401` | Unknown machine, missing or invalid token, or a token assigned to another machine. |
| `405` | Request method other than `POST`. |
| `413` | Request body exceeds 1 KiB. |
| `503` | The server could not write the heartbeat to SQLite. |

## Named results

[Register the source and its expected checks](/reference/configuration/#register-a-reporting-source).
Use the [reporting CLI](/reference/reporting-cli/) or make an HTTP request.
Send its token as `Authorization: Bearer <token>` to `POST /api/v1/report/results`.
The reporting protocol accepts one JSON object or an array of 1 to 64 objects,
up to 64 KiB total. Use HTTPS outside loopback. Send one source per request.

```json
[
  {"source":"backup","check":"archive","run_id":"2026-01-01.1","observed_at_ms":1767225600000,"outcome":"failure","stage":"copy","exit_status":23},
  {"source":"backup","check":"manifest","run_id":"2026-01-01.1","observed_at_ms":1767225600000,"outcome":"success"}
]
```

Register both checks to use this example. Use the original completion time
in positive Unix milliseconds, never a future time. Choose `success`,
`failure` or `skipped`. A run ID is 1 to 128 ASCII letters, digits, dots,
hyphens or underscores. Reuse it for independent outcomes from one execution
and retry the exact same object for each check. The only optional fields are
`exit_status` (integer 0 to 255) and `stage` (1 to 64 lowercase ASCII letters,
digits, hyphens or underscores). Use short public identifiers. Keep command
lines, secrets and logs out of all fields.

The server accepts the batch atomically. It processes dependencies before
their dependents. Within a check, send runs in observation order. The server
checks deadlines before and after the batch, so a backlog can include both
expired and fresh completions. An expired success breaks a pending streak
of failures but does not count toward recovery. Repeating a stored result has no
effect. The deduplication key combines check ID and run ID under the fixed
source binding. A conflicting payload fails the entire request. A late result
can enter the seven-day history without replacing a newer observation.
A delayed success can advance the success deadline without clearing a newer
failure. Once the server detects a missed deadline, only a success
observed after detection can recover the incident or advance the success
deadline. A timely report still advances the report deadline while success
is overdue, even if the run was skipped or failed.

For one check and observation time, a failure takes precedence over a
success, and a success takes precedence over a skip. Within one batch the
outcome that takes precedence is independent of delivery order. History shows
all runs within the seven-day window, but at most one success counts toward
recovery for that timestamp.
Across separate requests, a failure at the latest observation time wins
and counts toward the failure threshold. If a success at that time
cleared pending failures, the server restores them before counting the
failure. If a missed deadline has already superseded that observation,
the tie still updates the latest result in Sources without counting a
second failure against the incident. A tied success cannot extend the
success deadline, even if it arrived first. The server uses the most
recent eligible success without a tied failure, or registration time if
there is none. A tied failure also breaks an unfinished recovery streak
at that time, even if a newer run was skipped. Successes after the tie
still count. A failure cannot undo an already committed recovery or
recall its notifications.

For jobs the seven-day limit applies to sample history. Vigilo keeps each check’s
source binding and latest state, even after you remove the check from
configuration. To recognize retries and resolve ties, it also keeps one
record per distinct check and run ID indefinitely. Each record stores
the IDs, a digest of the result and, when applicable, a failure or success
timestamp. Plan for database growth with the number of distinct runs.

### Local observations

A [local check](/reference/local-checks/) uses the same endpoint, authorization,
batch limits, source, check ID, run ID and observation time as a job. Set
`collector` to the registered `systemd`, `file`, `mount` or `script` value. Include only
the collector's `outcome`, `reason` and `evidence` from the local result.
Omit unit names, expectations, paths, mount sources, command output, job
fields and credentials. Each result must match its collector's vocabulary
and evidence shape. Unknown, repeated or inconsistent fields fail the batch.
A `stale` file must have a `modified_at_ms` at or before `observed_at_ms`.
A `present` file can have a later modification time.

Loaded systemd services can include `cpu_usage_ms` and `memory_current_bytes`
in `evidence`. Each is an optional integer from 0 to 9007199254740991.
Omit unavailable counters. Timers and unloaded units cannot include them.
The monitoring API preserves the values in source and check results.

Upgrade the server before upgrading systemd collectors. Collectors send
available counters automatically. A server that does not recognize them
rejects the entire batch. After upgrading the server, [retry rejected
batches](/reference/reporting-cli/#resolve-delivery-errors) with
`collect --flush --retry-exhausted`.

```json
{
  "source": "storage",
  "check": "volume",
  "run_id": "sample-42",
  "observed_at_ms": 1797600000000,
  "collector": "mount",
  "outcome": "unhealthy",
  "reason": "missing",
  "evidence": { "stage": "sentinel" }
}
```

| Result | Effect on health and freshness |
| --- | --- |
| `healthy` | Advances the success clock and counts toward recovery. |
| `unhealthy` | Counts toward the failure threshold. |
| `unavailable` | Counts toward failure with a distinct reason. Native checks use null evidence and `query_failed`, `invalid_evidence` or `timeout`. |
| No timely report | Fires immediately when the reporting deadline expires, including before the first observation. |

A `script` report carries one result for the entire run. The monitoring
API returns the same fields in history and source details. Always set
`evidence` to `null`. Never send output names, readings, script text,
paths or stdout. Use the original observation time and run ID on retries.

| Outcome | Allowed reasons |
| --- | --- |
| `healthy` | `passed` when all outputs are healthy |
| `unhealthy` | `failed` on a normal unhealthy result with no unavailable output |
| `unavailable` | `unobserved` for unavailable outputs, `refused` when launch is denied, `timeout`, `invalid_evidence`, `interrupted` for a known interruption or `uncertain` when execution cannot be confirmed |

All three outcomes advance the report clock when current. Only healthy
observations count toward the success deadline. Send observations in time
order. A healthy observation that predates the latest result can still enter
history. It does not advance the success deadline or count toward recovery.

If observations share a timestamp, failure takes precedence, even across
requests. A tied failure invalidates the success at that time and breaks an
unfinished recovery streak. Later successes still count. A completed recovery
stands. Repeated deliveries never count twice.

For local observations, the seven-day window for history and retry detection
starts at `observed_at_ms`. The server acknowledges older observations without
recording them or using them to update health.

Expired samples disappear from history immediately. SQLite cleanup runs in
batches, oldest first. Saving a probe result, accepting a batch of named
results or evaluating a reported check’s deadlines removes up to 4,096
expired samples per transaction. The last two operations also remove up to
256 expired local retry fingerprints. If a new observation reuses an expired
run ID, Vigilo also clears that check’s old fingerprint in the same transaction.

After a long outage, cleanup can take many writes. A restart resumes from the
remaining rows. Without further writes of the relevant kind, expired rows can
remain on disk even after you remove a check.

The latest state, check binding and incident records persist separately.
The server also retains the time of the most recent eligible success before
the cutoff in case a newer success loses a tie.

Vigilo checks local deadlines before and after each batch. To count toward
recovery, a healthy observation must be fresh on arrival and strictly later
than every missed report or success deadline. This also applies when the
server detects a missed deadline after restarting. All observations in one
batch use the same deadlines from the start of that batch.

For example, suppose a check starts at 10:00 with a one-minute report deadline
and no success deadline. Two healthy observations from 10:01:10 and 10:02:10
arrive together at 10:02:20. Only the second is fresh and can count toward
recovery. If the first arrives in a separate request at 10:02:20, it moves
the missed deadline to 10:02:10. The second observation now falls exactly
on that deadline. Recovery requires a later observation.

A delayed report can restore contact while success remains overdue. In this
case a healthy result leaves `stale_success` on the check until a fresh success
arrives. An unhealthy or unavailable result shows its own failure. The check
shows the due time of the current missed deadline. History and incidents
retain the time the server detected the failure.

Before removing a local check, stop collecting it and drain its queue.
An unregistered check causes the server to reject its entire batch. Removing
it from the server stops deadline checks without closing an open incident.
Restoring it with the same source and collector restarts the deadlines and
requires fresh results to confirm recovery.

### Result responses

| Status | Meaning |
| --- | --- |
| `204` | Accepted or already recorded. |
| `400` | Invalid fields, invalid batch or conflicting run ID. A future timestamp adds `Retry-After: 1` so the sender can retry after the server clock catches up. |
| `401` | Missing, invalid or revoked source token. |
| `403` | The source, check or collector is outside the token's allowed set. |
| `405` | Use POST. |
| `413` | Request exceeds 64 KiB. |
| `503` | Storage unavailable. Retry the original results. |
