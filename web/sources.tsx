/** @jsxRuntime automatic */
/** @jsxImportSource preact */
import { Table, Stamp, render as draw } from "./tables";
import { listFilters } from "./controls";
import { rememberInventory } from "./inventory";
import { type FetchPage, startLive } from "./live";
import {
  type Collector,
  type Report,
  isCollector,
  isReport,
  onlyFields,
  ordered,
  record,
  reportId,
  timestamp,
} from "./model";
import { localizeTimes } from "./time";

interface ExpectedCheck {
  id: string;
  collector: Collector | null;
  latest: Report | null;
  last_success_at_ms: number | null;
  report_due_at_ms: number | null;
  success_due_at_ms: number | null;
  missing: boolean;
  stale: boolean;
}

interface Source {
  id: string;
  last_report_at_ms: number | null;
  checks: ExpectedCheck[];
}

function instant(value: unknown): value is number | null {
  return value === null || (timestamp(value) && value > 0);
}

export function isSources(value: unknown): value is { sources: Source[] } {
  if (!record(value) || !onlyFields(value, ["sources"])) return false;
  const ids = new Set<string>();
  // all flags come from one server clock reading, independent of the browser clock.
  let overdue = 0;
  let upcoming = Infinity;
  function deadline(at: unknown, expired: unknown, since: number | null) {
    if (!instant(at) || typeof expired !== "boolean") return false;
    if (at === null) return !expired;
    if (expired) overdue = Math.max(overdue, at);
    else upcoming = Math.min(upcoming, at);
    return at > (since ?? 0) && overdue < upcoming;
  }
  function source(row: unknown): row is Source {
    if (!record(row) || !onlyFields(row, ["id", "last_report_at_ms", "checks"])) return false;
    const { id, last_report_at_ms: received, checks } = row;
    if (!reportId(id) || id === "server" || !instant(received)) return false;
    const expected = (check: unknown): check is ExpectedCheck => {
      if (
        !record(check) ||
        !onlyFields(check, [
          "id",
          "latest",
          "collector",
          "last_success_at_ms",
          "report_due_at_ms",
          "success_due_at_ms",
          "missing",
          "stale",
        ])
      )
        return false;
      const {
        id: name,
        latest,
        collector,
        last_success_at_ms: success,
        report_due_at_ms: reportDue,
        success_due_at_ms: successDue,
      } = check;
      if (!reportId(name) || ids.has(name) || !instant(success) || (collector !== null && !isCollector(collector)))
        return false;
      ids.add(name);
      if (reportDue === null && (collector !== null || successDue === null)) return false;
      if (latest === null) {
        if (success !== null) return false;
      } else {
        if (
          received === null ||
          !isReport(latest, id, name) ||
          (latest.collector ?? null) !== collector ||
          latest.observed_at_ms > received
        )
          return false;
        // delayed contact may advance the report deadline without earning success.
        if (
          success !== null &&
          (success > latest.observed_at_ms ||
            (success === latest.observed_at_ms && latest.outcome !== "success" && latest.outcome !== "healthy"))
        )
          return false;
      }
      return (
        deadline(reportDue, check.missing, latest?.observed_at_ms ?? null) && deadline(successDue, check.stale, success)
      );
    };
    return ordered(checks, expected, (check) => check.id) && (checks.length > 0 || received === null);
  }
  return ordered(value.sources, source, (row) => row.id);
}

function measurement(value: number, scale: number, unit: string, larger: string) {
  const exact = `${value} ${unit}`;
  return value < scale ? exact : `${Math.floor(value / scale)} ${larger} (${exact})`;
}

function evidence(report: Report) {
  if (!report.collector)
    return [report.stage, report.exit_status === undefined ? null : `exit ${report.exit_status}`]
      .filter(Boolean)
      .join(" ");
  const { reason, evidence: data } = report;
  if (!data) return reason;
  switch (report.collector) {
    case "systemd":
      return [
        reason,
        data.load_state,
        data.active_state,
        data.result,
        data.cpu_usage_ms !== undefined && `CPU time ${measurement(Number(data.cpu_usage_ms), 1000, "ms", "s")}`,
        data.memory_current_bytes !== undefined &&
          `memory ${measurement(Number(data.memory_current_bytes), 1048576, "B", "MiB")}`,
      ]
        .filter(Boolean)
        .join(" ");
    case "file":
      return data.modified_at_ms === undefined ? reason : `${reason} modified ${data.modified_at_ms} ms`;
    case "mount":
      return [data.stage, reason].join(" ");
  }
}

function needsAttention(check: ExpectedCheck) {
  return check.missing || check.stale || matches(check, "failures");
}

function checkRow(check: ExpectedCheck, hidden: boolean) {
  const { id, latest, collector } = check;
  return (
    <tr
      key={id}
      data-check-id={id}
      data-owner={"check:" + id}
      data-version={latest && [latest.source, latest.run_id, new Date(latest.observed_at_ms).toISOString()].join(":")}
      hidden={hidden}>
      <th scope="row">
        <a href={`/checks?check=${encodeURIComponent(id)}`}>{id}</a>
        <span> {collector ?? "Job"}</span>
        {check.missing && <div data-tone="warn">Missing report</div>}
        {check.stale && <div data-tone="warn">Success overdue</div>}
      </th>
      <td>{latest?.outcome ?? "No current result"}</td>
      <td>{latest?.run_id}</td>
      <td>{latest && evidence(latest)}</td>
      <td>{<Stamp ms={latest?.observed_at_ms ?? null} />}</td>
      <td>{<Stamp ms={check.last_success_at_ms} />}</td>
      <td>{<Stamp ms={check.report_due_at_ms} />}</td>
      <td>{<Stamp ms={check.success_due_at_ms} />}</td>
    </tr>
  );
}

type Filter = "all" | "failures" | "missing" | "stale";
function matches(check: ExpectedCheck, filter: Filter) {
  if (filter === "all") return true;
  if (filter !== "failures") return check[filter];
  const outcome = check.latest?.outcome;
  return outcome === "failure" || outcome === "unhealthy" || outcome === "unavailable";
}

export function initSources(doc: Document = document, fetchFn: FetchPage = fetch) {
  const host = doc.querySelector<HTMLElement>("[data-vigilo-sources]");
  if (!host) return;
  localizeTimes(host);
  let mounted = false;
  let sources: Source[] | undefined;
  const expanded = new Set<string>();
  function render() {
    if (!sources || !host) return;
    const { restore } = rememberInventory(doc, host, "#source-search");
    const groups = [];
    const { query, filter } = state;
    const search = query.trim().toLowerCase();
    for (const source of sources) {
      const match = source.id.includes(search);
      const rows = source.checks.filter((check) => (match || check.id.includes(search)) && matches(check, filter));
      if (!rows.length && (source.checks.length || !match || filter !== "all")) continue;
      groups.push(
        <section key={source.id} data-source={source.id}>
          <h2 data-owner={"source:" + source.id}>{source.id}</h2>
          {rows.length ? (
            <>
              <div data-owner={"delivery:" + source.id}>
                Last delivery{" "}
                {source.last_report_at_ms === null ? "Never seen" : <Stamp ms={source.last_report_at_ms} />}
              </div>
              <Table
                id={source.id}
                rows={rows.sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)))}
                attention={needsAttention}
                row={checkRow}
                expanded={expanded}
                refresh={render}
                focus={"source:" + source.id}
                columns={[
                  "Check",
                  "Outcome",
                  "Latest run",
                  "Evidence",
                  "Observed",
                  "Last success",
                  "Report due",
                  "Success due",
                ]}
              />
            </>
          ) : (
            <p>No expected checks.</p>
          )}
        </section>,
      );
    }
    if (!groups.length)
      groups.push(<p>{sources.length ? "No sources match the active filter." : "No sources configured."}</p>);
    const scroll = new Map<string, number>();
    for (const section of host.querySelectorAll<HTMLElement>("section[data-source]")) {
      const left = section.querySelector(".table-scroll")?.scrollLeft;
      if (left) scroll.set(section.dataset.source!, left);
    }
    if (!mounted) {
      host.replaceChildren();
      mounted = true;
    }
    draw(groups, host);
    restore();
    for (const [id, left] of scroll) {
      const table = host.querySelector(`[data-source="${id}"] .table-scroll`);
      if (table) table.scrollLeft = left;
    }
  }

  const { state, toolbar, popstate } = listFilters<Filter>(
    doc,
    {
      id: "source-search",
      label: "Search sources and checks",
      placeholder: "Filter by source or check ID",
      groupLabel: "Filter reported checks",
      options: [
        ["all", "All"],
        ["failures", "Failures"],
        ["missing", "Missing reports"],
        ["stale", "Overdue successes"],
      ],
    },
    render,
  );
  return startLive(doc, fetchFn, {
    popstate,
    async update(load, signal) {
      const body = await load("/api/v1/sources", isSources);
      signal.throwIfAborted();
      if (!sources) host.before(toolbar);
      sources = body.sources;
      render();
    },
    unauthorized() {
      sources = undefined;
      toolbar.remove();
      host.replaceChildren();
    },
  });
}

if (typeof document !== "undefined") initSources();
