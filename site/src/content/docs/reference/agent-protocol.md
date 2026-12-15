---
title: Agent protocol
description: Send authenticated heartbeats and interpret server responses.
---

[Register the agent](/reference/configuration/#set-up-agent-reporting) before
sending heartbeats. Each agent needs its own token. To read contact times
and online status, use the [monitoring API](/api/) with a reader or admin credential.

## Agent heartbeat

`POST /api/agents/heartbeat` accepts a JSON body of up to 1 KiB with the
configured machine name, such as `{"name":"web-01"}`. Send the machine's token
in the `Authorization: Bearer <token>` header. The server records its own
timestamp when it accepts the heartbeat.

| Status | Meaning |
| --- | --- |
| `204` | Heartbeat accepted. Concurrent reports and retries within one second of a successful write may share the same contact time. |
| `400` | Invalid JSON or heartbeat payload. |
| `401` | Unknown machine, missing or invalid token, or a token assigned to another machine. |
| `405` | Request method other than `POST`. |
| `413` | Request body exceeds 1 KiB. |
| `503` | The server could not write the heartbeat to SQLite. |
