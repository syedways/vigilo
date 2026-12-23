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

### Measure storage and recovery

On pull requests, the **NixOS VM tests** job builds the capacity check
alongside the server and scheduled checks. Each runs in a separate VM.
Run the capacity check on its own locally with Nix on x86-64 Linux.

```sh
nix build -L --no-link .#capacity-emulated
```

Add `--rebuild` for fresh measurements when the result is cached. The build
log prints JSON with database and index sizes, write-ahead log (WAL) size,
free space, peak server RSS and latency during concurrent reads and reports.
Indexes are part of the database size. The five-minute summary measures a
separate probe-only model. Vigilo keeps the original history.

The guest has one CPU, 512 MiB of RAM and a 512 MiB ext4 disk with 128 MiB
reserved for other state. It seeds seven days of 23 probes every 30 seconds
and four script results per minute, then uses the packaged server to test
reporting, a full disk, retention on retry and an online backup restore.
The disk errors during this drill are expected. Use your own traffic,
evidence sizes and other services to assess deployment headroom.

### Preview the docs

Run `mise run docs:preview` and open <http://localhost:8787/>. The Markdown source
lives in [`site/src/content/docs/`](site/src/content/docs/).
