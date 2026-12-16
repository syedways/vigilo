---
title: How monitoring works
slug: docs/architecture
description: How Vigilo separates monitoring results, agent reports and dashboard views.
sidebar:
  order: 4
---

Vigilo tracks HTTP check results, agent contact, and whether the monitoring
server can respond. A website can be down while its machine continues to
send heartbeats.

## What the server knows

The server runs configured HTTP and TCP checks and stores their results in SQLite.
An agent regularly sends its name and token in a
[heartbeat](/reference/agent-protocol/). The server uses its own clock to
record last contact. The dashboard shows agent contact alongside check results.

Use `/healthz` to verify that the monitoring server responds. To verify
that a website responds, inspect the result of its HTTP check.

## How clients use that information

The dashboard ships with the server. For example, you can open **Checks**
to inspect recent results for a website. An external tool can retrieve those
results through the [HTTP API](/reference/http-api/) without parsing a page
or opening the database.

The monitoring API exposes the server overview, check status and history,
and registered agents. The dashboard and API use the same monitoring data.
Use the [generated endpoint reference](/api/) when building an integration.
Dashboard URLs and database tables can change independently.

## Who can read and report

In password mode, the admin can sign into the dashboard and read the API.
A reader token grants access to monitoring data through the API. An agent
token grants permission to report contact for one registered name.

Declare checks and agent registrations in [configuration](/reference/configuration/).
See [Using the HTTP API](/reference/http-api/#authentication) for the
credential requirements of each interface.
