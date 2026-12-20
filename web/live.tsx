/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from "./dom";
import {
  type ConnectionState,
  deriveConnectionState,
  formatUtcTimestamp,
  nextBackoffMs,
  selectStatusMessage,
} from "./model";

export type Load = <T>(path: string) => Promise<T>;

interface LiveView {
  update(load: Load, signal: AbortSignal): Promise<void>;
  unauthorized(): void;
  tick?(state: ConnectionState, nowMs: number): void;
}

export function startLive(doc: Document, fetchFn: typeof fetch, view: LiveView) {
  const liveHost = doc.querySelector<HTMLElement>("[data-vigilo-live]");
  const bannerHost = doc.querySelector<HTMLElement>("[data-vigilo-banner]");
  const announceHost = doc.querySelector<HTMLElement>("[data-vigilo-announce]");
  if (!liveHost || !bannerHost || !announceHost) return undefined;

  const state = {
    paused: false,
    hiddenPaused: doc.visibilityState === "hidden",
    conn: "live" as ConnectionState,
    failures: 0,
    lastOkMs: Date.now(),
    hasData: false,
  };

  let pillEl!: HTMLElement;
  let updatedEl!: HTMLElement;
  let pauseBtn!: HTMLElement;

  liveHost.replaceChildren(
    <>
      <span
        class="pill"
        ref={(el: Element) => {
          pillEl = el as HTMLElement;
        }}>
        Connecting
      </span>
      <span
        class="live-meta"
        aria-label="Last updated"
        ref={(el: Element) => {
          updatedEl = el as HTMLElement;
        }}>
        Connecting...
      </span>
      <button
        type="button"
        aria-pressed="false"
        ref={(el: Element) => {
          pauseBtn = el as HTMLElement;
        }}
        onClick={() => {
          state.paused = !state.paused;
          if (state.paused) {
            inflight?.abort();
            clearTimer();
            syncStatusUi();
          } else {
            if (state.conn !== "unauthorized") state.conn = "live";
            syncStatusUi();
            void poll(true);
          }
        }}>
        Pause
      </button>
      <button
        type="button"
        onClick={() => {
          if (state.conn !== "unauthorized") void poll(true);
        }}>
        Refresh
      </button>
    </>,
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let inflight: AbortController | undefined;
  let lastBanner = "";
  let destroyed = false;

  function announce(msg: string) {
    if (announceHost.textContent !== msg) announceHost.textContent = msg;
  }

  function syncStatusUi() {
    const nowMs = Date.now();
    const eff = deriveConnectionState({ paused: state.paused, conn: state.conn, lastOkMs: state.lastOkMs, nowMs });
    view.tick?.(eff, nowMs);
    const info = selectStatusMessage(eff, state.failures);
    pillEl.textContent = info.label;
    pillEl.setAttribute("data-tone", info.tone);
    if (state.hasData) {
      updatedEl.textContent = `Updated ${formatUtcTimestamp(state.lastOkMs)}`;
    }
    pauseBtn.textContent = state.paused ? "Resume" : "Pause";
    pauseBtn.setAttribute("aria-pressed", String(state.paused));

    if (info.banner) {
      bannerHost.hidden = false;
      bannerHost.setAttribute("data-tone", info.tone);
      bannerHost.textContent = info.banner;
      if (lastBanner !== info.banner) {
        lastBanner = info.banner;
        announce(info.banner);
      }
    } else {
      bannerHost.hidden = true;
      bannerHost.textContent = "";
      if (lastBanner !== "") {
        lastBanner = "";
        announce(state.paused ? "Live updates paused." : "Live updates resumed.");
      }
    }
  }

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function scheduleNext() {
    clearTimer();
    if (destroyed || state.paused || state.hiddenPaused || state.conn === "unauthorized") return;
    timer = setTimeout(() => void poll(), nextBackoffMs(state.failures));
  }

  function stopUnauthorized() {
    inflight?.abort();
    clearTimer();
    state.conn = "unauthorized";
    view.unauthorized();
    syncStatusUi();
  }

  function loader(signal: AbortSignal): Load {
    return async function load<T>(path: string): Promise<T> {
      signal.throwIfAborted();
      const response = await fetchFn(path, { credentials: "same-origin", cache: "no-store", signal });
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) stopUnauthorized();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    };
  }

  async function poll(force = false) {
    if (destroyed || state.hiddenPaused || state.conn === "unauthorized") return;
    if (!force && state.paused) return;
    clearTimer();
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;

    try {
      await view.update(loader(controller.signal), controller.signal);
      if (controller.signal.aborted) return;
      state.hasData = true;
      state.failures = 0;
      state.conn = "live";
      state.lastOkMs = Date.now();
    } catch {
      if (controller.signal.aborted) return;
      state.failures++;
      state.conn = "disconnected";
    }
    syncStatusUi();
    scheduleNext();
  }

  const onVisibility = () => {
    if (doc.visibilityState === "hidden") {
      state.hiddenPaused = true;
      inflight?.abort();
      clearTimer();
    } else {
      state.hiddenPaused = false;
      syncStatusUi();
      if (!state.paused && state.conn !== "unauthorized") void poll();
    }
  };
  doc.addEventListener("visibilitychange", onVisibility);
  tickTimer = setInterval(syncStatusUi, 1000);

  if (!state.hiddenPaused) void poll();
  else syncStatusUi();

  return {
    loader,
    refresh: () => poll(true),
    destroy() {
      destroyed = true;
      inflight?.abort();
      clearTimer();
      if (tickTimer !== undefined) clearInterval(tickTimer);
      doc.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
