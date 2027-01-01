/** @jsxRuntime classic */
/** @jsx h */
import { rememberInventory } from "./row-focus";
import { rememberSelection, rememberView } from "./selection";
import { listReturn } from "./list-return";
import { pageTitle } from "./shell";
import { localizeTimes } from "./time";
import {
  availabilityRows,
  chartFocus,
  CheckDetailPanel,
  historyKey,
  rememberInspection,
  updatePolicyTimes,
} from "./charts";
import { detailId, setFilter, viewParams } from "./controls";
import { identity } from "./guards";
import { viewFilters } from "./origin";
import { inventory } from "./inventory";
import { type Incident, overviewSources } from "./incident";
import { readChecks, readOlderHistory } from "./check-api";
import { bootPage, stageMain, startLive } from "./live";
import type { FetchPage } from "./connection";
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
  type Inventory,
  type HistoryFilter,
  type HistoryPage,
  type HistorySample,
  formatTlsExpiry,
} from "./model";
import { MAX_HISTORY_SAMPLES, mergeHistorySamples } from "./history";

interface Loaded {
  kind: "latest" | "paged";
  id: string;
  detail: CheckDetail;
  incident: Incident | undefined;
  contact?: ContactTiming | undefined;
  samples: HistorySample[];
  cursor: string | null;
  cutoff: number;
}

type Selection = { kind: "pending"; id: string } | Loaded;

function evidence(selection: Selection) {
  return selection.kind === "pending" ? [] : [selection.detail.latest, ...selection.samples];
}

function overlaps(recent: HistorySample[], tail: HistorySample[], cutoff = 0) {
  const first = tail.find((sample) => sample.checked_at_ms >= cutoff);
  return recent.some((sample) => sample.id === first?.id);
}

function refreshSelection(
  issued: Selection,
  current: Selection,
  detail: CheckDetail,
  incident: Loaded["incident"],
  history: HistoryPage,
  contact?: ContactTiming,
): Selection {
  // only an overlapping page can have observed a later expiry than this refresh.
  const cutoff =
    current !== issued && current.kind === "paged"
      ? Math.max(current.cutoff, history.retained_since_ms)
      : history.retained_since_ms;
  const retained = (sample: HistorySample) => sample.checked_at_ms >= cutoff;
  const recent = history.samples.filter(retained);
  if (current.kind === "paged" && history.next_cursor && cutoff >= current.cutoff) {
    const tail = current.samples.filter(retained);
    // a full panel may have truncated its last page. restart if it shrinks or a poll skips a page.
    if ((current.samples.length < MAX_HISTORY_SAMPLES || tail.length === MAX_HISTORY_SAMPLES) && overlaps(recent, tail))
      return { ...current, detail, incident, contact, cutoff, samples: mergeHistorySamples(recent, tail) };
  }
  return {
    kind: "latest",
    id: detail.id,
    detail,
    incident,
    contact,
    samples: mergeHistorySamples(recent),
    cursor: history.next_cursor,
    cutoff,
  };
}

export function initChecks(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = stageMain(doc, "checks");
  if (!main) return;
  localizeTimes(main);
  const point = listReturn(doc);
  const params = viewParams(doc);
  const state: Inventory & { selection: Selection; historyFilter: HistoryFilter } = {
    selection: { kind: "pending", id: detailId(doc) },
    historyFilter: params.get("history") === "failures" ? "failures" : "all",
    checks: [],
  };
  let known = createBindings();
  let page: { from: Loaded; request?: AbortController } | undefined;
  function cancelPage() {
    page?.request?.abort();
    page = undefined;
  }
  let destroyed = false;
  let selecting = false;

  function selectCheck(id: string, href?: string) {
    if (href && !groups.host.isConnected) return;
    if (id && !state.selection.id) {
      point.save("check:" + id);
      groups.recent.suspend();
    }
    if (href) {
      if (live?.push) live.push(href);
      else doc.defaultView?.history.pushState(null, "", href);
    }
    cancelPage();
    limit = 0;
    state.selection = { kind: "pending", id };
    selecting = true;
    void live?.refresh();
  }

  const groups = inventory(doc, state, {
    select: selectCheck,
    onRender(back) {
      const { id } = state.selection;
      const origin = back.get("from");
      const filters = viewFilters(back, origin);
      const sources = origin === "sources";
      const resources = origin === "resources";
      const resource = back.get("resource");
      const path = sources
        ? "/reporting/sources"
        : resources
          ? "/resources" + (identity(resource) ? "/" + resource : "")
          : "/checks";
      pageTitle(
        doc,
        id
          ? {
              title: state.checks.find((c) => c.id === id)?.name ?? "Check details",
              back: path + (filters.size ? `?${filters}` : ""),
              backLabel: sources ? "Back to source reports" : resources ? "Back to resources" : undefined,
            }
          : undefined,
      );
    },
  });
  const detailHost = doc.createElement("div");
  detailHost.dataset.vigiloDetail = "";
  detailHost.tabIndex = -1;
  const loading = <p role="status">Loading checks…</p>;
  const retry = <p role="status">Select Refresh to retry.</p>;

  const expanded = new Set<string>();
  let lastSignature = "";
  let limit = 0;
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
        ? page?.request
          ? "loading"
          : page
            ? "failed"
            : "ready"
        : undefined;
    // a clock tick changes the age or deadline text without replacing active links and charts.
    const timing = detail?.job_timing;
    const signature = JSON.stringify([
      services,
      selected?.incident,
      state.selection.id,
      contact?.last_contact_ms,
      timing ? { ...source, job_timing: { ...timing, captured_at_ms: undefined } } : source,
      state.selection.kind,
      samples,
      limit,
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
    const previous = initial ?? detailHost;
    const scroll = sameCheck && previous.querySelector(".table-scroll")?.scrollLeft;
    const active = doc.activeElement;
    const focus = chartFocus(active, detailHost);
    const inspection = sameCheck && rememberInspection(detailHost);
    // The server row must still own its selection when history decides which rows to reveal.
    detailHost.replaceChildren(
      <CheckDetailPanel
        host={previous}
        expanded={expanded}
        source={source}
        detail={detail}
        incident={selected?.incident}
        contact={contact}
        services={services}
        tls={tls}
        inStartupGrace={Boolean(state.server?.in_startup_grace)}
        samples={samples}
        limit={limit}
        onLimit={(value) => {
          limit = value;
          updateView();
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
    if (!selected && state.selection.id) detailHost.append(loading);
    lastSignature = signature;
    lastWindows = windows;
    renderedCheck = state.selection.id;
    const table = detailHost.querySelector(".table-scroll");
    if (scroll && table) table.scrollLeft = scroll;
    if (restore) restore(focus);
    if (inspection) inspection();
  };

  const updateView = (returning = false) => {
    if (selecting) return;
    // A real server link can be followed before the first inventory arrives.
    if (!state.server && !state.selection.id) {
      initial = null;
      main.replaceChildren(loading);
      pageTitle(doc);
      main.focus();
      return;
    }
    const previous = detailHost.parentNode
      ? undefined
      : rememberInventory(main, state.selection.id || !state.checks.length ? "main" : undefined);
    renderDetail();
    if (previous) main.replaceChildren(detailHost);
    initial = null;
    if (state.selection.id) {
      groups.toolbar.remove();
      groups.host.remove();
    } else if (!groups.host.isConnected) detailHost.after(groups.toolbar, groups.host);
    groups.render(returning ? point.owner.slice("check:".length) : previous?.check || "");
    previous?.restore();
    if (returning) point.restore("#check-search");
  };

  async function loadMoreHistory() {
    const previous = state.selection;
    if (!live || destroyed || page?.request || previous.kind === "pending" || !previous.cursor) return;
    // Opening older results applies to this filter. Later choices survive the response.
    expanded.add(historyKey(previous.id, state.historyFilter));
    const request = new AbortController();
    page = { from: previous, request };
    const { signal } = request;
    updateView();
    try {
      const older = await readOlderHistory(live.loader(signal), previous.id, previous.cursor);
      await live.beforeCommit(signal);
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
      const last = previous.samples.at(-1);
      if (last && older.samples[0] && older.samples[0].id >= last.id) throw new Error("Invalid history order");
      const cutoff = Math.max(current.cutoff, older.retained_since_ms);
      const retained = (sample: HistorySample) => sample.checked_at_ms >= cutoff;
      const extended = [...previous.samples, ...older.samples].filter(retained);
      const head = current === previous ? [] : current.samples.filter(retained);
      // a wider window may now contain rows above the old cursor.
      if (current !== previous && (cutoff < previous.cutoff || !overlaps(head, extended))) {
        state.selection = { ...current, samples: head, cutoff };
      } else {
        if (kind) known.kinds.set(current.id, kind);
        const samples = mergeHistorySamples(head, extended);
        state.selection = { ...current, kind: "paged", samples, cursor: older.next_cursor, cutoff };
      }
      page = undefined;
    } catch {
      await live.beforeCommit(signal);
      if (signal.aborted) return;
      page = { from: previous };
    }
    updateView();
  }

  const onPopState = () => {
    const next = viewParams(doc);
    const nextCheck = detailId(doc);
    if (!groups.restoreFilters() && nextCheck === state.selection.id) return;
    state.historyFilter = next.get("history") === "failures" ? "failures" : "all";
    lastSignature = "";
    if (nextCheck !== state.selection.id) selectCheck(nextCheck);
    else if (state.server) updateView();
  };

  const live = startLive(doc, fetchFn, {
    popstate: onPopState,
    tick(_state, _now, refreshing) {
      if (loading.isConnected && !refreshing) loading.replaceWith(retry);
    },
    unauthorized() {
      groups.recent.clear();
      known = createBindings();
      cancelPage();
      main.replaceChildren();
    },
    suspend: () => groups.recent.suspend(),
    async update(load, signal, beforeCommit, background) {
      if (retry.isConnected) retry.replaceWith(loading);
      const issued = state.selection;
      const target = issued.id;
      // Start the read immediately, but show the styled cache independently of
      // a stalled or failed response. Superseding this poll cancels both.
      const reads = readChecks(load, target);
      if (selecting) {
        // Observe early rejection even if navigation aborts while awaiting styles.
        void reads.catch(() => undefined);
        const ready = beforeCommit(signal, target ? "charts" : "inventory");
        if (ready) await ready;
        signal.throwIfAborted();
        selecting = false;
        updateView(!target);
        if (target) {
          detailHost.focus({ preventScroll: true });
          doc.defaultView?.scrollTo(0, 0);
        }
      }
      const [summary, detail, history, active] = await reads;
      const { status } = summary;
      const incident = active.open.get(target);
      const validate = (current: Selection) => {
        const sources = overviewSources(status.checks, active, known.sources, []);
        const next = prepareBindings(known, status.checks, { sources, incidents: active.incidents });
        let timing: ContactTiming | undefined;
        if (detail && history) {
          bindDetail(next, status.checks, detail);
          const rule = detail.alert_policy;
          if (rule && "agent" in rule) {
            const bound = next.targets.get(detail.id);
            const agent = status.agents.find((item) => item.name === rule.agent);
            if (!agent || (bound && bound !== rule.agent)) throw new Error("Invalid agent");
            next.targets.set(detail.id, rule.agent);
            timing = { captured_at_ms: status.captured_at_ms, last_contact_ms: agent.last_contact_ms };
          }
          const kind = checkReports(detail, next.kindFor(detail.id), [
            detail.latest,
            ...history.samples,
            ...evidence(current),
          ]);
          if (kind) next.kinds.set(detail.id, kind);
        } else if (target && (detail || history || status.checks.some((check) => check.id === target))) {
          // A partial miss can be a race between snapshots. Only drop a confirmed removal.
          throw new Error("Inconsistent check removal");
        }
        return { next, timing };
      };
      // Validate staged cross-endpoint snapshots before committing the new main element.
      const staged = state.server && (!target || detail) ? undefined : validate(issued);
      await beforeCommit(signal, detail ? "charts" : "inventory");
      signal.throwIfAborted();
      const { next, timing } = staged ?? validate(state.selection);
      const returning = target
        ? !detail && detailHost.contains(doc.activeElement)
        : loading.isConnected && doc.activeElement === main;
      if (detail && history) {
        const current = state.selection;
        // several polls can pass while a page stalls. compare with the snapshot that issued it.
        const from = page?.from;
        const { next_cursor, retained_since_ms } = history;
        if (
          from &&
          (!next_cursor ||
            retained_since_ms < from.cutoff ||
            (next_cursor !== from.cursor && !overlaps(history.samples, from.samples, retained_since_ms)))
        )
          cancelPage();
        state.selection = refreshSelection(issued, current, detail, incident, history, timing);
      } else if (target) {
        const win = doc.defaultView!;
        const url = new URL(win.location.href);
        url.pathname = "/checks";
        if (url.searchParams.has("from")) url.search = "";
        win.history.replaceState(win.history.state, "", url);
        groups.restoreFilters();
        cancelPage();
        limit = 0;
        state.selection = { kind: "pending", id: "" };
      }

      commitBindings(known, next);
      state.server = status.server;
      state.checks = status.checks.map((check) => ({ ...check, open: active.open.get(check.id) }));
      // Advance the generation even without list reads. A newer result can arrive in detail.
      groups.recent.update(state.selection.id ? undefined : background(), known, beforeCommit);
      updateView(returning);
      return summary;
    },
  });
  if (!live) return;
  return {
    refresh: live.refresh,
    destroy() {
      destroyed = true;
      groups.recent.clear();
      known = createBindings();
      cancelPage();
      live.destroy();
    },
  };
}

bootPage("checks", initChecks);
