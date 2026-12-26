/** @jsxRuntime classic */
/** @jsx h */
import { followRow } from "./selection";
import { bindTheme, pageTitle } from "./shell";
import { localTime, relativeTime } from "./time";
import { h } from "./dom";
import { type ConnectionState, deriveConnectionState, nextBackoffMs, selectStatusMessage } from "./model";

type Connection = { kind: "connecting" | "live" | "unauthorized" } | { kind: "disconnected"; failures: number };
export type Load = {
  <T>(path: string, valid: (body: unknown) => body is T): Promise<T>;
  <T>(path: string, valid: (body: unknown) => body is T, optional: true): Promise<T | null>;
};

export type Loader = (signal: AbortSignal) => Load;

interface LiveView {
  popstate?(): void;
  update(load: Load, signal: AbortSignal, loader: Loader): Promise<void>;
  suspend?(): void;
  unauthorized(): void;
  tick?(state: ConnectionState, nowMs: number): void;
}

export function startLive(doc: Document, fetchFn: typeof fetch, view: LiveView) {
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
        if (paused) {
          cancel();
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
  const lifecycle = new AbortController();
  const { signal: lifetime } = lifecycle;
  bindTheme(doc, lifetime);

  const syncStatusUi = () => {
    const nowMs = Date.now();
    const eff = deriveConnectionState({ paused, conn: conn.kind, sinceMs: lastOkMs ?? connectedAt, nowMs });
    view.tick?.(eff, nowMs);
    const info = selectStatusMessage(eff, failures());
    liveHost.dataset.state = eff;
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

    const banner =
      eff === "disconnected" && last === undefined
        ? `Couldn’t load current monitoring data (retry #${failures()}). Select Refresh to try again.`
        : (info.banner ?? "");
    bannerHost.hidden = !banner;
    if (banner) bannerHost.dataset.tone = info.tone;
    bannerHost.textContent = banner;
    if (lastBanner !== banner) {
      lastBanner = banner;
      announceHost.textContent = banner || (paused ? "Live updates paused." : "Live updates resumed.");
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
    view.suspend?.();
  }

  function stopUnauthorized() {
    cancel();
    conn = { kind: "unauthorized" };
    pageTitle(doc, "");
    pillEl.removeAttribute("title");
    view.unauthorized();
    syncStatusUi();
  }

  function loader(signal: AbortSignal): Load {
    async function load<T>(path: string, valid: (body: unknown) => body is T): Promise<T>;
    async function load<T>(path: string, valid: (body: unknown) => body is T, optional: true): Promise<T | null>;
    async function load<T>(path: string, valid: (body: unknown) => body is T, optional?: true): Promise<T | null> {
      signal.throwIfAborted();
      const response = await fetchFn(path, { credentials: "same-origin", cache: "no-store", signal });
      signal.throwIfAborted();
      if (response.status === 401 || (response.status === 403 && !optional)) stopUnauthorized();
      if (response.status === 403 && optional) return null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body: unknown = await response.json();
      signal.throwIfAborted();
      if (!valid(body)) throw new Error("Invalid monitoring response");
      return body;
    }
    return load;
  }

  async function poll(force = false) {
    if (inactive()) return;
    if (!force && paused) return;
    // Routine status polls must not restart independent history requests.
    inflight?.abort();
    clearTimer();
    inflight = new AbortController();
    const { signal } = inflight;

    try {
      await view.update(loader(signal), signal, loader);
      if (signal.aborted) return;
      conn = { kind: "live" };
      lastOkMs = Date.now();
      updated.textContent = localTime(lastOkMs);
      pillEl.setAttribute("title", "Updated " + updated.textContent);
    } catch {
      if (signal.aborted) return;
      view.suspend?.();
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
      lifecycle.abort();
      cancel();
      clearInterval(tickTimer);
    },
  };
}
