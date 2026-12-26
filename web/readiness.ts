import { identity, nonnegative, ordered, timestamp, type Tone } from "./model";
import { type Decoded, bool, exact, isAttemptOutcome, maybeTime, nullable } from "./guards";

const isStorage = (v: unknown) => v === "unused" || v === "failed" || v === "stale" || v === "writable";
export type StorageReadiness = Decoded<typeof isStorage>;
export type AttemptOutcome = Decoded<typeof isAttemptOutcome>;

const actionHealth = exact({
  pending_notifications: nonnegative,
  pending_automations: nonnegative,
  last_attempt_at_ms: maybeTime,
  last_attempt_outcome: nullable(isAttemptOutcome),
});
export type ActionHealth = Decoded<typeof actionHealth>;

function isActionHealth(value: unknown): value is ActionHealth {
  return actionHealth(value) && (value.last_attempt_at_ms === null) === (value.last_attempt_outcome === null);
}

const readiness = exact({
  ready: bool,
  captured_at_ms: timestamp,
  storage: isStorage,
  sampled_at_ms: maybeTime,
  active_probes: nonnegative,
  overdue_probes: (value) => ordered(value, identity, (id) => id),
  last_evaluation_at_ms: maybeTime,
  evaluation_overdue: bool,
  overdue_reports: nullable(nonnegative),
  dry_run: bool,
  actions: nullable(isActionHealth),
});
export type Readiness = Decoded<typeof readiness>;

export function isReadiness(value: unknown): value is Readiness {
  if (!readiness(value)) return false;
  const {
    ready,
    storage,
    sampled_at_ms,
    active_probes,
    overdue_probes,
    last_evaluation_at_ms,
    evaluation_overdue,
    overdue_reports,
    actions,
  } = value;
  if (overdue_probes.length > active_probes || (last_evaluation_at_ms === null && evaluation_overdue)) return false;
  if (storage === "unused") {
    return (
      ready &&
      sampled_at_ms === null &&
      overdue_reports === null &&
      actions === null &&
      active_probes === 0 &&
      last_evaluation_at_ms === null
    );
  }
  if (sampled_at_ms === null) return false;
  if (storage === "failed") return !ready && overdue_reports === null && actions === null;
  if (overdue_reports === null || actions === null) return false;
  if (storage === "stale") return !ready;
  return ready === (overdue_probes.length === 0 && !evaluation_overdue && overdue_reports === 0);
}

function countLabel(count: number, singular: string, plural: string) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function storageLabel(storage: StorageReadiness) {
  return storage.charAt(0).toUpperCase() + storage.slice(1);
}

export function storageTone(storage: StorageReadiness): Tone | undefined {
  return storage === "failed" || storage === "stale" ? "bad" : undefined;
}

export function attemptOutcomeLabel(outcome: AttemptOutcome) {
  return outcome.charAt(0).toUpperCase() + outcome.slice(1).replaceAll("_", " ");
}

export function attemptOutcomeTone(outcome: AttemptOutcome): Tone | undefined {
  if (outcome === "permanent_error") return "bad";
  if (outcome === "retryable_error" || outcome === "interrupted") return "warn";
  return undefined;
}

export function pendingActionsLabel(actions: ActionHealth) {
  return `${countLabel(actions.pending_notifications, "notification", "notifications")}, ${countLabel(actions.pending_automations, "automation", "automations")}`;
}

export function readinessSummary(status: Readiness) {
  const parts: string[] = [];
  if (!status.ready) {
    if (status.storage === "failed") parts.push("Storage failed");
    else if (status.storage === "stale") parts.push("Storage stale");
    if (status.overdue_probes.length)
      parts.push(countLabel(status.overdue_probes.length, "overdue probe", "overdue probes"));
    if (status.evaluation_overdue) parts.push("Report evaluation overdue");
    if (status.overdue_reports) parts.push(countLabel(status.overdue_reports, "overdue report", "overdue reports"));
  } else if (status.storage === "unused") {
    parts.push("Storage unused");
  } else {
    parts.push("Storage writable", countLabel(status.active_probes, "active probe", "active probes"));
  }
  if (status.actions) {
    const pending = status.actions.pending_notifications + status.actions.pending_automations;
    if (pending > 0) parts.push(countLabel(pending, "pending action", "pending actions"));
    if (status.actions.last_attempt_outcome && status.actions.last_attempt_outcome !== "sent") {
      parts.push("Last delivery " + attemptOutcomeLabel(status.actions.last_attempt_outcome).toLowerCase());
    }
  }
  return parts.join(" · ");
}
