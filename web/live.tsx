/** @jsxRuntime classic */
/** @jsx h */
import { bindTheme, pageTitle } from "./shell";
import { followRow } from "./selection";
import { localTime, localTimeZone, relativeTime, shortTime } from "./time";
import { h } from "./dom";
import {
  bindInitialControls,
  bootPage,
  claimStage,
  currentHref,
  currentSearch,
  hasRouter,
  prepareStyle,
  setMonitorAllowed,
  stageMain,
  stopNavigation,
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
export type BeforeCommit = (signal: AbortSignal, style?: string) => Promise<void> | undefined;

interface InventoryRefresh {
  receivedAt: number;
  tick: number;
  partial: boolean;
}

interface LiveView {
  popstate?(): void;
  relativeLabel?(ms: number, now: number, stamp: HTMLElement): string;
  update(
    load: Load,
    signal: AbortSignal,
    beforeCommit: BeforeCommit,
    background: () => Loader | undefined,
  ): Promise<void | InventoryRefresh>;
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
  let navError = "";
  let paused = false;
  let conn: Connection = "connecting";
  let failures = 0;
  const connectedAt = Date.now();
  let lastOkMs: number | undefined;
  let started = performance.now();
  let ageMs = 0;
  const pillEl = <span class="pill">Connecting</span>;
  const bannerTitle = <strong />;
  const bannerMeta = <small />;
  const pauseText = <span>Pause</span>;
  const playback = <path />;
  const icon = (path: JSX.Element) => (
    <svg aria-hidden="true" class="icon" viewBox="0 0 24 24">
      {path}
    </svg>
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
        syncStatusUi(!paused);
      }}>
      {icon(playback)}
      {pauseText}
    </button>
  );
  const refreshBtn = (
    <button type="button" title="Refresh" onClick={refresh}>
      {icon(<path d="M21 4v6h-6M21 10a9 9 0 1 0-.8 6" />)}
      <span>Refresh</span>
    </button>
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let inflight: AbortController | undefined;
  let refreshing = false;
  let lastMessage = "";
  const lifecycle = new AbortController();
  const { signal: lifetime } = lifecycle;

  const syncStatusUi = (resumed = false) => {
    if (!stageCommitted) return;
    const nowMs = Date.now();
    // the wall clock can go backwards, and the monotonic clock can pause during sleep.
    ageMs = Math.max(ageMs, nowMs - (lastOkMs ?? connectedAt), performance.now() - started);
    const eff = deriveConnectionState(conn, paused, ageMs);
    if (held && eff === "live") return;
    const selection = doc.getSelection();
    const range = selection && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    view.tick?.(eff, nowMs, refreshing);
    liveHost.dataset.state = eff;
    const { label, tone, banner: messageText } = selectStatusMessage(eff, failures, conn);
    const warning =
      eff === "disconnected" && lastOkMs === undefined
        ? `Couldn’t load current monitoring data (retry #${failures}). Select Refresh to try again.`
        : messageText;
    const baseBanner = (navError + " " + warning).trim();
    const stamp =
      (eff === "stale" || eff === "disconnected") && lastOkMs !== undefined
        ? `Last updated ${relativeTime(0, ageMs)} (${shortTime(lastOkMs)}).`
        : "";
    const primary = navError || warning;
    const detail = [navError && warning, stamp].filter(Boolean).join(" ");
    const banner = detail ? primary + " " + detail : primary;
    for (const node of doc.querySelectorAll<HTMLElement>("time[data-relative]")) {
      // Replacing even part of a selected text node collapses the browser's range.
      if (range?.intersectsNode(node)) continue;
      const ms = Number(node.dataset.relative);
      const label = view.relativeLabel
        ? view.relativeLabel(ms, nowMs, node)
        : relativeTime(ms, nowMs, node.hasAttribute("data-compact"));
      if (node.firstChild && node.textContent !== label) node.firstChild.nodeValue = label;
    }
    pillEl.textContent = label;
    pillEl.dataset.tone = tone;
    pauseText.textContent = paused ? "Resume" : "Pause";
    pauseBtn.setAttribute("title", pauseText.textContent);
    playback.setAttribute("d", paused ? "M6 4v16l14-8z" : "M7 5v14h1V5zM16 5v14h1V5z");
    pauseBtn.setAttribute("aria-pressed", String(paused));

    bannerHost.hidden = !banner;
    if (banner) {
      bannerHost.dataset.tone = navError ? "bad" : tone;
      if (bannerTitle.parentNode !== bannerHost) bannerHost.replaceChildren(bannerTitle);
      if (bannerTitle.textContent !== primary) bannerTitle.textContent = primary;
      if (bannerMeta.textContent !== detail) bannerMeta.textContent = detail;
      if (detail && !bannerMeta.parentNode) bannerHost.append(" ", bannerMeta);
      else if (!detail && bannerMeta.parentNode) bannerHost.replaceChildren(bannerTitle);
    }
    const message = eff === "paused" ? ("Live updates paused. " + baseBanner).trim() : baseBanner;
    if (lastMessage !== message) {
      lastMessage = message;
      announceHost.textContent = !message || resumed ? ("Live updates resumed. " + message).trim() : message;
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
      stage.commit(() => activate(true));
    }
    stopNavigation(doc);
    suspend();
    pageTitle(doc, "");
    pillEl.removeAttribute("title");
    conn = "unauthorized";
    navError = "";
    pauseBtn.setAttribute("disabled", "");
    refreshBtn.setAttribute("disabled", "");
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
  function beforeCommit(signal: AbortSignal, style?: string) {
    const ready = style ? prepareStyle(doc, style) : undefined;
    if (ready || held || !stageCommitted) return commit(signal, ready);
  }
  async function commit(signal: AbortSignal, ready: ReturnType<typeof prepareStyle>) {
    const activateStyle = ready && (await ready);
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
    if (signal.aborted) return;
    activateStyle?.();
    if (stage && !stageCommitted) {
      stageCommitted = true;
      stage.commit(() => activate(false));
    }
  }

  function refresh() {
    if (navError) {
      navError = "";
      syncStatusUi();
    }
    return poll(true);
  }

  async function poll(force = false) {
    if (inactive() || (!force && paused)) return;
    cancel(false);
    inflight = new AbortController();
    refreshing = true;
    const { signal } = inflight;

    // A held snapshot may paint after Pause, but only an explicit refresh
    // started while paused may start new background reads then.
    const startedPaused = paused;
    const background = () => (paused && !startedPaused ? undefined : loader);
    let next: Connection;
    let inventory: InventoryRefresh | void = undefined;
    const wasStaged = Boolean(stage && !stageCommitted);
    try {
      inventory = await view.update(loader(signal), signal, beforeCommit, background);
      next = inventory?.partial ? "partial" : "live";
    } catch {
      if (stage && !stageCommitted) {
        if (!signal.aborted) stage.fail();
        return;
      }
      if (!signal.aborted) view.suspend?.();
      next = "disconnected";
    }
    if (signal.aborted) return;
    if (stage && !stageCommitted) {
      stage.fail();
      return;
    }
    conn = next;
    // A partial update refreshed the inventory. Keep backing off until all reads succeed.
    failures = conn === "live" ? 0 : failures + 1;
    if (conn !== "disconnected") {
      lastOkMs = inventory?.receivedAt ?? Date.now();
      started = inventory?.tick ?? performance.now();
      ageMs = 0;
      pillEl.setAttribute("title", "Updated " + localTime(lastOkMs));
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
    resumeAfterNav(error = "") {
      if (!navPaused) return;
      navPaused = false;
      navError = error;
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
    liveHost!.replaceChildren(pillEl, pauseBtn, refreshBtn);
    const tzEl = host("tz");
    if (tzEl) tzEl.textContent = "Times in " + localTimeZone;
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
      announceHost!.replaceChildren();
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
    navError = bindInitialControls(doc, controls);
    if (hidden()) syncStatusUi();
    else onVisibility();
  }

  return {
    loader,
    beforeCommit,
    refresh,
    destroy() {
      lifecycle.abort();
      suspend();
    },
  };
}
