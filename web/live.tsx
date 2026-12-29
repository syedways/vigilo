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

function afterPointer(win: Window, draw: () => void, pressed?: Set<number>) {
  const gesture = new AbortController();
  const release = (event: Event) => {
    if (pressed && event instanceof PointerEvent) {
      pressed.delete(event.pointerId);
      if (pressed.size) return;
    }
    pressed?.clear();
    gesture.abort();
    win.requestAnimationFrame(() => draw());
  };
  for (const name of ["pointerup", "pointercancel", "blur"]) {
    win.addEventListener(name, release, { capture: name !== "blur", signal: gesture.signal });
  }
  return gesture;
}

// a press on a server-rendered link can start before the module loads.
export function startAfterPress(start: () => void) {
  if (typeof document === "undefined") return;
  if (document.querySelector("main a:active")) afterPointer(window, () => startAfterPress(start));
  else start();
}

export function pointerGuard(host: HTMLElement) {
  // keep polling for permission changes and paint only the latest response after activation.
  let pointer: AbortController | undefined;
  type Part = "view" | "status" | "monitor" | "freshness";
  const pending = new Map<Part, () => void>();
  const pressed = new Set<number>();
  function press(event: PointerEvent) {
    const win = host.ownerDocument.defaultView;
    if (!win) return;
    pressed.add(event.pointerId);
    if (pointer && !pointer.signal.aborted) return;
    const gesture = afterPointer(
      win,
      () => {
        if (pointer !== gesture) return;
        pointer = undefined;
        for (const draw of pending.values()) draw();
        pending.clear();
      },
      pressed,
    );
    pointer = gesture;
  }
  host.addEventListener("pointerdown", press);
  return {
    held: () => !!pointer,
    discard: () => pending.clear(),
    render(draw: () => void, part: Part = "view", immediate = false) {
      if (pointer && !immediate) pending.set(part, draw);
      else {
        pending.delete(part);
        draw();
      }
    },
    destroy() {
      host.removeEventListener("pointerdown", press);
      pointer?.abort();
      pressed.clear();
      pointer = undefined;
      pending.clear();
    },
  };
}

interface LiveView {
  pointer?: ReturnType<typeof pointerGuard>;
  popstate?(): void;
  update(load: Load, signal: AbortSignal): Promise<void>;
  unauthorized(): void;
  tick?(state: ConnectionState, nowMs: number): void;
}

export function startLive(doc: Document, fetchFn: FetchPage, view: LiveView) {
  const host = (name: string) => doc.querySelector<HTMLElement>("[data-vigilo-" + name + "]");
  const liveHost = host("live");
  const bannerHost = host("banner");
  const announceHost = host("announce");
  if (!liveHost || !bannerHost || !announceHost) return view.pointer?.destroy();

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
  let lastMessage = "";
  const lifecycle = new AbortController();
  const { signal: lifetime } = lifecycle;

  const syncStatusUi = () => {
    const nowMs = Date.now();
    const eff = deriveConnectionState({ paused, conn: conn.kind, sinceMs: lastOkMs ?? connectedAt, nowMs });
    // freshness can wrap the header and move a pressed link. show warnings immediately.
    if (view.pointer) view.pointer.render(() => drawStatus(eff, nowMs), "status", eff !== "live");
    else drawStatus(eff, nowMs);
  };
  const drawStatus = (eff: ConnectionState, nowMs: number) => {
    view.tick?.(eff, nowMs);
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

  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  const hidden = () => doc.visibilityState === "hidden";
  const inactive = () => lifetime.aborted || hidden() || conn.kind === "unauthorized";

  function scheduleNext() {
    clearTimer();
    if (paused || inactive()) return;
    timer = setTimeout(() => void poll(), nextBackoffMs(failures()));
  }

  function cancel() {
    inflight?.abort();
    clearTimer();
  }

  function stopUnauthorized() {
    cancel();
    conn = { kind: "unauthorized" };
    view.pointer?.destroy();
    view.unauthorized();
    syncStatusUi();
  }

  const loader = (signal: AbortSignal) => createLoader(fetchFn, signal, stopUnauthorized);

  async function poll(force = false) {
    if (inactive()) return;
    if (!force && paused) return;
    cancel();
    inflight = new AbortController();
    const { signal } = inflight;

    try {
      await view.update(loader(signal), signal);
      if (signal.aborted) return;
      conn = { kind: "live" };
      // a successful poll can still be waiting for a pressed link to be released.
      const received = Date.now();
      const painted = () => {
        lastOkMs = received;
        updated.textContent = localTime(received);
        pillEl.setAttribute("title", "Updated " + updated.textContent);
      };
      if (view.pointer?.held()) {
        view.pointer.render(() => {
          painted();
          syncStatusUi();
        }, "freshness");
      } else painted();
    } catch {
      if (signal.aborted) return;
      conn = { kind: "disconnected", failures: failures() + 1 };
    }
    syncStatusUi();
    scheduleNext();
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
      view.pointer?.destroy();
      lifecycle.abort();
      cancel();
      clearInterval(tickTimer);
    },
  };
}
