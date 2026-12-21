/** @jsxRuntime classic */
/** @jsx h */
import { localizeTimes, time } from "./time";
import { type Incident, isIncidents, incidentTitle, overviewSources } from "./incident";
import { focusRestorer, inventory, type Inventory } from "./inventory";
import { startLive } from "./live";
import { h } from "./dom";
import {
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
  const main = doc.querySelector<HTMLElement>("main[data-vigilo-page]");
  if (!main) return;
  localizeTimes(main);
  if (main.getAttribute("data-vigilo-page") !== "overview") return;

  const state: Inventory & { agents: AgentInfo[]; incidents: Incident[] } = { checks: [], agents: [], incidents: [] };
  const sources = new Map<string, string | null>();
  const kinds = new Map<string, ReportKind>();
  let uptimeClock: UptimeClock | undefined;
  const groups = inventory(doc, state);
  const mount = main.querySelector<HTMLElement>("[data-vigilo-overview]") ?? main;
  const footerMeta = main.querySelector<HTMLElement>("[data-vigilo-server-meta]");

  const incidentsHost = <div data-vigilo-incidents="" />;
  const agentsEl = <a href="/agents" />;
  const uptimeEl = <span />;

  const overview = (
    <div class="overview">
      <section>
        <div id="open-incidents" class="history-header">
          <h2>Open incidents</h2>
          <a href="/incidents?state=firing">All open incidents</a>
        </div>
        {incidentsHost}
      </section>
      {groups.toolbar}
      {groups.host}
      <p>
        {agentsEl} · Server uptime {uptimeEl}
      </p>
    </div>
  );

  const updateView = () => {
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
    groups.render();
  };

  return startLive(doc, fetchFn, {
    tick(eff, nowMs) {
      if (!uptimeClock) return;
      if (eff !== "live") uptimeClock = freezeUptimeClock(uptimeClock, nowMs);
      uptimeEl.textContent = formatUptime(currentUptimeMs(uptimeClock, eff, nowMs));
    },
    unauthorized() {
      sources.clear();
      kinds.clear();
      state.incidents = [];
      state.checks = [];
      state.agents = [];
      updateView();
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
      updateView();
    },
  });
}

if (typeof document !== "undefined") initDashboard();
