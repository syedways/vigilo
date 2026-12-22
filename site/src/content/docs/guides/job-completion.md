---
title: Monitor a systemd job
description: Record a scheduled job’s outcome after cleanup and retry delivery from a private queue.
sidebar:
  order: 3
---

Monitor an existing `backup.service` that runs every six hours. A separate
handler records its completion locally. A timer sends queued results, so the
backup can finish cleanup and return its own exit status during an outage.
The backup needs no reporting token or additional permissions.

Use systemd 251 or later and a service that becomes inactive or failed
after each run. Keep the existing backup schedule and cleanup commands.

## Register the expected job

Save this file on the job host. Replace the server URL. The explicit ID
keeps an existing `backup` check’s history. For a new check you can omit
`id` under `jobs.backup` to use the default `nas-backup`. In that case,
look for `nas-backup` in **Sources** and use `record-nas-backup@*.service`
in place of `record-backup@*.service` in the journal command below.

```toml title="/etc/vigilo/source.toml"
[source]
id = "nas"
server_url = "https://monitor.example.org"
token_file = "/run/secrets/vigilo-nas"

[jobs.backup]
id = "backup"
unit = "backup.service"
interval = "6h"
report_within = "8h"
success_within = "24h"
failure_threshold = 1
recovery_threshold = 1
```

Run `vigilo config export /etc/vigilo/source.toml`. Merge the exported check
into the server configuration and [register the source](/reference/configuration/#register-a-reporting-source).
Provide the same token on both machines. On the job host, keep it readable
only by root. Validate the server configuration with `vigilo config check`,
restart the server and look for `backup` under **Sources**.

An explicit failure opens an incident immediately. Vigilo also checks for
eight hours without a report and 24 hours without a success. The deadlines
start at registration, even if the first run never arrives.

## Record completion on the job host

Install the binary at a stable, administrator-controlled path. Preview the
[managed files](/guides/source-plan/#manage-systemd-files-on-linux) and
confirm that the plan includes a drop-in for `backup.service`. If you already
record this job, drain the old queue and remove the old hooks before
enabling the new ones.

```sh
sudo vigilo config systemd /etc/vigilo/source.toml
sudo vigilo config systemd --apply /etc/vigilo/source.toml
sudo systemctl daemon-reload
```

The generated drop-in starts a recorder on success or failure. If two
runs trigger the same handler while it is still running, systemd can
combine the starts and lose the second report. For rapid retries, record
each run with the [reporting CLI](/reference/reporting-cli/) after cleanup
and preserve the job’s exit status.

## Deliver queued results

Start the delivery timer shown in your preview. For source `nas`, run

```sh
sudo systemctl start vigilo-047de0f543c7e359-deliver.timer
```

The recorder triggers delivery immediately. The timer retries pending
batches and starts automatically on subsequent boots. Only the delivery
service loads the token.

## Verify the next scheduled run

After the next backup, compare the handler's JSON in the journal with the
run ID, observation time and outcome in **Sources**. Check the delivery unit
separately if the result is missing.

```sh
journalctl -u 'vigilo-047de0f543c7e359-record-backup@*.service' -u vigilo-047de0f543c7e359-deliver.service
```

Starting `vigilo-047de0f543c7e359-deliver.service` manually checks for eligible deliveries without starting
the backup. The [reporting CLI](/reference/reporting-cli/#resolve-delivery-errors)
explains capacity errors and how to retry an exhausted batch.

For services with `RemainAfterExit=yes`, a successful start may stay active
until someone stops the unit. A long-running daemon can also stop cleanly
without completing a backup. If the unit state alone cannot establish job
success, record the actual outcome using [the CLI](/reference/reporting-cli/).
Use one run ID across multiple results when a single execution performs
several independent tasks.
