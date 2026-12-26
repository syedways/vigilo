/** @jsxRuntime automatic */
/** @jsxImportSource preact */
import { sourceIcon, Icon, Table, Stamp, render as draw } from "./tables";
import { listFilters, rowToggle } from "./controls";
import { rememberInventory } from "./inventory";
import { countLabel, pageTitle } from "./shell";
import { type FetchPage, startLive } from "./live";
import { type Report, isCollector, isReport, ordered, record, reportId, reportEvidence, timestamp } from "./model";
import { type Decoded, bool, exact, nullable } from "./guards";
import { localizeTimes } from "./time";

function instant(value: unknown): value is number | null {
  return value === null || (timestamp(value) && value > 0);
}

const checkFields = exact({
  id: reportId,
  collector: nullable(isCollector),
  latest: nullable(record),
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
  // all flags come from one server clock reading, independent of the browser clock.
  let overdue = 0;
  let upcoming = Infinity;
  function deadline(at: number | null, expired: boolean, since: number | null) {
    if (at === null) return !expired;
    if (expired) overdue = Math.max(overdue, at);
    else upcoming = Math.min(upcoming, at);
    return at > (since ?? 0) && overdue < upcoming;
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
        deadline(reportDue, check.missing, latest?.observed_at_ms ?? null) && deadline(successDue, check.stale, success)
      );
    };
    return ordered(checks, expected, (check) => check.id);
  }
  return ordered(value.sources, source, (row) => row.id);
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
      <th scope="row" data-label="Check">
        <a href={`/checks?check=${encodeURIComponent(id)}`}>{id}</a>
        <button {...rowToggle(id, id)} />
        <span class="collector"> {collector ?? "Job"}</span>
        {check.missing && (
          <span data-tone="warn">
            Missing<span> report</span>
          </span>
        )}
        {check.stale && (
          <span data-tone="warn">
            <span>Success </span>overdue
          </span>
        )}
      </th>
      <td data-label="Outcome">
        <span
          class="pill"
          data-tone={
            matches(check, "failures")
              ? "bad"
              : latest?.outcome === "success" || latest?.outcome === "healthy"
                ? "ok"
                : undefined
          }>
          {latest?.outcome ?? (
            <span>
              No <span>current </span>result
            </span>
          )}
        </span>
      </td>
      <td data-label="Latest run">{latest?.run_id}</td>
      <td data-label="Evidence">{latest && reportEvidence(latest)}</td>
      <td data-label="Observed">
        <Stamp ms={latest?.observed_at_ms ?? null} />
      </td>
      <td data-label="Last success">
        <Stamp ms={check.last_success_at_ms} />
      </td>
      <td data-label="Report due">
        <Stamp ms={check.report_due_at_ms} />
      </td>
      <td data-label="Success due">
        <Stamp ms={check.success_due_at_ms} />
      </td>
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
          <h2 data-owner={"source:" + source.id}>
            {source.id}
            <Icon path={sourceIcon} />
          </h2>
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
      host.before(toolbar);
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
      sources = body.sources;
      render();
      pageTitle(
        doc,
        countLabel(sources.length, "reporting source") +
          " · " +
          countLabel(
            sources.reduce((sum, s) => sum + s.checks.length, 0),
            "expected check",
          ),
      );
    },
    unauthorized() {
      sources = undefined;
      toolbar.remove();
      host.replaceChildren();
    },
  });
}

if (typeof document !== "undefined") initSources();
