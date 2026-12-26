/** @jsxRuntime classic */
/** @jsx h */
import { rememberView } from "./selection";
import { countLabel, pageTitle } from "./shell";
import { localizeTimes } from "./time";
import { chartFocus, CheckDetailPanel, historyKey, rememberInspection } from "./charts";
import { mountPage, setFilter, viewParams } from "./controls";
import { rememberInventory, inventory, type Inventory } from "./inventory";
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
  formatTlsExpiry,
  mergeHistorySamples,
} from "./model";

type Selection =
  | { kind: "pending"; id: string }
  | { kind: "latest" | "paged"; id: string; detail: CheckDetail; samples: Sample[]; cursor: string | null };

function evidence(selection: Selection) {
  return selection.kind === "pending" ? [] : [selection.detail.latest, ...selection.samples];
}

export function initChecks(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="checks"]');
  if (!main) return;
  localizeTimes(main);
  const params = viewParams(doc);
  const state: Inventory & { selection: Selection; historyFilter: HistoryFilter } = {
    selection: { kind: "pending", id: params.get("check") ?? "" },
    historyFilter: params.get("history") === "failures" ? "failures" : "all",
    checks: [],
  };
  const sources = new Map<string, string | null>();
  const kinds = new Map<string, ReportKind>();
  let page: "ready" | "failed" | AbortController = "ready";
  function cancelPage() {
    if (typeof page !== "string") page.abort();
    page = "ready";
  }
  let destroyed = false;

  function selectCheck(id: string, href?: string) {
    const current = state.selection.id === id;
    if (href) doc.defaultView?.history[current ? "replaceState" : "pushState"](null, "", href);
    if (current && state.selection.kind !== "pending") {
      detailHost.focus();
      return;
    }
    cancelPage();
    limit = 0;
    state.selection = { kind: "pending", id };
    if (mounted) updateView();
    if (href) detailHost.focus();
    else if (!id && mounted) doc.getElementById("check-search")?.focus();
    void live?.refresh();
  }

  const groups = inventory(doc, state, selectCheck, (back) => {
    const source = state.checks.find((c) => c.id === state.selection.id);
    back.delete("check");
    back.delete("history");
    pageTitle(
      doc,
      source
        ? [source.name !== source.id && source.id, source.group].filter(Boolean).join(" · ")
        : countLabel(state.checks.length, "check"),
      source
        ? { title: source.name || source.id, back: "/checks" + (back.size ? "?" + back.toString() : "") }
        : undefined,
    );
  });
  const detailHost = doc.createElement("div");
  detailHost.dataset.vigiloDetail = "";
  detailHost.tabIndex = -1;

  let mounted = false;
  const expanded = new Set<string>();
  let lastSignature = "";
  let limit = 0;
  let initial = main.querySelector<HTMLElement>("[data-check-settings]");
  let renderedCheck = initial?.dataset.checkSettings;
  const renderDetail = () => {
    const selected = state.selection.kind === "pending" ? undefined : state.selection;
    const samples = selected?.samples ?? [];
    const check = selected?.detail;
    // reported checks can have historical runs without a current result.
    const detail =
      check && check.kind !== "reported" && !check.latest && samples[0] ? { ...check, latest: samples[0] } : check;
    const source = detail ?? state.checks.find((c) => c.id === state.selection.id);
    const now = Date.now();
    const expiry = detail?.latest?.tls_expires_at_ms;
    const tls = expiry != null ? formatTlsExpiry(expiry, now) : null;
    const ids = new Set(detail?.guest?.services);
    const services = ids.size
      ? state.checks.filter((item) => ids.has(item.id)).map((item) => (item.id === detail?.id ? detail : item))
      : [];
    const pageState =
      selected?.cursor && samples.length < MAX_HISTORY_SAMPLES
        ? typeof page === "string"
          ? page
          : "loading"
        : undefined;
    const signature = JSON.stringify([
      services,
      source,
      state.selection.id,
      state.selection.kind,
      samples,
      limit,
      pageState,
      state.server?.in_startup_grace,
      tls,
    ]);
    if (signature === lastSignature) return;
    const sameCheck = renderedCheck === state.selection.id;
    const restore = sameCheck && rememberView(detailHost, ".history-section");
    const scroll = sameCheck && (initial ?? detailHost).querySelector(".table-scroll")?.scrollLeft;
    const active = doc.activeElement;
    const focus = chartFocus(active, detailHost);
    const inspection = sameCheck && rememberInspection(detailHost);
    const settings = sameCheck && detailHost.querySelector<HTMLDetailsElement>(".settings");
    if (!mounted) {
      mountPage(main, detailHost, groups.toolbar, groups.host);
      mounted = true;
    }
    detailHost.hidden = !state.selection.id;
    detailHost.replaceChildren(
      <CheckDetailPanel
        expanded={expanded}
        source={source}
        detail={detail}
        services={services}
        tls={tls}
        inStartupGrace={Boolean(state.server?.in_startup_grace)}
        samples={samples}
        limit={limit}
        onLimit={(value) => {
          limit = value;
          renderDetail();
        }}
        historyFilter={state.historyFilter}
        page={pageState}
        onHistoryFilter={(next) => {
          setFilter(doc, "history", next === "all" ? "" : next);
          state.historyFilter = next;
          groups.render();
        }}
        onLoadMore={() => {
          void loadMoreHistory();
        }}
      />,
    );
    if (settings && !settings.open) detailHost.querySelector(".settings")?.removeAttribute("open");
    lastSignature = signature;
    renderedCheck = state.selection.id;
    const table = detailHost.querySelector(".table-scroll");
    if (scroll && table) table.scrollLeft = scroll;
    if (restore) restore(focus);
    if (inspection) inspection();
  };

  const updateView = () => {
    const previous = !mounted && rememberInventory(doc, main);
    renderDetail();
    initial?.remove();
    initial = null;
    groups.render((previous && previous.check) || "");
    if (previous) previous.restore();
  };

  async function loadMoreHistory() {
    const previous = state.selection;
    if (!live || destroyed || typeof page !== "string" || previous.kind === "pending" || !previous.cursor) return;
    // Opening older results applies to this filter. Later choices survive the response.
    expanded.add(historyKey(previous.id, state.historyFilter));
    page = new AbortController();
    const { signal } = page;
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
      // The cursor extends the page that issued it. Only a concurrent refresh can overlap it.
      const extended = [...previous.samples, ...older.samples];
      const samples = mergeHistorySamples(current === previous ? [] : current.samples, extended);
      const cursor = samples.length >= MAX_HISTORY_SAMPLES ? null : older.next_cursor;
      if (kind) kinds.set(current.id, kind);
      state.selection = { ...current, kind: "paged", samples, cursor };
      page = "ready";
    } catch {
      if (signal.aborted) return;
      page = "failed";
    }
    updateView();
  }

  const onPopState = () => {
    const next = viewParams(doc);
    const nextCheck = next.get("check") ?? "";
    if (!groups.restoreFilters()) return;
    state.historyFilter = next.get("history") === "failures" ? "failures" : "all";
    lastSignature = "";
    if (nextCheck !== state.selection.id) selectCheck(nextCheck);
    else if (mounted) updateView();
  };

  const live = startLive(doc, fetchFn, {
    popstate: onPopState,
    unauthorized() {
      groups.recent.clear();
      sources.clear();
      kinds.clear();
      cancelPage();
      main.replaceChildren();
    },
    suspend: () => groups.recent.suspend(),
    async update(load, signal, loader) {
      const target = state.selection.id;
      function loadCheck(id: string) {
        const path = `/api/v1/checks/${encodeURIComponent(id)}`;
        return Promise.all([
          load(path, (body): body is CheckDetail => isDetail(body) && body.id === id),
          load(path + "/history?limit=100", historyFor(id)),
        ]);
      }

      const [status, result] = await Promise.all([
        load("/api/v1/status?view=summary", isStatus),
        target ? loadCheck(target) : undefined,
      ]);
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
      groups.recent.update(loader, sources, kinds);
      updateView();
    },
  });
  if (!live) return;
  return {
    refresh: live.refresh,
    destroy() {
      destroyed = true;
      groups.recent.clear();
      sources.clear();
      kinds.clear();
      cancelPage();
      live.destroy();
    },
  };
}

if (typeof document !== "undefined") initChecks();
