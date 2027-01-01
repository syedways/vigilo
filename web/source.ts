import { type Decoded, bool, exact, nullable, ordered, record, reportId, timestamp } from "./guards";
import { type Report, SERVER_SOURCE, isCollector, isReport } from "./report";

function instant(value: unknown): value is number | null {
  return value === null || (timestamp(value) && value > 0);
}

const checkFields = exact({
  id: reportId,
  collector: nullable(isCollector),
  latest: nullable(record),
  received_at_ms: instant,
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
export type ExpectedCheck = Decoded<typeof checkFields> & { latest: Report | null };
export type Source = Omit<Decoded<typeof sourceFields>, "checks"> & { checks: ExpectedCheck[] };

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
    const { id, checks } = row;
    if (id === SERVER_SOURCE) return false;
    let last = 0;
    const expected = (check: unknown): check is ExpectedCheck => {
      if (!checkFields(check)) return false;
      const {
        id: name,
        latest,
        collector,
        received_at_ms: received,
        processed_at_ms: processed,
        last_success_at_ms: success,
        report_due_at_ms: reportDue,
        success_due_at_ms: successDue,
      } = check;
      if (ids.has(name) || (received !== null && received > processed)) return false;
      last = Math.max(last, received ?? 0);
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
    return ordered(checks, expected, (check) => check.id) && (last || null) === row.last_report_at_ms;
  }
  return ordered(value.sources, source, (row) => row.id);
}

// the initial HTML identifies the source, and the first API snapshot also binds the collector.
export interface SourceBinding {
  source: string;
  collector?: ExpectedCheck["collector"];
}

// removed checks keep their registrations even while absent from the inventory.
export function sourceBindings(previous: ReadonlyMap<string, SourceBinding>, sources: readonly Source[]) {
  const next = new Map(previous);
  for (const source of sources) {
    for (const { id, collector } of source.checks) {
      const known = previous.get(id);
      if (known && (known.source !== source.id || (known.collector !== undefined && known.collector !== collector)))
        throw new Error("Reported check identity changed");
      next.set(id, { source: source.id, collector });
    }
  }
  return next;
}

export type SourceFilter = "all" | "failures" | "missing" | "stale";
export function matches(check: ExpectedCheck, filter: SourceFilter) {
  if (filter === "all") return true;
  if (filter !== "failures") return check[filter];
  const outcome = check.latest?.outcome;
  return outcome === "failure" || outcome === "unhealthy" || outcome === "unavailable";
}

function priority(failing: boolean, overdue: boolean) {
  return failing ? 0 : overdue ? 1 : 2;
}

function checkRank(check: ExpectedCheck, search: string) {
  if (check.id === search) return -1;
  return priority(matches(check, "failures"), check.missing || check.stale);
}

function sourceRows(source: Source, search: string, filter: SourceFilter) {
  const match = source.id.includes(search);
  const rows = source.checks.filter((check) => (match || check.id.includes(search)) && matches(check, filter));
  if (!rows.length && (source.checks.length || !match || filter !== "all")) return;
  return rows.sort((a, b) => checkRank(a, search) - checkRank(b, search));
}

export function reportCounts(rows: ExpectedCheck[]) {
  const counts = { all: rows.length, failures: 0, missing: 0, stale: 0 };
  for (const check of rows) {
    if (matches(check, "failures")) counts.failures++;
    if (check.missing) counts.missing++;
    if (check.stale) counts.stale++;
  }
  return counts;
}

export function reportGroups(sources: Source[], query: string, filter: SourceFilter, selected?: string) {
  const search = query.trim().toLowerCase();
  const groups = [];
  for (const source of sources) {
    if (selected && source.id !== selected) continue;
    const rows = sourceRows(source, search, filter);
    if (!rows) continue;
    const counts = reportCounts(source.checks);
    // An inbound check or source link can also match dozens of similar names.
    const exact = source.id === search || rows[0]?.id === search;
    const rank = exact ? -1 : priority(counts.failures > 0, counts.missing + counts.stale > 0);
    groups.push({ source, rows, counts, rank, exact });
  }
  return groups.sort((a, b) => a.rank - b.rank);
}
