/** @jsxRuntime classic */
/** @jsx h */
import { bindTheme, pageTitle } from "./shell";
import { followRow } from "./selection";
import { localTime, relativeTime } from "./time";
import { h } from "./dom";
import {
  bindInitialControls,
  bootPage,
  claimStage,
  currentHref,
  currentSearch,
  hasRouter,
  setMonitorAllowed,
  stageMain,
} from "./router";
import {
  type Connection,
  type FetchPage,
  type Load,
  createLoader,
  POLL_INTERVAL_MS,
  type ConnectionState,
  deriveConnectionState,
  nextBackoffMs,
  selectStatusMessage,
} from "./connection";

export { bootPage, currentHref, currentSearch, setMonitorAllowed, stageMain };

export type Loader = (signal: AbortSignal) => Load;
export type BeforeCommit = (signal: AbortSignal) => Promise<void> | undefined;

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
  update(
    load: Load,
    signal: AbortSignal,
    beforeCommit: BeforeCommit,
    background: () => Loader | undefined,
  ): Promise<void | "partial">;
  suspend?(): void;
  unauthorized(): void;
  tick?(state: ConnectionState, nowMs: number, refreshing: boolean): void;
}

export function startLive(doc: Document, fetchFn: FetchPage, view: LiveView) {
  const host = (name: string) => doc.querySelector<HTMLElement>("[data-vigilo-" + name + "]");
  const liveHost = host("live");
  const bannerHost = host("banner");
  const announceHost = host("announce");
  if (!liveHost || !bannerHost || !announceHost) return;

  const stage = claimStage(doc);
  let stageCommitted = !stage;
  let navPaused = false;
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
        else if (waiting) {
          clearTimeout(timer);
          view.suspend?.();
        } else cancel();
        syncStatusUi();
      }}>
      Pause
    </button>
  );
  const refreshBtn = (
    <button type="button" onClick={() => void poll(true)}>
      Refresh
    </button>
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let inflight: AbortController | undefined;
  let refreshing = false;
  let lastMessage = "";
  const lifecycle = new AbortController();
  const { signal: lifetime } = lifecycle;

  const syncStatusUi = () => {
    if (!stageCommitted) return;
    const nowMs = Date.now();
    // the wall clock can go backwards, and the monotonic clock can pause during sleep.
    ageMs = Math.max(ageMs, nowMs - (lastOkMs ?? connectedAt), performance.now() - started);
    const eff = deriveConnectionState(conn, paused, ageMs);
    if (held && eff === "live") return;
    view.tick?.(eff, nowMs, refreshing);
    liveHost.dataset.state = eff;
    const { label, tone, banner: messageText } = selectStatusMessage(eff, failures);
    const banner =
      eff === "disconnected" && lastOkMs === undefined
        ? `Couldn’t load current monitoring data (retry #${failures}). Select Refresh to try again.`
        : messageText;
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

    if (banner || !bannerHost.dataset.navError) {
      bannerHost.hidden = !banner;
      if (banner) {
        delete bannerHost.dataset.navError;
        bannerHost.dataset.tone = tone;
      }
      bannerHost.textContent = banner;
    }
    const message = banner || (paused ? "Live updates paused." : "");
    if (lastMessage !== message) {
      lastMessage = message;
      announceHost.textContent = message || "Live updates resumed.";
    }
  };

  const hidden = () => doc.visibilityState === "hidden";
  const stagedPending = () => Boolean(stage && !stageCommitted);
  const inactive = () => lifetime.aborted || (!stagedPending() && hidden()) || conn === "unauthorized" || navPaused;

  function cancel(suspend = true) {
    if (suspend) view.suspend?.();
    waiting = false;
    refreshing = false;
    inflight?.abort();
    clearTimeout(timer);
  }

  function suspend() {
    cancel();
    endPress();
    clearInterval(tickTimer);
    tickTimer = undefined;
  }

  function stopUnauthorized() {
    if (stage && !stageCommitted) {
      stageCommitted = true;
      stage.commit(true, () => activate(true));
    }
    suspend();
    pageTitle(doc, "");
    pillEl.removeAttribute("title");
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
  async function beforeCommit(signal: AbortSignal) {
    // Keep polling during a long press. The next poll supersedes this one.
    if (held && !signal.aborted) {
      if (signal === inflight?.signal) {
        waiting = true;
        syncStatusUi();
        schedule(POLL_INTERVAL_MS);
      }
      const finished = AbortSignal.any([held.signal, signal]);
      await new Promise<void>((resolve) => {
        finished.onabort = () => resolve();
      });
    }
    if (stage && !stageCommitted && !signal.aborted) {
      stageCommitted = true;
      stage.commit(false, () => activate(false));
    }
  }

  async function poll(force = false) {
    if (inactive() || (!force && paused)) return;
    if (force && bannerHost?.dataset.navError) {
      delete bannerHost.dataset.navError;
      bannerHost.hidden = true;
    }
    cancel(false);
    inflight = new AbortController();
    refreshing = true;
    const { signal } = inflight;

    // A held snapshot may paint after Pause, but only an explicit refresh
    // started while paused may start new background reads then.
    const startedPaused = paused;
    const background = () => (paused && !startedPaused ? undefined : loader);
    let complete = false;
    const wasStaged = Boolean(stage && !stageCommitted);
    try {
      complete = (await view.update(loader(signal), signal, beforeCommit, background)) !== "partial";
    } catch {
      if (stage && !stageCommitted) {
        if (!signal.aborted) stage.fail();
        return;
      }
      if (!signal.aborted) view.suspend?.();
    }
    if (signal.aborted) return;
    if (stage && !stageCommitted) {
      stage.fail();
      return;
    }
    if (complete) {
      conn = "live";
      failures = 0;
      lastOkMs = Date.now();
      started = performance.now();
      ageMs = 0;
      updated.textContent = localTime(lastOkMs);
      pillEl.setAttribute("title", "Updated " + updated.textContent);
    } else {
      conn = "disconnected";
      failures++;
    }
    clearTimeout(timer);
    waiting = false;
    refreshing = false;
    syncStatusUi();
    if (wasStaged) stage?.afterRender();
    schedule(nextBackoffMs(failures));
  }

  const onVisibility = () => {
    if (hidden()) return suspend();
    if (inactive()) return;
    tickTimer ??= setInterval(syncStatusUi, 1000);
    syncStatusUi();
    void poll();
  };
  const pop = () => {
    if (conn !== "unauthorized") view.popstate?.();
  };
  const options = { signal: lifetime };
  const win = doc.defaultView;
  function listen<K extends keyof WindowEventMap>(name: K, handle: (event: WindowEventMap[K]) => void) {
    win?.addEventListener(name, handle, options);
  }
  const controls = {
    pauseForNav() {
      navPaused = true;
      suspend();
    },
    resumeAfterNav() {
      if (!navPaused) return;
      navPaused = false;
      if (inactive()) return;
      tickTimer ??= setInterval(syncStatusUi, 1000);
      syncStatusUi();
      schedule(POLL_INTERVAL_MS);
    },
    popstate: pop,
  };
  let activated = false;
  function activate(unauthorized: boolean) {
    if (activated) return;
    activated = true;
    liveHost!.replaceChildren(pillEl, freshness, pauseBtn, refreshBtn);
    bindTheme(doc, lifetime);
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
    if (!hasRouter(doc)) listen("popstate", pop);
    doc.addEventListener("visibilitychange", onVisibility, options);
    listen("click", followRow);
    listen("auxclick", followRow);
    if (!unauthorized && stage) {
      conn = "live";
      lastOkMs = Date.now();
      started = performance.now();
      ageMs = 0;
      if (!hidden()) tickTimer ??= setInterval(syncStatusUi, 1000);
    }
  }

  if (stage) {
    stage.controls = controls;
    void poll(true);
  } else {
    activate(false);
    bindInitialControls(doc, controls);
    if (hidden()) syncStatusUi();
    else onVisibility();
  }

  return {
    loader,
    beforeCommit,
    refresh: () => poll(true),
    destroy() {
      lifecycle.abort();
      suspend();
    },
  };
}
