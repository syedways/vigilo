---
title: Local checks
description: Check files, mounts, systemd units and installed scripts offline.
---

Run `vigilo check` on the host you want to inspect. Manual checks print one
JSON object on stdout and need no server. The scheduler can also queue a
report for a connected source.

The file, mount and systemd checks require no configuration. They exit
with status 0 for `healthy` or 1 for `unhealthy` and `unavailable`.
Invalid arguments exit 1 and print a diagnostic on stderr without JSON.
Use [`vigilo collect --config`](/reference/reporting-cli/#run-local-checks)
to run these checks together and optionally queue or deliver the results.

## Install a standalone script

On x86_64 Linux with systemd, install the release binary at a stable,
administrator-controlled path. Use a statically linked program or supply
a static interpreter along with the script. The private root has no host
libraries, shell or Nix store. For example, save this script as `probe`.

```sh
#!/bin/sh
[ -s /data/backup/index ]
```

Save this declaration as `check.toml`.

```toml
[checks.nonempty]
command = ["/bin/probe"]
read_only_paths = ["/data/backup/index"]
```

Install a trusted static shell as `sh`. Check that it provides the `[`
builtin. As root, copy the files and approve this deployment.

```sh
dir=/etc/vigilo/checks/nonempty
install -d -m 0755 "$dir/bin"
install -m 0644 check.toml "$dir/check.toml"
install -m 0755 probe "$dir/bin/probe"
install -m 0755 /path/to/static-sh "$dir/bin/sh"
vigilo check install nonempty
vigilo check run nonempty
```

Each directory from `/etc` down and each file must be owned by root
and protected against group and other writes. Use regular files without
links. The flat `bin` directory accepts 1–32 files totaling at most 16 MiB.
The declaration is limited to 64 KiB. Keep credentials outside the
deployment. The installer uses `/usr/bin/systemd-sysusers` if the check
account is missing. The pin binds its numeric user and group, the directory,
declaration and packaged programs. A change blocks execution until an
administrator checks the files and repeats installation. Missing isolation
controls also block execution. Keep the pin and journal in
`/var/lib/vigilo-checks` private.

For scheduled reporting, include a [source connection](/guides/source-plan/)
with an explicit ID and token file before pinning. Give this single-check
deployment a dedicated source ID. Reconciliation replaces units owned by
the same source. Use the installed `check.toml` path with
[`vigilo config systemd`](/guides/source-plan/#manage-systemd-files-on-linux)
to preview and install the timer. After changing the plan, pin again and
reconcile before restarting timers. Without a connection, use the manual
command above.

## Installed scripts

After you [schedule a script on NixOS](/docs/run-on-nixos/#schedule-a-script),
you can run the installed check manually as root. The manual command
keeps the result local. With the `vigilo` flake input in
scope, add the CLI to your system path and rebuild.

```nix
environment.systemPackages = [ vigilo.packages.x86_64-linux.default ];
```

```sh
sudo vigilo check run nonempty
```

The name selects a deployed check under `/etc/vigilo/checks/`. The command
accepts no program, arguments or configuration path. To test a definition
or validate saved results without starting it, use `vigilo integration check`.

A successful run of a simple exit-status check prints this result.

```json
{"status":"healthy","outputs":{"nonempty":"healthy"}}
```

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | `healthy` | All declared outputs are healthy. |
| 1 | `unhealthy` | At least one output is unhealthy and none are unavailable. |
| 2 | `unavailable` | An output is unavailable, the check could not run safely, or the result was invalid. |

A normal nonzero exit from an exit-status check means unhealthy. A structured
check must exit zero and return all requested outputs. When execution fails,
the command returns an empty `outputs` object and a diagnostic on stderr.
It never prints the script's raw stdout or stderr.

### Isolation and file inputs

Each check runs as its own unprivileged account in a transient systemd service
with a read-only runtime and a fresh private root. It shares the host
kernel. Install only code and dependencies you trust. The task has no network
access, host devices or credential grants. Keep secrets out of its arguments
and settings.

`read_only_paths` grants access to the contents of up to 16 regular files,
each at most 1 MiB. The launcher copies each approved file into the private root
at the same absolute path. It refuses symlinks, hard links, overlapping paths
and mount crossings, including bind mounts and separate filesystems below
`/`. The script can read every byte you grant. It cannot browse the host
directory containing the file.

The check has half a CPU, 128 MiB of memory, 16 tasks and 1 MiB of writable
space shared by `/tmp` and `/scratch`. Each output stream is limited to 64 KiB.
The configured timeout includes setup. A second run of the same check cannot
overlap the first. Up to eight checks can hold slots on one host.

### Scheduled runs

The NixOS timer uses `vigilo check schedule NAME`. It runs the same
installed check and stores the aggregate outcome for its declared source.
Use `vigilo check run NAME` for a local test without queuing a report.
Only delivery reads the reporting token. If the local queue cannot accept
the result, the journal keeps it for the next recovery attempt.

### Interrupted runs

The launcher records attempts under `/var/lib/vigilo-checks/` and stages files
under `/run/vigilo-checks/`. Both directories must be private to root. Each
invocation checks for abandoned runs before starting. To retry cleanup manually,
run `sudo vigilo check recover`. It skips live supervisors, stops abandoned
services only after verifying their identity and retries pending reports.
It exits 2 if cleanup or a queue write fails. A mismatched service holds its slot until it can be safely
reconciled. An uncertain run is never replayed.

### Upgrade the execution journal

Scheduled reporting uses version 2 of the execution journal. If the host
has a version 1 journal from a manual deployment, stop new runs and wait
for all supervisors to exit. Run `sudo vigilo check recover` with the old
binary. If recovery fails or a service remains unresolved, keep the old
deployment in place and investigate before upgrading.

With all writers stopped, archive `/var/lib/vigilo-checks/attempts.db`
and its SQLite sidecars together in private storage. Keep the old binary
and declarations with the archive. The new binary creates a fresh journal.
Treat the [reporting queue](/reference/reporting-cli/#diagnose-a-missing-report)
separately. Before rolling back, recover and drain the new deployment first.
Keep each journal with the binary that created it.

## Files

```sh
vigilo check file --expect present /srv/data/ready
vigilo check file --expect present --max-age 24h /srv/data/ready
vigilo check file --expect absent /srv/data/maintenance
```

Use `present` for a regular file. With `--max-age`, it stays fresh through
its modification time plus the given duration, including the exact deadline.
Use a positive duration such as `30m` or `1h30m`. Use `absent` without
`--max-age` to require that no entry exists at the path.

## Mounts

```sh
vigilo check mount /srv/data
vigilo check mount --fs-type nfs4 --mount-source nas:/data --sentinel .ready --writable /srv/data
```

The directory must itself be a mountpoint in the calling process's Linux
mount namespace. Vigilo matches the directory's mount ID and path against
`/proc/self/mountinfo`. Bind mounts count. A writable directory left behind
after unmounting fails the check.

| Optional flag | Additional requirement |
| --- | --- |
| `--fs-type TYPE` | The decoded filesystem type matches exactly. |
| `--mount-source SOURCE` | The decoded mount source matches exactly. For a bind mount use the underlying filesystem's source. |
| `--sentinel FILE` | A regular file exists at this relative path under the mount, without crossing into another mount. |
| `--writable` | The invoking identity has write and search access to the directory. Run as the service user you want to test. Vigilo creates no files, so a successful check cannot guarantee space or a successful write. |

## File and mount results

Supply absolute paths for files and mountpoints. Omit `.`, `..`, repeated
separators and trailing slashes from all paths, including sentinels. Symlinks
in any component fail the check. A file check alone can still pass on the
underlying directory after an unmount. Use a mount check with a sentinel
when both conditions matter.

Vigilo gives each observation three seconds in a separate process. Results
omit paths, mount sources, options, file contents and raw system errors.
Arguments may still be visible in shell history and process listings.
For example, a missing sentinel returns the following result.

```json
{
  "check": "mount",
  "expectation": "mounted",
  "observed_at_ms": 1780000000000,
  "outcome": "unhealthy",
  "reason": "missing",
  "evidence": { "stage": "sentinel" }
}
```

The expectation is `present`, `absent` or `mounted`. The stage identifies
`file`, `mount`, `sentinel` or `access`. For a regular file checked with
`present`, evidence includes `modified_at_ms` in Unix milliseconds.

| Outcome | Reasons |
| --- | --- |
| `healthy` | `present`, `absent`, `mounted` |
| `unhealthy` | `missing`, `unexpected_entry`, `wrong_type`, `unsafe_path`, `stale`, `not_mounted`, `wrong_fs_type`, `wrong_source`, `not_writable` |
| `unavailable` | `query_failed`, `invalid_evidence`, `timeout` |

A denied write or search permission check returns `not_writable`. A lookup
blocked by permissions returns `query_failed`. Missing or malformed mount
metadata for an opened directory returns `invalid_evidence`. Unavailable
results carry `null` evidence.

## Systemd units

Run `vigilo check systemd` to query the local system manager. It never
starts a unit.

```sh
vigilo check systemd --expect active example.service
vigilo check systemd --expect active systemd-tmpfiles-clean.timer
vigilo check systemd --expect oneshot systemd-tmpfiles-clean.service
vigilo check systemd --expect on-demand example@east.service
```

Replace the example names with units on your host. Supply one literal
`.service` or `.timer` name, including an instance for a template. Names can
contain ASCII letters, digits and `-_.:@` and must fit in 255 bytes.

### Choose the expectation

Every healthy unit must be loaded. Choose the expectation explicitly.

| Expectation | When the check passes |
| --- | --- |
| `active` | A service or timer is active. This checks the timer itself and says nothing about its last job. |
| `oneshot` | A `Type=oneshot` service is inactive or active after a successful start, with a recorded main process start time and `Result=success`. |
| `on-demand` | A service is active or idle (inactive with `Result=success`). An idle service may never have started. |

Systemd can discard the state of an inactive unit when it unloads it. A
`never_started` result means there is no retained start time. A successful
oneshot check gives no freshness guarantee. For a durable history, use the
[reporting CLI](/reference/reporting-cli/) at job completion.

### Read the result

For example, an active timer might return the following result.

```json
{
  "unit": "systemd-tmpfiles-clean.timer",
  "expectation": "active",
  "observed_at_ms": 1780000000000,
  "outcome": "healthy",
  "reason": "active",
  "evidence": {
    "load_state": "loaded",
    "active_state": "active",
    "result": "success"
  }
}
```

`observed_at_ms` is the observation time in Unix milliseconds. Loaded services
also include `service_type` and `start_monotonic_us`, the main process start
time in microseconds on the host's monotonic clock. When systemd exposes
service cgroup accounting, the same query returns cumulative CPU time
as `cpu_usage_ms` and current memory as `memory_current_bytes`. Missing
counters are omitted. Zero is a measurement. Neither counter changes the
health decision. For a VM runner these are host-side measurements.

| Outcome | Exit status | Reasons |
| --- | --- | --- |
| `healthy` | 0 | `active`, `completed`, `idle` |
| `unhealthy` | 1 | `missing`, `not_loaded`, `failed`, `wrong_type`, `never_started`, `unexpected_state` |
| `unavailable` | 1 | `query_failed`, `timeout`, `invalid_evidence` |

Vigilo runs the local `systemctl show` from `PATH` with a three-second deadline
and a 4 KiB output limit. A missing executable, denied access or oversized
output yields `query_failed`. Malformed or unrecognized state data yields
`invalid_evidence`. Unavailable results carry `null` evidence.
