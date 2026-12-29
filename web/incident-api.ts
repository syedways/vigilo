import type { Load } from "./live";
import { cursor, identity, nonnegative, timestamp } from "./model";
import { type Incident, parentKey, isIncident, isIncidents, evidenceFields } from "./incident";
import {
  type Decoded,
  bool,
  exact,
  isAttemptOutcome,
  list,
  shape,
  nullable,
  positive,
  text,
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
const isTransitions = shape({ transitions: list(isTransition), next_cursor: cursor });
const isNotifications = shape({ notifications: list(isNotification), next_cursor: cursor });
const isAutomations = shape({ automations: list(isAutomation), next_cursor: cursor });
const isAttempts = shape({ notification: isNotification, attempts: list(isAttempt), next_cursor: (v) => v === null });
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

function requireUniqueIds(ids: (number | string)[]) {
  if (new Set(ids).size !== ids.length) invalidSnapshot();
}

function requireSameIncident(original: Incident, item: Incident) {
  if (parentKey(original) !== parentKey(item)) invalidSnapshot();
}

function scheduleChanged(item: Incident, current: Incident) {
  requireSameIncident(item, current);
  return current.state !== item.state || current.next_reminder_at_ms !== item.next_reminder_at_ms;
}

async function readDetail(load: Load, selected: number, params: URLSearchParams, visible: Map<number, Incident>) {
  const path = "/api/v1/incidents/" + selected;
  const item = visible.get(selected) ?? (await load(path, isIncident));
  if (item.id !== selected) invalidSnapshot();
  const [
    { transitions, next_cursor: nextTransitions },
    { notifications, next_cursor: nextNotifications },
    { automations, next_cursor: nextAutomations },
  ] = await Promise.all([
    load(path + "/transitions" + query({ cursor: params.get("transition_cursor") }), isTransitions),
    load("/api/v1/notifications" + query({ incident: selected, cursor: params.get("notif_cursor") }), isNotifications),
    load("/api/v1/automations" + query({ incident: selected, cursor: params.get("automation_cursor") }), isAutomations),
  ]);
  if (notifications.some((n) => n.attempt_count > n.max_attempts || n.max_attempts > 20)) invalidSnapshot();
  requireUniqueIds(automations.map((row) => row.automation));
  if (transitions.some((step) => step.source !== item.source)) invalidSnapshot();
  for (const rows of [transitions, notifications, automations]) {
    requireUniqueIds(rows.map((row) => row.id));
    if (rows.some((row) => row.incident_id !== selected || row.check_id !== item.check_id)) invalidSnapshot();
  }
  return { item, transitions, notifications, automations, nextTransitions, nextNotifications, nextAutomations };
}

async function incidentPage(load: Load, params: URLSearchParams, filter: string | null) {
  const check = params.get("check");
  const path = "/api/v1/incidents" + query({ state: filter, check, cursor: params.get("cursor") });
  const data = await load(path, isIncidents);
  requireUniqueIds(data.incidents.map((row) => row.id));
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
  const remaining = new Map<string, number>();
  let total = 0;
  for (const [key, count] of Object.entries(counts)) {
    if (key.startsWith("automation_") !== (prefix === "automation_")) continue;
    remaining.set(key, count);
    total += count;
  }
  if (next ? total <= rows.length : !cursor && total !== rows.length) return false;
  for (const row of rows) {
    const key = prefix + (row.status === "in_flight" ? "pending" : row.status);
    const count = remaining.get(key);
    if (!count) return false;
    remaining.set(key, count - 1);
  }
  return true;
}

export type Detail = Awaited<ReturnType<typeof readDetail>>;

async function incidentChanged(load: Load, { item, transitions, notifications, automations }: Detail) {
  if (item.state !== "firing") return false;
  if (
    transitions.some((step) => step.to_state === "recovered") ||
    notifications.some((n) => n.event_kind === "recover")
  )
    return true;

  // restart or rescheduling can leave canceled actions and old reminders in history.
  const due = item.next_reminder_at_ms;
  const dispatched = due != null && notifications.some((n) => n.event_kind === "reminder" && n.created_at_ms >= due);
  const canceled =
    automations.some((a) => a.status === "abandoned") ||
    notifications.some((n) => n.suppression_reason === "superseded");
  if (!dispatched && !canceled) return false;
  return scheduleChanged(item, await load("/api/v1/incidents/" + item.id, isIncident));
}

export async function snapshot(load: Load, params: URLSearchParams, pinned: number) {
  const notificationCursor = params.get("notif_cursor");
  const automationCursor = params.get("automation_cursor");
  // recovery or action completion can commit between the list and history reads.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [lists, { silences }] = await Promise.all([
      incidentLists(load, params),
      load("/api/v1/silences", isSilences),
    ]);
    requireUniqueIds(silences.map((row) => row.id));
    const visible = byId(lists.flatMap((page) => page.incidents));
    const ids = [...visible.keys()];
    const selected = Number(params.get("incident")) || pinned || ids[0];
    const [{ summaries, dry_run }, detail] = await Promise.all([
      load("/api/v1/action-summaries" + query({ incidents: ids.join(",") }), isSummaries),
      selected ? readDetail(load, selected, params, visible) : undefined,
    ]);
    if (summaries.length !== ids.length || summaries.some((row, i) => row.incident_id !== ids[i])) {
      invalidSnapshot();
    }
    if (detail && visible.has(detail.item.id)) {
      const counts = summaries[ids.indexOf(detail.item.id)]!.counts;
      if (!countsMatchPage(counts, detail.notifications, "", notificationCursor, detail.nextNotifications)) continue;
      if (!countsMatchPage(counts, detail.automations, "automation_", automationCursor, detail.nextAutomations))
        continue;
    }
    if (detail && (await incidentChanged(load, detail))) continue;
    // an absent or partial action history can hide a recovery or a new reminder.
    // bracket the totals with one more list read, regardless of the number of rows.
    const partial =
      detail?.nextNotifications || detail?.nextAutomations || notificationCursor !== null || automationCursor !== null;
    const unchecked = summaries.filter(
      ({ incident_id, counts }) =>
        (incident_id !== selected || partial) &&
        visible.get(incident_id)?.state === "firing" &&
        Object.values(counts).some(Boolean),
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
    if (detail) visible.set(detail.item.id, detail.item);
    return { data: { lists, summaries, dry_run, detail, silences }, visible };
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
    rows.some((a, i) => a.notification_id !== n.id || a.attempt_number !== i + 1 || (i > 0 && a.id <= rows[i - 1]!.id))
  )
    invalidSnapshot();
  return rows.slice(0, n.attempt_count);
}
