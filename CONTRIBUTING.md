# Contributing to Vigilo

See the [architecture guide](ARCHITECTURE.md) for package dependencies,
state ownership and where to test a change.

## Run the development server

Install [mise](https://mise.jdx.dev/getting-started.html) and run these
commands from the repository root.

```sh
mise install
mise run dev
```

Open <http://127.0.0.1:8080/>. The default
[development configuration](tools/vigilo.dev.toml) listens on loopback,
disables authentication, and starts with no checks.

The watcher builds the dashboard on startup. It restarts Vigilo when you
change dashboard sources, artwork or fonts, the build scripts, Lisette
sources, `lisette.toml`, or the server configuration. It reuses the last
successful JavaScript and CSS build when its inputs and outputs still match.
Editing `src/server/ui.lis` triggers a rebuild because Tailwind scans it for
classes. Artwork and fonts are embedded separately.
To use your own configuration, run `mise run dev <path>` with an absolute or
repository-relative path. If you add checks, set `server.storage.path` to an
absolute path where Vigilo can write its database.

To explore a dashboard like the one in the [README](README.md), stop the
development server and run the demo with synthetic checks, agents and
resource reports. Both commands use port 8080 by default.

```sh
mise run dev:demo
```

Wait for the demo to announce its URL. In **Reporting**, open
**Agent check-ins** and look for `dedi`
(**Online**), `nuc` (**Offline**) and `archive` (**Never seen**).
If the server rejects either initial heartbeat, the demo stops before
loading sample history.

The demo reuses unchanged builds. To see **Flaky edge** fail and recover
in about 12 seconds, run `mise run dev:demo --fast`.

Open **Resources** and select **CPU package** to see a day of temperature
readings with a gap in sensor coverage. Compare it with **Host usage** to
distinguish a missing sensor from a gap in all reports. **Web VM** links
the runner's resource usage to the HTTP check for its service.

Run `mise tasks` to list available tasks. For one-off commands, use
`mise run vigilo --help` or `mise run vigilo config check path/to/vigilo.toml`.

## Design the monitoring API first

For every new or changed monitoring view, design the documented API
contract first. An authorized external client must be able to reconstruct
the entire view from the public API. Check that the responses expose the
same evidence and health decisions the dashboard shows, and test access
with the required reader scopes.

## Keep the dashboard and site consistent

Start with the semantic roles in `web/theme.css`. Use the paper and panel
surfaces, ink for primary text, the focus ring for keyboard focus, and
paired text and tint for status. Give each state a label that works in
forced colors. Use Inter for controls, DM Sans for headings, DM Mono for
identifiers and Georgia for the landscape title. Reuse the panel padding
and stack gap from `web/app.css`. The homepage can use larger display
type, guides use a reading column, and API method chips identify verbs
independently of monitoring status.

Use the same label and destination in the server HTML, live navigation
and guides. Link to the exact record, preserve the list query on return
and keep ordinary browser actions available. Separate the latest
observation from open incidents and the outcome of each action. Show
coverage alongside percentages and label stale evidence.

Run `mise run web:test` after changing either palette. Run the dashboard
suite below for navigation changes. Compare both themes with and without
JavaScript, including a 375 × 812 phone, enlarged type, keyboard focus,
reduced motion and forced colors. Measure a cold and warm load with the
same data and CPU settings. Check time to the first actionable result,
layout shift (target below 0.05) and bytes across five-second refreshes.
Keep the asset limits and the 16 KiB representative Overview limit.

## Check your changes

`mise install` installs the Git hooks automatically.

- The pre-commit hook checks Nix formatting with `nixfmt`.
  Run `mise exec -- hk fix path/to/file.nix` to format a file before staging it.
- Run `mise run format` to format Lisette and dashboard sources.
- Run `mise run web:check` to check dashboard formatting, types, and lint
  rules. In `web/`, `bun fmt` and `bun lint` use [bunfig.toml](web/bunfig.toml).
- Run `mise run test:check` to type-check and lint the TypeScript tests and
  tools. The tests share the dashboard's strict compiler settings and add Bun
  types in [tests/tsconfig.json](tests/tsconfig.json).
- If you change monitoring routes or response types, run `mise run openapi`
  and review the generated [OpenAPI document](site/public/openapi.json).

Run `mise run verify` before submitting changes. It runs lint, unit tests and
integration tests. CI runs Chromium separately.

### Test the dashboard

Run `mise run web:test` for DOM tests without a server. For the full dashboard
suite, install the Chromium version used by the pinned Playwright dependency
once and again when Playwright changes.

```sh
mise run test:deps
mise exec -- bun run --cwd tests --bun playwright install --only-shell chromium
```

After editing dashboard sources, run `mise run web:build` and review the changes
in `assets/dist/`. Then run `mise run test:dashboard`. It builds Vigilo, runs the
DOM tests, checks the embedded assets and live views, and runs Chromium against
the new binary. The live tests cover both rendering from monitoring API responses
alone and refreshing server-rendered HTML.

To repeat just the Chromium tests against the same binary, run
`mise run test:browser`. Run each task in its own command. A second task name
after `mise run web:test` is passed to Bun as a test filter.

## Preview the docs

Run `mise run docs:preview` and open <http://localhost:8787/>. Edit the
[MDX pages](site/src/content/docs/) and follow the [site guide](site/CONTRIBUTING.md)
to check examples, links and generated Markdown.

## Run the VM tests

To reproduce a CI failure without KVM, use the matching `-emulated` build.

Run `nix build --no-link .#capacity-emulated` to measure resource use and
test full-disk recovery in a disposable VM. The test advances the guest
clock by eight days, interrupts cleanup, and measures WAL size and free space
as the server resumes and drains the backlog.

Run `nix build --no-link .#observer-emulated` to test how an independent
observer detects outages, sends reminders, reports recovery, and handles
dry-run promotion across two disposable VMs.
