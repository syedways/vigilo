import { identity, nonnegative, record, timestamp } from "./guards";

export const SERVER_SOURCE = "server";
const collectors = ["systemd", "file", "mount", "script"] as const;
export type Collector = (typeof collectors)[number];

type Job = { collector?: never; outcome: "success" | "failure" | "skipped"; stage?: string; exit_status?: number };
type Observation =
  | { collector: Collector; outcome: "unavailable"; evidence: null }
  | { collector: "script"; outcome: "healthy" | "unhealthy"; evidence: null }
  | {
      collector: Exclude<Collector, "script">;
      outcome: "healthy" | "unhealthy";
      evidence: Record<string, string | number>;
    };

export type Report = { source: string; check: string; run_id: string; observed_at_ms: number } & (
  Job | (Observation & { reason: string })
);

const reportFields = ["check", "source", "run_id", "observed_at_ms", "outcome"];
const jobFields = /* @__PURE__ */ reportFields.concat("stage", "exit_status");
const localFields = /* @__PURE__ */ reportFields.concat("collector", "reason", "evidence");

function onlyFields(value: Record<string, unknown>, fields: readonly string[]) {
  return Object.keys(value).every((key) => fields.includes(key));
}

export function isCollector(value: unknown): value is Collector {
  return (collectors as readonly unknown[]).includes(value);
}

export function isReport(result: unknown, source: string, id: string): result is Report {
  if (
    !record(result) ||
    result.source !== source ||
    result.check !== id ||
    !timestamp(result.observed_at_ms) ||
    result.observed_at_ms <= 0 ||
    typeof result.run_id !== "string" ||
    !/^[a-zA-Z0-9_.-]{1,128}$/.test(result.run_id)
  )
    return false;
  const { outcome, collector, reason: cause, evidence } = result;
  const job = collector === undefined;
  if (!onlyFields(result, job ? jobFields : localFields)) return false;
  if (job) {
    const { stage, exit_status } = result;
    if (
      (stage !== undefined && (!identity(stage) || stage.length > 64)) ||
      (exit_status !== undefined && (!nonnegative(exit_status) || exit_status > 255))
    )
      return false;
    return outcome === "success" || outcome === "failure" || outcome === "skipped";
  }
  if (!identity(cause) || !isCollector(collector)) return false;
  if (outcome === "unavailable")
    return (
      evidence === null &&
      (cause === "timeout" ||
        cause === "invalid_evidence" ||
        (collector === "script"
          ? /^(unobserved|refused|interrupted|uncertain)$/.test(cause)
          : cause === "query_failed"))
    );
  if (outcome !== "healthy" && outcome !== "unhealthy") return false;
  if (collector === "script") return evidence === null && cause === (outcome === "healthy" ? "passed" : "failed");
  return record(evidence) && matchesEvidence(collector, outcome === "healthy", cause, evidence, result.observed_at_ms);
}

function matchesUnit(healthy: boolean, cause: string, unit: Record<string, unknown>) {
  const { load_state, active_state, result, service_type, start_monotonic_us } = unit;
  if (
    !identity(load_state) ||
    !identity(active_state) ||
    !/^(active|inactive|failed|activating|deactivating|reloading|refreshing|maintenance)$/.test(active_state)
  )
    return false;
  if (load_state !== "loaded") {
    if (healthy || !onlyFields(unit, ["load_state", "active_state"])) return false;
    if (load_state === "not-found") return cause === "missing";
    return cause === "not_loaded" && /^(bad-setting|error|masked|merged|stub)$/.test(load_state);
  }
  const service = service_type !== undefined;
  if (!identity(result)) return false;
  if (service) {
    if (
      !onlyFields(unit, [
        "load_state",
        "active_state",
        "result",
        "service_type",
        "start_monotonic_us",
        "cpu_usage_ms",
        "memory_current_bytes",
      ]) ||
      [unit.cpu_usage_ms, unit.memory_current_bytes].some((value) => value !== undefined && !nonnegative(value)) ||
      !identity(service_type) ||
      !/^(simple|forking|oneshot|dbus|notify|notify-reload|idle|exec)$/.test(service_type) ||
      typeof start_monotonic_us !== "number" ||
      !Number.isInteger(start_monotonic_us) ||
      start_monotonic_us < 0 ||
      start_monotonic_us > 2 ** 64 ||
      !/^(success|resources|start-limit-hit|protocol|timeout|exit-code|signal|core-dump|watchdog|oom-kill|exec-condition)$/.test(
        result,
      )
    )
      return false;
  } else if (
    !onlyFields(unit, ["load_state", "active_state", "result"]) ||
    !/^(success|resources|start-limit-hit)$/.test(result)
  )
    return false;
  if (active_state === "failed") return !healthy && cause === "failed";
  if (cause === "active") return healthy && active_state === "active";
  if (cause === "unexpected_state") return !healthy && active_state !== "active";
  if (!service) return false;
  if (cause === "idle") return healthy && active_state === "inactive" && result === "success";
  if (service_type !== "oneshot") return !healthy && cause === "wrong_type";
  if (active_state !== "active" && active_state !== "inactive") return false;
  if (result !== "success") return !healthy && cause === "failed";
  return start_monotonic_us === 0 ? !healthy && cause === "never_started" : healthy && cause === "completed";
}

function matchesEvidence(
  collector: Exclude<Collector, "script">,
  healthy: boolean,
  cause: string,
  evidence: Record<string, unknown>,
  at: number,
) {
  const { stage, modified_at_ms } = evidence;
  switch (collector) {
    case "systemd":
      return matchesUnit(healthy, cause, evidence);
    case "file":
      return (
        onlyFields(evidence, ["stage", "modified_at_ms"]) &&
        stage === "file" &&
        (healthy ? /^(present|absent)$/ : /^(missing|stale|unexpected_entry|wrong_type|unsafe_path)$/).test(cause) &&
        (cause === "present" || cause === "stale"
          ? typeof modified_at_ms === "number" &&
            Number.isInteger(modified_at_ms) &&
            Math.abs(modified_at_ms) <= 2 ** 63 &&
            (cause !== "stale" || modified_at_ms <= at)
          : modified_at_ms === undefined)
      );
    case "mount":
      if (!onlyFields(evidence, ["stage"])) return false;
      if (healthy) return stage === "mount" && cause === "mounted";
      if (stage === "access") return cause === "not_writable";
      if (/^(missing|wrong_type|unsafe_path)$/.test(cause)) return stage === "mount" || stage === "sentinel";
      return stage === "mount" && /^(not_mounted|wrong_source|wrong_fs_type)$/.test(cause);
  }
}
