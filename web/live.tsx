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
    const { status } = response;
    if (status === optional) return null;
    if (status === 401 || status === 403) stopUnauthorized();
    if (!response.ok) throw new Error(`HTTP ${status}`);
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
  tick?(state: ConnectionState, nowMs: number, refreshing: boolean): void;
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
  let started = performance.now();
  let ageMs = 0;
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
        if (paused) cancel();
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

  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: AbortController | undefined;
  let refreshing = false;
  let lastMessage = "";
  const lifecycle = new AbortController();
  const { signal: lifetime } = lifecycle;

  const syncStatusUi = () => {
    const nowMs = Date.now();
    // the wall clock can go backwards, and the monotonic clock can pause during sleep.
    ageMs = Math.max(ageMs, nowMs - (lastOkMs ?? connectedAt), performance.now() - started);
    const eff = deriveConnectionState(conn.kind, paused, ageMs);
    view.tick?.(eff, nowMs, refreshing);
    const { label, tone, banner } = selectStatusMessage(eff, failures());
    const show = lastOkMs !== undefined && conn.kind !== "unauthorized";
    freshness.toggleAttribute("hidden", !show);
    if (show) {
      const age = "Updated " + relativeTime(0, ageMs);
      if (ageLabel.textContent !== age) ageLabel.textContent = age;
    }
    for (const node of doc.querySelectorAll<HTMLElement>("time[data-relative]")) {
      const label = relativeTime(Number(node.dataset.relative), nowMs);
      if (node.firstChild && node.textContent !== label) node.firstChild.nodeValue = label;
    }
    pillEl.textContent = label;
    pillEl.dataset.tone = tone;
    pauseBtn.textContent = paused ? "Resume" : "Pause";
    pauseBtn.setAttribute("aria-pressed", String(paused));

    bannerHost.hidden = !banner;
    if (banner) bannerHost.dataset.tone = tone;
    bannerHost.textContent = banner;
    const message = banner || (paused ? "Live updates paused." : "");
    if (lastMessage !== message) {
      lastMessage = message;
      announceHost.textContent = message || "Live updates resumed.";
    }
  };

  const hidden = () => doc.visibilityState === "hidden";
  const inactive = () => lifetime.aborted || hidden() || conn.kind === "unauthorized";

  function cancel() {
    refreshing = false;
    inflight?.abort();
    clearTimeout(timer);
    timer = undefined;
  }

  function stopUnauthorized() {
    cancel();
    conn = { kind: "unauthorized" };
    view.unauthorized();
    syncStatusUi();
  }

  const loader = (signal: AbortSignal) => createLoader(fetchFn, signal, stopUnauthorized);

  async function poll(force = false) {
    if (inactive()) return;
    if (!force && paused) return;
    cancel();
    inflight = new AbortController();
    refreshing = true;
    const { signal } = inflight;

    try {
      await view.update(loader(signal), signal);
      if (signal.aborted) return;
      conn = { kind: "live" };
      lastOkMs = Date.now();
      started = performance.now();
      ageMs = 0;
      updated.textContent = localTime(lastOkMs);
      pillEl.setAttribute("title", "Updated " + updated.textContent);
    } catch {
      if (signal.aborted) return;
      conn = { kind: "disconnected", failures: failures() + 1 };
    }
    refreshing = false;
    syncStatusUi();
    if (!paused && !inactive()) timer = setTimeout(() => void poll(), nextBackoffMs(failures()));
  }

  const onVisibility = () => {
    if (hidden()) {
      cancel();
    } else {
      syncStatusUi();
      void poll();
    }
  };
  const pop = () => {
    if (conn.kind !== "unauthorized") view.popstate?.();
  };
  const options = { signal: lifetime };
  doc.defaultView?.addEventListener("popstate", pop, options);
  doc.addEventListener("visibilitychange", onVisibility, options);
  doc.addEventListener("click", followRow, options);
  doc.addEventListener("auxclick", followRow, options);
  const tickTimer = setInterval(syncStatusUi, 1000);

  if (!hidden()) void poll();
  else syncStatusUi();

  return {
    loader,
    refresh: () => poll(true),
    destroy() {
      lifecycle.abort();
      cancel();
      clearInterval(tickTimer);
    },
  };
}
