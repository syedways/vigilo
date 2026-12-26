# Vigilo

Vigilo is a self-hosted monitor for Linux. Check websites and TCP ports,
track machine heartbeats and find out when a scheduled backup fails or
stops reporting. The server keeps history in SQLite and serves a live
dashboard and a [monitoring API](https://vigilo.syed.page/reference/monitoring-api/).
One binary includes the server, agent and command-line tools.

## Get started

[Try Vigilo locally](https://vigilo.syed.page/start/try-locally/) on a trusted
machine. Anyone on the machine can read this demo without a password.
With Nix and flakes enabled on x86-64 Linux, open a temporary shell and start the server.

```sh
nix shell github:syedways/vigilo
vigilo demo
```

Open <http://127.0.0.1:8080/> and select **Checks** → **homepage**. Press Ctrl+C
to stop it and remove the temporary database.

To keep your results, [monitor a website on Linux](https://vigilo.syed.page/start/first-website/)
or [deploy on NixOS](https://vigilo.syed.page/start/nixos/).

## Monitor a host

[Connect an agent](https://vigilo.syed.page/monitor/machines/) to track
contact with a machine. For more detail, [describe a source](https://vigilo.syed.page/reference/source-plans/)
to monitor systemd services, files, mounts and scheduled jobs.

For a condition you can express as a command, [schedule a script](https://vigilo.syed.page/monitor/scripts/).
This NixOS check tests whether a backup index is nonempty.

```nix
services.vigilo.checks.nonempty = {
  script = "[[ -s /data/backup/index ]]";
  readOnlyPaths = [ "/data/backup/index" ];
};
```

Script checks run offline under separate accounts. Connect a source to
queue one health result per scheduled run.

## Development

Install [mise](https://mise.jdx.dev/getting-started.html) and run these commands from the repository root.

```sh
mise install
mise run dev
```

Open <http://127.0.0.1:8080/>. The dashboard starts empty because
[`vigilo.dev.toml`](vigilo.dev.toml) defines no checks. It also turns off
authentication and listens only on loopback. To explore a populated loopback
instance with synthetic HTTP/TCP checks and agents, run the demo task.

```sh
mise run dev:demo
```

Pass an absolute or repository-relative path to `mise run dev <path>`.
If you add checks, set
`server.storage.path` to an absolute path where Vigilo can write its database.
The watcher rebuilds dashboard assets and restarts Vigilo when you edit `web/`,
`lisette.toml`, a Lisette source file, or the configuration.

For one-off commands, use `mise run vigilo --help` or
`mise run vigilo config check path/to/vigilo.toml`.

List development tasks with `mise tasks`. Git hooks are installed automatically.

Use `mise run format` for Lisette and dashboard sources. In `web/`,
`bun fmt` and `bun lint` use the settings in `bunfig.toml`. Run
`mise run web:check` to check formatting, types and lint rules together.

Run `mise run verify` before submitting changes. After changing monitoring
routes or response types, run `mise run openapi` first and review the
generated `site/public/openapi.json`.

Run `nix build --no-link .#capacity-emulated` to measure resource use and
test full-disk recovery in a disposable VM. The drill also advances the guest
clock by eight days, interrupts cleanup and measures WAL size and free space
as the server resumes and drains the backlog.

Run `nix build --no-link .#observer-emulated` to rehearse independent
observer outage detection, reminders, recovery and dry-run promotion across two
disposable VMs.

### Preview the docs

Run `mise run docs:preview` and open <http://localhost:8787/>. The Markdown source
lives in [`site/src/content/docs/`](site/src/content/docs/). See the
[writing guide](site/CONTRIBUTING.md) for examples and validation.
