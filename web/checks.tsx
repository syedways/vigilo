/** @jsxRuntime classic */
/** @jsx h */
import { rememberSelection, rememberView } from "./selection";
import { localizeTimes } from "./time";
import {
  availabilityRows,
  chartFocus,
  CheckDetailPanel,
  historyKey,
  rememberInspection,
  updatePolicyTimes,
} from "./charts";
import { mountPage, setFilter, viewParams } from "./controls";
import { rememberInventory, inventory, type Inventory } from "./inventory";
import { type FetchPage, pointerGuard, startAfterPress, startLive } from "./live";
import { h } from "./dom";
import {
  type CheckDetail,
  type CheckInfo,
  checkLabels,
  type ContactTiming,
  bindDetail,
  createBindings,
  commitBindings,
  prepareBindings,
  checkReports,
  type HistoryFilter,
  type HistoryPage,
  type Sample,
  isDetail,
  historyFor,
  isStatus,
  formatTlsExpiry,
} from "./model";
import { MAX_HISTORY_SAMPLES, mergeHistorySamples } from "./history";

type Selection =
  | { kind: "pending"; id: string }
  | {
      kind: "latest" | "paged";
      id: string;
      detail: CheckDetail;
      contact: ContactTiming | undefined;
      samples: Sample[];
      cursor: string | null;
    };

function evidence(selection: Selection) {
  return selection.kind === "pending" ? [] : [selection.detail.latest, ...selection.samples];
}

function refreshSelection(
  current: Selection,
  detail: CheckDetail,
  history: HistoryPage,
  contact?: ContactTiming,
): Selection {
  if (current.kind === "paged")
    return { ...current, detail, contact, samples: mergeHistorySamples(history.samples, current.samples) };
  return {
    kind: "latest",
    id: detail.id,
    detail,
    contact,
    samples: mergeHistorySamples(history.samples),
    cursor: history.next_cursor,
  };
}

export function initChecks(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="checks"]');
  if (!main) return;
  localizeTimes(main);
  const params = viewParams(doc);
  const state: Inventory & { selection: Selection; historyFilter: HistoryFilter } = {
    selection: { kind: "pending", id: params.get("check") ?? "" },
    historyFilter: params.get("history") === "failures" ? "failures" : "all",
    checks: [],
  };
  let known = createBindings();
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
    state.selection = { kind: "pending", id };
    if (mounted) updateView();
    if (href) detailHost.focus();
    else if (!id && mounted) doc.getElementById("check-search")?.focus();
    void live?.refresh();
  }

  const pointer = pointerGuard(main);
  const groups = inventory(doc, state, selectCheck);
  const detailHost = doc.createElement("div");
  detailHost.dataset.vigiloDetail = "";
  detailHost.tabIndex = -1;

  let mounted = false;
  const expanded = new Set<string>();
  let lastSignature = "";
  let lastWindows = "";
  let initial = main.querySelector<HTMLElement>("[data-check-settings]");
  let renderedCheck = initial?.dataset.checkSettings;
  const renderDetail = () => {
    const selected = state.selection.kind === "pending" ? undefined : state.selection;
    const samples = selected?.samples ?? [];
    const check = selected?.detail;
    const contact = selected?.contact;
    // reported checks can have historical runs without a current result.
    const detail =
      check && check.kind !== "reported" && !check.latest && samples[0] ? { ...check, latest: samples[0] } : check;
    // coverage can change on every poll without a new observation.
    const source = detail
      ? { ...detail, availability: undefined }
      : state.checks.find((c) => c.id === state.selection.id);
    detailHost.hidden = !state.selection.id;
    const now = Date.now();
    const expiry = detail?.latest?.tls_expires_at_ms;
    const tls = expiry != null ? formatTlsExpiry(expiry, now, detail?.alert_policy) : null;
    const services: CheckInfo[] = [];
    if (detail?.guest) {
      const ids = new Set(detail.guest.services);
      const label = checkLabels(state.checks);
      for (const item of state.checks) {
        if (!ids.has(item.id)) continue;
        const service = item.id === source?.id ? source : item;
        services.push({ ...item, name: label(service), stale: service.stale, latest: service.latest });
      }
    }
    const pageState =
      selected?.cursor && samples.length < MAX_HISTORY_SAMPLES
        ? typeof page === "string"
          ? page
          : "loading"
        : undefined;
    // a clock tick changes the age or deadline text without replacing active links and charts.
    const timing = detail?.job_timing;
    const signature = JSON.stringify([
      services,
      contact?.last_contact_ms,
      timing ? { ...source, job_timing: { ...timing, captured_at_ms: undefined } } : source,
      state.selection.kind,
      samples,
      pageState,
      state.server?.in_startup_grace,
      tls,
    ]);
    const windows = JSON.stringify(detail?.availability?.windows);
    if (signature === lastSignature) {
      if (detail?.availability && windows !== lastWindows) {
        const list = detailHost.querySelector("[data-availability]")!;
        const restore = rememberSelection(list);
        list.replaceChildren(...availabilityRows(detail.id, detail.availability));
        restore?.();
        lastWindows = windows;
      }
      const captured = contact?.captured_at_ms ?? timing?.captured_at_ms;
      if (captured !== undefined) updatePolicyTimes(detailHost, captured);
      return;
    }
    const sameCheck = renderedCheck === state.selection.id;
    const restore = sameCheck && rememberView(detailHost, ".history-section");
    const scroll = sameCheck && (initial ?? detailHost).querySelector(".table-scroll")?.scrollLeft;
    const active = doc.activeElement;
    const focus = chartFocus(active, detailHost);
    const inspection = sameCheck && rememberInspection(detailHost);
    detailHost.replaceChildren(
      <CheckDetailPanel
        expanded={expanded}
        source={source}
        detail={detail}
        contact={contact}
        services={services}
        tls={tls}
        inStartupGrace={Boolean(state.server?.in_startup_grace)}
        samples={samples}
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
    lastSignature = signature;
    lastWindows = windows;
    renderedCheck = state.selection.id;
    const table = detailHost.querySelector(".table-scroll");
    if (scroll && table) table.scrollLeft = scroll;
    if (restore) restore(focus);
    if (inspection) inspection();
  };

  const updateView = () => {
    const previous = mounted ? undefined : rememberInventory(doc, main);
    if (!mounted) {
      mountPage(main, detailHost, groups.toolbar, groups.host);
      mounted = true;
      main.querySelector("h1")?.after(
        <a href="#check-search" data-find-check="">
          Find a check
        </a>,
      );
    }
    main.querySelector("[data-find-check]")?.toggleAttribute("hidden", !state.selection.id);
    renderDetail();
    initial?.remove();
    initial = null;
    groups.render(previous?.check || "");
    previous?.restore();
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
      const kind = checkReports(current.detail, known.kinds.get(current.id), [
        ...evidence(current),
        ...(current === previous ? [] : evidence(previous)),
        ...older.samples,
      ]);
      // The cursor extends the page that issued it. Only a concurrent refresh can overlap it.
      const extended = [...previous.samples, ...older.samples];
      const samples = mergeHistorySamples(current === previous ? [] : current.samples, extended);
      const cursor = samples.length >= MAX_HISTORY_SAMPLES ? null : older.next_cursor;
      if (kind) known.kinds.set(current.id, kind);
      state.selection = { ...current, kind: "paged", samples, cursor };
      page = "ready";
    } catch {
      if (signal.aborted) return;
      page = "failed";
    }
    pointer.render(updateView);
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
    pointer,
    popstate: onPopState,
    unauthorized() {
      known = createBindings();
      cancelPage();
      main.replaceChildren(<h1>Checks</h1>);
    },
    async update(load, signal) {
      const target = state.selection.id;
      const path = `/api/v1/checks/${encodeURIComponent(target)}`;
      const [status, detail, history] = await Promise.all([
        load("/api/v1/status?view=summary", isStatus),
        target ? load(path, (body): body is CheckDetail => isDetail(body) && body.id === target, 404) : null,
        target ? load(path + "/history?limit=100", historyFor(target), 404) : null,
      ]);
      signal.throwIfAborted();
      const next = prepareBindings(known, status.checks);
      if (detail && history) {
        bindDetail(next, status.checks, detail);
        const rule = detail.alert_policy;
        let timing: ContactTiming | undefined;
        if (rule && "agent" in rule) {
          const bound = next.targets.get(detail.id);
          const agent = status.agents.find((item) => item.name === rule.agent);
          if (!agent || (bound && bound !== rule.agent)) throw new Error("Invalid agent");
          next.targets.set(detail.id, rule.agent);
          timing = { captured_at_ms: status.captured_at_ms, last_contact_ms: agent.last_contact_ms };
        }
        const current = state.selection;
        const kind = checkReports(detail, next.kindFor(detail.id), [
          detail.latest,
          ...history.samples,
          ...evidence(current),
        ]);
        if (kind) next.kinds.set(detail.id, kind);
        state.selection = refreshSelection(current, detail, history, timing);
      } else if (target) {
        // a partial miss can be a race between snapshots. only drop a confirmed removal.
        if (detail || history || next.sources.has(target)) throw new Error("Inconsistent check removal");
        setFilter(doc, "check", "");
        cancelPage();
        state.selection = { kind: "pending", id: "" };
        if (detailHost.contains(doc.activeElement) || doc.activeElement?.hasAttribute("data-find-check"))
          doc.getElementById("check-search")?.focus();
      }

      commitBindings(known, next);
      state.server = status.server;
      state.checks = status.checks;
      pointer.render(updateView);
    },
  });
  if (!live) return;
  return {
    refresh: live.refresh,
    destroy() {
      destroyed = true;
      known = createBindings();
      cancelPage();
      live.destroy();
    },
  };
}

startAfterPress(initChecks);
