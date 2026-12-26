export type ProbeKind = "http" | "tcp" | "reported";
export type FailureReason =
  | "local_unavailable"
  | "local_unhealthy"
  | "job_failed"
  | "missing_report"
  | "stale_success"
  | "dns"
  | "connect"
  | "tls"
  | "timeout"
  | "unexpected_response"
  | "error";

type SampleSummary = { source: string; checked_at_ms: number; duration_ms: number; status_code: number | null } & (
  { outcome: "skipped" | "up"; reason: null } | { outcome: "down"; reason: FailureReason }
);

const collectors = ["systemd", "file", "mount", "script"] as const;
export type Collector = (typeof collectors)[number];
type ReportResult = { run_id: string; observed_at_ms: number; collector?: Collector };
export type Sample = SampleSummary & { tls_expires_at_ms: number | null; detail: string | null; result: Report | null };

export interface CheckInfo<T = SampleSummary> {
  id: string;
  name: string;
  kind: ProbeKind;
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

export type CheckDetail = CheckInfo<Sample> & {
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
    | { kind: "http"; expected_status: number[] | null; follow_redirects: boolean }
    | { kind: "tcp" | "reported"; expected_status: null; follow_redirects: null }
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
  samples: Sample[];
  next_cursor: string | null;
}

export interface StatusSnapshot {
  captured_at_ms: number;
  server: ServerInfo;
  checks: CheckInfo[];
  agents: AgentInfo[];
}

export type StatusGroup = "attention" | "pending" | "up";
export type CheckFilter = "all" | StatusGroup;
export type GroupMode = "status" | "group";
export type HistoryFilter = "all" | "failures";
export type AgentStatus = "online" | "offline" | "never_seen";
export type AgentFilter = "all" | AgentStatus;
export type ConnectionState = "connecting" | "live" | "paused" | "stale" | "disconnected" | "unauthorized";
export type Tone = "ok" | "warn" | "bad";

export const POLL_INTERVAL_MS = 5_000;
export const STALE_AFTER_MS = 30_000;
export const MAX_BACKOFF_MS = 60_000;
export const STATUS_GROUP_ORDER: readonly StatusGroup[] = ["attention", "pending", "up"];
export const UNGROUPED_KEY = "__ungrouped__";
export const UNGROUPED_LABEL = "Ungrouped";
export const MAX_HISTORY_SAMPLES = 500;
export const RESULT_WINDOWS = [15, 30, 60, 90] as const;

export function checkGroup(check: CheckInfo): StatusGroup {
  if (check.stale) return "attention";
  if (!check.latest) return "pending";
  return check.latest.outcome === "up" ? "up" : "attention";
}

export function checkDisplayName(check: CheckInfo): string {
  return check.name || check.id;
}

export function probeDuration(sample?: SampleSummary | null): string | null {
  return sample?.source === "server" ? `${sample.duration_ms} ms` : null;
}

export function kindLabel(kind: string): string {
  return kind.toUpperCase();
}

export function outcomeLabel(sample?: SampleSummary | null): string {
  if (!sample) return "Pending";
  if (sample.outcome === "skipped") return "Skipped";
  return sample.outcome === "up" ? "Up" : "Down";
}

export function checkOutcomeLabel(check: CheckInfo, inStartupGrace = false): string {
  const base = check.latest
    ? outcomeLabel(check.latest)
    : inStartupGrace && check.kind !== "reported"
      ? "Startup grace"
      : "Pending";
  return check.stale ? `${base} (Stale)` : base;
}

export function checkOutcomeTone(check: CheckInfo): Tone {
  if (!check.latest || check.latest.outcome === "skipped") return "warn";
  if (check.latest.outcome !== "up") return "bad";
  return check.stale ? "warn" : "ok";
}

const REPORTED_REASONS = {
  local_unavailable: "Collector unavailable",
  local_unhealthy: "Local check failed",
  job_failed: "Job failed",
  missing_report: "Missing report",
  stale_success: "Success overdue",
};

const REASON_LABELS: Record<FailureReason, string> = {
  ...REPORTED_REASONS,
  dns: "DNS",
  connect: "Connection failed",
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

export function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 8.64e15;
}

export function isFailure(source: string, reason: unknown, status: unknown) {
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
  if (outcome === "down") return isFailure(value.source, reason, status_code);
  return (
    reason === null &&
    (outcome === "up" || (reported && outcome === "skipped")) &&
    (status_code === null || (!reported && expectedCode(status_code)))
  );
}

const reportFields = ["check", "source", "run_id", "observed_at_ms", "outcome"];
const jobFields = [...reportFields, "stage", "exit_status"];
const localFields = [...reportFields, "collector", "reason", "evidence"];

export function onlyFields(value: Record<string, unknown>, fields: string[]) {
  return Object.keys(value).every((key) => fields.includes(key));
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
    | { collector?: undefined; outcome: "success" | "failure" | "skipped"; stage?: string; exit_status?: number }
    | { collector: "script"; evidence: null; reason: string; outcome: "healthy" | "unhealthy" | "unavailable" }
    | {
        collector: Exclude<Collector, "script">;
        outcome: "healthy" | "unhealthy" | "unavailable";
        reason: string;
        evidence: Record<string, string | number> | null;
      }
  );

function measurement(value: number, scale: number, unit: string, larger: string) {
  const exact = `${value} ${unit}`;
  return value < scale ? exact : `${Math.floor(value / scale)} ${larger} (${exact})`;
}

export function reportEvidence(report: Report) {
  if (!report.collector)
    return [report.stage, report.exit_status === undefined ? null : `exit ${report.exit_status}`]
      .filter(Boolean)
      .join(" ");
  const { reason, evidence: data } = report;
  if (!data) return reason;
  switch (report.collector) {
    case "systemd":
      return [
        reason,
        data.load_state,
        data.active_state,
        data.result,
        data.cpu_usage_ms !== undefined && `CPU time ${measurement(Number(data.cpu_usage_ms), 1000, "ms", "s")}`,
        data.memory_current_bytes !== undefined &&
          `memory ${measurement(Number(data.memory_current_bytes), 1048576, "B", "MiB")}`,
      ]
        .filter(Boolean)
        .join(" ");
    case "file":
      return data.modified_at_ms === undefined ? reason : `${reason} modified ${data.modified_at_ms} ms`;
    case "mount":
      return [data.stage, reason].join(" ");
  }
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
  if (collector === undefined) {
    const { stage, exit_status } = result;
    if (
      !onlyFields(result, jobFields) ||
      (stage !== undefined && (!identity(stage) || stage.length > 64)) ||
      (exit_status !== undefined && (!nonnegative(exit_status) || exit_status > 255))
    )
      return false;
    return outcome === "success" || outcome === "failure" || outcome === "skipped";
  }
  if (!onlyFields(result, localFields) || !identity(cause) || !isCollector(collector)) return false;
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

// a compact row can identify a job or a local failure, but only a full result names its collector.
export type ReportKind = "job" | "local" | Collector;

function mergeKind(known: ReportKind | undefined, incoming: ReportKind): ReportKind {
  if (!known || known === incoming) return incoming;
  if (known === "local" && incoming !== "job") return incoming;
  if (incoming === "local" && known !== "job") return known;
  throw new Error("Invalid report kind");
}

export function inventoryKinds(
  checks: CheckInfo[],
  known: ReadonlyMap<string, ReportKind>,
  incidents: readonly { check_id: string; reason: string | null }[] = [],
) {
  const next = new Map<string, ReportKind>();
  function observe(id: string, reason: string | null, skipped = false) {
    let kind: ReportKind;
    if (reason === "job_failed" || skipped) kind = "job";
    else if (reason === "local_unavailable" || reason === "local_unhealthy") kind = "local";
    else return;
    next.set(id, mergeKind(next.get(id) ?? known.get(id), kind));
  }
  for (const incident of incidents) observe(incident.check_id, incident.reason);
  for (const { id, latest } of checks) {
    if (latest) observe(id, latest.reason, latest.outcome === "skipped");
  }
  return next;
}

export function bindGuest(
  guest: GuestInfo | null,
  sources: Map<string, string | null>,
  kinds: Map<string, ReportKind>,
  known: ReadonlyMap<string, ReportKind>,
) {
  if (!guest) return;
  const { runner, source, services } = guest;
  if (
    !sources.has(runner) ||
    !matchesSource(sources.get(runner), source) ||
    services.some((id) => sources.get(id) !== "server")
  )
    throw new Error("Invalid guest checks");
  kinds.set(runner, mergeKind(kinds.get(runner) ?? known.get(runner), "systemd"));
  sources.set(runner, source);
}

// a local run id can be reused at a new observation time after retention. job ids are permanent.
function runKey(result: ReportResult) {
  return result.collector ? result.run_id + ":" + result.observed_at_ms : result.run_id;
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

function addRun(runs: Map<string, ReportResult>, key: string, result: ReportResult) {
  const previous = runs.get(key);
  if (previous) return sameResult(previous, result);
  runs.set(key, result);
  return true;
}

// compare every available result for this check and source before deduplicating or dropping old rows.
export function historyKind(source: string, known: ReportKind | undefined, samples: readonly (Sample | null)[]) {
  const runs = new Map<string, ReportResult>();
  for (const sample of samples) {
    if (sample && sample.source !== source) throw new Error("Invalid check source");
    const result = sample?.result;
    if (!result) continue;
    known = mergeKind(known, result.collector ?? "job");
    if (!addRun(runs, runKey(result), result)) throw new Error("Conflicting run");
  }
  return known;
}

export function checkReports(detail: CheckDetail, known: ReportKind | undefined, samples: readonly (Sample | null)[]) {
  known = historyKind(detail.source, known, samples);
  if (known && known !== "job" && !detail.report_within_ms) throw new Error("Invalid report kind");
  return known;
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

export function inventorySources(
  checks: CheckInfo[],
  known: ReadonlyMap<string, string | null>,
  next = new Map<string, string | null>(),
) {
  for (const check of checks) {
    next.set(check.id, checkSource(check, next.get(check.id) ?? known.get(check.id)));
  }
  return next;
}

function isCheck(value: unknown, valid: typeof isSample): value is CheckInfo<Sample>;
function isCheck(value: unknown): value is CheckInfo;
function isCheck(
  value: unknown,
  valid: (sample: unknown, id: string) => sample is SampleSummary = isSummary,
): value is CheckInfo {
  if (!record(value)) return false;
  const { id, kind, name, group, link, latest } = value;
  return (
    ((kind === "reported" && reportId(id)) || ((kind === "http" || kind === "tcp") && identity(id))) &&
    isCheckName(name, id) &&
    typeof value.stale === "boolean" &&
    (group === null || label(group, 64)) &&
    (link === null || safeHttpUrl(link) !== null) &&
    (latest === null || (valid(latest, id) && (kind === "reported") === (latest.source !== "server")))
  );
}

function threshold(value: unknown) {
  return nonnegative(value) && value > 0 && value <= 1000;
}

// Only compare evidence from the runner's own response. Service detail and status refresh separately.
function observedRunnerState(unit: Record<string, string | number> | null) {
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
    (timeout_ms === 0) === reported &&
    reportId(source) &&
    (source !== "server") === reported &&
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
    return (
      record(value) &&
      Array.isArray(value.samples) &&
      value.samples.length <= 100 &&
      value.samples.every(
        (sample) => isSample(sample, id) && (!sample.result || addRun(runs, sample.result.run_id, sample.result)),
      ) &&
      cursor(value.next_cursor)
    );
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
    ordered(checks, isCheck, (check) => check.id) &&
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
  const duration = (check: CheckInfo) => (check.latest?.source === "server" ? check.latest.duration_ms : -1);
  return filterChecks(checks, query, status, group).sort((a, b) => {
    const priority = STATUS_GROUP_ORDER.indexOf(checkGroup(a)) - STATUS_GROUP_ORDER.indexOf(checkGroup(b));
    if (priority) return priority;
    if (sort === "name") return compareText(checkDisplayName(a), checkDisplayName(b));
    if (sort === "duration") return duration(b) - duration(a);
    // the validated inventory already has ascending check IDs
    return 0;
  });
}

export function configuredGroups(checks: readonly CheckInfo[]) {
  const buckets = new Map<string, { key: string; label: string; checks: CheckInfo[] }>();
  for (const check of checks) {
    const key = groupKey(check.group);
    const label = check.group ?? UNGROUPED_LABEL;
    let bucket = buckets.get(key);
    if (!bucket) {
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

export function formatUptime(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h${m}m${s}s`;
  if (m > 0) return `${m}m${s}s`;
  return `${s}s`;
}

export interface UptimeClock {
  startedAtMs: number;
  baseUptimeMs: number;
  syncedAtMs: number;
  frozenUptimeMs?: number;
}

function projectedUptime(clock: UptimeClock, nowMs: number) {
  return clock.baseUptimeMs + Math.max(0, nowMs - clock.syncedAtMs);
}

export function syncUptimeClock(prev: UptimeClock | undefined, server: ServerInfo, nowMs: number): UptimeClock {
  let baseUptimeMs = server.uptime_ms;
  if (prev?.startedAtMs === server.started_at_ms) {
    // avoid small backward jumps caused by poll latency.
    const projected = projectedUptime(prev, nowMs);
    if (projected > baseUptimeMs && projected - baseUptimeMs < 1500) baseUptimeMs = projected;
  }
  return { startedAtMs: server.started_at_ms, baseUptimeMs, syncedAtMs: nowMs };
}

export function freezeUptimeClock(clock: UptimeClock, nowMs: number): UptimeClock {
  if (clock.frozenUptimeMs !== undefined) return clock;
  return { ...clock, frozenUptimeMs: projectedUptime(clock, nowMs) };
}

export function currentUptimeMs(clock: UptimeClock, conn: ConnectionState, nowMs: number): number {
  return clock.frozenUptimeMs ?? (conn === "live" ? projectedUptime(clock, nowMs) : clock.baseUptimeMs);
}

export function nextBackoffMs(failures: number): number {
  if (failures <= 0) return POLL_INTERVAL_MS;
  return Math.min(MAX_BACKOFF_MS, POLL_INTERVAL_MS * 2 ** Math.min(failures, 4));
}

export function deriveConnectionState(params: {
  paused: boolean;
  conn: "connecting" | "live" | "disconnected" | "unauthorized";
  sinceMs: number;
  nowMs: number;
}): ConnectionState {
  if (params.conn === "unauthorized") return "unauthorized";
  if (params.paused) return "paused";
  if (params.conn === "disconnected") return "disconnected";
  if (params.nowMs - params.sinceMs > STALE_AFTER_MS) return "stale";
  return params.conn;
}

export function selectStatusMessage(
  state: ConnectionState,
  failures: number,
): { label: string; tone: Tone; banner?: string } {
  switch (state) {
    case "connecting":
      return { label: "Connecting", tone: "warn" };
    case "live":
      return { label: "Live", tone: "ok" };
    case "paused":
      return failures
        ? { label: "Paused", tone: "warn", banner: "Refresh failed. Select Refresh to retry." }
        : { label: "Paused", tone: "warn" };
    case "stale":
      return { label: "Stale", tone: "warn", banner: "Waiting for fresh data." };
    case "disconnected":
      return {
        label: "Disconnected",
        tone: "bad",
        banner: `Connection lost (retry #${failures}). Showing last known state.`,
      };
    case "unauthorized":
      return { label: "Sign in required", tone: "bad", banner: "Reload to sign in." };
  }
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
): { expiresAtMs: number; summary: string; tone: Tone } {
  const diff = expiresAtMs - nowMs;
  const days = Math.floor(Math.abs(diff) / 86_400_000);
  if (diff <= 0) {
    return { expiresAtMs, summary: days ? `Expired ${days}d ago` : "Expired", tone: "bad" };
  }
  return { expiresAtMs, summary: days ? `${days}d remaining` : "Expires in <1d", tone: days <= 14 ? "warn" : "ok" };
}

export function formatExpectedStatus(codes?: readonly number[] | null): string {
  return codes?.length ? codes.toSorted((a, b) => a - b).join(", ") : "2xx (default)";
}

export function sampleKey(sample: Sample) {
  return sample.result ? runKey(sample.result) : JSON.stringify(sample);
}

export function mergeHistorySamples(...pages: (readonly Sample[])[]): Sample[] {
  const seen = new Map<string, number>();
  const merged: Sample[] = [];
  for (const list of pages) {
    // Refreshes overlap. Keep the largest observed multiplicity of a probe,
    // but a reported run is always one observation.
    const counts = new Map<string, number>();
    for (const sample of list) {
      const key = sampleKey(sample);
      const count = sample.result ? 1 : (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count <= (seen.get(key) ?? 0)) continue;
      seen.set(key, count);
      merged.push(sample);
      if (merged.length >= MAX_HISTORY_SAMPLES) return merged;
    }
  }
  return merged;
}

export function scoredSamples(samples: readonly Sample[]) {
  // History arrives in descending row order. Reverse before the stable timestamp sort.
  return samples
    .filter((s) => s.outcome !== "skipped")
    .reverse()
    .sort((a, b) => a.checked_at_ms - b.checked_at_ms);
}

export function summarizeSamples(samples: readonly Sample[]) {
  const chronological = scoredSamples(samples);
  const latest = chronological.at(-1);
  let up = 0;
  const durations: number[] = [];
  const reasons = new Map<FailureReason, number>();

  for (const sample of chronological) {
    if (sample.outcome === "up") up++;
    durations.push(sample.duration_ms);
    if (sample.reason) {
      reasons.set(sample.reason, (reasons.get(sample.reason) ?? 0) + 1);
    }
  }

  durations.sort((a, b) => a - b);
  const n = durations.length;
  const medianMs = !n
    ? null
    : n % 2 === 1
      ? durations[(n - 1) / 2]!
      : Math.round((durations[n / 2 - 1]! + durations[n / 2]!) / 2);
  const p95Ms = durations[Math.ceil(0.95 * n) - 1];
  const reasonCounts = [...reasons]
    .map(([reason, count]) => ({ reason, label: reasonLabel(reason), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  return {
    chronological,
    total: n,
    up,
    down: n - up,
    availabilityPct: n ? (up / n) * 100 : null,
    spanMs: latest ? latest.checked_at_ms - chronological[0]!.checked_at_ms : 0,
    latestMs: latest?.duration_ms ?? null,
    minMs: durations[0] ?? null,
    medianMs,
    p95Ms: p95Ms ?? null,
    maxMs: durations[n - 1] ?? null,
    reasonCounts,
  };
}

export function niceScaleMax(maxValue: number): number {
  if (!(maxValue > 0)) return 10;
  const mag = 10 ** Math.floor(Math.log10(maxValue));
  const norm = maxValue / mag;
  const step = [1, 2, 2.5, 5].find((n) => norm <= n) ?? 10;
  return Math.max(10, Math.ceil(step * mag));
}

export interface AvailabilitySlot {
  startMs: number;
  endMs: number;
  total: number;
  up: number;
  tone: Tone;
  samples: readonly Sample[];
}

export function buildAvailabilitySlots(samples: readonly Sample[], maxSlots = 60): AvailabilitySlot[] {
  if (samples.length === 0 || maxSlots <= 0) return [];
  maxSlots = Math.min(maxSlots, samples.length);
  const slots: AvailabilitySlot[] = [];
  const n = samples.length;
  for (let i = 0; i < maxSlots; i++) {
    const start = Math.floor((i * n) / maxSlots);
    const end = Math.floor(((i + 1) * n) / maxSlots);
    let up = 0;
    for (let j = start; j < end; j++) {
      if (samples[j]!.outcome === "up") up++;
    }
    slots.push({
      startMs: samples[start]!.checked_at_ms,
      endMs: samples[end - 1]!.checked_at_ms,
      samples: samples.slice(start, end),
      total: end - start,
      up,
      tone: up === end - start ? "ok" : up === 0 ? "bad" : "warn",
    });
  }
  return slots;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function buildLatencySeries(
  samples: readonly Sample[],
  width: number,
  height: number,
  pad: { top: number; right: number; bottom: number; left: number },
) {
  const plotW = Math.max(1, width - pad.left - pad.right);
  const plotH = Math.max(1, height - pad.top - pad.bottom);

  const maxY = niceScaleMax(Math.max(...samples.map((s) => s.duration_ms)));
  const startMs = samples[0]?.checked_at_ms ?? 0;
  const endMs = samples.at(-1)?.checked_at_ms ?? 0;
  const span = endMs - startMs;

  const y = (value: number) => round1(pad.top + plotH - (value / maxY) * plotH);
  const points = samples.map((sample, idx) => {
    const fraction =
      samples.length === 1 ? 0.5 : span > 0 ? (sample.checked_at_ms - startMs) / span : idx / (samples.length - 1);
    return { x: round1(pad.left + fraction * plotW), y: y(sample.duration_ms), sample };
  });

  const linePath = points
    .map((p, i) =>
      p.sample.outcome === "up" ? `${points[i - 1]?.sample.outcome === "up" ? "L" : "M"}${p.x} ${p.y}` : "",
    )
    .join(" ")
    .trim();
  const yTicks = [maxY, Math.round(maxY / 2), 0].map((value) => ({ value, y: y(value) }));

  return { yTicks, points, linePath, startMs, endMs };
}
