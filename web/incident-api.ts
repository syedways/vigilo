import type { Load } from "./connection";
import { type Incident, parentKey, isIncident, evidenceFields } from "./incident";
import {
  type Decoded,
  type Guard,
  bool,
  cursor,
  exact,
  identity,
  isAttemptOutcome,
  list,
  shape,
  nonnegative,
  nullable,
  positive,
  text,
  timestamp,
  maybeText,
  maybeStatus,
  maybeTime,
} from "./guards";

const related = { id: positive, check_id: identity, incident_id: positive };
const isTransition = shape({
  ...related,
  ...evidenceFields,
  occurred_at_ms: timestamp,
  from_state: text,
  to_state: text,
});
const resultFields = {
  status_code: maybeStatus,
  duration_ms: nullable(nonnegative),
  error_code: maybeText,
  detail: maybeText,
};
const isAttempt = shape({
  ...resultFields,
  id: positive,
  duration_ms: nonnegative,
  notification_id: positive,
  attempt_number: positive,
  attempted_at_ms: timestamp,
  outcome: isAttemptOutcome,
});
const actionFields = {
  ...related,
  status: text,
  suppression_reason: maybeText,
  created_at_ms: timestamp,
  completed_at_ms: maybeTime,
};
const isNotification = shape({
  ...actionFields,
  event_id: text,
  event_kind: text,
  destination: text,
  destination_kind: text,
  attempt_count: nonnegative,
  max_attempts: positive,
  last_status_code: maybeStatus,
  last_error: maybeText,
  next_attempt_at_ms: maybeTime,
});
const isAutomation = shape({
  ...actionFields,
  ...resultFields,
  automation: text,
  kind: text,
  attempted_at_ms: maybeTime,
});
const isSilence = shape({
  id: identity,
  reason: maybeText,
  active: bool,
  expired: bool,
  starts_at_ms: maybeTime,
  ends_at_ms: timestamp,
  checks: list(text),
  groups: list(text),
});
const isCounts = exact({
  sent: nonnegative,
  pending: nonnegative,
  failed: nonnegative,
  dry_run: nonnegative,
  suppressed: nonnegative,
  automation_succeeded: nonnegative,
  automation_pending: nonnegative,
  automation_failed: nonnegative,
  automation_uncertain: nonnegative,
  automation_dry_run: nonnegative,
  automation_suppressed: nonnegative,
  automation_abandoned: nonnegative,
});
const isSummaries = shape({ dry_run: bool, summaries: list(shape({ incident_id: positive, counts: isCounts })) });

function descendingIds<T extends { id: number }>(valid: Guard<T>): Guard<T[]> {
  const matches = list(valid);
  return (value): value is T[] =>
    matches(value) && value.length <= 100 && value.every((row, i) => !i || row.id < value[i - 1]!.id);
}

export const isIncidents = shape({ incidents: descendingIds(isIncident), next_cursor: cursor });
const isTransitions = shape({ transitions: descendingIds(isTransition), next_cursor: cursor });
const isNotifications = shape({ notifications: descendingIds(isNotification), next_cursor: cursor });
const isAutomations = shape({ automations: descendingIds(isAutomation), next_cursor: cursor });
const isAttempts = shape({
  notification: isNotification,
  attempts: descendingIds(isAttempt),
  next_cursor: (v) => v === null,
});
const isSilences = shape({ silences: list(isSilence) });
export type Counts = Decoded<typeof isCounts>;
export type Notification = Decoded<typeof isNotification>;
export type Evidence = Incident | Decoded<typeof isTransition>;
export type Action = Notification | Decoded<typeof isAutomation>;
export type Result = Decoded<typeof isAttempt> | Decoded<typeof isAutomation>;

export function query(fields: Record<string, string | number | null>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value) params.set(key, String(value));
  }
  return params.size ? "?" + params.toString() : "";
}

// reject an inconsistent read before publishing any of its evidence
export function invalidSnapshot(): never {
  throw new Error("Inconsistent incident snapshot");
}

function requireUniqueIds(ids: string[]) {
  if (new Set(ids).size !== ids.length) invalidSnapshot();
}

function requireProgress(current: string | null, next: string | null) {
  if (next && next === current) invalidSnapshot();
}

function requireSameIncident(original: Incident, item: Incident) {
  if (parentKey(original) !== parentKey(item)) invalidSnapshot();
}

function scheduleChanged(item: Incident, current: Incident) {
  requireSameIncident(item, current);
  return current.state !== item.state || current.next_reminder_at_ms !== item.next_reminder_at_ms;
}

async function actionTotals(load: Load, ids: number[]) {
  const totals = await load("/api/v1/action-summaries" + query({ incidents: ids.join(",") }), isSummaries);
  if (totals.summaries.length !== ids.length || totals.summaries.some((row, i) => row.incident_id !== ids[i])) {
    invalidSnapshot();
  }
  return totals;
}

async function readSilences(load: Load) {
  const { silences } = await load("/api/v1/silences", isSilences);
  requireUniqueIds(silences.map((row) => row.id));
  return silences;
}

async function readDetail(load: Load, selected: number, params: URLSearchParams) {
  const path = "/api/v1/incidents/" + selected;
  const transitionCursor = params.get("transition_cursor");
  const notificationCursor = params.get("notif_cursor");
  const automationCursor = params.get("automation_cursor");
  const item = await load(path, isIncident);
  if (item.id !== selected) invalidSnapshot();
  const [
    check,
    silences,
    { summaries, dry_run },
    { transitions, next_cursor: nextTransitions },
    { notifications, next_cursor: nextNotifications },
    { automations, next_cursor: nextAutomations },
  ] = await Promise.all([
    load("/api/v1/checks/" + item.check_id, shape({ id: identity, group: maybeText }), 404),
    readSilences(load),
    actionTotals(load, [selected]),
    load(path + "/transitions" + query({ cursor: transitionCursor }), isTransitions),
    load("/api/v1/notifications" + query({ incident: selected, cursor: notificationCursor }), isNotifications),
    load("/api/v1/automations" + query({ incident: selected, cursor: automationCursor }), isAutomations),
  ]);
  requireProgress(transitionCursor, nextTransitions);
  requireProgress(notificationCursor, nextNotifications);
  requireProgress(automationCursor, nextAutomations);
  if (check && check.id !== item.check_id) invalidSnapshot();
  const maintenance =
    check &&
    silences.find(
      ({ active, checks, groups }) =>
        active &&
        ((!checks.length && !groups.length) ||
          checks.includes(check.id) ||
          (check.group && groups.includes(check.group))),
    )?.id;
  if (notifications.some((n) => n.attempt_count > n.max_attempts || n.max_attempts > 20)) invalidSnapshot();
  requireUniqueIds(automations.map((row) => row.automation));
  if (transitions.some((step) => step.source !== item.source)) invalidSnapshot();
  for (const rows of [transitions, notifications, automations]) {
    if (rows.some((row) => row.incident_id !== selected || row.check_id !== item.check_id)) invalidSnapshot();
  }
  const counts = summaries[0]!.counts;
  if (!countsMatchPage(counts, notifications, "", notificationCursor, nextNotifications)) return;
  if (!countsMatchPage(counts, automations, "automation_", automationCursor, nextAutomations)) return;
  if (item.state === "firing") {
    if (
      transitions.some((step) => step.to_state === "recovered") ||
      notifications.some((n) => n.event_kind === "recover")
    )
      return;

    // Restart or rescheduling can leave canceled actions and old reminders in history.
    // A paged action history can hide a recovery or a new reminder.
    const due = item.next_reminder_at_ms;
    const dispatched = due != null && notifications.some((n) => n.event_kind === "reminder" && n.created_at_ms >= due);
    const canceled =
      automations.some((a) => a.status === "abandoned") ||
      notifications.some((n) => n.suppression_reason === "superseded");
    const partial = nextNotifications || nextAutomations || notificationCursor || automationCursor;
    if ((partial || dispatched || canceled) && scheduleChanged(item, await load(path, isIncident))) return;
  }
  return {
    dry_run,
    detail: {
      item,
      removed: !check,
      maintenance,
      counts,
      transitions,
      notifications,
      automations,
      nextTransitions,
      nextNotifications,
      nextAutomations,
    },
  };
}

async function incidentPage(load: Load, params: URLSearchParams, filter: string | null) {
  const check = params.get("check");
  const cursor = params.get("cursor");
  const path = "/api/v1/incidents" + query({ state: filter, check, cursor });
  const data = await load(path, isIncidents);
  requireProgress(cursor, data.next_cursor);
  if (data.incidents.some((item) => (filter && item.state !== filter) || (check && item.check_id !== check)))
    invalidSnapshot();
  return { ...data, filter };
}

function byId(rows: Incident[]) {
  return new Map(rows.map((row) => [row.id, row]));
}

async function incidentLists(load: Load, params: URLSearchParams) {
  const cursor = params.get("cursor");
  const state = params.get("state");
  if (state || cursor) return [await incidentPage(load, params, state)];

  // read firing first so a recovery can appear twice but cannot fall between the reads.
  const firing = await incidentPage(load, params, "firing");
  const recovered = await incidentPage(load, params, "recovered");
  const recoveries = byId(recovered.incidents);
  const incidents = firing.incidents.filter((item) => {
    const recovery = recoveries.get(item.id);
    if (!recovery) return true;
    requireSameIncident(item, recovery);
    return false;
  });
  return [{ ...firing, incidents }, recovered];
}

function countsMatchPage(
  counts: Counts,
  rows: Action[],
  prefix: "" | "automation_",
  cursor: string | null,
  next: string | null,
) {
  const remaining = new Map(Object.entries(counts).filter(([key]) => key.startsWith("automation_") === !!prefix));
  let total = 0;
  for (const count of remaining.values()) total += count;
  if (next ? total <= rows.length : !cursor && total !== rows.length) return false;
  for (const row of rows) {
    const key = prefix + (row.status === "in_flight" ? "pending" : row.status);
    const count = remaining.get(key);
    if (!count) return false;
    remaining.set(key, count - 1);
  }
  return true;
}

export type Detail = NonNullable<Awaited<ReturnType<typeof readDetail>>>["detail"];

export async function snapshot(load: Load, { id: raw, params }: { id: string; params: URLSearchParams }) {
  const selected = Number(raw);
  if (raw && (!positive(selected) || String(selected) !== raw)) invalidSnapshot();
  if (!selected && (params.get("notif_cursor") || params.get("automation_cursor") || params.get("transition_cursor")))
    invalidSnapshot();

  // Recovery or action completion can commit between the incident and action reads.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (selected) {
      const data = await readDetail(load, selected, params);
      if (!data) continue;
      return { data, visible: byId([data.detail.item]) };
    }
    const [lists, silences] = await Promise.all([incidentLists(load, params), readSilences(load)]);
    const visible = byId(lists.flatMap((page) => page.incidents));
    const { summaries, dry_run } = await actionTotals(load, [...visible.keys()]);
    // Bracket open incidents' action totals with one more list read, regardless of row count.
    const unchecked = summaries.filter(
      ({ incident_id, counts }) => visible.get(incident_id)!.state === "firing" && Object.values(counts).some(Boolean),
    );
    if (unchecked.length) {
      const page = await incidentPage(load, params, lists[0]!.filter);
      const current = byId(page.incidents);
      if (
        unchecked.some(({ incident_id }) => {
          const row = current.get(incident_id);
          return !row || scheduleChanged(visible.get(incident_id)!, row);
        })
      )
        continue;
    }
    return { data: { lists, summaries, dry_run, detail: undefined, silences }, visible };
  }
  return invalidSnapshot();
}

export type Snapshot = Awaited<ReturnType<typeof snapshot>>["data"];

export function notificationKey(n: Notification) {
  return [
    n.incident_id,
    n.check_id,
    n.event_id,
    n.destination,
    n.destination_kind,
    n.event_kind,
    n.created_at_ms,
    n.max_attempts,
  ].join(":");
}

export async function readAttempts(load: Load, n: Notification) {
  // the retry budget caps attempts at 20, within a single page
  const { notification, attempts } = await load("/api/v1/notifications/" + n.id + "/attempts", isAttempts);
  const rows = attempts.toReversed();
  if (
    notification.id !== n.id ||
    notificationKey(notification) !== notificationKey(n) ||
    rows.length !== notification.attempt_count ||
    rows.length < n.attempt_count ||
    rows.length > n.max_attempts ||
    rows.some((a, i) => a.notification_id !== n.id || a.attempt_number !== i + 1)
  )
    invalidSnapshot();
  return rows.slice(0, n.attempt_count);
}
