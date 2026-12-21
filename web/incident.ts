import { type CheckInfo, identity, cursor, record, timestamp, nonnegative, statusCode } from "./model";

type Guard<T> = (value: unknown) => value is T;
export type Decoded<G> = G extends Guard<infer T> ? T : never;

export function shape<T>(fields: { [K in keyof T]: Guard<T[K]> }): Guard<T> {
  return (value): value is T => {
    if (!record(value)) return false;
    for (const key in fields) if (!fields[key](value[key])) return false;
    return true;
  };
}

export function list<T>(valid: Guard<T>): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(valid);
}

export function nullable<T>(valid: Guard<T>): Guard<T | null> {
  return (value): value is T | null => value === null || valid(value);
}

export const text = (value: unknown) => typeof value === "string";
export const positive = (value: unknown): value is number => nonnegative(value) && value > 0;

export const maybeText = nullable(text);
export const maybeStatus = nullable(statusCode);
export const maybeTime = nullable(timestamp);
export const evidenceFields = {
  source: text,
  reason: maybeText,
  status_code: maybeStatus,
  detail: maybeText,
  suppressed_by: maybeText,
  silenced_by: maybeText,
  consecutive_failures: nonnegative,
  consecutive_successes: nonnegative,
};
export const isIncident = shape({
  ...evidenceFields,
  id: positive,
  check_id: identity,
  check_name: text,
  state: (v): v is "firing" | "recovered" => v === "firing" || v === "recovered",
  opened_at_ms: timestamp,
  recovered_at_ms: maybeTime,
  last_success_at_ms: maybeTime,
  last_evidence_at_ms: timestamp,
  next_reminder_at_ms: maybeTime,
});
export const isIncidents = shape({ incidents: list(isIncident), next_cursor: cursor });
export type Incident = Decoded<typeof isIncident>;
export function incidentTitle(item: Incident) {
  return "#" + item.id + " · " + item.check_name;
}

export function validateOverview(inventory: CheckInfo[], firing: Decoded<typeof isIncidents>) {
  const checks = new Map(inventory.map((check) => [check.id, check.name]));
  const { incidents, next_cursor } = firing;
  // a removed check can still have a stored incident under its id.
  if (
    checks.size !== inventory.length ||
    incidents.length > 3 ||
    (next_cursor && incidents.length !== 3) ||
    new Set(incidents.map((item) => item.check_id)).size !== incidents.length ||
    incidents.some(
      (item, index) =>
        item.state !== "firing" ||
        item.recovered_at_ms !== null ||
        item.check_name !== (checks.get(item.check_id) ?? item.check_id) ||
        (index > 0 && incidents[index - 1]!.id <= item.id),
    )
  )
    throw new Error("Invalid firing incidents");
}
