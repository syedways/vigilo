---
title: Send ntfy notifications
description: Set up hosted or self-hosted ntfy alerts with private topics, priority, incident click links, and end-to-end verification.
sidebar:
  order: 1
---

Vigilo sends incident opening, recovery, and reminder messages to
[ntfy](https://ntfy.sh/) over HTTPS or HTTP using a private topic read from a
file or systemd credential.

## Generate a private topic

Topic names on public servers such as `https://ntfy.sh` act as shared bearer
secrets: anyone who knows the topic name can subscribe or publish. Generate an
unguessable random topic and save it with restricted permissions. Secrecy
alone gives you no per-user access control. For authenticated access, use
a server that restricts publishing and subscribing to authorized accounts.

```sh
umask 077
openssl rand -hex 24 > /run/secrets/vigilo-ntfy-topic
```

Vigilo strips a single trailing newline (`LF` or `CRLF`) and requires topic names
to use only ASCII letters, digits, hyphens, and underscores. Never store
credentials, logs, or raw HTTP response bodies in notifications—Vigilo publishes
only check labels, incident IDs, states, structured failure reasons, HTTP status
codes, and bounded diagnostic summaries.

## Configure hosted or self-hosted ntfy

### Standalone TOML

```toml title="/etc/vigilo/vigilo.toml"
[server.incidents]
failure_threshold = 3
recovery_threshold = 2

[server.notifications.ntfy_primary]
kind = "ntfy"
base_url = "https://ntfy.sh"
topic_file = "/run/secrets/vigilo-ntfy-topic"
priority = 4
click_url = "https://monitor.example.com"
on = ["open", "recover"]
```

For a self-hosted ntfy server that requires bearer authentication, change
`base_url` and add `token_file` (or `token_credential`):

```toml
[server.notifications.ntfy_private]
kind = "ntfy"
base_url = "https://ntfy.example.com"
topic_credential = "ntfy-topic"
token_credential = "ntfy-token"
priority = 4
click_url = "https://monitor.example.com"
on = ["open", "recover"]
```

### NixOS

On NixOS, pass the topic and optional token files through
`services.vigilo.server.notifications` so systemd loads them as private
credentials:

```nix
services.vigilo.server.notifications.ntfy_primary = {
  kind = "ntfy";
  baseUrl = "https://ntfy.sh";
  topicFile = "/run/secrets/vigilo-ntfy-topic";
  priority = 4;
  clickUrl = "https://monitor.example.com";
  on = [ "open" "recover" ];
};
```

## Subscribe, rotate, and tune notifications

- **Subscribe:** Read `/run/secrets/vigilo-ntfy-topic` directly on an authorized
  host and add the exact string as your subscription topic in the ntfy app.
- **Click links:** When `click_url` is set with an empty or `/` path, Vigilo
  sets the `Click` header to `/incidents?incident=<id>` so notifications open
  directly to the incident detail view.
- **Priority and events:** `priority` defaults to `3` and accepts `1` through
  `5`. `on` defaults to `["open", "recover"]` and can also include `"reminder"`.
  For a destination subscribed to openings and recoveries, a silence,
  dependency or cooldown that suppresses the opening also skips its recovery.
- **Rotate topics or tokens:** Generate a new secret file, subscribe your
  clients to the new topic, update the secret path if needed, and restart
  `vigilo-server`. A topic change fails pending notifications. Rotating only
  the bearer token preserves them.

## Verify notifications end to end

Probing a provider health endpoint such as `/v1/health` confirms reachability,
not receipt. Test a complete open-and-recovery cycle against a local HTTP
receiver (or an isolated test topic) before relying on alerts:

1. Point `[server.notifications.test]` at a local test listener and enable a
   local check with `failure_threshold = 1` and `recovery_threshold = 1`.
2. Stop the test target and inspect `/api/v1/notifications` or **Incidents** in
   the dashboard until status becomes `sent`, confirming the local listener
   received the opening `POST` with `Title`, `Priority`, `Click`, and
   `X-Vigilo-Event-Id`.
3. Restart the test target and confirm Vigilo delivers one recovery message with
   a distinct `X-Vigilo-Event-Id`.
