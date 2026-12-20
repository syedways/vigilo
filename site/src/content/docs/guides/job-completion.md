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

Use a service that returns to inactive or failed after each run. This example
assumes systemd 251 or later, Vigilo installed at `/usr/local/bin/vigilo`
and a dedicated unprivileged system account named `vigilo-nas` on the job host.

## Register the expected job

Add these sections to the server's existing configuration. Give the server and
job host the same [reporting token](/reference/configuration/#register-a-reporting-source)
at `/run/secrets/vigilo-nas`. Only the server needs to read it directly.
On the job host, keep the file readable only by root.

```toml title="/etc/vigilo/vigilo.toml"
[server.sources.nas]
token_file = "/run/secrets/vigilo-nas"

[server.checks.backup]
kind = "reported"
source = "nas"
interval = "6h"
report_within = "8h"
success_within = "24h"
failure_threshold = 1
recovery_threshold = 1
```

Validate with `vigilo config check`, restart the server and look for
`backup` under **Sources**. An explicit failure opens an incident immediately.
Vigilo also checks for eight hours without a report and 24 hours without a
success. These deadlines start at registration, even if the first run never
arrives. Keep the existing backup schedule.

## Record completion on the job host

Create a drop-in alongside the existing service. Leave its start, stop and
cleanup commands unchanged.

```ini title="/etc/systemd/system/backup.service.d/vigilo.conf"
[Unit]
OnSuccess=vigilo-backup@success.service
OnFailure=vigilo-backup@failure.service
```

Use distinct handler instances for each trigger and dedicate this template to
the backup job. Multiple triggers targeting the same instance can prevent
systemd from passing the [monitored unit's metadata](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#MONITOR_SERVICE_RESULT).
Both instances read the actual result from the environment.

If two runs trigger the same handler while it is still running, systemd can
combine the starts and lose the second report. To capture every rapid retry,
use the [reporting CLI](/reference/reporting-cli/) inside the job after each
run's cleanup instead of these handlers. Preserve the job's exit status.

```ini title="/etc/systemd/system/vigilo-backup@.service"
[Unit]
Description=Record backup completion for Vigilo

[Service]
Type=oneshot
User=vigilo-nas
StateDirectory=vigilo-nas
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
RestrictAddressFamilies=AF_UNIX
ExecStart=/usr/local/bin/vigilo report --systemd --source nas --check backup --queue /var/lib/vigilo-nas/results.db
```

The handler stores the observed time and invocation ID once. The stage records
the service result, including `exit-code`, `timeout` or `signal`. An
`exec-condition` result records skipped work. If systemd skips starting the
service entirely, for example because a unit condition fails, a completion
handler may never run. The missing-report deadline covers that case.

## Deliver queued results

Set the HTTPS origin to your server. Only this delivery unit receives the
credential. Both units use the same account and persistent state directory.

```ini title="/etc/systemd/system/vigilo-nas-send.service"
[Unit]
Description=Send queued Vigilo results for nas

[Service]
Type=oneshot
User=vigilo-nas
StateDirectory=vigilo-nas
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
LoadCredential=report-token:/run/secrets/vigilo-nas
ExecStart=/usr/local/bin/vigilo collect --flush --source nas --queue /var/lib/vigilo-nas/results.db --server-url https://monitor.example.org --token-credential report-token
```

```ini title="/etc/systemd/system/vigilo-nas-send.timer"
[Unit]
Description=Retry Vigilo delivery for nas

[Timer]
OnBootSec=1min
OnUnitInactiveSec=1min
AccuracySec=5s

[Install]
WantedBy=timers.target
```

Reload the unit files and enable the delivery timer.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now vigilo-nas-send.timer
```

## Verify the next scheduled run

After the next backup, compare the handler's JSON in the journal with the
run ID, observation time and outcome in **Sources**. Check the delivery unit
separately if the result is missing.

```sh
journalctl -u 'vigilo-backup@*.service' -u vigilo-nas-send.service
```

Starting `vigilo-nas-send.service` manually retries delivery without starting
the backup. The [reporting CLI](/reference/reporting-cli/#resolve-delivery-errors)
explains capacity errors and how to retry an exhausted batch.

For services with `RemainAfterExit=yes`, a successful start may stay active
until someone stops the unit. A long-running daemon can also stop cleanly
without completing a backup. If the unit state alone cannot establish job
success, record the actual outcome using [the CLI](/reference/reporting-cli/).
Use one run ID across multiple results when a single execution performs
several independent tasks.
