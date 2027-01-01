# Architecture

Vigilo ships one executable. A **check** defines a question, a **result**
records an observation and an **incident** spans results. An **agent** sends
heartbeats. A **source** reports results for specific checks. Neither a
reporting token nor access to the dashboard grants local execution.

## Where to make a change

The rows below give the production dependencies between Lisette packages.
Read a row from left to right. Tests can exercise several packages together.

| Package | Responsibility and entry points | Imports inside Vigilo |
| --- | --- | --- |
| [main](src/main.lis) | Register SQLite, select the helper or CLI and map errors to exit codes | daemon, isolation |
| [daemon](src/daemon) | Dispatch commands with `run`, own worker lifetimes and connect collectors to senders | agent, config, integration, isolation, secret, server, storage, units |
| [units](src/units) | Render and reconcile installed systemd units | ascii, config, secret |
| [isolation](src/isolation) | Admit, launch, stop and recover local checks using the installed plan | agent, ascii, config, execution, integration, secret |
| [execution](src/execution) | Journal attempts and reconcile observed runtimes, cleanup and pending results | agent, ascii, storage |
| [config](src/config) | Load and parse TOML, validate settings and export source plans | agent, ascii, integration, secret, server, storage |
| [server](src/server) | Run probes and HTTP handlers, authorize requests and deliver actions | agent, ascii, secret, storage |
| [storage](src/storage) | Own SQLite schemas, transactions, history, incidents, dispatch records and reporting queues | agent |
| [agent](src/agent) | Validate report identities and evidence, send reports and heartbeats | ascii, secret |
| [integration](src/integration) | Interpret manifests, script exits and structured output | ascii |
| [secret](src/secret) | Resolve local credentials and validate secret values | ascii |
| [ascii](src/ascii) | Check identifiers against caller-supplied character sets | None |

Use `mise run build` followed by
`mise exec -- go -C target list -f '{{.ImportPath}} {{join .Imports " "}}' ./...`
to inspect the compiled graph, including external libraries. The compiler
rejects cycles. The [boundary test](tests/architecture.integration.test.ts)
limits direct imports of `os/exec`, `execution`, `isolation`, the D-Bus
client, embedded assets and the SQLite driver. Dashboard lint checks runtime
import cycles.

## Who owns state

| State | Writer and lifetime | Readers and invariants |
| --- | --- | --- |
| Settings and access | [Config loading](src/config/load.lis) resolves the path and parses a whole file. The [server](src/server/http.lis) replaces validated access on reload. | [Authorization](src/server/auth.lis) distinguishes admin, reader scopes and reporting grants. Failed reloads leave current access intact. |
| Probe results and reported jobs | [Probes](src/server/checks.lis) and [reporting](src/storage/jobs.lis) record evidence. SQLite holds history, deadlines and replay state. | [Monitoring](src/server/monitoring.lis) reads related evidence in one snapshot. Evaluate freshness after blocking reads. Observation time, receipt time and last success serve different purposes. |
| Incidents and actions | [Incident processing](src/storage/incidents.lis) and [dispatch](src/storage/actions.lis) persist transitions and intended effects. | The [action worker](src/server/actions.lis) claims work and records outcomes. Keep notification retry and automation recovery rules distinct. Reading actions cannot trigger delivery. |
| Monitor progress | [Readiness](src/server/readiness.lis) samples storage and tracks evaluation and probe deadlines in memory. | Requests read published progress. The [observer sender](src/server/observer.lis) cannot turn one sample into repeated evidence. |
| Local checks and delivery | The [supervisor](src/isolation/supervisor.lis) reconciles the [journal](src/execution/journal.lis) before admitting a new run. Retired run, unit and task-trigger identities stay reserved. | The [outbox](src/execution/outbox.lis) and [reporting queue](src/storage/queue.lis) retain pending evidence. Retrying delivery must never rerun the check. |
| Browser session | [Live polling](web/live.tsx) owns cancellation and refresh timing. Each page owns its view and navigation. | [Connection policy](web/connection.ts) checks responses and computes backoff and freshness. Validate payloads and identity bindings before updating the view. Preserve [selection and focus](web/selection.ts) across refreshes. |

## Design decisions

### Serve one monitoring contract

Vigilo is API-first. Design the documented monitoring contract before
building a view. An authorized external client must be able to reconstruct
every monitoring view from the public API alone.

[Routes and response types](src/server/api.lis) feed the
[OpenAPI generator](tools/openapi.go) and the [published schema](site/public/openapi.json).
Keep HTML routes separate. Server-rendered pages share application reads
with the API. Browser views use the public API, validate untrusted data
and handle loss of access. The server decides health and permissions.

The dashboard builds from [web](web) through [the bundler](tools/build-web.ts)
into [embedded assets](assets). Shared controls and [styles](web/styles.css)
belong to the dashboard. The [documentation site](site/CONTRIBUTING.md)
has a separate build and theme. It consumes the published API and tested
examples without adding a runtime dependency to the monitor.

### Keep browser reads independent of rendering

The [loader](web/connection.ts) checks cancellation before and after I/O.
On a readiness 403, Overview clears protected diagnostics and keeps
showing checks. The [Checks requests](web/check-api.ts) let a poll
distinguish removal from a failed read. Following a history cursor
requires a page. The [history merge](web/history.ts) has a separate
limit for samples retained across pages. [Resources](web/resource-api.ts)
reads the list first and fetches history only for a selected entry.
The source, scope and time window must match before the view updates.

[Check summaries](web/model.ts), [source snapshots](web/source.ts) and
[incident reads](web/incident-api.ts) validate data before a page commits
it. [Report evidence](web/report.ts) has the same rules in detail,
history, and **Source reports**. Count stale checks separately from their last
outcomes. A failed check can also be stale.

The [browser dependency test](tests/web/architecture.test.ts) follows
runtime imports. Keep views out of data and request code. Tables share
[selection and focus](web/selection.ts) without importing another page's
inventory.

### Keep execution separate from reporting

[Source plans](nix/plan.nix) and [local declarations](src/config/plan.lis)
describe inputs and expectations. The [NixOS module](nix/module.nix)
renders settings and supplies runtime credentials. A reporting source
can publish a result without installing a collector. Only explicit local
configuration authorizes the launcher. Keep tokens out of script inputs
and execution details out of server policy.

### Test at the boundary that owns the decision

Exercise pure decisions and SQLite transitions with fixed inputs in
Lisette. Use [DOM tests](tests/web) for browser state and [integration
tests](tests) for process boundaries, API contracts and HTML parity.
Use [Chromium tests](tests/browser) for layout, keyboard focus, text selection
and touch input in the embedded dashboard.
Use [module evaluation](nix/checks-test.nix) for declaration errors and
VM tests for real systemd, isolation, storage and network behavior. See
[Contributing](CONTRIBUTING.md) for the commands.
