---
title: Agent protocol
description: Send authenticated heartbeats and interpret server responses.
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
