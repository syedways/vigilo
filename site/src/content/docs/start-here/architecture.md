---
title: How monitoring works
slug: docs/architecture
description: Understand check results, incidents, and recovery.
sidebar:
  order: 4
---

A website can be **down** while its host is **Online**. The HTTP check
tests the website from the monitoring server. The agent on the host can
still check in even if the web server has stopped.

## What the server knows

- **HTTP checks** verify that a URL returns an expected status code before
  the timeout. By default, any 2xx response counts as **up**.
- **TCP checks** verify that the server can establish a connection to a
  host and port. A database can accept a connection and still fail a query.
- **Machine check-ins** record contact with the Vigilo agent running on
  the machine. The agent sends authenticated
  [heartbeats](/reference/agent-protocol/). The server uses its own clock
  to record the last check-in.

[**Offline**](/reference/configuration/#set-up-agent-reporting) means
check-ins have stopped. The cause could be the machine, the agent, or the
network. **Online** confirms recent contact but tells you nothing about
whether a scheduled backup succeeded.

Use `/healthz` to check whether the monitoring server responds and
[`/readyz`](/reference/http-api/#server-health) to check whether it can
record results and keep up with scheduled work. Both can succeed during
an outage of a service you monitor.

## When a failure becomes an incident

By default, three consecutive failures open an incident. Two consecutive
successes mark it as recovered. You can [adjust the thresholds](/reference/configuration/#incident-policy-and-maintenance)
for individual checks.

## Where to find results

Vigilo stores results in SQLite and serves the dashboard from the same binary.

- **Overview** groups checks by status or by [configured group](/reference/configuration/#monitor-http-and-tcp-endpoints).
  Search or filter the list and pause live updates to inspect a result.
- **Checks** shows the latest results. Select a check to review its settings,
  availability history, response times, and diagnostic details.
- **Incidents** lists firing and recovered incidents. Filter by check ID or state
  and select an incident to [investigate its timeline](/guides/incident-automations/#investigate-an-incident).
- **Agents** shows when each machine last checked in.

The server renders each page, so you can reload it without JavaScript.
Live updates use the public [HTTP API](/reference/http-api/).

## Using monitoring data in other tools

Use the same API to check service status after a deployment, generate
uptime reports, or [list open and recovered incidents](/api/operations/listincidents/).
Your tools can read the same results as the dashboard without parsing HTML
or accessing SQLite.

Use `/api/v1/status?view=summary` for polling, `/api/v1/checks/{id}` for one check,
and `/api/v1/checks/{id}/history` for past results. See the
[API reference](/api/) for all endpoints.

## Who can read and report

In password mode, the admin can sign in to the dashboard and read the API.
A reader token grants API access within its assigned scopes. An agent
token authorizes heartbeats for one registered name.

See [Authentication](/reference/http-api/#authentication) for details.
