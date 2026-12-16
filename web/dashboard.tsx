/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from "./dom";
import {
  type AgentFilter,
  type AgentInfo,
  type CheckFilter,
  type CheckInfo,
  type ConnectionState,
  type HistoryPage,
  STATUS_GROUP_ORDER,
  type Sample,
  type ServerInfo,
  type StatusSnapshot,
  type UptimeClock,
  agentStatus,
  agentStatusLabel,
  agentStatusTone,
  checkDisplayName,
  checkOutcomeLabel,
  checkOutcomeTone,
  currentUptimeMs,
  deriveConnectionState,
  filterAgents,
  filterAndGroupChecks,
  formatUptime,
  freezeUptimeClock,
  groupTitle,
  kindLabel,
  nextBackoffMs,
  outcomeLabel,
  reasonLabel,
  selectStatusMessage,
  summarizeCounts,
  syncUptimeClock,
} from "./model";

export type PageKind = "overview" | "checks" | "agents";

interface DashboardState {
  page: PageKind;
  selectedCheck: string;
  query: string;
  checkFilter: CheckFilter;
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
}

function formatUtcTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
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

function SummaryCard({ label, valueRef }: { label: string; valueRef: (el: HTMLElement) => void }) {
  return (
    <div class="card">
      <div class="card-label">{label}</div>
      <div class="card-value" ref={valueRef}>0</div>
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
}) {
  const buttons = new Map<T, HTMLButtonElement>();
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
      <div class="filter-group" role="group" aria-label={props.groupLabel}>
        {props.options.map(([key, text]) => (
          <button
            type="button"
            aria-pressed={String(props.initialFilter === key)}
            ref={(el: HTMLElement) => {
              buttons.set(key, el as HTMLButtonElement);
            }}
            onClick={() => {
              for (const [k, btn] of buttons) btn.setAttribute("aria-pressed", String(k === key));
              props.onFilter(key);
            }}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

function HistoryTable({ samples }: { samples: readonly Sample[] }) {
  if (samples.length === 0) return <p>No results yet.</p>;
  return (
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Time (UTC)</th>
            <th scope="col">Result</th>
            <th scope="col">Reason</th>
            <th scope="col">HTTP status</th>
            <th scope="col">TLS expiry</th>
            <th scope="col">Duration</th>
            <th scope="col">Detail</th>
          </tr>
        </thead>
        <tbody>
          {samples.map((sample) => {
            const stamp = formatUtcTimestamp(sample.checked_at_ms);
            const tlsStamp = sample.tls_expires_at_ms != null ? formatUtcTimestamp(sample.tls_expires_at_ms) : null;
            return (
              <tr>
                <td><time datetime={stamp}>{stamp}</time></td>
                <td>{outcomeLabel(sample)}</td>
                <td>{reasonLabel(sample.reason) || "—"}</td>
                <td>{sample.status_code != null ? String(sample.status_code) : "—"}</td>
                <td>{tlsStamp ? <time datetime={tlsStamp}>{tlsStamp}</time> : "—"}</td>
                <td>{`${sample.duration_ms} ms`}</td>
                <td>{sample.detail || "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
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
  };

  let pillEl!: HTMLElement;
  let updatedEl!: HTMLElement;
  let pauseBtn!: HTMLElement;

  liveHost.replaceChildren(
    <>
      <span class="pill" ref={(el: HTMLElement) => { pillEl = el; }}>Connecting</span>
      <span class="live-meta" aria-label="Last updated" ref={(el: HTMLElement) => { updatedEl = el; }}>
        Connecting...
      </span>
      <button
        type="button"
        aria-pressed="false"
        ref={(el: HTMLElement) => { pauseBtn = el; }}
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
  let inflight: AbortController | undefined;
  let lastBanner = "";
  let destroyed = false;
  let updateUptime = () => {};

  const checkRows = new Map<string, HTMLTableRowElement>();
  const agentRows = new Map<string, HTMLTableRowElement>();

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
    updateUptime();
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

  function upsertCheckRow(check: CheckInfo): HTMLTableRowElement {
    let row = checkRows.get(check.id);
    if (!row) {
      row = (
        <tr data-check-id={check.id}>
          <th scope="row">
            <a href={`/checks?check=${encodeURIComponent(check.id)}`}>{checkDisplayName(check)}</a>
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
    if (check.link) {
      if (existingExt) {
        const anchor = existingExt.querySelector("a");
        if (anchor) anchor.setAttribute("href", check.link);
      } else {
        headerCell.append(
          <span data-check-ext="">
            {" ("}
            <a href={check.link} rel="noopener noreferrer">Link</a>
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
    const tone = checkOutcomeTone(check);
    if (tone) pill.setAttribute("data-tone", tone);
    else pill.removeAttribute("data-tone");
    row.children[4].textContent = reasonLabel(check.latest?.reason) || "—";
    row.children[5].textContent = check.latest?.status_code != null ? String(check.latest.status_code) : "—";
    row.children[6].textContent = check.latest ? `${check.latest.duration_ms} ms` : "—";
    return row;
  }

  function renderCheckGroups(host: HTMLElement) {
    const restore = focusRestorer(doc, host);
    const grouped = filterAndGroupChecks(state.checks, state.query, state.checkFilter);
    const sections = STATUS_GROUP_ORDER.flatMap((group) => {
      const items = grouped[group];
      if (items.length === 0) return [];
      return [
        <section class="group" data-group={group}>
          <h2>{`${groupTitle(group)} (${items.length})`}</h2>
          <div class="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Check</th>
                  <th scope="col">Group</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Latest result</th>
                  <th scope="col">Reason</th>
                  <th scope="col">HTTP status</th>
                  <th scope="col">Duration</th>
                </tr>
              </thead>
              <tbody>{items.map(upsertCheckRow)}</tbody>
            </table>
          </div>
        </section>,
      ];
    });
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

  let updateView = () => {};

  if (page === "overview") {
    const mount = main.querySelector<HTMLElement>("[data-vigilo-overview]") ?? main;
    const footerMeta = main.querySelector<HTMLElement>("[data-vigilo-server-meta]");
    let attentionEl!: HTMLElement;
    let pendingEl!: HTMLElement;
    let upEl!: HTMLElement;
    let agentsEl!: HTMLElement;
    let uptimeEl!: HTMLElement;
    let groupsHost!: HTMLElement;

    mount.replaceChildren(
      <section aria-label="Live checks">
        <section class="summary-grid" aria-label="Monitoring summary">
          <SummaryCard label="Needs attention" valueRef={(el) => { attentionEl = el; }} />
          <SummaryCard label="Pending" valueRef={(el) => { pendingEl = el; }} />
          <SummaryCard label="Healthy" valueRef={(el) => { upEl = el; }} />
          <SummaryCard label="Agents online" valueRef={(el) => { agentsEl = el; }} />
          <SummaryCard label="Server uptime" valueRef={(el) => { uptimeEl = el; }} />
        </section>
        {makeCheckToolbar(() => renderCheckGroups(groupsHost))}
        <div data-vigilo-groups="" ref={(el: HTMLElement) => { groupsHost = el; }} />
      </section>,
    );
    agentsEl.textContent = "0/0";
    uptimeEl.textContent = "0s";

    let footerTimeEl: HTMLElement | undefined;
    if (footerMeta) {
      const initialTime = footerMeta.querySelector("time");
      const initialIso = initialTime?.getAttribute("datetime") ?? "";
      footerMeta.replaceChildren(
        <p>
          {"Server started "}
          <time
            datetime={initialIso || undefined}
            ref={(el: HTMLElement) => { footerTimeEl = el; }}
          >
            {initialTime?.textContent ?? "—"}
          </time>
          {" (UTC)"}
        </p>,
      );
    }

    updateUptime = () => {
      if (!state.uptimeClock) return;
      const nowMs = Date.now();
      const eff = deriveConnectionState({
        paused: state.paused,
        conn: state.conn,
        lastOkMs: state.lastOkMs,
        nowMs,
      });
      uptimeEl.textContent = formatUptime(currentUptimeMs(state.uptimeClock, eff, nowMs));
    };

    updateView = () => {
      if (state.server && footerTimeEl) {
        const started = formatUtcTimestamp(state.server.started_at_ms);
        footerTimeEl.setAttribute("datetime", started);
        footerTimeEl.textContent = started;
      }
      updateUptime();
      const counts = summarizeCounts(state.checks, state.agents);
      attentionEl.textContent = String(counts.attention);
      pendingEl.textContent = String(counts.pending);
      upEl.textContent = String(counts.up);
      agentsEl.textContent = `${counts.onlineAgents}/${counts.totalAgents}`;
      renderCheckGroups(groupsHost);
    };
  } else if (page === "checks") {
    const groupsHost = (<div data-vigilo-groups="" />) as HTMLElement;
    const toolbar = makeCheckToolbar(() => renderCheckGroups(groupsHost));
    const ssrChecksTable = main.querySelector(".table-scroll");
    const historyHeading = Array.from(main.querySelectorAll("h2")).find((h) =>
      h.textContent?.startsWith("History for "),
    );
    const historyWrap = (<div data-vigilo-history="" />) as HTMLElement;
    if (ssrChecksTable) {
      ssrChecksTable.replaceWith(toolbar, groupsHost);
    } else {
      const emptyMsg = main.querySelector("p");
      if (emptyMsg) emptyMsg.replaceWith(toolbar, groupsHost);
      else main.append(toolbar, groupsHost);
    }
    if (historyHeading) {
      const nextEl = historyHeading.nextElementSibling;
      historyHeading.after(historyWrap);
      if (nextEl) historyWrap.append(nextEl);
    }

    updateView = () => {
      if (!state.selectedCheck && state.checks.length > 0) {
        state.selectedCheck = state.checks[0].id;
      }
      renderCheckGroups(groupsHost);
      if (historyHeading && state.selectedCheck) {
        const selected = state.checks.find((c) => c.id === state.selectedCheck);
        const label = selected ? checkDisplayName(selected) : state.selectedCheck;
        historyHeading.textContent = `History for ${label}`;
        historyWrap.replaceChildren(<HistoryTable samples={state.samples} />);
      }
    };
  } else {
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
        const status = agentStatus(agent);
        const pill = row.children[1].firstElementChild as HTMLSpanElement;
        pill.textContent = agentStatusLabel(status);
        pill.setAttribute("data-tone", agentStatusTone(status));
        if (agent.last_contact_ms != null) {
          const stamp = formatUtcTimestamp(agent.last_contact_ms);
          row.children[2].replaceChildren(<time datetime={stamp}>{stamp}</time>);
        } else {
          row.children[2].textContent = "—";
        }
        return row;
      });
      agentsHost.replaceChildren(
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Machine</th>
                <th scope="col">Status</th>
                <th scope="col">Last contact (UTC)</th>
              </tr>
            </thead>
            <tbody>{rows}</tbody>
          </table>
        </div>,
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
    const ssrTable = main.querySelector(".table-scroll");
    if (ssrTable) {
      ssrTable.replaceWith(toolbar, agentsHost);
    } else {
      const emptyMsg = main.querySelector("p");
      if (emptyMsg) emptyMsg.replaceWith(toolbar, agentsHost);
      else main.append(toolbar, agentsHost);
    }
    updateView = renderAgents;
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
      const requests: Promise<Response>[] = [
        fetchFn("/api/v1/status", opts),
      ];
      const targetCheck = state.page === "checks" ? state.selectedCheck : "";
      if (targetCheck) {
        requests.push(fetchFn(`/api/v1/checks/${encodeURIComponent(targetCheck)}/history`, opts));
      }
      const responses = await Promise.all(requests);
      if (controller.signal.aborted || destroyed) return;

      if (responses.some((r) => r.status === 401 || r.status === 403)) {
        state.conn = "unauthorized";
        clearTimer();
        syncStatusUi();
        return;
      }
      if (responses.some((r) => !r.ok)) {
        throw new Error(`HTTP ${responses.find((r) => !r.ok)?.status ?? "error"}`);
      }

      const [statusJson, historyJson] = await Promise.all([
        responses[0].json() as Promise<StatusSnapshot>,
        responses[1] ? (responses[1].json() as Promise<HistoryPage>) : Promise.resolve(undefined),
      ]);
      if (controller.signal.aborted || destroyed) return;

      const nowMs = Date.now();
      state.server = statusJson.server;
      state.uptimeClock = syncUptimeClock(state.uptimeClock, statusJson.server, nowMs);
      state.checks = statusJson.checks;
      state.agents = statusJson.agents;
      if (historyJson) state.samples = historyJson.samples;
      else if (state.page === "checks" && !targetCheck && statusJson.checks.length > 0) {
        const firstId = statusJson.checks[0].id;
        state.selectedCheck = firstId;
        const hRes = await fetchFn(`/api/v1/checks/${encodeURIComponent(firstId)}/history`, opts);
        if (hRes.ok && !controller.signal.aborted && !destroyed) {
          state.samples = ((await hRes.json()) as HistoryPage).samples;
        }
      }

      state.hasData = true;
      state.failures = 0;
      state.conn = "live";
      state.lastOkMs = nowMs;
      updateView();
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError" || destroyed) return;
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

if (typeof document !== "undefined") {
  initDashboard();
}
