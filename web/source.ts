import { type Decoded, bool, exact, nullable, ordered, record, reportId, timestamp } from "./guards";
import { type Report, SERVER_SOURCE, isCollector, isReport } from "./report";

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
    const { id, last_report_at_ms: received, checks } = row;
    if (id === SERVER_SOURCE || (!checks.length && received !== null)) return false;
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

export function needsAttention(check: ExpectedCheck) {
  return check.missing || check.stale || matches(check, "failures");
}

export function sourceRows(source: Source, search: string, filter: SourceFilter) {
  const match = source.id.includes(search);
  const rows = source.checks.filter((check) => (match || check.id.includes(search)) && matches(check, filter));
  if (!rows.length && (source.checks.length || !match || filter !== "all")) return;
  return rows.sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)));
}
