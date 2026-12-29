/** @jsxRuntime classic */
/** @jsx h */
import { followRow } from "./selection";
import { localTime, relativeTime } from "./time";
import { h } from "./dom";
import {
  type Connection,
  POLL_INTERVAL_MS,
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
    if (!valid(body)) throw new Error("Invalid response");
    return body;
  }
  return load;
}

type BeforeCommit = (signal: AbortSignal) => Promise<void> | undefined;

// a press on a server-rendered link can start before the module loads.
export function startAfterPress(start: () => void) {
  if (typeof document === "undefined") return;
  if (!document.querySelector("main a:active")) return start();
  const gesture = new AbortController();
  const release = () => {
    gesture.abort();
    window.requestAnimationFrame(() => startAfterPress(start));
  };
  for (const name of ["pointerup", "pointercancel", "blur"]) {
    window.addEventListener(name, release, { capture: name !== "blur", signal: gesture.signal });
  }
}

interface LiveView {
  popstate?(): void;
  update(load: Load, signal: AbortSignal, beforeCommit: BeforeCommit): Promise<void>;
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
  let conn: Connection = "connecting";
  let failures = 0;
  const connectedAt = Date.now();
  let lastOkMs: number | undefined;
  let started = performance.now();
  let ageMs = 0;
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
        if (!paused) void poll(true);
        else if (waiting) clearTimeout(timer);
        else cancel();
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
    const eff = deriveConnectionState(conn, paused, ageMs);
    if (held && eff === "live") return;
    view.tick?.(eff, nowMs, refreshing);
    const { label, tone, banner } = selectStatusMessage(eff, failures);
    const show = lastOkMs !== undefined && conn !== "unauthorized";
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
  const inactive = () => lifetime.aborted || hidden() || conn === "unauthorized";

  function cancel() {
    waiting = false;
    refreshing = false;
    inflight?.abort();
    clearTimeout(timer);
  }

  function stopUnauthorized() {
    cancel();
    endPress();
    conn = "unauthorized";
    failures = 0;
    view.unauthorized();
    syncStatusUi();
  }

  const loader = (signal: AbortSignal) => createLoader(fetchFn, signal, stopUnauthorized);

  // A refresh can move or replace a pressed link before the browser sends click.
  // Read and handle access loss immediately, only delay committing the view.
  const pressed = new Set<number>();
  let held: AbortController | undefined;
  let waiting = false;
  function endPress() {
    pressed.clear();
    held?.abort();
    held = undefined;
  }
  function release(e: PointerEvent) {
    if (!pressed.delete(e.pointerId) || pressed.size) return;
    // allow the browser to dispatch the native click before rows move.
    win?.requestAnimationFrame(() => {
      if (!pressed.size) endPress();
    });
  }
  function schedule(delay: number) {
    if (!paused && !inactive()) timer = setTimeout(() => void poll(), delay);
  }
  function beforeCommit(signal: AbortSignal) {
    // Keep polling during a long press. The next poll supersedes this one.
    if (!held || signal.aborted) return;
    if (signal === inflight?.signal) {
      waiting = true;
      syncStatusUi();
      schedule(POLL_INTERVAL_MS);
    }
    const finished = AbortSignal.any([held.signal, signal]);
    return new Promise<void>((resolve) => {
      finished.onabort = () => resolve();
    });
  }

  async function poll(force = false) {
    if (inactive() || (!force && paused)) return;
    cancel();
    inflight = new AbortController();
    refreshing = true;
    const { signal } = inflight;

    try {
      await view.update(loader(signal), signal, beforeCommit);
      if (signal.aborted) return;
      conn = "live";
      failures = 0;
      lastOkMs = Date.now();
      started = performance.now();
      ageMs = 0;
      updated.textContent = localTime(lastOkMs);
      pillEl.setAttribute("title", "Updated " + updated.textContent);
    } catch {
      if (signal.aborted) return;
      conn = "disconnected";
      failures++;
    }
    clearTimeout(timer);
    waiting = false;
    refreshing = false;
    syncStatusUi();
    schedule(nextBackoffMs(failures));
  }

  const onVisibility = () => {
    if (hidden()) {
      cancel();
      endPress();
    } else {
      syncStatusUi();
      void poll();
    }
  };
  const pop = () => {
    if (conn !== "unauthorized") view.popstate?.();
  };
  const options = { signal: lifetime };
  const win = doc.defaultView;
  function listen<K extends keyof WindowEventMap>(name: K, handle: (event: WindowEventMap[K]) => void) {
    win?.addEventListener(name, handle, options);
  }
  listen("pointerdown", (event) => {
    if (event.button > 1) return;
    pressed.add(event.pointerId);
    held ??= new AbortController();
  });
  listen("pointerup", release);
  listen("pointercancel", release);
  // The pointer can return after a release outside the window.
  listen("pointermove", (e) => {
    if (!e.buttons) release(e);
  });
  listen("blur", endPress);
  listen("popstate", pop);
  doc.addEventListener("visibilitychange", onVisibility, options);
  listen("click", followRow);
  listen("auxclick", followRow);
  const tickTimer = setInterval(syncStatusUi, 1000);

  if (hidden()) syncStatusUi();
  else void poll();

  return {
    loader,
    beforeCommit,
    refresh: () => poll(true),
    destroy() {
      endPress();
      lifecycle.abort();
      cancel();
      clearInterval(tickTimer);
    },
  };
}
