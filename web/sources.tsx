/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { h, Fragment } from "preact";
import { Table, Stamp, render as draw } from "./tables";
import { listFilters } from "./controls";
import { rememberInventory } from "./inventory";
import { type FetchPage, startAfterPress, startLive } from "./live";
import { type Report, isCollector, isReport, jobDuration, ordered, record, reportId, timestamp } from "./model";
import { type Decoded, bool, exact, nullable } from "./guards";
import { localizeTimes } from "./time";

function instant(value: unknown): value is number | null {
  return value === null || (timestamp(value) && value > 0);
}

const checkFields = exact({
  id: reportId,
  collector: nullable(isCollector),
  latest: nullable(record),
  processed_at_ms: timestamp,
  last_success_at_ms: instant,
  report_due_at_ms: instant,
  success_due_at_ms: instant,
  missing: bool,
  stale: bool,
});
const sourceFields = exact({ id: reportId, last_report_at_ms: instant, checks: Array.isArray });
const sourceList = exact({ sources: Array.isArray });

// a report can only be validated in the context of its owning source and check.
type ExpectedCheck = Decoded<typeof checkFields> & { latest: Report | null };
type Source = Omit<Decoded<typeof sourceFields>, "checks"> & { checks: ExpectedCheck[] };

export function isSources(value: unknown): value is { sources: Source[] } {
  if (!sourceList(value)) return false;
  const ids = new Set<string>();
  // each check has a durable lower bound on the shared server clock reading.
  let overdue = 0;
  let upcoming = Infinity;
  function deadline(at: number | null, expired: boolean, since: number | null, processed: number) {
    if (at === null) return !expired;
    if (at <= (since ?? 0)) return false;
    if (at <= processed) return expired;
    if (expired) overdue = Math.max(overdue, at);
    else upcoming = Math.min(upcoming, at);
    return overdue < upcoming;
  }
  function source(row: unknown): row is Source {
    if (!sourceFields(row)) return false;
    const { id, last_report_at_ms: received, checks } = row;
    if (id === "server" || (!checks.length && received !== null)) return false;
    const expected = (check: unknown): check is ExpectedCheck => {
      if (!checkFields(check)) return false;
      const {
        id: name,
        latest,
        collector,
        processed_at_ms: processed,
        last_success_at_ms: success,
        report_due_at_ms: reportDue,
        success_due_at_ms: successDue,
      } = check;
      if (ids.has(name)) return false;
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
        deadline(reportDue, check.missing, latest?.observed_at_ms ?? null, processed) &&
        deadline(successDue, check.stale, success, processed)
      );
    };
    return ordered(checks, expected, (check) => check.id);
  }
  return ordered(value.sources, source, (row) => row.id);
}

function measurement(value: number, scale: number, unit: string, larger: string) {
  const exact = `${value} ${unit}`;
  return value < scale ? exact : `${Math.floor(value / scale)} ${larger} (${exact})`;
}

function evidence(report: Report) {
  if (!report.collector) {
    const duration = jobDuration(report);
    return [
      report.stage,
      report.exit_status === undefined ? null : `exit ${report.exit_status}`,
      duration && `duration ${duration}`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  const { reason, evidence: data } = report;
  if (!data) return reason;
  switch (report.collector) {
    case "systemd":
      return [
        reason !== data.active_state && reason,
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
      return data.stage === "mount" ? reason : `${data.stage} ${reason}`;
    case "host":
    case "disk":
    case "network":
    case "filesystem":
    case "temperature":
      return reason;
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
    async update(load, signal, beforeCommit) {
      const body = await load("/api/v1/sources", isSources);
      await beforeCommit(signal);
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

startAfterPress(initSources);
