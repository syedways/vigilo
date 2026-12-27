/** @jsxRuntime classic */
/** @jsx h */
import { followRow } from "./selection";
import { localTime, relativeTime } from "./time";
import { h } from "./dom";
import {
  type Connection,
  type ConnectionState,
  deriveConnectionState,
  nextBackoffMs,
  selectStatusMessage,
  STALE_AFTER_MS,
} from "./connection";
import type { Guard } from "./guards";

export type FetchPage = (path: string, options: RequestInit) => Promise<Response>;
export type Load = ReturnType<typeof createLoader>;

function createLoader(fetchFn: FetchPage, signal: AbortSignal, stopUnauthorized: () => void) {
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

interface LiveView {
  popstate?(): void;
  update(load: Load, signal: AbortSignal): Promise<void>;
  unauthorized(): void;
  tick?(state: ConnectionState, asOfMs: number): void;
}

export function startLive(doc: Document, fetchFn: FetchPage, view: LiveView) {
  const host = (name: string) => doc.querySelector<HTMLElement>("[data-vigilo-" + name + "]");
  const liveHost = host("live");
  const bannerHost = host("banner");
  const announceHost = host("announce");
  if (!liveHost || !bannerHost || !announceHost) return;

  let paused = false;
  let conn: Connection = { kind: "connecting" };
  const connectedAt = Date.now();
  let lastOkMs: number | undefined;
  const failures = () => (conn.kind === "disconnected" ? conn.failures : 0);
  const pillEl = <span class="pill">Connecting</span>;
  const ageLabel = <summary />;
  const updated = <small />;
  const freshness = (
    <details class="freshness" hidden>
      {ageLabel}
      {updated}
    </details>
  );
  const pauseBtn = (
    <button
      type="button"
      aria-pressed="false"
      onClick={() => {
        paused = !paused;
        if (paused) cancelPoll();
        else void poll(true);
        syncStatusUi();
      }}>
      Pause
    </button>
  );
  liveHost.replaceChildren(
    pillEl,
    freshness,
    pauseBtn,
    <button type="button" onClick={() => void poll(true)}>
      Refresh
    </button>,
  );

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let inflight: AbortController | undefined;
  let lastMessage = "";
  const lifecycle = new AbortController();
  const { signal: lifetime } = lifecycle;

  const syncStatusUi = () => {
    const nowMs = Date.now();
    const sinceMs = lastOkMs ?? connectedAt;
    const eff = deriveConnectionState({ paused, conn: conn.kind, sinceMs, nowMs });
    // freeze uptime at the stale boundary even if the tab was hidden when it passed.
    view.tick?.(eff, eff === "stale" ? sinceMs + STALE_AFTER_MS : nowMs);
    const info = selectStatusMessage(eff, failures());
    const last = lastOkMs;
    const show = last !== undefined && conn.kind !== "unauthorized";
    freshness.toggleAttribute("hidden", !show);
    if (show) {
      const age = "Updated " + relativeTime(last, nowMs);
      if (ageLabel.textContent !== age) ageLabel.textContent = age;
    }
    for (const node of doc.querySelectorAll<HTMLElement>("time[data-relative]")) {
      const label = relativeTime(Number(node.dataset.relative), nowMs);
      if (node.firstChild && node.textContent !== label) node.firstChild.nodeValue = label;
    }
    pillEl.textContent = info.label;
    pillEl.dataset.tone = info.tone;
    pauseBtn.textContent = paused ? "Resume" : "Pause";
    pauseBtn.setAttribute("aria-pressed", String(paused));

    const banner = info.banner ?? "";
    bannerHost.hidden = !banner;
    if (banner) bannerHost.dataset.tone = info.tone;
    bannerHost.textContent = banner;
    const message = banner || (paused ? "Live updates paused." : "");
    if (lastMessage !== message) {
      lastMessage = message;
      announceHost.textContent = message || "Live updates resumed.";
    }
  };

  const inactive = () => lifetime.aborted || doc.visibilityState === "hidden" || conn.kind === "unauthorized";

  function cancelPoll() {
    inflight?.abort();
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }

  function suspend() {
    cancelPoll();
    clearInterval(tickTimer);
    tickTimer = undefined;
  }

  function stopUnauthorized() {
    suspend();
    conn = { kind: "unauthorized" };
    view.unauthorized();
    syncStatusUi();
  }

  const loader = (signal: AbortSignal) => createLoader(fetchFn, signal, stopUnauthorized);

  async function poll(force = false) {
    if (inactive() || (paused && !force)) return;
    cancelPoll();
    inflight = new AbortController();
    const { signal } = inflight;

    try {
      await view.update(loader(signal), signal);
      if (signal.aborted) return;
      conn = { kind: "live" };
      lastOkMs = Date.now();
      updated.textContent = localTime(lastOkMs);
      pillEl.setAttribute("title", "Updated " + updated.textContent);
    } catch {
      if (signal.aborted) return;
      conn = { kind: "disconnected", failures: failures() + 1 };
    }
    syncStatusUi();
    if (!paused && !inactive()) pollTimer = setTimeout(() => void poll(), nextBackoffMs(failures()));
  }

  const onVisibility = () => {
    if (inactive()) return suspend();
    tickTimer ??= setInterval(syncStatusUi, 1000);
    syncStatusUi();
    void poll();
  };
  const pop = () => {
    if (conn.kind !== "unauthorized") view.popstate?.();
  };
  const options = { signal: lifetime };
  doc.defaultView?.addEventListener("popstate", pop, options);
  doc.addEventListener("visibilitychange", onVisibility, options);
  doc.addEventListener("click", followRow, options);
  doc.addEventListener("auxclick", followRow, options);
  onVisibility();

  return {
    loader,
    refresh: () => poll(true),
    destroy() {
      lifecycle.abort();
      suspend();
    },
  };
}
