import { identity, nonnegative, onlyFields, ordered, record, timestamp, type Tone } from "./model";

const STORAGE_STATES = ["unused", "failed", "stale", "writable"] as const;
export type StorageReadiness = (typeof STORAGE_STATES)[number];

const ATTEMPT_OUTCOMES = ["sent", "retryable_error", "permanent_error", "interrupted"] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

export interface ActionHealth {
  pending_notifications: number;
  pending_automations: number;
  last_attempt_at_ms: number | null;
  last_attempt_outcome: AttemptOutcome | null;
}

export interface Readiness {
  ready: boolean;
  captured_at_ms: number;
  storage: StorageReadiness;
  sampled_at_ms: number | null;
  active_probes: number;
  overdue_probes: string[];
  last_evaluation_at_ms: number | null;
  evaluation_overdue: boolean;
  overdue_reports: number | null;
  dry_run: boolean;
  actions: ActionHealth | null;
}

const READINESS_FIELDS = [
  "ready",
  "captured_at_ms",
  "storage",
  "sampled_at_ms",
  "active_probes",
  "overdue_probes",
  "last_evaluation_at_ms",
  "evaluation_overdue",
  "overdue_reports",
  "dry_run",
  "actions",
];

const ACTION_HEALTH_FIELDS = [
  "pending_notifications",
  "pending_automations",
  "last_attempt_at_ms",
  "last_attempt_outcome",
];

function isStorage(value: unknown): value is StorageReadiness {
  return typeof value === "string" && STORAGE_STATES.some((s) => s === value);
}

function isAttemptOutcome(value: unknown): value is AttemptOutcome {
  return typeof value === "string" && ATTEMPT_OUTCOMES.some((o) => o === value);
}

function isActionHealth(value: unknown): value is ActionHealth {
  if (!record(value) || !onlyFields(value, ACTION_HEALTH_FIELDS)) return false;
  const { pending_notifications, pending_automations, last_attempt_at_ms, last_attempt_outcome } = value;
  return (
    nonnegative(pending_notifications) &&
    nonnegative(pending_automations) &&
    ((last_attempt_at_ms === null && last_attempt_outcome === null) ||
      (timestamp(last_attempt_at_ms) && isAttemptOutcome(last_attempt_outcome)))
  );
}

export function isReadiness(value: unknown): value is Readiness {
  if (!record(value) || !onlyFields(value, READINESS_FIELDS)) return false;
  const {
    ready,
    captured_at_ms,
    storage,
    sampled_at_ms,
    active_probes,
    overdue_probes,
    last_evaluation_at_ms,
    evaluation_overdue,
    overdue_reports,
    dry_run,
    actions,
  } = value;
  if (
    typeof ready !== "boolean" ||
    !timestamp(captured_at_ms) ||
    !isStorage(storage) ||
    (sampled_at_ms !== null && !timestamp(sampled_at_ms)) ||
    !nonnegative(active_probes) ||
    !ordered(overdue_probes, identity, (id) => id) ||
    overdue_probes.length > active_probes ||
    (last_evaluation_at_ms !== null && !timestamp(last_evaluation_at_ms)) ||
    typeof evaluation_overdue !== "boolean" ||
    (last_evaluation_at_ms === null && evaluation_overdue) ||
    (overdue_reports !== null && !nonnegative(overdue_reports)) ||
    typeof dry_run !== "boolean" ||
    (actions !== null && !isActionHealth(actions))
  )
    return false;
  if (storage === "unused") {
    return (
      ready &&
      sampled_at_ms === null &&
      overdue_reports === null &&
      actions === null &&
      active_probes === 0 &&
      overdue_probes.length === 0 &&
      last_evaluation_at_ms === null &&
      !evaluation_overdue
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
