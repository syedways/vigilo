/** @jsxRuntime classic */
/** @jsx h */
import { localizeTimes } from "./time";
import { CheckDetailPanel } from "./charts";
import { mountPage } from "./controls";
import { inventory, type Inventory } from "./inventory";
import { startLive } from "./live";
import { h } from "./dom";
import {
  type CheckDetail,
  bindGuest,
  type ReportKind,
  inventoryKinds,
  checkReports,
  type HistoryFilter,
  MAX_HISTORY_SAMPLES,
  type Sample,
  isDetail,
  matchesSource,
  historyFor,
  isStatus,
  inventorySources,
  formatRelativeAge,
  formatTlsExpiry,
  mergeHistorySamples,
} from "./model";

type Selection =
  | { kind: "pending"; id: string }
  | { kind: "latest" | "paged"; id: string; detail: CheckDetail; samples: Sample[]; cursor: string | null };

function evidence(selection: Selection) {
  return selection.kind === "pending" ? [] : [selection.detail.latest, ...selection.samples];
}

const DETAIL_FOCUS_SELECTORS = [
  ".avail-bar",
  ".chart-point",
  "summary",
  ".history-jump",
  ".detail-badges a",
  ".guest-details a",
  ".history-header button",
  ".history-actions button",
];

function detailFocus(host: Element, active: Element | null) {
  if (!active || !host.contains(active)) return;
  for (const selector of DETAIL_FOCUS_SELECTORS) {
    const index = Array.from(host.querySelectorAll(selector)).indexOf(active);
    if (index >= 0) return { selector, index };
  }
}

export function initChecks(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="checks"]');
  if (!main) return;
  localizeTimes(main);
  const url = new URL(doc.defaultView?.location.href ?? "http://localhost/");
  const state: Inventory & { selection: Selection; historyFilter: HistoryFilter } = {
    selection: { kind: "pending", id: url.searchParams.get("check") ?? "" },
    historyFilter: "all",
    checks: [],
  };
  const sources = new Map<string, string | null>();
  const kinds = new Map<string, ReportKind>();
  let paging: AbortController | undefined;
  let destroyed = false;

  function selectCheck(id: string, pushHistory: boolean) {
    if (!id || (state.selection.kind !== "pending" && state.selection.id === id)) return;
    paging?.abort();
    paging = undefined;
    state.selection = { kind: "pending", id };
    state.historyFilter = "all";
    if (pushHistory) {
      doc.defaultView?.history.pushState(null, "", `/checks?check=${encodeURIComponent(id)}`);
    }
    updateView();
    void live?.refresh();
  }

  const groups = inventory(doc, state, { select: (id) => selectCheck(id, true) });
  const detailHost = <div data-vigilo-detail="" />;

  const initial = main.querySelector("[data-check-settings]");
  if (initial) detailHost.append(initial);
  mountPage(main, detailHost, groups.toolbar, groups.host);

  let lastSignature = "";
  let renderedCheck = "";
  const renderDetail = () => {
    const selected = state.selection.kind === "pending" ? undefined : state.selection;
    const samples = selected?.samples ?? [];
    const check = selected?.detail;
    // reported checks can have historical runs without a current result.
    const detail =
      check && check.kind !== "reported" && !check.latest && samples[0] ? { ...check, latest: samples[0] } : check;
    const source = detail ?? state.checks.find((c) => c.id === state.selection.id);
    const now = Date.now();
    const latest = source?.latest;
    const expiry = detail?.latest?.tls_expires_at_ms;
    const tls = expiry != null ? formatTlsExpiry(expiry, now) : null;
    const ids = new Set(detail?.guest?.services);
    const services = ids.size
      ? state.checks.filter((item) => ids.has(item.id)).map((item) => (item.id === detail?.id ? detail : item))
      : [];
    const signature = JSON.stringify([
      services,
      source,
      state.selection.kind,
      samples,
      selected?.cursor,
      Boolean(paging),
      state.server?.in_startup_grace,
      tls,
    ]);
    const age = detailHost.querySelector(".sample-age");
    if (signature === lastSignature) {
      if (age && latest) age.textContent = formatRelativeAge(latest.checked_at_ms, now);
      return;
    }
    const sameCheck = renderedCheck === state.selection.id;
    const open = sameCheck && detailHost.querySelector("details")?.open;
    const scroll = sameCheck && detailHost.querySelector(".table-scroll")?.scrollLeft;
    const focus = sameCheck ? detailFocus(detailHost, doc.activeElement) : undefined;
    detailHost.replaceChildren(
      <CheckDetailPanel
        source={source}
        detail={detail}
        services={services}
        tls={tls}
        inStartupGrace={Boolean(state.server?.in_startup_grace)}
        samples={samples}
        historyFilter={state.historyFilter}
        hasMoreHistory={selected?.cursor != null && samples.length < MAX_HISTORY_SAMPLES}
        loadingMoreHistory={Boolean(paging)}
        nowMs={now}
        onHistoryFilter={(next) => {
          state.historyFilter = next;
        }}
        onLoadMore={() => {
          void loadMoreHistory();
        }}
      />,
    );
    lastSignature = signature;
    renderedCheck = state.selection.id;
    const breakdown = detailHost.querySelector("details");
    if (open && breakdown) breakdown.open = true;
    const table = detailHost.querySelector(".table-scroll");
    if (scroll && table) table.scrollLeft = scroll;
    if (focus) {
      const { selector, index } = focus;
      const items = detailHost.querySelectorAll<HTMLElement>(selector);
      const item = items[index] ?? items[items.length - 1];
      if (item?.getAttribute("tabindex") != null) {
        items[0]!.tabIndex = -1;
        item.tabIndex = 0;
      }
      if (item) item.focus({ preventScroll: true });
      else if (selector === ".history-actions button") {
        detailHost.querySelector<HTMLElement>(".history-section")?.focus({ preventScroll: true });
      }
    }
  };

  const updateView = () => {
    renderDetail();
    groups.render();
  };

  async function loadMoreHistory() {
    const previous = state.selection;
    if (!live || destroyed || paging || previous.kind === "pending" || !previous.cursor) return;
    paging = new AbortController();
    const { signal } = paging;
    updateView();
    try {
      const path = `/api/v1/checks/${encodeURIComponent(previous.id)}/history?limit=100`;
      const older = await live.loader(signal)(
        path + "&cursor=" + encodeURIComponent(previous.cursor),
        historyFor(previous.id),
      );
      signal.throwIfAborted();
      // a poll can advance the first page while its cursor is in flight
      const current = state.selection;
      if (current.kind === "pending") return;
      const kind = checkReports(current.detail, kinds.get(current.id), [
        ...evidence(current),
        ...(current === previous ? [] : evidence(previous)),
        ...older.samples,
      ]);
      const samples = mergeHistorySamples(current.samples, current === previous ? [] : previous.samples, older.samples);
      const cursor = samples.length >= MAX_HISTORY_SAMPLES ? null : older.next_cursor;
      if (kind) kinds.set(current.id, kind);
      state.selection = { ...current, kind: "paged", samples, cursor };
    } catch {
      if (signal.aborted) return;
    }
    paging = undefined;
    updateView();
  }

  const onPopState = () => {
    const nextUrl = new URL(doc.defaultView?.location.href ?? "http://localhost/");
    const nextCheck = nextUrl.searchParams.get("check") || state.checks[0]?.id || "";
    if (nextCheck) selectCheck(nextCheck, false);
  };

  const live = startLive(doc, fetchFn, {
    unauthorized() {
      sources.clear();
      kinds.clear();
      paging?.abort();
      paging = undefined;
      if (state.selection.kind !== "pending") state.selection.cursor = null;
      updateView();
    },
    async update(load, signal) {
      const target = state.selection.id;
      function loadCheck(id: string) {
        const path = `/api/v1/checks/${encodeURIComponent(id)}`;
        return Promise.all([
          load(path, (body): body is CheckDetail => isDetail(body) && body.id === id),
          load(path + "/history?limit=100", historyFor(id)),
        ]);
      }

      const [status, requested] = await Promise.all([
        load("/api/v1/status?view=summary", isStatus),
        target ? loadCheck(target) : undefined,
      ]);
      signal.throwIfAborted();
      const first = status.checks[0]?.id;
      const result = requested ?? (first ? await loadCheck(first) : undefined);
      signal.throwIfAborted();
      const next = inventorySources(status.checks, sources);
      const nextKinds = inventoryKinds(status.checks, kinds);
      if (result) {
        const [detail, history] = result;
        const check = status.checks.find((item) => item.id === detail.id);
        if (
          !check ||
          check.kind !== detail.kind ||
          check.name !== detail.name ||
          check.group !== detail.group ||
          check.link !== detail.link ||
          detail.depends_on.some((id) => !next.has(id)) ||
          !matchesSource(next.get(detail.id), detail.source)
        )
          throw new Error("Invalid check");
        next.set(detail.id, detail.source);
        bindGuest(detail.guest, next, nextKinds, kinds);
        const current = state.selection;
        const kind = checkReports(detail, nextKinds.get(detail.id) ?? kinds.get(detail.id), [
          detail.latest,
          ...history.samples,
          ...evidence(current),
        ]);
        if (kind) nextKinds.set(detail.id, kind);
        state.selection =
          current.kind === "paged"
            ? { ...current, detail, samples: mergeHistorySamples(history.samples, current.samples) }
            : {
                kind: "latest",
                id: detail.id,
                detail,
                samples: mergeHistorySamples(history.samples),
                cursor: history.next_cursor,
              };
      }

      // registrations survive removal. commit only this poll's validated bindings.
      for (const [id, source] of next) sources.set(id, source);
      for (const [id, kind] of nextKinds) kinds.set(id, kind);
      state.server = status.server;
      state.checks = status.checks;
      updateView();
    },
  });
  if (!live) return;
  doc.defaultView?.addEventListener("popstate", onPopState);
  return {
    refresh: live.refresh,
    destroy() {
      destroyed = true;
      sources.clear();
      kinds.clear();
      paging?.abort();
      live.destroy();
      doc.defaultView?.removeEventListener("popstate", onPopState);
    },
  };
}

if (typeof document !== "undefined") initChecks();
