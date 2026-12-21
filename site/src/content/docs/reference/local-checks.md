---
title: Local checks
description: Check one systemd unit offline and read the result as JSON.
---

Run `vigilo check systemd` on the host whose system manager you want to query.
It works without a Vigilo server, agent, configuration or credentials. It never
starts a unit, sends a report or queues a result.

```sh
vigilo check systemd --expect active example.service
vigilo check systemd --expect active systemd-tmpfiles-clean.timer
vigilo check systemd --expect oneshot systemd-tmpfiles-clean.service
vigilo check systemd --expect on-demand example@east.service
```

Replace the example names with units on your host. Supply one literal
`.service` or `.timer` name, including an instance for a template. Names can
contain ASCII letters, digits and `-_.:@` and must fit in 255 bytes.

## Choose the expectation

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

## Read the result

The command prints one JSON object on stdout. For example, an active timer
might return the following result.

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
`invalid_evidence`. Unavailable results carry `null` evidence. Invalid arguments
exit with status 1 and a diagnostic on stderr without printing JSON.
