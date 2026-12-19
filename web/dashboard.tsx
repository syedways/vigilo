/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { CheckDetailPanel } from "./charts";
import { DataTable, ToggleGroup } from "./controls";
import { Fragment, h } from "./dom";
import {
  type AgentFilter,
  type AgentInfo,
  type CheckDetail,
  type CheckFilter,
  type CheckInfo,
  type ConnectionState,
  type GroupMode,
  type HistoryFilter,
  type HistoryPage,
  MAX_HISTORY_SAMPLES,
  STATUS_GROUP_ORDER,
  type Sample,
  type ServerInfo,
  type StatusSnapshot,
  UNGROUPED_KEY,
  type UptimeClock,
  agentStatus,
  AGENT_STATUS,
  checkDisplayName,
  checkOutcomeLabel,
  checkOutcomeTone,
  configuredGroups,
  currentUptimeMs,
  deriveConnectionState,
  filterAgents,
  filterAndGroupChecks,
  formatUptime,
  formatRelativeAge,
  formatTlsExpiry,
  formatUtcTimestamp,
  freezeUptimeClock,
  groupChecksByConfiguredGroup,
  GROUP_TITLES,
  kindLabel,
  mergeHistorySamples,
  nextBackoffMs,
  probeDuration,
  reasonLabel,
  safeHttpUrl,
  selectStatusMessage,
  summarizeCounts,
  syncUptimeClock,
} from "./model";

export type PageKind = "overview" | "checks" | "agents";

interface DashboardState {
  page: PageKind;
  selectedCheck: string;
  selectedDetail?: CheckDetail;
  query: string;
  checkFilter: CheckFilter;
  groupFilter: string;
  groupMode: GroupMode;
  historyFilter: HistoryFilter;
  agentFilter: AgentFilter;
  paused: boolean;
  hiddenPaused: boolean;
  conn: ConnectionState;
  failures: number;
  lastOkMs: number;
  hasData: boolean;
  server?: ServerInfo;
  uptimeClock?: UptimeClock;
  checks: CheckInfo[];
  agents: AgentInfo[];
  samples: Sample[];
  paged: boolean;
  historyNextCursor: string | null;
  loadingMoreHistory: boolean;
}

function focusRestorer(doc: Document, root: HTMLElement): () => void {
  const active = doc.activeElement as HTMLElement | null;
  if (!active || !root.contains(active)) return () => {};
  const checkId = active.closest("[data-check-id]")?.getAttribute("data-check-id");
  const agentName = active.closest("[data-agent-name]")?.getAttribute("data-agent-name");
  return () => {
    if (checkId) {
      for (const row of root.querySelectorAll<HTMLElement>("tr[data-check-id]")) {
        if (row.getAttribute("data-check-id") === checkId) {
          row.querySelector<HTMLElement>("a")?.focus();
          return;
        }
      }
    }
    if (agentName) {
      for (const row of root.querySelectorAll<HTMLElement>("tr[data-agent-name]")) {
        if (row.getAttribute("data-agent-name") === agentName) {
          row.focus();
          return;
        }
      }
    }
  };
}

function SummaryCard({ label, valueRef, initial = "0" }: { label: string; initial?: string; valueRef: (el: HTMLElement) => void }) {
  return (
    <div class="card">
      <div class="card-label">{label}</div>
      <div class="card-value" ref={valueRef}>{initial}</div>
    </div>
  );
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
      <label class="sr-only" for={props.id}>{props.label}</label>
      <input
        id={props.id}
        type="search"
        placeholder={props.placeholder}
        autocomplete="off"
        onInput={(e: Event) => props.onSearch((e.currentTarget as HTMLInputElement).value)}
      />
      {props.extra}
      <ToggleGroup label={props.groupLabel} options={props.options}
        selected={props.initialFilter} onChange={props.onFilter} />
    </div>
  );
}

function renderCheckTable(rows: HTMLTableRowElement[]) {
  const columns = ["Check", "Group", "Kind", "Latest result", "Reason", "HTTP status", "Duration"];
  return <DataTable columns={columns}>{rows}</DataTable>;
}

function mountPage(main: HTMLElement, ...nodes: Element[]) {
  const anchor = main.querySelector(".table-scroll") ?? main.querySelector("p");
  if (anchor) anchor.replaceWith(...nodes);
  else main.append(...nodes);
}

const DETAIL_FOCUS_SELECTORS = [
  ".avail-bar", ".chart-point", "summary", ".history-jump", ".detail-badges a",
  ".history-header button", ".history-actions button",
];

function detailFocus(host: HTMLElement, active: Element | null) {
  if (!active || !host.contains(active)) return;
  for (const selector of DETAIL_FOCUS_SELECTORS) {
    const index = Array.from(host.querySelectorAll(selector)).indexOf(active);
    if (index >= 0) return { selector, index };
  }
}

function setupAgents(main: HTMLElement, doc: Document, state: DashboardState) {
  const agentRows = new Map<string, HTMLTableRowElement>();
  const agentsHost = (<div data-vigilo-agents="" />) as HTMLElement;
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
      let row = agentRows.get(agent.name);
      if (!row) {
        row = (
          <tr data-agent-name={agent.name} tabindex="-1">
            <th scope="row">{agent.name}</th>
            <td><span class="pill" data-tone="warn">Never seen</span></td>
            <td>—</td>
          </tr>
        ) as HTMLTableRowElement;
        agentRows.set(agent.name, row);
      }
      const status = AGENT_STATUS[agentStatus(agent)];
      const pill = row.children[1].firstElementChild as HTMLSpanElement;
      pill.textContent = status.label;
      pill.setAttribute("data-tone", status.tone);
      if (agent.last_contact_ms != null) {
        const stamp = formatUtcTimestamp(agent.last_contact_ms);
        row.children[2].replaceChildren(<time datetime={stamp}>{stamp}</time>);
      } else {
        row.children[2].textContent = "—";
      }
      return row;
    });
    agentsHost.replaceChildren(
      <DataTable columns={["Machine", "Status", "Last contact (UTC)"]}>{rows}</DataTable>,
    );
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
  const page = main.getAttribute("data-vigilo-page") as PageKind;
  if (page !== "overview" && page !== "checks" && page !== "agents") return undefined;

  const liveHost = doc.querySelector<HTMLElement>("[data-vigilo-live]");
  const bannerHost = doc.querySelector<HTMLElement>("[data-vigilo-banner]");
  const announceHost = doc.querySelector<HTMLElement>("[data-vigilo-announce]");
  if (!liveHost || !bannerHost || !announceHost) return undefined;

  const url = new URL(doc.defaultView?.location.href ?? "http://localhost/");
  const state: DashboardState = {
    page,
    selectedCheck: url.searchParams.get("check") ?? "",
    query: "",
    checkFilter: "all",
    groupFilter: "all",
    groupMode: "status",
    historyFilter: "all",
    agentFilter: "all",
    paused: false,
    hiddenPaused: doc.visibilityState === "hidden",
    conn: "live",
    failures: 0,
    lastOkMs: Date.now(),
    hasData: false,
    checks: [],
    agents: [],
    samples: [],
    paged: false,
    historyNextCursor: null,
    loadingMoreHistory: false,
  };

  let pillEl!: HTMLElement;
  let updatedEl!: HTMLElement;
  let pauseBtn!: HTMLElement;

  liveHost.replaceChildren(
    <>
      <span class="pill" ref={(el: Element) => { pillEl = el as HTMLElement; }}>Connecting</span>
      <span class="live-meta" aria-label="Last updated" ref={(el: Element) => { updatedEl = el as HTMLElement; }}>
        Connecting...
      </span>
      <button
        type="button"
        aria-pressed="false"
        ref={(el: Element) => { pauseBtn = el as HTMLElement; }}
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
        }}
      >
        Pause
      </button>
      <button
        type="button"
        onClick={() => {
          if (state.conn !== "unauthorized") void poll(true);
        }}
      >
        Refresh
      </button>
    </>,
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let paging: AbortController | undefined;
  let inflight: AbortController | undefined;
  let lastBanner = "";
  let destroyed = false;
  let uptimeEl: HTMLElement | undefined;
  let syncGroupSelect = () => {};

  const checkRows = new Map<string, HTMLTableRowElement>();

  function announce(msg: string) {
    if (announceHost.textContent !== msg) announceHost.textContent = msg;
  }

  function syncStatusUi() {
    const nowMs = Date.now();
    const eff = deriveConnectionState({
      paused: state.paused,
      conn: state.conn,
      lastOkMs: state.lastOkMs,
      nowMs,
    });
    if (eff !== "live" && state.uptimeClock) {
      state.uptimeClock = freezeUptimeClock(state.uptimeClock, nowMs);
    }
    if (uptimeEl && state.uptimeClock) {
      uptimeEl.textContent = formatUptime(currentUptimeMs(state.uptimeClock, eff, nowMs));
    }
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
        announce("Live updates resumed.");
      }
    }
  }

  function selectCheck(id: string, pushHistory: boolean) {
    if (!id || (state.selectedCheck === id && state.selectedDetail?.id === id)) return;
    state.selectedCheck = id;
    state.selectedDetail = undefined;
    state.samples = [];
    state.paged = false;
    paging?.abort();
    state.historyNextCursor = null;
    state.loadingMoreHistory = false;
    state.historyFilter = "all";
    if (pushHistory) {
      doc.defaultView?.history?.pushState(null, "", `/checks?check=${encodeURIComponent(id)}`);
    }
    updateView();
    if (state.conn !== "unauthorized") void poll(true);
  }

  function upsertCheckRow(check: CheckInfo): HTMLTableRowElement {
    let row = checkRows.get(check.id);
    if (!row) {
      row = (
        <tr data-check-id={check.id}>
          <th scope="row">
            <a
              href={`/checks?check=${encodeURIComponent(check.id)}`}
              onClick={(e: Event) => {
                if (state.page !== "checks") return;
                const me = e as MouseEvent;
                if (me.button && me.button !== 0) return;
                if (me.metaKey || me.ctrlKey || me.shiftKey || me.altKey) return;
                e.preventDefault();
                selectCheck(check.id, true);
              }}
            >
              {checkDisplayName(check)}
            </a>
          </th>
          <td>—</td>
          <td>{kindLabel(check.kind)}</td>
          <td><span class="pill" data-tone="warn">Pending</span></td>
          <td>—</td>
          <td>—</td>
          <td>—</td>
        </tr>
      ) as HTMLTableRowElement;
      checkRows.set(check.id, row);
    }
    const headerCell = row.children[0] as HTMLElement;
    const link = headerCell.firstElementChild as HTMLAnchorElement | null;
    if (link) {
      link.textContent = checkDisplayName(check);
      if (state.page === "checks" && check.id === state.selectedCheck) {
        link.setAttribute("aria-current", "true");
      } else {
        link.removeAttribute("aria-current");
      }
    }
    const existingExt = headerCell.querySelector<HTMLElement>("[data-check-ext]");
    const extUrl = safeHttpUrl(check.link);
    if (extUrl) {
      if (existingExt) {
        const anchor = existingExt.querySelector("a");
        if (anchor) anchor.setAttribute("href", extUrl);
      } else {
        headerCell.append(
          <span data-check-ext="">
            {" ("}
            <a href={extUrl} rel="noopener noreferrer">Link</a>
            {")"}
          </span>,
        );
      }
    } else if (existingExt) {
      existingExt.remove();
    }
    row.children[1].textContent = check.group || "—";
    row.children[2].textContent = kindLabel(check.kind);
    const pill = row.children[3].firstElementChild as HTMLSpanElement;
    pill.textContent = checkOutcomeLabel(check, Boolean(state.server?.in_startup_grace));
    pill.setAttribute("data-tone", checkOutcomeTone(check));
    row.children[4].textContent = reasonLabel(check.latest?.reason) || "—";
    row.children[5].textContent = check.latest?.status_code != null ? String(check.latest.status_code) : "—";
    row.children[6].textContent = probeDuration(check.latest) ?? "—";
    return row;
  }

  function renderCheckGroups(host: HTMLElement) {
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
        ].filter(Boolean).join(", ");
        return (
          <section class="group" data-config-group={group.key}>
            <h2>
              {group.label}
              {" "}
              <span class="group-summary">
                {`(${group.checks.length}${notes ? ` · ${notes}` : ""})`}
              </span>
            </h2>
            {renderCheckTable(group.checks.map(upsertCheckRow))}
          </section>
        ) as Element;
      });
    } else {
      const grouped = filterAndGroupChecks(...filters);
      sections = STATUS_GROUP_ORDER.flatMap((group) => {
        const items = grouped[group];
        if (items.length === 0) return [];
        return [
          (
            <section class="group" data-group={group}>
              <h2>{`${GROUP_TITLES[group]} (${items.length})`}</h2>
              {renderCheckTable(items.map(upsertCheckRow))}
            </section>
          ) as Element,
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

  function makeCheckToolbar(onChange: () => void) {
    let groupSelectEl!: HTMLSelectElement;
    let lastGroupSig = "";

    syncGroupSelect = () => {
      const groups = configuredGroups(state.checks);
      const hasNamed = groups.some((g) => g.key !== UNGROUPED_KEY);
      groupSelectEl.hidden = !hasNamed;
      if (!hasNamed) {
        if (state.groupFilter !== "all") state.groupFilter = "all";
        return;
      }
      if (state.groupFilter !== "all" && !groups.some((g) => g.key === state.groupFilter)) {
        state.groupFilter = "all";
      }
      const sig = JSON.stringify([groups, state.groupFilter]);
      if (sig === lastGroupSig) return;
      lastGroupSig = sig;
      groupSelectEl.replaceChildren(
        <option value="all">All groups</option>,
        ...groups.map((g) => (
          <option value={g.key}>
            {`${g.label} (${g.count})`}
          </option>
        )),
      );
      groupSelectEl.value = state.groupFilter;
    };

    const extraControls = [
      <select
        id="check-group-filter"
        aria-label="Filter checks by configured group"
        hidden
        ref={(el: Element) => { groupSelectEl = el as HTMLSelectElement; }}
        onChange={(e: Event) => {
          state.groupFilter = (e.currentTarget as HTMLSelectElement).value || "all";
          onChange();
        }}
      >
        <option value="all">All groups</option>
      </select>,
      <ToggleGroup<GroupMode>
        label="Group checks by"
        options={[["status", "By status"], ["group", "By group"]]}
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
        options={[
          ["all", "All"],
          ["attention", "Needs attention"],
          ["pending", "Pending"],
          ["up", "Healthy"],
        ]}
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

  function setupOverview() {
    const mount = main.querySelector<HTMLElement>("[data-vigilo-overview]") ?? main;
    const footerMeta = main.querySelector<HTMLElement>("[data-vigilo-server-meta]");
    let attentionEl!: HTMLElement;
    let pendingEl!: HTMLElement;
    let upEl!: HTMLElement;
    let agentsEl!: HTMLElement;
    let groupsHost!: HTMLElement;

    mount.replaceChildren(
      <section aria-label="Live checks">
        <section class="summary-grid" aria-label="Monitoring summary">
          <SummaryCard label="Needs attention" valueRef={(el) => { attentionEl = el; }} />
          <SummaryCard label="Pending" valueRef={(el) => { pendingEl = el; }} />
          <SummaryCard label="Healthy" valueRef={(el) => { upEl = el; }} />
          <SummaryCard label="Agents online" initial="0/0" valueRef={(el) => { agentsEl = el; }} />
          <SummaryCard label="Server uptime" initial="0s" valueRef={(el) => { uptimeEl = el; }} />
        </section>
        {makeCheckToolbar(() => renderCheckGroups(groupsHost))}
        <div data-vigilo-groups="" ref={(el: Element) => { groupsHost = el as HTMLElement; }} />
      </section>,
    );

    let footerTimeEl: HTMLElement | undefined;
    if (footerMeta) {
      const initialTime = footerMeta.querySelector("time");
      const initialIso = initialTime?.getAttribute("datetime") ?? "";
      footerMeta.replaceChildren(
        <p>
          {"Server started "}
          <time
            datetime={initialIso || undefined}
            ref={(el: Element) => { footerTimeEl = el as HTMLElement; }}
          >
            {initialTime?.textContent ?? "—"}
          </time>
          {" (UTC)"}
        </p>,
      );
    }

    return () => {
      if (state.server && footerTimeEl) {
        const started = formatUtcTimestamp(state.server.started_at_ms);
        footerTimeEl.setAttribute("datetime", started);
        footerTimeEl.textContent = started;
      }
      const counts = summarizeCounts(state.checks, state.agents);
      attentionEl.textContent = String(counts.attention);
      pendingEl.textContent = String(counts.pending);
      upEl.textContent = String(counts.up);
      agentsEl.textContent = `${counts.onlineAgents}/${counts.totalAgents}`;
      renderCheckGroups(groupsHost);
    };
  }

  function setupChecks() {
    const detailHost = (<div data-vigilo-detail="" />) as HTMLElement;
    const groupsHost = (<div data-vigilo-groups="" />) as HTMLElement;
    const toolbar = makeCheckToolbar(() => renderCheckGroups(groupsHost));
    const historyHeading = Array.from(main.querySelectorAll("h2")).find((h) =>
      h.textContent?.startsWith("History for "),
    );
    const historyNext = historyHeading?.nextElementSibling ?? null;
    if (historyHeading) detailHost.append(historyHeading);
    if (historyNext) detailHost.append(historyNext);
    mountPage(main, detailHost, toolbar, groupsHost);

    let previous = "";
    let renderedCheck = "";
    const renderDetail = () => {
      const check = state.selectedDetail ?? state.checks.find((c) => c.id === state.selectedCheck);
      // reported jobs can have historical runs without a current result.
      const detail = check && check.kind !== "reported" && !check.latest && state.samples.length
        ? { ...check, latest: state.samples[0] }
        : check;
      const now = Date.now();
      const latest = detail?.latest;
      const tls = latest?.tls_expires_at_ms;
      const signature = JSON.stringify([detail, state.samples, state.historyNextCursor,
        state.loadingMoreHistory, state.server?.in_startup_grace, tls && formatTlsExpiry(tls, now)]);
      const age = detailHost.querySelector(".sample-age");
      if (signature === previous) {
        if (age && latest) age.textContent = formatRelativeAge(latest.checked_at_ms, now);
        return;
      }
      const sameCheck = renderedCheck === state.selectedCheck;
      const open = sameCheck && detailHost.querySelector("details")?.open;
      const scroll = sameCheck && detailHost.querySelector(".table-scroll")?.scrollLeft;
      const focus = sameCheck ? detailFocus(detailHost, doc.activeElement) : undefined;
      detailHost.replaceChildren(
        <CheckDetailPanel
          source={detail}
          inStartupGrace={Boolean(state.server?.in_startup_grace)}
          samples={state.samples}
          historyFilter={state.historyFilter}
          hasMoreHistory={state.historyNextCursor != null && state.samples.length < MAX_HISTORY_SAMPLES}
          loadingMoreHistory={state.loadingMoreHistory}
          nowMs={now}
          onHistoryFilter={(next) => { state.historyFilter = next; }}
          onLoadMore={() => {
            void loadMoreHistory();
          }}
        />,
      );
      previous = signature;
      renderedCheck = state.selectedCheck;
      const breakdown = detailHost.querySelector("details");
      if (open && breakdown) breakdown.open = true;
      const table = detailHost.querySelector(".table-scroll");
      if (scroll && table) table.scrollLeft = scroll;
      if (focus) {
        const { selector, index } = focus;
        const items = detailHost.querySelectorAll<HTMLElement>(selector);
        const item = items[index] ?? items[items.length - 1];
        if (item?.getAttribute("tabindex") != null) {
          items[0].tabIndex = -1;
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
  }

  const updateView = page === "overview" ? setupOverview()
    : page === "checks" ? setupChecks()
    : setupAgents(main, doc, state);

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
    paging?.abort();
    clearTimer();
    state.conn = "unauthorized";
    state.loadingMoreHistory = false;
    state.historyNextCursor = null;
    updateView();
    syncStatusUi();
  }

  async function loadMoreHistory() {
    if (destroyed || state.loadingMoreHistory || !state.historyNextCursor || !state.selectedCheck) return;
    const requestedCheck = state.selectedCheck;
    const cursor = state.historyNextCursor;
    const controller = new AbortController();
    paging = controller;
    const previousPage = state.samples;
    state.loadingMoreHistory = true;
    updateView();

    try {
      const res = await fetchFn(
        `/api/v1/checks/${encodeURIComponent(requestedCheck)}/history?limit=100&cursor=${encodeURIComponent(cursor)}`,
        { credentials: "same-origin", cache: "no-store", signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (res.status === 401 || res.status === 403) {
        stopUnauthorized();
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const pageJson = (await res.json()) as HistoryPage;
      if (controller.signal.aborted) return;
      // a poll can advance the first page while its cursor is in flight
      const loaded = state.samples === previousPage ? previousPage : mergeHistorySamples(state.samples, previousPage);
      state.samples = mergeHistorySamples(loaded, pageJson.samples);
      state.paged = true;
      state.historyNextCursor = state.samples.length >= MAX_HISTORY_SAMPLES
        ? null
        : (pageJson.next_cursor ?? null);
    } catch {
      if (controller.signal.aborted) return;
    }
    state.loadingMoreHistory = false;
    updateView();
  }

  async function poll(force = false) {
    if (destroyed) return;
    if (!force && (state.paused || state.hiddenPaused || state.conn === "unauthorized")) return;
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;

    try {
      const opts: RequestInit = {
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
      };
      const targetCheck = state.page === "checks" ? state.selectedCheck : "";
      async function load<T>(path: string): Promise<T> {
        const response = await fetchFn(path, opts);
        if (response.status === 401 || response.status === 403) {
          if (!controller.signal.aborted) stopUnauthorized();
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      }

      function loadCheck(id: string) {
        const path = `/api/v1/checks/${encodeURIComponent(id)}`;
        return Promise.all([load<CheckDetail>(path), load<HistoryPage>(path + "/history?limit=100")]);
      }

      const [statusJson, selected] = await Promise.all([
        load<StatusSnapshot>("/api/v1/status"),
        targetCheck ? loadCheck(targetCheck) : undefined,
      ]);
      if (controller.signal.aborted) return;
      const firstId = state.page === "checks" ? statusJson.checks[0]?.id : undefined;
      const result = selected ?? (firstId ? await loadCheck(firstId) : undefined);
      if (controller.signal.aborted) return;

      const nowMs = Date.now();
      state.server = statusJson.server;
      state.uptimeClock = syncUptimeClock(state.uptimeClock, statusJson.server, nowMs);
      state.checks = statusJson.checks;
      state.agents = statusJson.agents;

      if (result) {
        const [detail, history] = result;
        state.selectedCheck = detail.id;
        state.selectedDetail = detail;
        state.samples = state.paged
          ? mergeHistorySamples(history.samples, state.samples)
          : history.samples;
        if (!state.paged) state.historyNextCursor = history.next_cursor ?? null;
      }

      state.hasData = true;
      state.failures = 0;
      state.conn = "live";
      state.lastOkMs = nowMs;
      updateView();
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
  const onPopState = () => {
    if (state.page !== "checks") return;
    const nextUrl = new URL(doc.defaultView?.location.href ?? "http://localhost/");
    const nextCheck = nextUrl.searchParams.get("check") || state.checks[0]?.id || "";
    if (nextCheck) selectCheck(nextCheck, false);
  };

  doc.addEventListener("visibilitychange", onVisibility);
  if (state.page === "checks" && typeof doc.defaultView?.addEventListener === "function") {
    doc.defaultView.addEventListener("popstate", onPopState);
  }
  tickTimer = setInterval(syncStatusUi, 1000);

  if (!state.hiddenPaused) void poll();
  else syncStatusUi();

  return {
    refresh: () => poll(true),
    destroy() {
      destroyed = true;
      paging?.abort();
      inflight?.abort();
      clearTimer();
      if (tickTimer !== undefined) clearInterval(tickTimer);
      doc.removeEventListener("visibilitychange", onVisibility);
      if (state.page === "checks" && typeof doc.defaultView?.removeEventListener === "function") {
        doc.defaultView.removeEventListener("popstate", onPopState);
      }
    },
  };
}

if (typeof document !== "undefined") {
  initDashboard();
}
