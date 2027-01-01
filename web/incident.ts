import { type CheckInfo, isCheckName, isFailure, matchesSource } from "./model";
import { SERVER_SOURCE } from "./report";
import {
  type Decoded,
  type Guard,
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

export function descendingIds<T extends { id: number }>(valid: Guard<T>): Guard<T[]> {
  const matches = list(valid);
  return (value): value is T[] => matches(value) && value.every((row, i) => !i || row.id < value[i - 1]!.id);
}

export const isIncidents = shape({ incidents: descendingIds(isIncident), next_cursor: cursor });
export function incidentTitle(item: Incident) {
  return "#" + item.id + " " + item.check_name;
}

export function parentKey(item: Incident) {
  return [item.id, item.check_id, item.source, item.opened_at_ms].join(":");
}

export const OVERVIEW_INCIDENT_LIMIT = 3;

export function overviewSources(
  inventory: CheckInfo[],
  firing: Decoded<typeof isIncidents>,
  known: ReadonlyMap<string, string | null>,
  previous: readonly Incident[],
) {
  const { incidents, next_cursor } = firing;
  // even a removed check can have a stored incident under its id.
  const sources = new Map<string, string | null>(incidents.map((item) => [item.check_id, item.source]));
  if (
    incidents.length > OVERVIEW_INCIDENT_LIMIT ||
    (next_cursor && incidents.length !== OVERVIEW_INCIDENT_LIMIT) ||
    sources.size !== incidents.length ||
    incidents.some(
      (item) =>
        previous.some((old) => old.id === item.id && parentKey(old) !== parentKey(item)) ||
        (item.source !== SERVER_SOURCE && !reportId(item.check_id)) ||
        !isFailure(item.source, item.reason, item.status_code) ||
        !matchesSource(known.get(item.check_id), item.source) ||
        item.state !== "firing" ||
        item.check_name !== (inventory.find((check) => check.id === item.check_id)?.name ?? item.check_id),
    )
  )
    throw new Error("Invalid firing incidents");
  return sources;
}
