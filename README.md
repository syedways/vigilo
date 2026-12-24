# Vigilo

Vigilo is a self-hosted infrastructure monitor. It checks HTTP and TCP
availability and response times, tracks when agents last reported, and serves an
embedded live dashboard (with status or configured-group views, check
drill-down charts, and diagnostics) alongside a monitoring API. The server and
agent share one binary, use TOML configuration, and the server stores results
in SQLite.

[Get started on NixOS](https://vigilo.syed.page/docs/introduction/)
or [try Vigilo locally](https://vigilo.syed.page/docs/try-locally/) in a temporary Nix shell.
Both guides use Nix on `x86_64-linux`.

Use [built-in checks](https://vigilo.syed.page/docs/run-on-nixos/#schedule-local-checks)
for units, files and mounts. For custom conditions,
[schedule a script](https://vigilo.syed.page/docs/run-on-nixos/#schedule-a-script)
on the host and use its exit status. For example, test that a backup index
is nonempty.

```nix
services.vigilo.checks.nonempty = {
  script = "[[ -s /data/backup/index ]]";
  readOnlyPaths = [ "/data/backup/index" ];
};
```

Script checks run offline under separate accounts. Connect a source to
queue one health result per scheduled run.

See [Using the HTTP API](https://vigilo.syed.page/reference/http-api/)
to read monitoring results from your own tools.

## Development

Install [mise](https://mise.jdx.dev/getting-started.html) and run these commands from the repository root.

```sh
mise install
mise run dev
```

Open <http://127.0.0.1:8080/>. The dashboard starts empty because
[`vigilo.dev.toml`](vigilo.dev.toml) defines no checks. It also turns off
authentication and listens only on loopback. To explore a populated loopback
instance with synthetic HTTP/TCP checks and agents, run:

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

Run `nix build -L --no-link .#capacity-emulated` to measure resource use and
test full-disk recovery in a disposable VM. The drill also advances the guest
clock by eight days, interrupts cleanup and measures WAL size and free space
as the server resumes and drains the backlog.

Run `nix build -L --no-link .#observer-emulated` to rehearse independent
observer outage detection, reminders, recovery and dry-run promotion across two
disposable VMs.

### Preview the docs

Run `mise run docs:preview` and open <http://localhost:8787/>. The Markdown source
lives in [`site/src/content/docs/`](site/src/content/docs/).
