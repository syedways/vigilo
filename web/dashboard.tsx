/** @jsxRuntime classic */
/** @jsx h */
import { rememberSelection } from "./selection";
import { localTime, localizeTimes, relative } from "./time";
import { type Incident, isIncidents, incidentTitle, overviewSources } from "./incident";
import { focusRestorer, inventory, type Inventory } from "./inventory";
import { startLive } from "./live";
import { h } from "./dom";
import {
  checkGroup,
  agentStatus,
  type AgentInfo,
  type ReportKind,
  inventoryKinds,
  type UptimeClock,
  currentUptimeMs,
  formatUptime,
  freezeUptimeClock,
  isStatus,
  reasonLabel,
  syncUptimeClock,
  inventorySources,
} from "./model";

export function initDashboard(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="overview"]');
  if (!main) return;
  localizeTimes(main);

  const state: Inventory & { agents: AgentInfo[]; incidents: Incident[] } = { checks: [], agents: [], incidents: [] };
  const sources = new Map<string, string | null>();
  const kinds = new Map<string, ReportKind>();
  let uptimeClock: UptimeClock | undefined;
  const groups = inventory(doc, state);
  const mount = main.querySelector<HTMLElement>("[data-vigilo-overview]") ?? main;
  const footerMeta = main.querySelector<HTMLElement>("[data-vigilo-server-meta]");

  const incidentsHost = <div data-vigilo-incidents="" />;
  const checkCount = <strong />;
  const issues = <a href="/checks?status=attention" />;
  const pendingLink = <a href="/checks?status=pending" />;
  const allHealthy = <span>All checks healthy</span>;
  const incidentsCount = <strong />;
  const onlineCount = <strong />;
  const agentNotes = <span />;
  const agentsEl = (
    <a href="/agents">
      <span>Agents online</span>
      {onlineCount}
      {agentNotes}
    </a>
  );
  const health = doc.createElement("progress");
  health.setAttribute("aria-label", "Healthy checks");
  const uptimeEl = <span />;
  const started = <span />;

  const overview = (
    <div class="overview">
      <div class="metrics">
        <div>
          <a href="/checks?status=up">Healthy checks</a>
          {checkCount}
          {health}
          <span>
            {allHealthy}
            {issues}
            {pendingLink}
          </span>
        </div>
        <a href="/incidents?state=firing">
          <span>Open incidents</span>
          {incidentsCount}
          <span>View open incidents</span>
        </a>
        {agentsEl}
      </div>
      <section class="open-incidents">
        <div id="open-incidents" class="history-header">
          <h2>Latest open incidents</h2>
          <a href="/incidents?state=firing">View all</a>
        </div>
        {incidentsHost}
      </section>
      {groups.toolbar}
      {groups.host}
      <div class="server-meta">
        <span>Server uptime {uptimeEl}</span>
        {started}
      </div>
    </div>
  );

  function updateSummary(more: boolean) {
    const { checks, agents, incidents } = state;
    const healthy = checks.filter((c) => checkGroup(c) === "up").length;
    const pending = checks.filter((c) => checkGroup(c) === "pending").length;
    const stale = checks.filter((c) => c.stale).length;
    const skipped = checks.filter((c) => c.latest?.outcome === "skipped").length;
    const failed = checks.filter((c) => c.latest?.outcome === "down").length;
    checkCount.textContent = checks.length ? `${healthy} / ${checks.length}` : "No checks";
    health.hidden = !checks.length;
    health.max = checks.length || 1;
    health.value = healthy;
    const issueText = [failed && failed + " failed", stale && stale + " stale", skipped && skipped + " skipped"]
      .filter(Boolean)
      .join(", ");
    if ((doc.activeElement === issues && !issueText) || (doc.activeElement === pendingLink && !pending))
      doc.getElementById("check-search")?.focus();
    allHealthy.toggleAttribute("hidden", !checks.length || healthy !== checks.length);
    issues.toggleAttribute("hidden", !issueText);
    issues.textContent = issueText;
    pendingLink.toggleAttribute("hidden", !pending);
    pendingLink.textContent = pending ? pending + " pending" : "";
    incidentsCount.textContent = more ? "More than " + incidents.length : String(incidents.length);
    incidentsCount.setAttribute("data-tone", incidents.length ? "bad" : "ok");
    const offline = agents.filter((a) => agentStatus(a) === "offline").length;
    const never = agents.filter((a) => agentStatus(a) === "never_seen").length;
    onlineCount.textContent = `${agents.length - offline - never} / ${agents.length}`;
    agentNotes.textContent = offline || never ? `${offline} offline, ${never} never seen` : "All connected";
    onlineCount.setAttribute("data-tone", offline || never ? "warn" : "ok");
  }
  let renderedIncidents: Incident[] = [];
  function renderIncidents() {
    if (JSON.stringify(renderedIncidents) === JSON.stringify(state.incidents)) return;
    renderedIncidents = state.incidents;
    const selection = rememberSelection(incidentsHost);
    const restore = focusRestorer(doc, incidentsHost);
    incidentsHost.replaceChildren(
      ...state.incidents.map((item) => (
        <article class="event history-header" data-owner={"open:" + item.id}>
          <a data-focus={item.id} href={`/incidents?incident=${item.id}`}>
            {incidentTitle(item)}
          </a>
          <strong>
            {reasonLabel(item.reason)}
            {item.status_code && " HTTP " + item.status_code}
          </strong>
          <span>Opened {relative(item.opened_at_ms, "opened-" + item.id)}</span>
        </article>
      )),
    );
    restore();
    selection?.();
  }
  const updateView = (more: boolean) => {
    if (!overview.isConnected) mount.replaceChildren(overview);
    const section = incidentsHost.closest("section")!;
    if (
      (!state.incidents.length && section.contains(doc.activeElement)) ||
      (!state.agents.length && doc.activeElement === agentsEl)
    )
      doc.getElementById("check-search")?.focus();
    section.hidden = !state.incidents.length;
    renderIncidents();
    footerMeta?.remove();
    if (state.server) {
      started.textContent = "Started " + localTime(state.server.started_at_ms);
      uptimeEl.setAttribute("title", started.textContent);
    }
    agentsEl.toggleAttribute("hidden", !state.agents.length);
    updateSummary(more);
    groups.render();
  };

  return startLive(doc, fetchFn, {
    popstate() {
      if (groups.restoreFilters() && overview.isConnected) groups.render();
    },
    tick(eff, nowMs) {
      if (!uptimeClock) return;
      if (eff !== "live") uptimeClock = freezeUptimeClock(uptimeClock, nowMs);
      uptimeEl.textContent = formatUptime(currentUptimeMs(uptimeClock, eff, nowMs));
    },
    unauthorized() {
      sources.clear();
      kinds.clear();
      renderedIncidents = [];
      state.incidents = [];
      state.checks = [];
      state.agents = [];
      main.replaceChildren();
    },
    async update(load, signal) {
      const [status, firing] = await Promise.all([
        load("/api/v1/status?view=summary", isStatus),
        load("/api/v1/incidents?state=firing&limit=3", isIncidents),
      ]);
      signal.throwIfAborted();
      const incidents = overviewSources(status.checks, firing, sources);
      const next = inventorySources(status.checks, sources, incidents);
      const nextKinds = inventoryKinds(status.checks, kinds, firing.incidents);
      for (const [id, source] of next) sources.set(id, source);
      for (const [id, kind] of nextKinds) kinds.set(id, kind);
      state.incidents = firing.incidents;
      state.server = status.server;
      uptimeClock = syncUptimeClock(uptimeClock, status.server, Date.now());
      state.checks = status.checks;
      state.agents = status.agents;
      updateView(Boolean(firing.next_cursor));
    },
  });
}

if (typeof document !== "undefined") initDashboard();
