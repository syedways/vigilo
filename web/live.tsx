/** @jsxRuntime classic */
/** @jsx h */
import { followRow } from "./selection";
import { localTime, relativeTime } from "./time";
import { h } from "./dom";
import { type ConnectionState, deriveConnectionState, nextBackoffMs, selectStatusMessage } from "./model";

type Connection = { kind: "connecting" | "live" | "unauthorized" } | { kind: "disconnected"; failures: number };
export type Load = <T>(path: string, valid: (body: unknown) => body is T) => Promise<T>;

interface LiveView {
  popstate?(): void;
  update(load: Load, signal: AbortSignal): Promise<void>;
  unauthorized(): void;
  tick?(state: ConnectionState, nowMs: number): void;
}

export function startLive(doc: Document, fetchFn: typeof fetch, view: LiveView) {
  const liveHost = doc.querySelector<HTMLElement>("[data-vigilo-live]");
  const bannerHost = doc.querySelector<HTMLElement>("[data-vigilo-banner]");
  const announceHost = doc.querySelector<HTMLElement>("[data-vigilo-announce]");
  if (!liveHost || !bannerHost || !announceHost) return undefined;

  let paused = false;
  let conn: Connection = { kind: "connecting" };
  const connectedAt = Date.now();
  let lastOkMs: number | undefined;
  const failures = () => (conn.kind === "disconnected" ? conn.failures : 0);
  const pillEl = <span class="pill">Connecting</span>;
  const freshness = doc.createElement("details");
  const ageLabel = doc.createElement("summary");
  const updated = doc.createElement("small");
  freshness.append(ageLabel, updated);
  freshness.className = "freshness";
  freshness.hidden = true;
  const pauseBtn = (
    <button
      type="button"
      aria-pressed="false"
      onClick={() => {
        paused = !paused;
        if (paused) {
          inflight?.abort();
          clearTimer();
        } else if (conn.kind !== "unauthorized") {
          void poll(true);
        }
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
  let lastBanner = "";
  let destroyed = false;

  const announce = (msg: string) => {
    if (announceHost.textContent !== msg) announceHost.textContent = msg;
  };

  const syncStatusUi = () => {
    const nowMs = Date.now();
    const eff = deriveConnectionState({ paused, conn: conn.kind, sinceMs: lastOkMs ?? connectedAt, nowMs });
    view.tick?.(eff, nowMs);
    const info = selectStatusMessage(eff, failures());
    if (lastOkMs !== undefined && conn.kind !== "unauthorized") {
      freshness.hidden = false;
      const age = "Updated " + relativeTime(lastOkMs, nowMs);
      if (ageLabel.textContent !== age) ageLabel.textContent = age;
      const exact = localTime(lastOkMs);
      if (updated.textContent !== exact) updated.textContent = exact;
      freshness.title = exact;
    } else freshness.hidden = true;
    for (const node of doc.querySelectorAll<HTMLElement>("time[data-relative]")) {
      const label = relativeTime(Number(node.dataset.relative), nowMs);
      if (node.firstChild && node.textContent !== label) node.firstChild.nodeValue = label;
    }
    pillEl.textContent = info.label;
    pillEl.setAttribute("data-tone", info.tone);
    pauseBtn.textContent = paused ? "Resume" : "Pause";
    pauseBtn.setAttribute("aria-pressed", String(paused));

    const banner = info.banner ?? "";
    bannerHost.hidden = !banner;
    if (banner) bannerHost.setAttribute("data-tone", info.tone);
    bannerHost.textContent = banner;
    if (lastBanner !== banner) {
      lastBanner = banner;
      announce(banner || (paused ? "Live updates paused." : "Live updates resumed."));
    }
  };

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function scheduleNext() {
    clearTimer();
    if (destroyed || paused || doc.visibilityState === "hidden" || conn.kind === "unauthorized") return;
    timer = setTimeout(() => void poll(), nextBackoffMs(failures()));
  }

  function stopUnauthorized() {
    inflight?.abort();
    clearTimer();
    conn = { kind: "unauthorized" };
    view.unauthorized();
    syncStatusUi();
  }

  function loader(signal: AbortSignal): Load {
    return async function load<T>(path: string, valid: (body: unknown) => body is T): Promise<T> {
      signal.throwIfAborted();
      const response = await fetchFn(path, { credentials: "same-origin", cache: "no-store", signal });
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) stopUnauthorized();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body: unknown = await response.json();
      signal.throwIfAborted();
      if (!valid(body)) throw new Error("Invalid monitoring response");
      return body;
    };
  }

  async function poll(force = false) {
    if (destroyed || doc.visibilityState === "hidden" || conn.kind === "unauthorized") return;
    if (!force && paused) return;
    clearTimer();
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;

    try {
      await view.update(loader(controller.signal), controller.signal);
      if (controller.signal.aborted) return;
      conn = { kind: "live" };
      lastOkMs = Date.now();
      pillEl.setAttribute("title", "Updated " + localTime(lastOkMs));
    } catch {
      if (controller.signal.aborted) return;
      conn = { kind: "disconnected", failures: failures() + 1 };
    }
    syncStatusUi();
    scheduleNext();
  }

  const onVisibility = () => {
    if (doc.visibilityState === "hidden") {
      inflight?.abort();
      clearTimer();
    } else {
      syncStatusUi();
      void poll();
    }
  };
  const pop = () => {
    if (conn.kind !== "unauthorized") view.popstate?.();
  };
  doc.defaultView?.addEventListener("popstate", pop);
  doc.addEventListener("visibilitychange", onVisibility);
  doc.addEventListener("click", followRow);
  doc.addEventListener("auxclick", followRow);
  const tickTimer = setInterval(syncStatusUi, 1000);

  if (doc.visibilityState !== "hidden") void poll();
  else syncStatusUi();

  return {
    loader,
    refresh: () => poll(true),
    destroy() {
      destroyed = true;
      inflight?.abort();
      clearTimer();
      clearInterval(tickTimer);
      doc.defaultView?.removeEventListener("popstate", pop);
      doc.removeEventListener("visibilitychange", onVisibility);
      doc.removeEventListener("click", followRow);
      doc.removeEventListener("auxclick", followRow);
    },
  };
}
