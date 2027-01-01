import type { Load } from "./connection";
import { type CheckInfo, isCheckName, isFailure, matchesSource } from "./model";
import { SERVER_SOURCE } from "./report";
import {
  type Decoded,
  cursor,
  identity,
  isDiagnostic,
  list,
  maybeStatus,
  maybeTime,
  nonemptyText,
  nonnegative,
  nullable,
  positive,
  reportId,
  shape,
  text,
  timestamp,
} from "./guards";

export const evidenceFields = {
  source: reportId,
  reason: nullable(nonemptyText),
  status_code: maybeStatus,
  detail: isDiagnostic,
  suppressed_by: nullable(identity),
  silenced_by: nullable(identity),
  consecutive_failures: nonnegative,
  consecutive_successes: nonnegative,
};
const incident = shape({
  ...evidenceFields,
  id: positive,
  check_id: identity,
  check_name: text,
  state: (v) => v === "firing" || v === "recovered",
  opened_at_ms: timestamp,
  recovered_at_ms: maybeTime,
  last_success_at_ms: maybeTime,
  last_evidence_at_ms: timestamp,
  next_reminder_at_ms: maybeTime,
});
export type Incident = Decoded<typeof incident>;
export function isIncident(value: unknown): value is Incident {
  return (
    incident(value) &&
    isCheckName(value.check_name, value.check_id) &&
    (value.state === "recovered") === (value.recovered_at_ms !== null)
  );
}
export const isIncidents = shape({ incidents: list(isIncident), next_cursor: cursor });
export function incidentTitle(item: Incident) {
  return "#" + item.id + " " + item.check_name;
}

export function parentKey(item: Incident) {
  return [item.id, item.check_id, item.source, item.opened_at_ms].join(":");
}

export const OVERVIEW_INCIDENT_LIMIT = 3;

// Keep the common Overview poll small. Only a truncated preview needs another
// page to distinguish successful observations from unresolved incidents.
export async function readOpen(load: Load, limit = 100) {
  const path = "/api/v1/incidents?state=firing&limit=";
  const incidents: Incident[] = [];
  const open = new Map<string, number>();
  const seen = new Set<string>();
  let cursor = "";
  do {
    const page = await load(path + limit + (cursor && "&cursor=" + encodeURIComponent(cursor)), isIncidents);
    cursor = page.next_cursor ?? "";
    if (seen.has(cursor) || page.incidents.length > limit || (cursor && page.incidents.length !== limit))
      throw new Error("Invalid incident page");
    seen.add(cursor);
    for (const item of page.incidents) {
      if (item.state !== "firing" || open.has(item.check_id) || (incidents.at(-1)?.id ?? Infinity) <= item.id)
        throw new Error("Invalid incident page");
      open.set(item.check_id, item.id);
      incidents.push(item);
    }
    limit = 100;
  } while (cursor);
  return { incidents, open };
}

export function overviewSources(
  inventory: CheckInfo[],
  firing: { incidents: Incident[] },
  known: ReadonlyMap<string, string | null>,
  previous: readonly Incident[],
) {
  const { incidents } = firing;
  const names = new Map(inventory.map((check) => [check.id, check.name]));
  // even a removed check can have a stored incident under its id.
  const sources = new Map<string, string | null>(incidents.map((item) => [item.check_id, item.source]));
  if (
    incidents.some(
      (item) =>
        previous.some((old) => old.id === item.id && parentKey(old) !== parentKey(item)) ||
        (item.source !== SERVER_SOURCE && !reportId(item.check_id)) ||
        !isFailure(item.source, item.reason, item.status_code) ||
        !matchesSource(known.get(item.check_id), item.source) ||
        item.check_name !== (names.get(item.check_id) ?? item.check_id),
    )
  )
    throw new Error("Invalid firing incidents");
  return sources;
}
