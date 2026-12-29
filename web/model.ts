export type FailureReason = keyof typeof REASON_LABELS;

type SampleSummary = { source: string; checked_at_ms: number; duration_ms: number; status_code: number | null } & (
  { outcome: "skipped" | "up"; reason: null } | { outcome: "down"; reason: FailureReason }
);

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
type ReportResult = { run_id: string; observed_at_ms: number; collector?: Collector };
export type Sample = SampleSummary & { tls_expires_at_ms: number | null; detail: string | null; result: Report | null };
export type HistorySample = Sample & { id: number };

export interface CheckInfo<T = SampleSummary> {
  id: string;
  name: string;
  kind: "http" | "tcp" | "reported" | "agent";
  group: string | null;
  link: string | null;
  stale: boolean;
  latest: T | null;
}

const runnerStates = ["pending", "missing", "unavailable", "running", "stopped", "failed", "transitioning"] as const;
interface GuestInfo {
  name: string;
  source: string;
  runner: string;
  services: string[];
  expected: "expected-running" | "stopped-by-design";
  state: (typeof runnerStates)[number];
  observed_at_ms: number | null;
}

const availabilityDays = [1, 7, 30] as const;

export interface Availability {
  captured_at_ms: number;
  windows: {
    days: (typeof availabilityDays)[number];
    up_ms: number;
    down_ms: number;
    unknown_ms: number;
    uptime_percent: number | null;
  }[];
}

type AlertPolicy = { name: string } & (
  | { certificate_within_ms: number }
  | { success_within_ms: number }
  | { agent: string; silent_after_ms: number }
  | ({ measurement: Gauge; collector: Collector; clear_at: number; sustain_ms: number } & (
      { below: number } | { above: number }
    ))
);

export type ContactTiming = { captured_at_ms: number; last_contact_ms: number | null };

export type CheckDetail = CheckInfo<Sample> & {
  job_timing?: {
    captured_at_ms: number;
    last_success_at_ms: number | null;
    success_due_at_ms: number;
    report_due_at_ms: number | null;
  };
  alert_policy?: AlertPolicy;
  guest: GuestInfo | null;
  source: string;
  interval_ms: number;
  timeout_ms: number;
  report_within_ms: number | null;
  success_within_ms: number | null;
  failure_threshold: number;
  recovery_threshold: number;
  reminder_interval_ms: number | null;
  depends_on: string[];
} & (
    | { kind: "http"; availability: Availability; expected_status: number[] | null; follow_redirects: boolean }
    | { kind: "tcp"; availability: Availability; expected_status: null; follow_redirects: null }
    | { kind: "reported" | "agent"; availability: null; expected_status: null; follow_redirects: null }
  );

export interface ServerInfo {
  started_at_ms: number;
  uptime_ms: number;
  startup_grace_ms: number;
  in_startup_grace: boolean;
}

export interface AgentInfo {
  name: string;
  last_contact_ms: number | null;
  online: boolean;
}

export interface HistoryPage {
  samples: HistorySample[];
  next_cursor: string | null;
  retained_since_ms: number;
}

export interface ResourceSummary {
  total: number;
  current: number;
  highest_load_1m: number | null;
  least_free_percent: number | null;
  largest_cgroup_bytes: number | null;
}

export interface StatusSnapshot {
  resources?: ResourceSummary;
  captured_at_ms: number;
  server: ServerInfo;
  checks: CheckInfo[];
  agents: AgentInfo[];
}

export const STATUS_GROUP_ORDER = ["attention", "pending", "up"] as const;
type StatusGroup = (typeof STATUS_GROUP_ORDER)[number];
export type CheckFilter = "all" | StatusGroup;
export type GroupMode = "status" | "group";
export type HistoryFilter = "all" | "failures";
export const AGENT_STATUS_ORDER = ["online", "offline", "never_seen"] as const;
type AgentStatus = (typeof AGENT_STATUS_ORDER)[number];
export type AgentFilter = "all" | AgentStatus;
export type Tone = "ok" | "warn" | "bad";

export const UNGROUPED_KEY = "__ungrouped__";

export function checkGroup(check: CheckInfo): StatusGroup {
  if (check.stale) return "attention";
  if (!check.latest) return "pending";
  return check.latest.outcome === "up" ? "up" : "attention";
}

export function isProbe(kind: CheckInfo["kind"]) {
  return kind === "http" || kind === "tcp";
}

export function probeDuration(kind: CheckInfo["kind"], sample: SampleSummary | null): string | null {
  return sample && isProbe(kind) ? `${sample.duration_ms} ms` : null;
}

export function kindLabel(kind: string): string {
  return kind === "agent" ? "Agent" : kind.toUpperCase();
}

export function outcomeLabel(sample?: SampleSummary | null): string {
  if (!sample) return "Pending";
  if (sample.outcome === "skipped") return "Skipped";
  return sample.outcome === "up" ? "Up" : "Down";
}

export function checkOutcomeLabel(check: CheckInfo, inStartupGrace = false): string {
  const inGrace = !check.latest && inStartupGrace && check.kind !== "reported";
  const base = inGrace ? "Startup grace" : outcomeLabel(check.latest);
  return check.stale ? `${base} (Stale)` : base;
}

export function checkOutcomeTone(check: CheckInfo): Tone {
  if (check.latest?.outcome === "down") return "bad";
  return check.latest?.outcome === "up" && !check.stale ? "ok" : "warn";
}

const REPORTED_REASONS = {
  measurement_threshold: "Measurement threshold",
  measurement_missing: "Measurement unavailable",
  local_unavailable: "Collector unavailable",
  local_unhealthy: "Local check failed",
  job_failed: "Job failed",
  missing_report: "Missing report",
  stale_success: "Success overdue",
};

const REASON_LABELS = {
  ...REPORTED_REASONS,
  dns: "DNS",
  connect: "Connection failed",
  certificate_expiring: "Certificate expiring",
  certificate_unverified: "Certificate unverified",
  tls: "TLS",
  timeout: "Timed out",
  unexpected_response: "Unexpected response",
  error: "Error",
};

function isReason(value: unknown): value is FailureReason {
  return typeof value === "string" && Object.hasOwn(REASON_LABELS, value);
}

export function reasonLabel(reason?: string | null): string {
  return isReason(reason) ? REASON_LABELS[reason] : (reason ?? "");
}

// the reason and status are already visible alongside this field.
export function probeDetail({
  reason,
  status_code,
  detail,
}: {
  reason: string | null;
  status_code: number | null;
  detail: string | null;
}) {
  return reason === "unexpected_response" && status_code !== null && detail === `unexpected HTTP status ${status_code}`
    ? null
    : detail;
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function identity(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9_-]+$/.test(value);
}

export function reportId(value: unknown): value is string {
  return identity(value) && value.length <= 128;
}

export function nonemptyText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\0\uD800-\uDFFF]/u.test(value);
}

export function cursor(value: unknown): value is string | null {
  return value === null || nonemptyText(value);
}

const utf8 = new TextEncoder();

function boundedText(value: unknown, bytes: number): value is string {
  return nonemptyText(value) && value.length <= bytes && utf8.encode(value).length <= bytes;
}

export function isDiagnostic(value: unknown): value is string | null {
  return value === null || boundedText(value, 256);
}

function label(value: unknown, bytes: number): value is string {
  // match Go's strings.TrimSpace, which preserves U+FEFF and trims U+0085.
  return boundedText(value, bytes) && !/^\p{White_Space}|\p{White_Space}$|[\r\n]/u.test(value);
}

function printable(value: string, allowTab = false) {
  for (const char of value) {
    if (char === "\x7f" || (char < " " && !(allowTab && char === "\t"))) return false;
  }
  return true;
}

export function isCheckName(value: unknown, id: string): value is string {
  return value === id || (label(value, 128) && printable(value, true));
}

export function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function statusCode(value: unknown): value is number {
  return nonnegative(value) && value >= 100 && value <= 999;
}

function expectedCode(value: unknown): value is number {
  return statusCode(value) && value <= 599;
}

function duration(value: unknown): value is number {
  // maximum time.Duration converted from nanoseconds to milliseconds.
  return nonnegative(value) && value <= 9_223_372_036_854;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

export function timestamp(value: unknown): value is number {
  return integer(value) && Math.abs(value) <= 8.64e15;
}

export function isFailure(source: string, reason: unknown, status: unknown): reason is FailureReason {
  return (
    isReason(reason) &&
    Object.hasOwn(REPORTED_REASONS, reason) === (source !== "server") &&
    (reason === "unexpected_response" ? statusCode(status) : status === null)
  );
}

function isSummary(value: unknown): value is SampleSummary {
  if (!record(value) || !reportId(value.source) || !timestamp(value.checked_at_ms)) return false;
  const { outcome, reason, status_code, duration_ms } = value;
  const reported = value.source !== "server";
  if (reported) {
    if (duration_ms !== 0 || (value.checked_at_ms <= 0 && reason !== "missing_report" && reason !== "stale_success"))
      return false;
  } else if (!duration(duration_ms)) return false;
  // alert failures belong to incident state only.
  if (outcome === "down")
    return isFailure(value.source, reason, status_code) && !/^(certificate|measurement)_/.test(reason);
  return (
    reason === null &&
    (outcome === "up" || (reported && outcome === "skipped")) &&
    (status_code === null || (!reported && expectedCode(status_code)))
  );
}

const reportFields = ["check", "source", "run_id", "observed_at_ms", "outcome"];
const jobFields = ["stage", "exit_status", "duration_ms"];
const localFields = ["collector", "reason", "evidence"];

function onlyFields(value: Record<string, unknown>, fields: readonly string[], common?: readonly string[]) {
  return Object.keys(value).every((key) => fields.includes(key) || common?.includes(key));
}

function isSample(value: unknown, id: string): value is Sample {
  if (!record(value)) return false;
  const { detail, result, reason, source, tls_expires_at_ms } = value;
  if (!isSummary(value) || !isDiagnostic(detail)) return false;
  if (source === "server") {
    return (
      result === null &&
      (value.outcome !== "up" || detail === null) &&
      (tls_expires_at_ms === null ||
        (timestamp(tls_expires_at_ms) && (value.status_code !== null || reason === "error")))
    );
  }
  if (tls_expires_at_ms !== null) return false;
  if (reason === "missing_report" || reason === "stale_success") return result === null && detail === null;
  if (!isReport(result, value.source, id) || result.observed_at_ms !== value.checked_at_ms) return false;
  switch (result.outcome) {
    case "success":
      return value.outcome === "up" && detail === null;
    case "skipped":
      return value.outcome === "skipped" && detail !== null;
    case "failure":
      return reason === "job_failed" && detail !== null;
    case "healthy":
      return value.outcome === "up" && detail !== null;
    case "unhealthy":
      return reason === "local_unhealthy" && detail !== null;
    case "unavailable":
      return reason === "local_unavailable" && detail !== null;
  }
}

export type Report = ReportResult & { source: string; check: string } & (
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

function validResourceValue(name: string, value: unknown): value is number {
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
export function matchesSource(known: string | null | undefined, source: string) {
  return known === undefined || (known === null ? source !== "server" : known === source);
}

function checkSource(check: CheckInfo, known: string | null | undefined) {
  // HTTP and TCP probes share a source even when the probe kind changes.
  const reported = check.kind === "reported";
  const source = reported ? (check.latest?.source ?? known ?? null) : "server";
  if (source && ((reported && source === "server") || !matchesSource(known, source)))
    throw new Error("Invalid check source");
  return source;
}

// a compact row can identify a job or a local failure, but only a full result names its collector.
type ReportKind = "job" | "local" | Collector;

function mergeKind(known: ReportKind | undefined, incoming: ReportKind): ReportKind {
  if (!known || known === incoming) return incoming;
  if (known === "local" && incoming !== "job") return incoming;
  if (incoming === "local" && known !== "job") return known;
  throw new Error("Invalid report kind");
}

export function createBindings(sources?: ReadonlyMap<string, string | null>) {
  return { sources: new Map(sources), kinds: new Map<string, ReportKind>(), targets: new Map<string, string | null>() };
}

type Bindings = ReturnType<typeof createBindings>;

// stage only this poll's checks and firing incidents. removed checks retain their old bindings
// but can't satisfy a dependency or guest relationship in the current inventory.
export function prepareBindings(
  known: Bindings,
  checks: readonly CheckInfo[],
  firing?: {
    sources: ReadonlyMap<string, string | null>;
    incidents: readonly { check_id: string; reason: string | null }[];
  },
) {
  const { sources, kinds, targets } = createBindings(firing?.sources);
  const kindFor = (id: string) => kinds.get(id) ?? known.kinds.get(id);
  function observe(id: string, reason: string | null, skipped = false) {
    let kind: ReportKind;
    if (reason === "job_failed" || skipped) kind = "job";
    else if (reason === "local_unavailable" || reason === "local_unhealthy" || reason?.startsWith("measurement_"))
      kind = "local";
    else return;
    kinds.set(id, mergeKind(kindFor(id), kind));
  }
  for (const check of checks) {
    const { id, latest } = check;
    sources.set(id, checkSource(check, sources.get(id) ?? known.sources.get(id)));
    if (check.kind !== "reported") {
      // null identifies a probe. a contact gets its agent name on the first successful detail load.
      const bound = known.targets.get(id);
      const probe = isProbe(check.kind);
      if (bound !== undefined && (bound === null) !== probe) throw new Error("Invalid check kind");
      targets.set(id, probe ? null : (bound ?? ""));
    }
    if (latest) observe(id, latest.reason, latest.outcome === "skipped");
  }
  for (const { check_id: id, reason } of firing?.incidents ?? []) {
    if (sources.get(id) === "server" && !contactReason(reason)) {
      if (typeof (targets.get(id) ?? known.targets.get(id)) === "string") throw new Error("Invalid contact");
      // a removed check can still have a firing incident that identifies it as a probe.
      targets.set(id, null);
    }
    observe(id, reason);
  }
  return { sources, kinds, targets, kindFor };
}

type PendingBindings = ReturnType<typeof prepareBindings>;

export function commitBindings(known: Bindings, next: PendingBindings) {
  for (const [id, source] of next.sources) known.sources.set(id, source);
  for (const [id, kind] of next.kinds) known.kinds.set(id, kind);
  for (const [id, name] of next.targets) known.targets.set(id, name);
}

export function bindDetail(
  { sources, kinds, kindFor }: PendingBindings,
  checks: readonly CheckInfo[],
  detail: CheckDetail,
) {
  const check = checks.find((item) => item.id === detail.id);
  if (
    !check ||
    check.kind !== detail.kind ||
    check.name !== detail.name ||
    check.group !== detail.group ||
    check.link !== detail.link ||
    detail.depends_on.some((id) => !sources.has(id)) ||
    !matchesSource(sources.get(detail.id), detail.source)
  )
    throw new Error("Invalid check");
  sources.set(detail.id, detail.source);
  const { guest } = detail;
  if (!guest) return;
  const { runner, source, services } = guest;
  if (
    !sources.has(runner) ||
    !matchesSource(sources.get(runner), source) ||
    services.some((id) => sources.get(id) !== "server" || checks.find((item) => item.id === id)?.kind === "agent")
  )
    throw new Error("Invalid guest checks");
  kinds.set(runner, mergeKind(kindFor(runner), "systemd"));
  sources.set(runner, source);
}

// a local run id can be reused at a new observation time after retention. job ids are permanent.
function runKey(result: ReportResult) {
  return result.collector ? result.run_id + ":" + result.observed_at_ms : result.run_id;
}

export function sampleKey(sample: HistorySample) {
  return sample.result ? runKey(sample.result) : sample.id;
}

function sameResult(a: unknown, b: unknown): boolean {
  return (
    a === b ||
    (record(a) &&
      record(b) &&
      Object.keys(a).length === Object.keys(b).length &&
      Object.entries(a).every(([key, value]) => sameResult(value, b[key])))
  );
}

function consistent<K, V>(seen: Map<K, V>, key: K, value: V) {
  const previous = seen.get(key);
  if (previous) return sameResult(previous, value);
  seen.set(key, value);
  return true;
}

// compare every available result for this check and source before deduplicating or dropping old rows.
export function checkReports(
  detail: CheckDetail,
  known: ReportKind | undefined,
  samples: readonly (Sample | HistorySample | null)[],
) {
  const runs = new Map<string, ReportResult>();
  const rows = new Map<number, HistorySample>();
  const alert = detail.alert_policy;
  if (alert && "collector" in alert) known = mergeKind(known, alert.collector);
  if (alert && "success_within_ms" in alert) known = mergeKind(known, "job");
  for (const sample of samples) {
    if (sample && detail.kind === "agent" && !contactSample(sample)) throw new Error("Invalid contact");
    if (sample && sample.source !== detail.source) throw new Error("Invalid check source");
    if (sample && "id" in sample && !consistent(rows, sample.id, sample)) throw new Error("Conflicting sample");
    const result = sample?.result;
    if (!result) continue;
    known = mergeKind(known, result.collector ?? "job");
    if (!consistent(runs, runKey(result), result)) throw new Error("Conflicting run");
  }
  if (known && known !== "job" && !detail.report_within_ms) throw new Error("Invalid report kind");
  return known;
}

function contactReason(reason: string | null) {
  return reason === "timeout" || reason === "error";
}

function contactSample(sample: SampleSummary) {
  return (
    sample.duration_ms === 0 &&
    sample.status_code === null &&
    (sample.reason === null || contactReason(sample.reason)) &&
    (!("tls_expires_at_ms" in sample) || sample.tls_expires_at_ms === null)
  );
}

function isCheck<T extends SampleSummary>(
  value: unknown,
  valid: (sample: unknown, id: string) => sample is T,
): value is CheckInfo<T> {
  if (!record(value)) return false;
  const { id, kind, name, group, link, latest } = value;
  return (
    ((kind === "reported" && reportId(id)) ||
      ((kind === "http" || kind === "tcp" || kind === "agent") && identity(id))) &&
    isCheckName(name, id) &&
    typeof value.stale === "boolean" &&
    (group === null || label(group, 64)) &&
    (link === null || safeHttpUrl(link) !== null) &&
    (latest === null ||
      (valid(latest, id) &&
        (kind === "reported") === (latest.source !== "server") &&
        (kind !== "agent" || contactSample(latest))))
  );
}

function threshold(value: unknown) {
  return nonnegative(value) && value > 0 && value <= 1000;
}

// Only compare evidence from the runner's own response. Service detail and status refresh separately.
function observedRunnerState(unit: Record<string, unknown> | null) {
  if (!unit?.service_type || unit.active_state === "maintenance") return "unavailable";
  if (unit.active_state === "active") return "running";
  if (unit.active_state === "inactive") return "stopped";
  if (unit.active_state === "failed") return "failed";
  return "transitioning";
}

function validGuest(guest: unknown, check: CheckInfo<Sample>, source: string, hasSuccessDeadline: boolean) {
  if (guest === null) return true;
  if (!record(guest)) return false;
  const { name, runner, services, expected, state, observed_at_ms: observed } = guest;
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9_.:-]{1,239}$/.test(name) ||
    !reportId(guest.source) ||
    guest.source === "server" ||
    !reportId(runner) ||
    !ordered(services, identity, (id) => id) ||
    services.includes(runner) ||
    !(expected === "expected-running" || (expected === "stopped-by-design" && !services.length)) ||
    !runnerStates.some((item) => item === state) ||
    (observed === null
      ? state !== "pending" && state !== "missing"
      : !timestamp(observed) || observed <= 0 || state === "pending")
  )
    return false;
  if (check.kind !== "reported") return services.includes(check.id);
  const result = check.latest?.result;
  return (
    runner === check.id &&
    source === guest.source &&
    (state === "missing" ? check.stale : !check.stale || hasSuccessDeadline) &&
    (check.latest !== null || observed === null) &&
    (!result ||
      (result.collector === "systemd" &&
        result.observed_at_ms === observed &&
        (state === "missing" || state === observedRunnerState(result.evidence))))
  );
}

function validAvailability(value: unknown): value is Availability {
  if (!record(value) || !timestamp(value.captured_at_ms)) return false;
  const { windows } = value;
  if (!Array.isArray(windows) || windows.length !== availabilityDays.length) return false;
  // longer windows include all the elapsed time in shorter ones.
  let previousUp = 0;
  let previousDown = 0;
  let previousUnknown = 0;
  for (const [i, days] of availabilityDays.entries()) {
    const row: unknown = windows[i];
    if (!record(row) || row.days !== days) return false;
    const { up_ms: up, down_ms: down, unknown_ms: unknown, uptime_percent } = row;
    if (!duration(up) || !duration(down) || !duration(unknown)) return false;
    const known = up + down;
    if (
      up < previousUp ||
      down < previousDown ||
      unknown < previousUnknown ||
      known + unknown !== days * 86_400_000 ||
      uptime_percent !== (known ? (100 * up) / known : null)
    )
      return false;
    previousUp = up;
    previousDown = down;
    previousUnknown = unknown;
  }
  return true;
}

function validAlert(rule: unknown, check: CheckInfo<Sample>, interval: number, report: unknown, success: unknown) {
  if (rule === undefined) return check.kind !== "agent";
  if (!record(rule) || !reportId(rule.name)) return false;
  const count = Object.keys(rule).length;
  const { certificate_within_ms, agent, silent_after_ms, collector, measurement, above, below, clear_at, sustain_ms } =
    rule;
  if (check.kind === "agent")
    return (
      count === 3 && identity(agent) && agent.length <= 1013 && duration(silent_after_ms) && silent_after_ms >= interval
    );
  if (check.kind === "http") return count === 2 && duration(certificate_within_ms) && certificate_within_ms >= 1000;
  if (check.kind !== "reported") return false;
  const result = check.latest?.result;
  if (count === 2) return success !== null && rule.success_within_ms === success && !result?.collector;
  if (
    count !== 6 ||
    !report ||
    !isCollector(collector) ||
    !reportId(measurement) ||
    !isGauge(collector, measurement) ||
    (result && collector !== result.collector)
  )
    return false;
  if (!duration(sustain_ms) || !validResourceValue(measurement, clear_at)) return false;
  return validResourceValue(measurement, above)
    ? clear_at <= above
    : validResourceValue(measurement, below) && clear_at >= below;
}

function validJobTiming(value: unknown, policy: unknown, check: CheckInfo<Sample>, report: unknown) {
  if (!record(policy) || !("success_within_ms" in policy)) return value === undefined;
  if (!record(value) || !duration(policy.success_within_ms)) return false;
  const { captured_at_ms: at, last_success_at_ms: last, success_due_at_ms: due, report_due_at_ms: next } = value;
  const result = check.latest?.result;
  // a deadline sample can hide earlier reports. with a null latest sample both deadlines use registration.
  const pending = check.latest === null;
  return (
    timestamp(at) &&
    timestamp(due) &&
    due > policy.success_within_ms &&
    (last === null ||
      (!pending &&
        timestamp(last) &&
        last > 0 &&
        last + policy.success_within_ms === due &&
        (!result ||
          last < result.observed_at_ms ||
          (last === result.observed_at_ms && result.outcome === "success")))) &&
    (report === null
      ? next === null
      : timestamp(next) &&
        duration(report) &&
        next > report &&
        (last === null || next - report >= last) &&
        (!result || next === result.observed_at_ms + report) &&
        (!pending || next - report === due - policy.success_within_ms)) &&
    check.stale === (at >= due || (timestamp(next) && at >= next))
  );
}

export function isDetail(value: unknown): value is CheckDetail {
  if (!record(value)) return false;
  const {
    source,
    interval_ms,
    timeout_ms,
    follow_redirects,
    expected_status,
    report_within_ms: report,
    success_within_ms: success,
    failure_threshold,
    recovery_threshold,
    reminder_interval_ms: reminder,
    depends_on,
  } = value;
  const reported = value.kind === "reported";
  return (
    isCheck(value, isSample) &&
    duration(interval_ms) &&
    interval_ms >= 1000 &&
    duration(timeout_ms) &&
    (timeout_ms === 0) === (reported || value.kind === "agent") &&
    validAlert(value.alert_policy, value, interval_ms, report, success) &&
    validJobTiming(value.job_timing, value.alert_policy, value, report) &&
    (value.kind !== "agent" || value.guest === null) &&
    reportId(source) &&
    (source !== "server") === reported &&
    (reported || value.kind === "agent" ? value.availability === null : validAvailability(value.availability)) &&
    validGuest(value.guest, value, source, success !== null) &&
    (!reported || value.guest === null || report !== null) &&
    (!value.latest || value.latest.source === source) &&
    (report !== null || success !== null) === reported &&
    [report, success].every((ms) => ms === null || (duration(ms) && ms >= interval_ms)) &&
    threshold(failure_threshold) &&
    threshold(recovery_threshold) &&
    (reminder === null || (duration(reminder) && reminder >= 1000)) &&
    ordered(depends_on, identity, (id) => id) &&
    !depends_on.includes(value.id) &&
    (value.kind !== "http"
      ? follow_redirects === null && expected_status === null
      : typeof follow_redirects === "boolean" &&
        (expected_status === null ||
          (Array.isArray(expected_status) &&
            expected_status.length > 0 &&
            expected_status.every((code, index, codes) => expectedCode(code) && (!index || codes[index - 1] < code)))))
  );
}

export function historyFor(id: string) {
  return (value: unknown): value is HistoryPage => {
    // a single page cannot span a run id's expiration and reuse.
    const runs = new Map<string, ReportResult>();
    if (!record(value)) return false;
    const { samples, retained_since_ms, next_cursor } = value;
    if (!timestamp(retained_since_ms) || !Array.isArray(samples) || samples.length > 100 || !cursor(next_cursor))
      return false;
    let previous = Infinity;
    for (const sample of samples) {
      if (!record(sample) || !nonnegative(sample.id) || !sample.id || sample.id >= previous) return false;
      previous = sample.id;
      if (!isSample(sample, id) || sample.checked_at_ms < retained_since_ms) return false;
      if (sample.result && !consistent(runs, sample.result.run_id, sample.result)) return false;
    }
    return true;
  };
}

export function ordered<T>(rows: unknown, valid: (value: unknown) => value is T, key: (row: T) => string): rows is T[] {
  if (!Array.isArray(rows)) return false;
  let previous = "";
  for (const row of rows) {
    if (!valid(row)) return false;
    const current = key(row);
    if (current <= previous) return false;
    previous = current;
  }
  return true;
}

function isAgent(value: unknown, capturedAt: number): value is AgentInfo {
  if (!record(value)) return false;
  const { name, online, last_contact_ms } = value;
  // a compact heartbeat reserves 11 of its 1024 bytes for JSON.
  if (!identity(name) || name.length > 1024 - 11 || typeof online !== "boolean") return false;
  if (last_contact_ms === null) return !online;
  if (!timestamp(last_contact_ms)) return false;
  const age = capturedAt - last_contact_ms;
  // equal milliseconds can hide a clock rollback. the shortest offline threshold is one second.
  return online ? age >= 0 : age <= 0 || age >= 1000;
}

export const MAX_LOAD = Number.MAX_SAFE_INTEGER / 1000;

function isResourceSummary(value: unknown, checks: CheckInfo[]) {
  if (value === undefined) return true;
  if (!record(value)) return false;
  const { total, current, highest_load_1m: load, least_free_percent: free, largest_cgroup_bytes: memory } = value;
  const reported = checks.filter((check) => check.kind === "reported");
  const gauge = (v: unknown, max: number) => v === null || (typeof v === "number" && v >= 0 && v <= max);
  return (
    nonnegative(total) &&
    total > 0 &&
    total <= reported.length &&
    nonnegative(current) &&
    current <= total &&
    current <= reported.filter((check) => check.latest !== null).length &&
    gauge(load, MAX_LOAD) &&
    gauge(free, 100) &&
    (memory === null || nonnegative(memory)) &&
    [load, free, memory].filter((v) => v !== null).length <= current
  );
}

export function isStatus(value: unknown): value is StatusSnapshot {
  if (!record(value) || !record(value.server)) return false;
  const { captured_at_ms, checks, agents } = value;
  const { started_at_ms, uptime_ms, startup_grace_ms, in_startup_grace } = value.server;
  return (
    timestamp(captured_at_ms) &&
    timestamp(started_at_ms) &&
    duration(uptime_ms) &&
    duration(startup_grace_ms) &&
    typeof in_startup_grace === "boolean" &&
    // the server compares durations before truncating them to milliseconds.
    (in_startup_grace ? uptime_ms <= startup_grace_ms : uptime_ms >= startup_grace_ms) &&
    ordered(
      checks,
      (item) => isCheck(item, isSummary),
      (check) => check.id,
    ) &&
    isResourceSummary(value.resources, checks) &&
    ordered(
      agents,
      (item) => isAgent(item, captured_at_ms),
      (agent) => agent.name,
    )
  );
}

export const GROUP_TITLES: Record<StatusGroup, string> = {
  attention: "Needs attention",
  pending: "Pending",
  up: "Healthy",
};

export function agentStatus(agent: AgentInfo): AgentStatus {
  if (agent.online) return "online";
  return agent.last_contact_ms != null ? "offline" : "never_seen";
}

export function agentCounts(agents: readonly AgentInfo[]) {
  const counts = { online: 0, offline: 0, never_seen: 0 };
  for (const agent of agents) counts[agentStatus(agent)]++;
  return counts;
}

export const AGENT_STATUS: Record<AgentStatus, { label: string; tone: Tone }> = {
  online: { label: "Online", tone: "ok" },
  offline: { label: "Offline", tone: "bad" },
  never_seen: { label: "Never seen", tone: "warn" },
};

export function safeHttpUrl(raw: unknown): string | null {
  // check the authority without reparsing Go's escaped links as browser URLs.
  return nonemptyText(raw) &&
    /^https?:\/\/(?:\[[^\s@/?#\\]+\]|[^\s@/?#:\\[]+)(?::\d*)?(?:[/?#]|$)/.test(raw) &&
    printable(raw)
    ? raw
    : null;
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base" }) || a.localeCompare(b);
}

function groupKey(label: string | null): string {
  return label ? "group:" + label : UNGROUPED_KEY;
}

export function checkLabels(checks: readonly CheckInfo[]) {
  const withId = (name: string, id: string) => `${name} (${id})`;
  const visible = (text: string) => text.replace(/[ \t]+/g, " ");
  const counts = new Map<string, number>();
  // a configured name can also be another check's label with its ID.
  for (const check of checks) {
    const name = visible(check.name);
    for (const text of [name, withId(name, check.id)]) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return ({ name, id }: CheckInfo) => (name !== id && (counts.get(visible(name)) ?? 0) > 1 ? withId(name, id) : name);
}

export function filterChecks(
  checks: readonly CheckInfo[],
  query: string,
  statusFilter: CheckFilter,
  groupFilter = "all",
): CheckInfo[] {
  const needle = query.trim().toLowerCase();
  return checks.filter(
    (check) =>
      (!needle || `${check.id}\n${check.name}\n${check.group ?? ""}`.toLowerCase().includes(needle)) &&
      (statusFilter === "all" || checkGroup(check) === statusFilter) &&
      (groupFilter === "all" || groupKey(check.group) === groupFilter),
  );
}

export type SortOrder = "id" | "name" | "duration";
export function sortOrder(value: string | null): SortOrder {
  return value === "name" || value === "duration" ? value : "id";
}

export function inventoryRows(
  checks: readonly CheckInfo[],
  query: string,
  status: CheckFilter,
  group: string,
  sort: SortOrder,
) {
  const duration = (check: CheckInfo) => (check.latest && isProbe(check.kind) ? check.latest.duration_ms : -1);
  return filterChecks(checks, query, status, group).sort((a, b) => {
    const priority = STATUS_GROUP_ORDER.indexOf(checkGroup(a)) - STATUS_GROUP_ORDER.indexOf(checkGroup(b));
    if (priority) return priority;
    if (sort === "name") return compareText(a.name, b.name);
    if (sort === "duration") return duration(b) - duration(a);
    // the validated inventory already has ascending check IDs
    return 0;
  });
}

export function configuredGroups(checks: readonly CheckInfo[]) {
  const buckets = new Map<string, { key: string; label: string; checks: CheckInfo[] }>();
  for (const check of checks) {
    const key = groupKey(check.group);
    let bucket = buckets.get(key);
    if (!bucket) {
      // Keep literal names distinct from the two built-in choices, even in a filtered list.
      const label = check.group?.replace(/^(ungrouped|all\s+groups|group “.*”)$/i, "Group “$&”") ?? "Ungrouped";
      bucket = { key, label, checks: [] };
      buckets.set(key, bucket);
    }
    bucket.checks.push(check);
  }
  return [...buckets.values()].sort((a, b) => {
    if (a.key === UNGROUPED_KEY) return 1;
    if (b.key === UNGROUPED_KEY) return -1;
    return compareText(a.label, b.label);
  });
}

export function filterAgents(agents: readonly AgentInfo[], query: string, filter: AgentFilter): AgentInfo[] {
  const needle = query.trim().toLowerCase();
  return agents.filter((agent) => {
    if (needle && !agent.name.toLowerCase().includes(needle)) return false;
    return filter === "all" || agentStatus(agent) === filter;
  });
}

export function jobDuration(report?: Report | null): string | null {
  if (!report || report.collector || report.duration_ms === undefined) return null;
  const ms = report.duration_ms;
  return ms < 1000 ? `${ms} ms` : formatUptime(ms, true);
}

export function formatUptime(ms: number, includeMillis = false): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = includeMillis ? (ms % 60_000) / 1000 : secs % 60;
  if (h > 0) return `${h}h${m}m${s}s`;
  if (m > 0) return `${m}m${s}s`;
  return `${s}s`;
}

export function formatDurationMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe} ms`;
  if (safe % 1000) return `${safe / 1000}s`;
  return formatUptime(safe);
}

export function formatTlsExpiry(
  expiresAtMs: number,
  nowMs: number,
  policy?: AlertPolicy,
): { expiresAtMs: number; summary: string; tone: Tone } {
  const diff = expiresAtMs - nowMs;
  const days = Math.floor(Math.abs(diff) / 86_400_000);
  if (diff <= 0) {
    return { expiresAtMs, summary: days ? `Expired ${days}d ago` : "Expired", tone: "bad" };
  }
  const warn = policy && "certificate_within_ms" in policy ? diff <= policy.certificate_within_ms : days <= 14;
  return { expiresAtMs, summary: days ? `${days}d remaining` : "Expires in <1d", tone: warn ? "warn" : "ok" };
}

export function formatExpectedStatus(codes: readonly number[] | null): string {
  return codes ? codes.join(", ") : "2xx (default)";
}
