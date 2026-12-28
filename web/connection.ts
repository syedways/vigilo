import type { ServerInfo, Tone } from "./model";
import type { Guard } from "./guards";

export type FetchPage = (path: string, options: RequestInit) => Promise<Response>;
export type Load = ReturnType<typeof createLoader>;

export function createLoader(fetchFn: FetchPage, signal: AbortSignal, stopUnauthorized: () => void) {
  async function load<T>(path: string, valid: Guard<T>): Promise<T>;
  async function load<T>(path: string, valid: Guard<T>, optional: 403 | 404): Promise<T | null>;
  async function load<T>(path: string, valid: Guard<T>, optional?: 403 | 404): Promise<T | null> {
    signal.throwIfAborted();
    const response = await fetchFn(path, { credentials: "same-origin", cache: "no-store", signal });
    signal.throwIfAborted();
    if (response.status === optional) return null;
    if (response.status === 401 || response.status === 403) stopUnauthorized();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body: unknown = await response.json();
    signal.throwIfAborted();
    if (!valid(body)) throw new Error("Invalid monitoring response");
    return body;
  }
  return load;
}

export type Connection = { kind: "connecting" | "live" | "unauthorized" } | { kind: "disconnected"; failures: number };
export type ConnectionState = Connection["kind"] | "paused" | "stale";

export const POLL_INTERVAL_MS = 5_000;
export const STALE_AFTER_MS = 30_000;
export const MAX_BACKOFF_MS = 60_000;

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
  conn: Connection["kind"];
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
