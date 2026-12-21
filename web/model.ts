export type ProbeKind = "http" | "tcp" | "reported";
export type FailureReason =
  | "job_failed"
  | "missing_report"
  | "stale_success"
  | "dns"
  | "connect"
  | "tls"
  | "timeout"
  | "unexpected_response"
  | "error";

export type Sample = {
  source: string;
  checked_at_ms: number;
  duration_ms: number;
  status_code: number | null;
  tls_expires_at_ms: number | null;
} & (
  | { outcome: "skipped"; reason: null; detail: string | null }
  | { outcome: "up"; reason: null; detail: null }
  | { outcome: "down"; reason: FailureReason; detail: string | null }
);

export interface CheckInfo {
  id: string;
  name: string;
  kind: ProbeKind;
  group: string | null;
  link: string | null;
  stale: boolean;
  latest: Sample | null;
}

export type CheckDetail = CheckInfo & { interval_ms: number; timeout_ms: number } & (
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
const STATUS_PRIORITY: Record<StatusGroup, number> = { attention: 0, pending: 1, up: 2 };

export function checkGroup(check: CheckInfo): StatusGroup {
  if (check.stale) return "attention";
  if (!check.latest) return "pending";
  return check.latest.outcome === "up" ? "up" : "attention";
}

export function checkDisplayName(check: CheckInfo): string {
  return check.name || check.id;
}

export function probeDuration(sample?: Sample | null): string | null {
  return sample?.source === "server" ? `${sample.duration_ms} ms` : null;
}

export function kindLabel(kind: string): string {
  return kind.toUpperCase();
}

export function outcomeLabel(sample?: Sample | null): string {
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

const REASON_LABELS: Record<FailureReason, string> = {
  job_failed: "Job failed",
  missing_report: "Missing report",
  stale_success: "Stale success",
  dns: "DNS",
  connect: "Connect",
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

export function cursor(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length > 0 && !/[\uD800-\uDFFF]/u.test(value));
}

export function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function statusCode(value: unknown): value is number {
  return nonnegative(value) && value >= 100 && value <= 999;
}

export function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 8.64e15;
}

function nullableTimestamp(value: unknown) {
  return value === null || timestamp(value);
}

function nullableString(value: unknown) {
  return value === null || typeof value === "string";
}

function isSample(value: unknown): value is Sample {
  if (
    !record(value) ||
    typeof value.source !== "string" ||
    !timestamp(value.checked_at_ms) ||
    !nonnegative(value.duration_ms) ||
    (value.status_code !== null && !statusCode(value.status_code)) ||
    !nullableTimestamp(value.tls_expires_at_ms)
  )
    return false;
  if (value.outcome === "skipped") return value.reason === null && nullableString(value.detail);
  return value.outcome === "up"
    ? value.reason === null && value.detail === null
    : value.outcome === "down" && isReason(value.reason) && nullableString(value.detail);
}

function isCheck(value: unknown): value is CheckInfo {
  return (
    record(value) &&
    identity(value.id) &&
    (value.kind === "http" || value.kind === "tcp" || value.kind === "reported") &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    typeof value.stale === "boolean" &&
    nullableString(value.group) &&
    nullableString(value.link) &&
    (value.latest === null || isSample(value.latest))
  );
}

export function isDetail(value: unknown): value is CheckDetail {
  return (
    record(value) &&
    isCheck(value) &&
    nonnegative(value.interval_ms) &&
    value.interval_ms >= 1000 &&
    nonnegative(value.timeout_ms) &&
    (value.kind !== "http"
      ? value.follow_redirects === null && value.expected_status === null
      : typeof value.follow_redirects === "boolean" &&
        (value.expected_status === null ||
          (Array.isArray(value.expected_status) &&
            value.expected_status.length > 0 &&
            value.expected_status.every((code) => statusCode(code) && code <= 599) &&
            new Set(value.expected_status).size === value.expected_status.length)))
  );
}

export function isHistory(value: unknown): value is HistoryPage {
  return record(value) && Array.isArray(value.samples) && value.samples.every(isSample) && cursor(value.next_cursor);
}

export function isStatus(value: unknown): value is StatusSnapshot {
  return (
    record(value) &&
    timestamp(value.captured_at_ms) &&
    record(value.server) &&
    timestamp(value.server.started_at_ms) &&
    nonnegative(value.server.uptime_ms) &&
    nonnegative(value.server.startup_grace_ms) &&
    typeof value.server.in_startup_grace === "boolean" &&
    Array.isArray(value.checks) &&
    value.checks.every(isCheck) &&
    Array.isArray(value.agents) &&
    value.agents.every(
      (a: unknown) =>
        record(a) && identity(a.name) && typeof a.online === "boolean" && nullableTimestamp(a.last_contact_ms),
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

export function safeHttpUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

export function formatUtcTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base" }) || a.localeCompare(b);
}

function groupKey(label: string): string {
  return label ? "group:" + label : UNGROUPED_KEY;
}

export function configuredGroups(checks: readonly CheckInfo[]): { key: string; label: string; count: number }[] {
  const counts = new Map<string, number>();
  let ungrouped = 0;
  for (const check of checks) {
    const group = check.group?.trim();
    if (group) counts.set(group, (counts.get(group) ?? 0) + 1);
    else ungrouped++;
  }
  const named = Array.from(counts.entries())
    .sort(([a], [b]) => compareText(a, b))
    .map(([label, count]) => ({ key: groupKey(label), label, count }));
  if (ungrouped > 0) named.push({ key: UNGROUPED_KEY, label: UNGROUPED_LABEL, count: ungrouped });
  return named;
}

export function filterChecks(
  checks: readonly CheckInfo[],
  query: string,
  statusFilter: CheckFilter,
  groupFilter = "all",
): CheckInfo[] {
  const needle = query.trim().toLowerCase();
  const out: CheckInfo[] = [];
  for (const check of checks) {
    if (needle) {
      const hay = `${check.id}\n${check.name}\n${check.group ?? ""}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    if (statusFilter !== "all" && checkGroup(check) !== statusFilter) continue;
    if (groupFilter !== "all" && groupKey(check.group?.trim() ?? "") !== groupFilter) continue;
    out.push(check);
  }
  return out;
}

export function filterAndGroupChecks(
  checks: readonly CheckInfo[],
  query: string,
  filter: CheckFilter,
  groupFilter = "all",
): Record<StatusGroup, CheckInfo[]> {
  const grouped: Record<StatusGroup, CheckInfo[]> = { attention: [], pending: [], up: [] };
  for (const check of filterChecks(checks, query, filter, groupFilter)) {
    grouped[checkGroup(check)].push(check);
  }
  return grouped;
}

export function groupChecksByConfiguredGroup(
  checks: readonly CheckInfo[],
  query: string,
  statusFilter: CheckFilter,
  groupFilter = "all",
): { key: string; label: string; checks: CheckInfo[]; attention: number; pending: number; up: number }[] {
  const buckets = new Map<
    string,
    { label: string; checks: CheckInfo[]; attention: number; pending: number; up: number }
  >();
  for (const check of filterChecks(checks, query, statusFilter, groupFilter)) {
    const trimmed = check.group?.trim() ?? "";
    const key = groupKey(trimmed);
    const label = trimmed || UNGROUPED_LABEL;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { label, checks: [], attention: 0, pending: 0, up: 0 };
      buckets.set(key, bucket);
    }
    bucket.checks.push(check);
    bucket[checkGroup(check)]++;
  }
  const entries = Array.from(buckets.entries()).sort(([ka, a], [kb, b]) => {
    if (ka === UNGROUPED_KEY) return 1;
    if (kb === UNGROUPED_KEY) return -1;
    return compareText(a.label, b.label);
  });
  return entries.map(([key, bucket]) => {
    bucket.checks.sort((a, b) => {
      const pa = STATUS_PRIORITY[checkGroup(a)];
      const pb = STATUS_PRIORITY[checkGroup(b)];
      if (pa !== pb) return pa - pb;
      return compareText(checkDisplayName(a), checkDisplayName(b));
    });
    return { key, ...bucket };
  });
}

export function filterAgents(agents: readonly AgentInfo[], query: string, filter: AgentFilter): AgentInfo[] {
  const needle = query.trim().toLowerCase();
  return agents.filter((agent) => {
    if (needle && !agent.name.toLowerCase().includes(needle)) return false;
    return filter === "all" || agentStatus(agent) === filter;
  });
}

export function summarizeCounts(
  checks: readonly CheckInfo[],
  agents: readonly AgentInfo[],
): { attention: number; pending: number; up: number; onlineAgents: number; totalAgents: number } {
  const counts = { attention: 0, pending: 0, up: 0, onlineAgents: 0, totalAgents: agents.length };
  for (const check of checks) counts[checkGroup(check)]++;
  for (const agent of agents) if (agent.online) counts.onlineAgents++;
  return counts;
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

export function syncUptimeClock(prev: UptimeClock | undefined, server: ServerInfo, nowMs: number): UptimeClock {
  if (!prev || prev.startedAtMs !== server.started_at_ms) {
    return { startedAtMs: server.started_at_ms, baseUptimeMs: server.uptime_ms, syncedAtMs: nowMs };
  }
  const projected = prev.baseUptimeMs + Math.max(0, nowMs - prev.syncedAtMs);
  // Avoid minor (<1.5s) backward jumps from poll latency while keeping server truth on larger drift.
  const baseUptimeMs =
    projected > server.uptime_ms && projected - server.uptime_ms < 1500 ? projected : server.uptime_ms;
  return { startedAtMs: server.started_at_ms, baseUptimeMs, syncedAtMs: nowMs };
}

export function freezeUptimeClock(clock: UptimeClock, nowMs: number): UptimeClock {
  if (clock.frozenUptimeMs !== undefined) return clock;
  return { ...clock, frozenUptimeMs: clock.baseUptimeMs + Math.max(0, nowMs - clock.syncedAtMs) };
}

export function currentUptimeMs(clock: UptimeClock, conn: ConnectionState, nowMs: number): number {
  if (conn !== "live" || clock.frozenUptimeMs !== undefined) {
    return clock.frozenUptimeMs ?? clock.baseUptimeMs;
  }
  return clock.baseUptimeMs + Math.max(0, nowMs - clock.syncedAtMs);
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
      return { label: "Stale", tone: "warn", banner: "Data may be stale; waiting for the next successful refresh." };
    case "disconnected":
      return {
        label: "Disconnected",
        tone: "bad",
        banner: `Connection lost (retry #${failures}). Showing last known state.`,
      };
    case "unauthorized":
      return {
        label: "Auth required",
        tone: "bad",
        banner: "Authentication required or credentials changed. Reload to sign in.",
      };
  }
}

export function formatDurationMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe} ms`;
  if (safe % 1000 === 0) return formatUptime(safe);
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  return formatUptime(safe);
}

export function formatRelativeAge(timestampMs: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - timestampMs);
  if (diff < 5_000) return "just now";
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export function formatTlsExpiry(expiresAtMs: number, nowMs: number): { iso: string; summary: string; tone: Tone } {
  const iso = formatUtcTimestamp(expiresAtMs);
  const diff = expiresAtMs - nowMs;
  const dayMs = 86_400_000;
  if (diff <= 0) {
    const days = Math.floor(Math.abs(diff) / dayMs);
    return { iso, summary: days > 0 ? `Expired ${days}d ago` : "Expired", tone: "bad" };
  }
  const days = Math.floor(diff / dayMs);
  if (days < 1) {
    return { iso, summary: "Expires in <1d", tone: "warn" };
  }
  return { iso, summary: `${days}d remaining`, tone: days <= 14 ? "warn" : "ok" };
}

export function formatExpectedStatus(codes?: readonly number[] | null): string {
  if (!codes || codes.length === 0) return "2xx (default)";
  return [...codes].sort((a, b) => a - b).join(", ");
}

export function mergeHistorySamples(latestPage: readonly Sample[], olderSamples: readonly Sample[]): Sample[] {
  const seen = new Set<string>();
  const merged: Sample[] = [];
  for (const list of [latestPage, olderSamples]) {
    for (const sample of list) {
      const key = JSON.stringify(sample);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(sample);
      if (merged.length >= MAX_HISTORY_SAMPLES) return merged;
    }
  }
  return merged;
}

export function summarizeSamples(samples: readonly Sample[]) {
  // history arrives in descending row order, so reverse before the stable timestamp sort
  const chronological = samples
    .filter((s) => s.outcome !== "skipped")
    .reverse()
    .sort((a, b) => a.checked_at_ms - b.checked_at_ms);
  const latest = chronological.at(-1);
  let up = 0;
  const durations: number[] = [];
  const reasons = new Map<FailureReason, number>();

  for (const sample of chronological) {
    if (sample.outcome === "up") up++;
    durations.push(Math.max(0, sample.duration_ms));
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
  const reasonCounts = Array.from(reasons.entries())
    .map(([reason, count]) => ({ reason, label: reasonLabel(reason) || reason, count }))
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
  const exp = Math.floor(Math.log10(maxValue));
  const mag = 10 ** exp;
  const norm = maxValue / mag;
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (norm <= step) return Math.max(10, Math.ceil(step * mag));
  }
  return Math.max(10, Math.ceil(10 * mag));
}

export interface AvailabilitySlot {
  startMs: number;
  endMs: number;
  total: number;
  up: number;
  tone: Tone;
  sample: Sample | undefined;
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
      sample: end - start === 1 ? samples[start] : undefined,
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
  const baseline = round1(pad.top + plotH);

  const maxY = niceScaleMax(Math.max(...samples.map((s) => s.duration_ms)));
  const startMs = samples[0]?.checked_at_ms ?? 0;
  const endMs = samples.at(-1)?.checked_at_ms ?? 0;
  const span = endMs - startMs;

  const points = samples.map((sample, idx) => {
    let x: number;
    if (samples.length === 1) {
      x = pad.left + plotW / 2;
    } else if (span <= 0) {
      x = pad.left + (idx / (samples.length - 1)) * plotW;
    } else {
      x = pad.left + ((sample.checked_at_ms - startMs) / span) * plotW;
    }
    const clamped = Math.max(0, sample.duration_ms);
    const y = pad.top + plotH - (clamped / maxY) * plotH;
    return { x: round1(x), y: round1(y), sample };
  });

  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ");
  const areaPath =
    points.length >= 2 ? `${linePath} L${points[points.length - 1]!.x} ${baseline} L${points[0]!.x} ${baseline} Z` : "";
  const midVal = Math.round(maxY / 2);
  const yTicks = [maxY, midVal, 0].map((value) => ({ value, y: round1(pad.top + plotH - (value / maxY) * plotH) }));

  return { yTicks, points, linePath, areaPath, startMs, endMs };
}
