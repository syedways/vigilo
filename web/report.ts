import { duration, identity, integer, nonnegative, record, timestamp } from "./guards";

export const SERVER_SOURCE = "server";
const collectors = [
  "systemd",
  "file",
  "mount",
  "script",
  "host",
  "disk",
  "network",
  "filesystem",
  "temperature",
] as const;
export type Collector = (typeof collectors)[number];

const reportFields = ["check", "source", "run_id", "observed_at_ms", "outcome"];
const jobFields = ["stage", "exit_status", "duration_ms"];
const localFields = ["collector", "reason", "evidence"];

function onlyFields(value: Record<string, unknown>, fields: readonly string[], common?: readonly string[]) {
  return Object.keys(value).every((key) => fields.includes(key) || common?.includes(key));
}

export type Report = { source: string; check: string; run_id: string; observed_at_ms: number } & (
  | {
      collector?: undefined;
      outcome: "success" | "failure" | "skipped";
      stage?: string;
      exit_status?: number;
      duration_ms?: number;
    }
  | { collector: "script"; evidence: null; reason: string; outcome: "healthy" | "unhealthy" | "unavailable" }
  | {
      collector: Exclude<Collector, "script">;
      outcome: "healthy" | "unhealthy" | "unavailable";
      reason: string;
      evidence: Record<string, string | number | boolean> | null;
    }
);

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
  if (collector === undefined) {
    const { stage, exit_status, duration_ms } = result;
    if (
      !onlyFields(result, jobFields, reportFields) ||
      (stage !== undefined && (!identity(stage) || stage.length > 64)) ||
      (exit_status !== undefined && (!nonnegative(exit_status) || exit_status > 255)) ||
      (duration_ms !== undefined && !duration(duration_ms))
    )
      return false;
    return outcome === "success" || outcome === "failure" || outcome === "skipped";
  }
  if (!onlyFields(result, localFields, reportFields) || !identity(cause) || !isCollector(collector)) return false;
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

const filesystemOptions = [
  "total_inodes",
  "available_inodes",
  "quota_used_bytes",
  "quota_limit_bytes",
  "read_only",
] as const;
const resources = {
  host: ["memory_total_bytes", "memory_available_bytes", "load_1_milli", "load_5_milli", "load_15_milli"],
  disk: ["read_bytes", "write_bytes"],
  network: ["received_bytes", "transmitted_bytes"],
  filesystem: ["total_bytes", "available_bytes"],
  temperature: ["temperature_millicelsius"],
} as const;

const pressureGauge = "memory_pressure_milli_percent";
const memoryGauge = "memory_current_bytes";
export type Gauge =
  | (typeof resources)["host" | "temperature" | "filesystem"][number]
  | (typeof filesystemOptions)[number]
  | typeof pressureGauge
  | typeof memoryGauge;

export function isGauge(collector: Collector, name: string): name is Gauge {
  const matches = (fields: readonly string[]) => fields.includes(name);
  switch (collector) {
    case "systemd":
      return name === memoryGauge;
    case "host":
      return matches(resources.host) || name === pressureGauge;
    case "filesystem":
      return matches(resources.filesystem) || matches(filesystemOptions);
    case "temperature":
      return matches(resources.temperature);
    case "disk":
    case "network":
    case "script":
    case "file":
    case "mount":
      return false;
  }
}

const epoch = (value: unknown) => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

export function validResourceValue(name: string, value: unknown): value is number {
  if (name === "temperature_millicelsius") return integer(value) && value >= -273150 && value <= 1000000;
  if (!nonnegative(value)) return false;
  if (name === "read_only") return value <= 1;
  return name !== pressureGauge || value <= 100000;
}

function matchesResource(kind: keyof typeof resources, data: Record<string, unknown>): boolean {
  const required = kind === "host" ? ["cpu_busy_ticks", "cpu_total_ticks", ...resources.host] : resources[kind];
  if (!required.every((name) => validResourceValue(name, data[name]))) return false;
  if (kind === "temperature") return onlyFields(data, required);
  if (kind === "filesystem") {
    const { total_inodes, available_inodes, quota_used_bytes, quota_limit_bytes, read_only } = data;
    return (
      onlyFields(data, [...required, ...filesystemOptions]) &&
      typeof read_only === "boolean" &&
      Number(data.available_bytes) <= Number(data.total_bytes) &&
      ((total_inodes === undefined && available_inodes === undefined) ||
        (nonnegative(total_inodes) && nonnegative(available_inodes) && available_inodes <= total_inodes)) &&
      (quota_used_bytes === undefined || nonnegative(quota_used_bytes)) &&
      (quota_limit_bytes === undefined || (quota_used_bytes !== undefined && nonnegative(quota_limit_bytes)))
    );
  }
  if (!epoch(data.epoch)) return false;
  if (kind !== "host") return onlyFields(data, [...required, "epoch"]);
  const pressure = data.memory_pressure_milli_percent;
  return (
    onlyFields(data, [...required, "epoch", pressureGauge]) &&
    Number(data.cpu_busy_ticks) <= Number(data.cpu_total_ticks) &&
    Number(data.memory_available_bytes) <= Number(data.memory_total_bytes) &&
    (pressure === undefined || validResourceValue(pressureGauge, pressure))
  );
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
        "epoch",
        memoryGauge,
      ]) ||
      (unit.epoch !== undefined && (unit.cpu_usage_ms === undefined || !epoch(unit.epoch))) ||
      [unit.cpu_usage_ms, unit.memory_current_bytes].some((value) => value !== undefined && !nonnegative(value)) ||
      !identity(service_type) ||
      !/^(simple|forking|oneshot|dbus|notify|notify-reload|idle|exec)$/.test(service_type) ||
      !integer(start_monotonic_us) ||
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
  if (collector === "systemd") return matchesUnit(healthy, cause, evidence);
  if (collector === "file") {
    return (
      onlyFields(evidence, ["stage", "modified_at_ms"]) &&
      stage === "file" &&
      (healthy ? /^(present|absent)$/ : /^(missing|stale|unexpected_entry|wrong_type|unsafe_path)$/).test(cause) &&
      (cause === "present" || cause === "stale"
        ? integer(modified_at_ms) && Math.abs(modified_at_ms) <= 2 ** 63 && (cause !== "stale" || modified_at_ms <= at)
        : modified_at_ms === undefined)
    );
  }
  if (collector === "mount") {
    if (!onlyFields(evidence, ["stage"])) return false;
    if (healthy) return stage === "mount" && cause === "mounted";
    if (stage === "access") return cause === "not_writable";
    if (/^(missing|wrong_type|unsafe_path)$/.test(cause)) return stage === "mount" || stage === "sentinel";
    return stage === "mount" && /^(not_mounted|wrong_source|wrong_fs_type)$/.test(cause);
  }
  return healthy && cause === "measured" && matchesResource(collector, evidence);
}

// undefined means a new ID. null means a reported check awaiting its first source.
