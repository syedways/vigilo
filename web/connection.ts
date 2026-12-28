import type { ServerInfo, Tone } from "./model";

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

export function deriveConnectionState(conn: Connection["kind"], paused: boolean, ageMs: number): ConnectionState {
  if (conn === "unauthorized") return conn;
  if (paused) return "paused";
  if (conn === "disconnected") return conn;
  return ageMs > STALE_AFTER_MS ? "stale" : conn;
}

function status(label: string, tone: Tone, banner = "") {
  return { label, tone, banner };
}

export function selectStatusMessage(state: ConnectionState, failures: number) {
  switch (state) {
    case "connecting":
      return status("Connecting", "warn");
    case "live":
      return status("Live", "ok");
    case "paused":
      return status("Paused", "warn", failures ? "Refresh failed. Select Refresh to retry." : "");
    case "stale":
      return status("Stale", "warn", "Waiting for fresh data.");
    case "disconnected":
      return status("Disconnected", "bad", `Connection lost (retry #${failures}). Showing last known state.`);
    case "unauthorized":
      return status("Sign in required", "bad", "Reload to sign in.");
  }
}
