---
title: Local checks
description: Check files, mounts and systemd units offline and read the results as JSON.
---

Run `vigilo check` on the host you want to inspect. Each command works
without a Vigilo server, agent, configuration or credentials. It prints one
JSON object on stdout and exits with status 0 for `healthy` or 1 for
`unhealthy` and `unavailable`. Invalid arguments exit with status 1 and a
diagnostic on stderr without printing JSON. No check sends or queues a report.
Use [`vigilo collect --config`](/reference/reporting-cli/#run-local-checks)
to run these checks together and optionally queue or deliver the results.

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
time in microseconds on the host's monotonic clock.

| Outcome | Exit status | Reasons |
| --- | --- | --- |
| `healthy` | 0 | `active`, `completed`, `idle` |
| `unhealthy` | 1 | `missing`, `not_loaded`, `failed`, `wrong_type`, `never_started`, `unexpected_state` |
| `unavailable` | 1 | `query_failed`, `timeout`, `invalid_evidence` |

Vigilo runs the local `systemctl show` from `PATH` with a three-second deadline
and a 4 KiB output limit. A missing executable, denied access or oversized
output yields `query_failed`. Malformed or unrecognized state data yields
`invalid_evidence`. Unavailable results carry `null` evidence.
