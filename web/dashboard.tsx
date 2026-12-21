/** @jsxRuntime classic */
/** @jsx h */
import { localizeTimes, time } from "./time";
import { CheckDetailPanel } from "./charts";
import { DataTable, ToggleGroup } from "./controls";
import { type Incident, isIncidents, incidentTitle, overviewSources } from "./incident";
import { startLive } from "./live";
import { h } from "./dom";
import {
  type AgentFilter,
  type AgentInfo,
  type CheckDetail,
  type CheckFilter,
  type CheckInfo,
  type GroupMode,
  type HistoryFilter,
  MAX_HISTORY_SAMPLES,
  STATUS_GROUP_ORDER,
  type Sample,
  type ServerInfo,
  isDetail,
  isHistory,
  isStatus,
  UNGROUPED_KEY,
  type UptimeClock,
  agentStatus,
  AGENT_STATUS,
  checkDisplayName,
  checkOutcomeLabel,
  checkOutcomeTone,
  checkSource,
  configuredGroups,
  currentUptimeMs,
  probeDuration,
  filterAgents,
  filterAndGroupChecks,
  formatUptime,
  formatRelativeAge,
  formatTlsExpiry,
  freezeUptimeClock,
  groupChecksByConfiguredGroup,
  GROUP_TITLES,
  kindLabel,
  mergeHistorySamples,
  reasonLabel,
  safeHttpUrl,
  syncUptimeClock,
} from "./model";

export type PageKind = "overview" | "checks" | "agents";

type Selection =
  | { kind: "pending"; id: string }
  | { kind: "latest" | "paged"; id: string; detail: CheckDetail; samples: Sample[]; cursor: string | null };

interface DashboardState {
  selection: Selection;
  query: string;
  checkFilter: CheckFilter;
  groupFilter: string;
  groupMode: GroupMode;
  historyFilter: HistoryFilter;
  agentFilter: AgentFilter;
  server?: ServerInfo;
  uptimeClock?: UptimeClock;
  checks: CheckInfo[];
  agents: AgentInfo[];
  incidents: Incident[];
}

function focusRestorer(doc: Document, root: Element, fallback = "#check-search"): () => void {
  const active = doc.activeElement;
  if (!active || !root.contains(active)) return () => {};
  const key = active.getAttribute("data-focus");
  if (key)
    return () => {
      const match = root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`);
      if (match) match.focus({ preventScroll: true });
      else doc.querySelector<HTMLElement>(fallback)?.focus();
    };
  const row = active.closest("tr");
  const check = row?.getAttribute("data-check-id");
  if (check) {
    const external = active.closest("[data-check-ext]") !== null;
    return () => {
      const current = root.querySelector(`tr[data-check-id="${CSS.escape(check)}"]`);
      const group = current?.closest("details");
      if (group) group.open = true;
      const target = external ? current?.querySelector<HTMLAnchorElement>("[data-check-ext] a") : null;
      (target ?? current?.querySelector("a") ?? doc.querySelector<HTMLElement>(fallback))?.focus();
    };
  }
  const agent = row?.getAttribute("data-agent-name");
  return () => {
    if (agent) root.querySelector<HTMLElement>(`tr[data-agent-name="${CSS.escape(agent)}"]`)?.focus();
  };
}

function FilterToolbar<T extends string>(props: {
  id: string;
  placeholder: string;
  label: string;
  groupLabel: string;
  options: readonly [T, string][];
  initialFilter: T;
  onSearch: (query: string) => void;
  onFilter: (next: T) => void;
  extra?: JSX.Element | JSX.Element[];
}) {
  return (
    <div class="toolbar">
      <label class="sr-only" for={props.id}>
        {props.label}
      </label>
      <input
        id={props.id}
        type="search"
        placeholder={props.placeholder}
        autocomplete="off"
        onInput={(e: Event & { currentTarget: HTMLInputElement }) => props.onSearch(e.currentTarget.value)}
      />
      {props.extra}
      <ToggleGroup
        label={props.groupLabel}
        options={props.options}
        selected={props.initialFilter}
        onChange={props.onFilter}
      />
    </div>
  );
}

function mountPage(main: HTMLElement, ...nodes: Element[]) {
  const anchor = main.querySelector(".table-scroll") ?? main.querySelector("p");
  if (anchor) anchor.replaceWith(...nodes);
  else main.append(...nodes);
}

const DETAIL_FOCUS_SELECTORS = [
  ".avail-bar",
  ".chart-point",
  "summary",
  ".history-jump",
  ".detail-badges a",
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

function setupAgents(main: HTMLElement, doc: Document, state: DashboardState) {
  const agentsHost = <div data-vigilo-agents="" />;
  const renderAgents = () => {
    const restore = focusRestorer(doc, agentsHost);
    const filtered = filterAgents(state.agents, state.query, state.agentFilter);
    if (filtered.length === 0) {
      agentsHost.replaceChildren(
        <p>{state.agents.length === 0 ? "No agents configured." : "No agents match the active filter."}</p>,
      );
      return;
    }
    const rows = filtered.map((agent) => {
      const status = AGENT_STATUS[agentStatus(agent)];
      return (
        <tr data-agent-name={agent.name} tabindex="-1">
          <th scope="row">{agent.name}</th>
          <td>
            <span class="pill" data-tone={status.tone}>
              {status.label}
            </span>
          </td>
          <td>{time(agent.last_contact_ms)}</td>
        </tr>
      );
    });
    agentsHost.replaceChildren(<DataTable columns={["Machine", "Status", "Last contact"]}>{rows}</DataTable>);
    restore();
  };

  const toolbar = (
    <FilterToolbar
      id="agent-search"
      placeholder="Filter agents by name"
      label="Search agents"
      groupLabel="Filter agents by status"
      options={[
        ["all", "All"],
        ["online", "Online"],
        ["offline", "Offline"],
        ["never_seen", "Never seen"],
      ]}
      initialFilter={state.agentFilter}
      onSearch={(q) => {
        state.query = q;
        renderAgents();
      }}
      onFilter={(next) => {
        state.agentFilter = next;
        renderAgents();
      }}
    />
  );
  mountPage(main, toolbar, agentsHost);
  return renderAgents;
}

export interface DashboardHandle {
  refresh(): Promise<void>;
  destroy(): void;
}

export function initDashboard(doc: Document = document, fetchFn: typeof fetch = fetch): DashboardHandle | undefined {
  const main = doc.querySelector<HTMLElement>("main[data-vigilo-page]");
  if (!main) return undefined;
  localizeTimes(main);
  const page = main.getAttribute("data-vigilo-page");
  if (page !== "overview" && page !== "checks" && page !== "agents") return undefined;

  const url = new URL(doc.defaultView?.location.href ?? "http://localhost/");
  const state: DashboardState = {
    selection: { kind: "pending", id: url.searchParams.get("check") ?? "" },
    query: "",
    checkFilter: "all",
    groupFilter: "all",
    groupMode: "status",
    historyFilter: "all",
    agentFilter: "all",
    checks: [],
    agents: [],
    incidents: [],
  };

  const sources = new Map<string, string | null>();
  let paging: AbortController | undefined;
  let destroyed = false;
  let uptimeEl: Element | undefined;
  let syncGroupSelect = () => {};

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

  function checkRow(check: CheckInfo): Element {
    const ext = safeHttpUrl(check.link);
    const current = page === "checks" && check.id === state.selection.id;
    const latest = check.latest;
    return (
      <tr data-check-id={check.id}>
        <th scope="row">
          <a
            href={`/checks?check=${encodeURIComponent(check.id)}`}
            aria-current={current ? "true" : null}
            onClick={(e: MouseEvent) => {
              if (page !== "checks" || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              selectCheck(check.id, true);
            }}>
            {checkDisplayName(check)}
          </a>
          {ext && (
            <span data-check-ext="">
              {" ("}
              <a href={ext} rel="noopener noreferrer">
                Link
              </a>
              {")"}
            </span>
          )}
        </th>
        <td>{check.group || "—"}</td>
        <td>{kindLabel(check.kind)}</td>
        <td>
          <span class="pill" data-tone={checkOutcomeTone(check)}>
            {checkOutcomeLabel(check, state.server?.in_startup_grace)}
          </span>
        </td>
        <td>
          {reasonLabel(latest?.reason) ||
            (check.stale && check.kind === "reported" ? "Report or success overdue" : "—")}
        </td>
        <td>{latest?.status_code ?? "—"}</td>
        <td>{probeDuration(latest) ?? "—"}</td>
      </tr>
    );
  }

  function renderCheckTable(checks: CheckInfo[]) {
    const columns = ["Check", "Group", "Kind", "Latest result", "Reason", "HTTP status", "Duration"];
    return <DataTable columns={columns}>{checks.map(checkRow)}</DataTable>;
  }

  const expanded = new Set<string>();
  function healthyGroups(items: CheckInfo[]) {
    return (
      <section class="group" data-group="up">
        <h2>Healthy groups</h2>
        {groupChecksByConfiguredGroup(items, "", "all").map((group) => (
          <details data-config-group={group.key} open={expanded.has(group.key)}>
            <summary data-focus={group.key}>
              {group.label} ({group.checks.length})
            </summary>
            {renderCheckTable(group.checks)}
          </details>
        ))}
      </section>
    );
  }

  function renderCheckGroups(host: Element) {
    for (const details of host.querySelectorAll<HTMLDetailsElement>("details[data-config-group]")) {
      const key = details.dataset.configGroup!;
      if (details.open) expanded.add(key);
      else expanded.delete(key);
    }
    syncGroupSelect();
    const restore = focusRestorer(doc, host);
    let sections: Element[];

    const filters = [state.checks, state.query, state.checkFilter, state.groupFilter] as const;
    if (state.groupMode === "group") {
      const grouped = groupChecksByConfiguredGroup(...filters);
      sections = grouped.map((group) => {
        const notes = [
          group.attention > 0 ? `${group.attention} needs attention` : null,
          group.pending > 0 ? `${group.pending} pending` : null,
        ]
          .filter(Boolean)
          .join(", ");
        return (
          <section class="group" data-config-group={group.key}>
            <h2>
              {group.label} <span class="group-summary">{`(${group.checks.length}${notes ? ` · ${notes}` : ""})`}</span>
            </h2>
            {renderCheckTable(group.checks)}
          </section>
        );
      });
    } else {
      const grouped = filterAndGroupChecks(...filters);
      const combined = page === "overview" && grouped.pending.length > 0;
      if (combined) {
        grouped.attention = grouped.attention.concat(grouped.pending);
        grouped.pending = [];
      }
      sections = STATUS_GROUP_ORDER.flatMap((group) => {
        const items = grouped[group];
        if (items.length === 0) return [];
        if (page === "overview" && group === "up") return [healthyGroups(items)];
        const title = combined ? "Needs attention or pending" : GROUP_TITLES[group];
        return [
          <section class="group" data-group={group}>
            <h2>{`${title} (${items.length})`}</h2>
            {renderCheckTable(items)}
          </section>,
        ];
      });
    }

    if (sections.length === 0) {
      host.replaceChildren(
        <p>{state.checks.length === 0 ? "No checks configured." : "No checks match the active filter."}</p>,
      );
    } else {
      host.replaceChildren(...sections);
    }
    restore();
  }

  function makeCheckToolbar(host: Element) {
    const onChange = () => renderCheckGroups(host);
    const groupSelectEl = doc.createElement("select");
    groupSelectEl.id = "check-group-filter";
    groupSelectEl.setAttribute("aria-label", "Filter checks by configured group");
    groupSelectEl.hidden = true;
    groupSelectEl.addEventListener("change", () => {
      state.groupFilter = groupSelectEl.value || "all";
      onChange();
    });
    let lastGroupSig = "";

    syncGroupSelect = () => {
      const groups = configuredGroups(state.checks);
      const hasNamed = groups.some((g) => g.key !== UNGROUPED_KEY);
      if (!hasNamed && doc.activeElement === groupSelectEl) doc.getElementById("check-search")?.focus();
      groupSelectEl.hidden = !hasNamed;
      if (state.groupFilter !== "all" && (!hasNamed || !groups.some((g) => g.key === state.groupFilter))) {
        state.groupFilter = "all";
      }
      const sig = JSON.stringify([groups, state.groupFilter]);
      if (sig === lastGroupSig) return;
      lastGroupSig = sig;
      groupSelectEl.replaceChildren(
        <option value="all">All groups</option>,
        ...groups.map((g) => <option value={g.key}>{`${g.label} (${g.count})`}</option>),
      );
      groupSelectEl.value = state.groupFilter;
    };

    const extraControls = [
      groupSelectEl,
      <ToggleGroup<GroupMode>
        label="Group checks by"
        options={[
          ["status", "By status"],
          ["group", "By group"],
        ]}
        selected={state.groupMode}
        onChange={(mode) => {
          state.groupMode = mode;
          onChange();
        }}
      />,
    ];

    return (
      <FilterToolbar
        id="check-search"
        placeholder="Filter checks by name, ID, or group"
        label="Search checks"
        groupLabel="Filter checks by status"
        options={[["all", "All"], ...STATUS_GROUP_ORDER.map((key): [CheckFilter, string] => [key, GROUP_TITLES[key]])]}
        initialFilter={state.checkFilter}
        extra={extraControls}
        onSearch={(q) => {
          state.query = q;
          onChange();
        }}
        onFilter={(next) => {
          state.checkFilter = next;
          onChange();
        }}
      />
    );
  }

  const setupOverview = () => {
    const mount = main.querySelector<HTMLElement>("[data-vigilo-overview]") ?? main;
    const footerMeta = main.querySelector<HTMLElement>("[data-vigilo-server-meta]");
    const groupsHost = <div data-vigilo-groups="" />;
    const incidentsHost = <div data-vigilo-incidents="" />;
    const agentsEl = <a href="/agents" />;
    uptimeEl = <span />;
    const toolbar = makeCheckToolbar(groupsHost);
    const overview = (
      <div class="overview">
        <section>
          <div id="open-incidents" class="history-header">
            <h2>Open incidents</h2>
            <a href="/incidents?state=firing">All open incidents</a>
          </div>
          {incidentsHost}
        </section>
        {toolbar}
        {groupsHost}
        <p>
          {agentsEl} · Server uptime {uptimeEl}
        </p>
      </div>
    );

    return () => {
      if (!overview.isConnected) mount.replaceChildren(overview);
      const restore = focusRestorer(doc, incidentsHost, "#open-incidents a");
      incidentsHost.replaceChildren(
        ...state.incidents.map((item) => (
          <article class="event history-header">
            <a data-focus={item.id} href={`/incidents?incident=${item.id}`}>
              {incidentTitle(item)}
            </a>
            <strong>
              {reasonLabel(item.reason)}
              {item.status_code && " HTTP " + item.status_code}
            </strong>
            <span>Opened {time(item.opened_at_ms)}</span>
          </article>
        )),
      );
      if (!state.incidents.length) incidentsHost.textContent = "No open incidents.";
      restore();
      if (state.server) footerMeta?.replaceChildren(<p>Server started {time(state.server.started_at_ms)}</p>);
      agentsEl.textContent = `Agents online ${state.agents.filter((agent) => agent.online).length}/${state.agents.length}`;
      renderCheckGroups(groupsHost);
    };
  };

  const setupChecks = () => {
    const detailHost = <div data-vigilo-detail="" />;
    const groupsHost = <div data-vigilo-groups="" />;
    const toolbar = makeCheckToolbar(groupsHost);
    const historyHeading = Array.from(main.querySelectorAll("h2")).find((h) =>
      h.textContent.startsWith("History for "),
    );
    const historyNext = historyHeading?.nextElementSibling ?? null;
    if (historyHeading) detailHost.append(historyHeading);
    if (historyNext) detailHost.append(historyNext);
    mountPage(main, detailHost, toolbar, groupsHost);

    let previous = "";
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
      const signature = JSON.stringify([
        source,
        state.selection.kind,
        samples,
        selected?.cursor,
        Boolean(paging),
        state.server?.in_startup_grace,
        tls,
      ]);
      const age = detailHost.querySelector(".sample-age");
      if (signature === previous) {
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
      previous = signature;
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

    return () => {
      renderDetail();
      renderCheckGroups(groupsHost);
    };
  };

  const updateView =
    page === "overview" ? setupOverview() : page === "checks" ? setupChecks() : setupAgents(main, doc, state);

  async function loadMoreHistory() {
    const previous = state.selection;
    if (!live || destroyed || paging || previous.kind === "pending" || !previous.cursor) return;
    paging = new AbortController();
    const { signal } = paging;
    updateView();
    try {
      const path = `/api/v1/checks/${encodeURIComponent(previous.id)}/history?limit=100`;
      const older = await live.loader(signal)(path + "&cursor=" + encodeURIComponent(previous.cursor), isHistory);
      signal.throwIfAborted();
      // a poll can advance the first page while its cursor is in flight
      const current = state.selection;
      if (current.kind === "pending") return;
      const source = checkSource(current.detail, sources.get(current.id), older.samples);
      const loaded = current === previous ? previous.samples : mergeHistorySamples(current.samples, previous.samples);
      const samples = mergeHistorySamples(loaded, older.samples);
      const cursor = samples.length >= MAX_HISTORY_SAMPLES ? null : older.next_cursor;
      sources.set(current.id, source);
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
    tick(eff, nowMs) {
      if (eff !== "live" && state.uptimeClock) state.uptimeClock = freezeUptimeClock(state.uptimeClock, nowMs);
      if (uptimeEl && state.uptimeClock)
        uptimeEl.textContent = formatUptime(currentUptimeMs(state.uptimeClock, eff, nowMs));
    },
    unauthorized() {
      sources.clear();
      paging?.abort();
      paging = undefined;
      if (page === "overview") {
        state.incidents = [];
        state.checks = [];
        state.agents = [];
        updateView();
        main.replaceChildren();
        return;
      }
      if (state.selection.kind !== "pending") state.selection.cursor = null;
      updateView();
    },
    async update(load, signal) {
      const target = page === "checks" ? state.selection.id : "";
      function loadCheck(id: string) {
        const path = `/api/v1/checks/${encodeURIComponent(id)}`;
        return Promise.all([
          load(path, (body): body is CheckDetail => isDetail(body) && body.id === id),
          load(path + "/history?limit=100", isHistory),
        ]);
      }

      const [status, requested, firing] = await Promise.all([
        load("/api/v1/status?view=summary", isStatus),
        target ? loadCheck(target) : undefined,
        page === "overview" ? load("/api/v1/incidents?state=firing&limit=3", isIncidents) : undefined,
      ]);
      signal.throwIfAborted();
      const first = page === "checks" ? status.checks[0]?.id : undefined;
      const result = requested ?? (first ? await loadCheck(first) : undefined);
      signal.throwIfAborted();
      const next = firing ? overviewSources(status.checks, firing, sources) : new Map<string, string | null>();
      for (const check of status.checks) {
        next.set(check.id, checkSource(check, next.get(check.id) ?? sources.get(check.id)));
      }
      if (result) {
        const [detail, history] = result;
        const check = status.checks.find((item) => item.id === detail.id);
        if (
          !check ||
          check.kind !== detail.kind ||
          check.name !== detail.name ||
          check.group !== detail.group ||
          check.link !== detail.link
        )
          throw new Error("Invalid check");
        next.set(detail.id, checkSource(detail, next.get(detail.id), history.samples));
        const current = state.selection;
        state.selection =
          current.kind === "paged"
            ? { ...current, detail, samples: mergeHistorySamples(history.samples, current.samples) }
            : { kind: "latest", id: detail.id, detail, samples: history.samples, cursor: history.next_cursor };
      }

      // registrations survive removal. commit only this poll's validated bindings.
      for (const [id, source] of next) sources.set(id, source);
      if (firing) state.incidents = firing.incidents;
      state.server = status.server;
      state.uptimeClock = syncUptimeClock(state.uptimeClock, status.server, Date.now());
      state.checks = status.checks;
      state.agents = status.agents;
      updateView();
    },
  });
  if (!live) return;
  if (page === "checks") doc.defaultView?.addEventListener("popstate", onPopState);
  return {
    refresh: live.refresh,
    destroy() {
      destroyed = true;
      sources.clear();
      paging?.abort();
      live.destroy();
      doc.defaultView?.removeEventListener("popstate", onPopState);
    },
  };
}

if (typeof document !== "undefined") initDashboard();
