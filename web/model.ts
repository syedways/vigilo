export type ProbeKind = "http" | "tcp";
export type Outcome = "up" | "down";
export type FailureReason = "dns" | "connect" | "tls" | "timeout" | "unexpected_response" | "error";

export interface Sample {
  source: string;
  checked_at_ms: number;
  duration_ms: number;
  outcome: Outcome | string;
  reason?: FailureReason | string | null;
  status_code?: number | null;
  tls_expires_at_ms?: number | null;
  detail?: string | null;
}

export interface CheckInfo {
  id: string;
  name?: string;
  kind: ProbeKind | string;
  group?: string | null;
  link?: string | null;
  stale?: boolean;
  latest?: Sample | null;
}

export interface CheckList {
  checks: CheckInfo[];
}

export interface ServerInfo {
  started_at_ms: number;
  uptime_ms: number;
  startup_grace_ms?: number;
  in_startup_grace?: boolean;
}

export interface AgentInfo {
  name: string;
  last_contact_ms?: number | null;
  online: boolean;
}

export interface AgentList {
  agents: AgentInfo[];
}

export interface HistoryPage {
  samples: Sample[];
  next_cursor?: string | null;
}

export interface StatusSnapshot {
  captured_at_ms: number;
  server: ServerInfo;
  checks: CheckInfo[];
  agents: AgentInfo[];
}

export type StatusGroup = "attention" | "pending" | "up";
export type CheckFilter = "all" | StatusGroup;
export type AgentStatus = "online" | "offline" | "never_seen";
export type AgentFilter = "all" | AgentStatus;
export type ConnectionState = "live" | "paused" | "stale" | "disconnected" | "unauthorized";
export type Tone = "ok" | "warn" | "bad";

export const POLL_INTERVAL_MS = 5_000;
export const STALE_AFTER_MS = 30_000;
export const MAX_BACKOFF_MS = 60_000;
export const STATUS_GROUP_ORDER: readonly StatusGroup[] = ["attention", "pending", "up"];

export function checkGroup(check: CheckInfo): StatusGroup {
  if (check.stale) return "attention";
  if (!check.latest) return "pending";
  return check.latest.outcome === "up" ? "up" : "attention";
}

export function checkDisplayName(check: CheckInfo): string {
  return check.name || check.id;
}

export function kindLabel(kind: string): string {
  switch (kind) {
    case "http": return "HTTP";
    case "tcp": return "TCP";
    default: return kind.toUpperCase();
  }
}

export function outcomeLabel(sample?: Sample | null): string {
  if (!sample) return "Pending";
  switch (sample.outcome) {
    case "up": return "Up";
    case "down": return "Down";
    default: return "Error";
  }
}

export function checkOutcomeLabel(check: CheckInfo, inStartupGrace = false): string {
  const base = check.latest
    ? outcomeLabel(check.latest)
    : inStartupGrace
      ? "Startup grace"
      : "Pending";
  return check.stale ? `${base} (Stale)` : base;
}

export function checkOutcomeTone(check: CheckInfo): Tone | undefined {
  if (check.stale) {
    return check.latest && check.latest.outcome !== "up" ? "bad" : "warn";
  }
  return outcomeTone(check.latest);
}

export function reasonLabel(reason?: string | null): string {
  switch (reason) {
    case "dns": return "DNS";
    case "connect": return "Connect";
    case "tls": return "TLS";
    case "timeout": return "Timed out";
    case "unexpected_response": return "Unexpected response";
    case "error": return "Error";
    case null:
    case undefined:
    case "":
      return "";
    default:
      return reason;
  }
}

export function outcomeTone(sample?: Sample | null): Tone | undefined {
  if (!sample) return "warn";
  return sample.outcome === "up" ? "ok" : "bad";
}

export function groupTitle(group: StatusGroup): string {
  switch (group) {
    case "attention": return "Needs attention";
    case "pending": return "Pending";
    case "up": return "Healthy";
  }
}

export function agentStatus(agent: AgentInfo): AgentStatus {
  if (agent.online) return "online";
  return agent.last_contact_ms != null ? "offline" : "never_seen";
}

export function agentStatusLabel(status: AgentStatus): string {
  switch (status) {
    case "online": return "Online";
    case "offline": return "Offline";
    case "never_seen": return "Never seen";
  }
}

export function agentStatusTone(status: AgentStatus): Tone {
  switch (status) {
    case "online": return "ok";
    case "offline": return "bad";
    case "never_seen": return "warn";
  }
}

export function filterAndGroupChecks(
  checks: readonly CheckInfo[],
  query: string,
  filter: CheckFilter,
): Record<StatusGroup, CheckInfo[]> {
  const needle = query.trim().toLowerCase();
  const grouped: Record<StatusGroup, CheckInfo[]> = {
    attention: [],
    pending: [],
    up: [],
  };
  for (const check of checks) {
    if (needle) {
      const hay = `${check.id}\n${check.name ?? ""}\n${check.group ?? ""}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    const group = checkGroup(check);
    if (filter !== "all" && group !== filter) continue;
    grouped[group].push(check);
  }
  return grouped;
}

export function filterAgents(
  agents: readonly AgentInfo[],
  query: string,
  filter: AgentFilter,
): AgentInfo[] {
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
  let attention = 0;
  let pending = 0;
  let up = 0;
  for (const check of checks) {
    const group = checkGroup(check);
    if (group === "attention") attention++;
    else if (group === "pending") pending++;
    else up++;
  }
  let onlineAgents = 0;
  for (const agent of agents) {
    if (agent.online) onlineAgents++;
  }
  return { attention, pending, up, onlineAgents, totalAgents: agents.length };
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

export function syncUptimeClock(
  prev: UptimeClock | undefined,
  server: ServerInfo,
  nowMs: number,
): UptimeClock {
  if (!prev || prev.startedAtMs !== server.started_at_ms) {
    return {
      startedAtMs: server.started_at_ms,
      baseUptimeMs: server.uptime_ms,
      syncedAtMs: nowMs,
    };
  }
  const projected = prev.baseUptimeMs + Math.max(0, nowMs - prev.syncedAtMs);
  // Avoid minor (<1.5s) backward jumps from poll latency while keeping server truth on larger drift.
  const baseUptimeMs = projected > server.uptime_ms && projected - server.uptime_ms < 1500
    ? projected
    : server.uptime_ms;
  return {
    startedAtMs: server.started_at_ms,
    baseUptimeMs,
    syncedAtMs: nowMs,
  };
}

export function freezeUptimeClock(clock: UptimeClock, nowMs: number): UptimeClock {
  if (clock.frozenUptimeMs !== undefined) return clock;
  return {
    ...clock,
    frozenUptimeMs: clock.baseUptimeMs + Math.max(0, nowMs - clock.syncedAtMs),
  };
}

export function currentUptimeMs(
  clock: UptimeClock,
  conn: ConnectionState,
  nowMs: number,
): number {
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
  conn: ConnectionState;
  lastOkMs: number;
  nowMs: number;
}): ConnectionState {
  if (params.conn === "unauthorized") return "unauthorized";
  if (params.paused) return "paused";
  if (params.conn === "disconnected") return "disconnected";
  if (params.nowMs - params.lastOkMs > STALE_AFTER_MS) return "stale";
  return "live";
}

export function selectStatusMessage(
  state: ConnectionState,
  failures: number,
): { label: string; tone: Tone; banner?: string } {
  switch (state) {
    case "live":
      return { label: "Live", tone: "ok" };
    case "paused":
      return { label: "Paused", tone: "warn" };
    case "stale":
      return {
        label: "Stale",
        tone: "warn",
        banner: "Data may be stale; waiting for the next successful refresh.",
      };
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
