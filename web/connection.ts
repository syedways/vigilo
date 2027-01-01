import type { ServerInfo, Tone } from "./model";
import type { Guard } from "./guards";

export type FetchPage = (path: string, options: RequestInit) => Promise<Response>;
export type Load = ReturnType<typeof createLoader>;

export function createLoader(fetchFn: FetchPage, owner: AbortSignal, stopUnauthorized: () => void) {
  async function load<T>(path: string, valid: Guard<T>): Promise<T>;
  async function load<T>(path: string, valid: Guard<T>, optional: 403 | 404): Promise<T | null>;
  async function load<T>(path: string, valid: Guard<T>, optional?: 403 | 404): Promise<T | null> {
    owner.throwIfAborted();
    const deadline = new AbortController();
    const signal = AbortSignal.any([owner, deadline.signal]);
    // bound both headers and body even if the transport ignores cancellation.
    const timer = setTimeout(() => deadline.abort(), STALE_AFTER_MS);
    const aborted = new Promise<never>((_, reject) => {
      signal.onabort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    });
    try {
      return await Promise.race([read(path, valid, signal, optional), aborted]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function read<T>(path: string, valid: Guard<T>, signal: AbortSignal, optional?: 403 | 404): Promise<T | null> {
    const response = await fetchFn(path, { credentials: "same-origin", cache: "no-store", signal });
    signal.throwIfAborted();
    const { status } = response;
    if (status === optional) return null;
    if (status === 401 || status === 403) stopUnauthorized();
    if (!response.ok) throw new Error(`HTTP ${status}`);
    const body: unknown = await response.json();
    signal.throwIfAborted();
    if (!valid(body)) throw new Error("Invalid response");
    return body;
  }
  return load;
}

export type Connection = "connecting" | "live" | "partial" | "unauthorized" | "disconnected";
export type ConnectionState = Connection | "paused" | "stale";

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
  // A hidden tab can miss the moment its last snapshot became stale.
  const until = Math.min(nowMs, clock.syncedAtMs + STALE_AFTER_MS);
  return { ...clock, frozenUptimeMs: projectedUptime(clock, until) };
}

export function currentUptimeMs(clock: UptimeClock, conn: ConnectionState, nowMs: number): number {
  return clock.frozenUptimeMs ?? (conn === "live" ? projectedUptime(clock, nowMs) : clock.baseUptimeMs);
}

export function nextBackoffMs(failures: number): number {
  return Math.min(MAX_BACKOFF_MS, POLL_INTERVAL_MS * 2 ** Math.max(0, failures));
}

export function deriveConnectionState(conn: Connection, paused: boolean, ageMs: number): ConnectionState {
  if (conn === "unauthorized") return conn;
  if (paused) return "paused";
  if (conn === "disconnected") return conn;
  return ageMs > STALE_AFTER_MS ? "stale" : conn;
}

const messages = {
  connecting: ["Connecting", "warn"],
  live: ["Live", "ok"],
  partial: ["Partial", "warn", "Monitor diagnostics may be out of date. Select Refresh to retry."],
  paused: ["Paused", "warn"],
  stale: ["Stale", "warn", "Waiting for fresh data."],
  disconnected: ["Disconnected", "bad"],
  unauthorized: ["Sign in required", "bad", "Reload to sign in."],
} satisfies Record<ConnectionState, [string, Tone, string?]>;

export function selectStatusMessage(state: ConnectionState, failures: number, connection: Connection) {
  const [label, tone, message = ""] = messages[state];
  let banner = message;
  if (connection === "partial" && state !== "partial") {
    banner = state === "paused" ? messages.partial[2] : message + " " + messages.partial[2];
  } else if (state === "paused" && failures) banner = "Refresh failed. Select Refresh to retry.";
  if (state === "disconnected") banner = "Connection lost (retry #" + failures + "). Showing last known state.";
  return { label, tone, banner };
}
