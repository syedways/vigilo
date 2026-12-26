/** @jsxRuntime classic */
/** @jsx h */
import { rememberView } from "./selection";
import { localTime, localizeTimes, relative } from "./time";
import { type Incident, isIncidents, incidentTitle, overviewSources } from "./incident";
import { inventory, type Inventory } from "./inventory";
import { startLive } from "./live";
import { countLabel, pageTitle } from "./shell";
import { type Child, h } from "./dom";
import {
  attemptOutcomeLabel,
  attemptOutcomeTone,
  isReadiness,
  pendingActionsLabel,
  type Readiness,
  readinessSummary,
  storageLabel,
  storageTone,
} from "./readiness";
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
  type Tone,
} from "./model";

function pill(text: string, tone?: Tone) {
  return tone ? (
    <span class="pill" data-tone={tone}>
      {text}
    </span>
  ) : (
    text
  );
}

function row(label: string, field: string, value: Child) {
  return (
    <div>
      <dt>{label}</dt>
      <dd data-field={field}>{value}</dd>
    </div>
  );
}

export function initDashboard(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const mainEl = doc.querySelector<HTMLElement>('main[data-vigilo-page="overview"]');
  if (!mainEl) return;
  const main = mainEl;
  localizeTimes(main);

  const state: Inventory & { agents: AgentInfo[]; incidents: Incident[] } = { checks: [], agents: [], incidents: [] };
  const sources = new Map<string, string | null>();
  const kinds = new Map<string, ReportKind>();
  let uptimeClock: UptimeClock | undefined;
  const groups = inventory(doc, state);
  const mount = main.querySelector<HTMLElement>("[data-vigilo-overview]") ?? main;
  const footerMeta = main.querySelector<HTMLElement>("[data-vigilo-server-meta]");
  let monitorToggled = false;
  let renderedReadiness = "";
  let renderedMonitorSummary = "";

  const monitorSummary = <summary id="monitor-summary" />;
  const monitorBody = <div data-owner="monitor" />;
  const monitorDetails = doc.createElement("details");
  monitorDetails.append(monitorSummary, monitorBody);
  // Only administrators receive monitor diagnostics in the initial page.
  const monitorSection = main.querySelector<HTMLElement>("[data-vigilo-monitor]");
  const markMonitorToggled = (event: Event) => {
    if (event.target instanceof Element && event.target.closest("#monitor-summary")) monitorToggled = true;
  };
  monitorSection?.addEventListener("click", markMonitorToggled);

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

  function focusInventory() {
    const search = doc.getElementById("check-search");
    (!search || search.closest("[hidden]") ? main : search).focus();
  }

  function updateMonitor(next: Readiness | null) {
    if (!monitorSection) return;
    if (!next) {
      renderedReadiness = "";
      renderedMonitorSummary = "";
      if (monitorSection.contains(doc.activeElement)) {
        focusInventory();
      }
      monitorSection.remove();
      return;
    }
    const serialized = JSON.stringify(next);
    if (renderedReadiness === serialized && monitorSection.isConnected && monitorDetails.isConnected) return;
    renderedReadiness = serialized;
    if (!monitorSection.isConnected) {
      if (mount !== main && mount.parentElement === main) {
        main.insertBefore(monitorSection, mount);
      } else {
        main.prepend(monitorSection);
      }
    }
    const restore = rememberView(monitorSection, "#monitor-summary");
    if (!monitorDetails.isConnected) {
      const ssrDetails = monitorSection.querySelector<HTMLDetailsElement>("details");
      if (ssrDetails?.open) monitorDetails.open = true;
      monitorSection.replaceChildren(monitorDetails);
    }
    if (!next.ready && !monitorToggled) monitorDetails.open = true;
    const summaryText = readinessSummary(next);
    const nextSummary = JSON.stringify([next.ready, next.dry_run, summaryText]);
    if (renderedMonitorSummary !== nextSummary || !monitorSummary.childNodes.length) {
      renderedMonitorSummary = nextSummary;
      monitorSummary.replaceChildren(
        <span class="monitor-heading">
          <span>Monitor</span>{" "}
          <span class="pill" data-tone={next.ready ? "ok" : "bad"}>
            {next.ready ? "Ready" : "Not ready"}
          </span>
          {next.dry_run && [
            " ",
            <span class="pill" data-tone="warn">
              Dry run
            </span>,
          ]}{" "}
          <span class="monitor-summary">{summaryText}</span>
        </span>,
      );
    }
    const failed = next.storage === "failed";
    const pendingTotal = next.actions ? next.actions.pending_notifications + next.actions.pending_automations : 0;
    const showIncidentsLink = Boolean(next.actions && (pendingTotal > 0 || next.actions.last_attempt_outcome !== null));
    const overdueProbeNodes = next.overdue_probes.length
      ? [
          <span class="pill" data-tone="bad">
            {next.overdue_probes.length} overdue
          </span>,
          " ",
          ...next.overdue_probes.flatMap((id, idx) => [
            idx > 0 ? ", " : null,
            <a data-focus={"overdue:" + id} href={"/checks?check=" + encodeURIComponent(id)}>
              {id}
            </a>,
          ]),
        ]
      : ["None"];
    const unavailable = () => (failed ? pill("Unavailable", "warn") : "—");
    const lastAttempt = next.actions
      ? next.actions.last_attempt_outcome && next.actions.last_attempt_at_ms !== null
        ? [
            pill(
              attemptOutcomeLabel(next.actions.last_attempt_outcome),
              attemptOutcomeTone(next.actions.last_attempt_outcome),
            ),
            " ",
            relative(next.actions.last_attempt_at_ms, "monitor-attempt"),
          ]
        : "None"
      : unavailable();
    monitorBody.replaceChildren(
      <dl>
        {row("Storage", "storage", pill(storageLabel(next.storage), storageTone(next.storage)))}
        {row(
          "Last sample",
          "sampled",
          next.sampled_at_ms !== null ? relative(next.sampled_at_ms, "monitor-sampled") : "—",
        )}
        {row("Active probes", "active-probes", String(next.active_probes))}
        {row("Overdue probes", "overdue-probes", overdueProbeNodes)}
        {row(
          "Report evaluation",
          "evaluation",
          next.evaluation_overdue
            ? pill("Overdue", "bad")
            : next.last_evaluation_at_ms !== null
              ? "On schedule"
              : "Unused",
        )}
        {row(
          "Last evaluation",
          "last-evaluation",
          next.last_evaluation_at_ms !== null ? relative(next.last_evaluation_at_ms, "monitor-eval") : "—",
        )}
        {row(
          "Overdue reports",
          "overdue-reports",
          next.overdue_reports !== null
            ? pill(String(next.overdue_reports), next.overdue_reports > 0 ? "bad" : undefined)
            : unavailable(),
        )}
        {row("Action mode", "action-mode", next.dry_run ? pill("Dry run", "warn") : "Live")}
        {row(
          "Pending actions",
          "pending-actions",
          next.actions ? pill(pendingActionsLabel(next.actions), pendingTotal > 0 ? "warn" : undefined) : unavailable(),
        )}
        {row("Last delivery attempt", "last-attempt", lastAttempt)}
        {row("Captured", "captured", relative(next.captured_at_ms, "monitor-captured"))}
      </dl>,
      ...(showIncidentsLink
        ? [
            <p class="monitor-links">
              <a data-focus="monitor-incidents" href="/incidents">
                View incidents and actions
              </a>
            </p>,
          ]
        : []),
    );
    restore();
  }

  function updateSummary(more: boolean) {
    const { checks, agents, incidents } = state;
    pageTitle(doc, countLabel(checks.length, "check") + " · " + countLabel(agents.length, "agent"));
    const healthy = checks.filter((c) => checkGroup(c) === "up").length;
    const pending = checks.filter((c) => checkGroup(c) === "pending").length;
    const stale = checks.filter((c) => c.stale).length;
    const skipped = checks.filter((c) => c.latest?.outcome === "skipped").length;
    const failed = checks.filter((c) => c.latest?.outcome === "down").length;
    checkCount.parentElement!.hidden = !checks.length;
    overview.querySelector<HTMLElement>(".metrics")!.hidden = !checks.length && !agents.length && !incidents.length;
    checkCount.textContent = `${healthy} / ${checks.length}`;
    health.hidden = !checks.length;
    health.max = checks.length || 1;
    health.value = healthy;
    const issueText = [failed && failed + " failed", stale && stale + " stale", skipped && skipped + " skipped"]
      .filter(Boolean)
      .join(", ");
    if ((doc.activeElement === issues && !issueText) || (doc.activeElement === pendingLink && !pending))
      focusInventory();
    allHealthy.toggleAttribute("hidden", !checks.length || healthy !== checks.length);
    issues.toggleAttribute("hidden", !issueText);
    issues.textContent = issueText;
    pendingLink.toggleAttribute("hidden", !pending);
    pendingLink.textContent = pending ? pending + " pending" : "";
    incidentsCount.textContent = more ? "More than " + incidents.length : String(incidents.length);
    incidentsCount.dataset.tone = incidents.length ? "bad" : checks.length ? "ok" : "";
    const offline = agents.filter((a) => agentStatus(a) === "offline").length;
    const never = agents.filter((a) => agentStatus(a) === "never_seen").length;
    onlineCount.textContent = `${agents.length - offline - never} / ${agents.length}`;
    agentNotes.textContent = offline || never ? `${offline} offline, ${never} never seen` : "All connected";
    onlineCount.dataset.tone = offline || never ? "warn" : "ok";
  }
  let renderedIncidents = "";
  function renderIncidents() {
    const next = JSON.stringify(state.incidents);
    if (renderedIncidents === next) return;
    renderedIncidents = next;
    const restore = rememberView(incidentsHost);
    incidentsHost.replaceChildren(
      ...state.incidents.map((item) => (
        <article class="event history-header" data-owner={"open:" + item.id}>
          <a data-focus={item.id} href={`/incidents?incident=${item.id}`}>
            {incidentTitle(item)}
          </a>
          <strong data-owner={"evidence:" + item.id + ":" + item.last_evidence_at_ms}>
            {reasonLabel(item.reason)}
            {item.status_code && " HTTP " + item.status_code}
          </strong>
          <div>Opened {relative(item.opened_at_ms, "opened-" + item.id)}</div>
        </article>
      )),
    );
    restore();
  }
  const updateView = (more: boolean) => {
    if (!overview.isConnected) mount.replaceChildren(overview);
    const section = incidentsHost.closest("section")!;
    if (
      (!state.incidents.length && section.contains(doc.activeElement)) ||
      (!state.agents.length && doc.activeElement === agentsEl)
    )
      focusInventory();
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
      groups.recent.clear();
      sources.clear();
      kinds.clear();
      renderedIncidents = "";
      renderedReadiness = "";
      renderedMonitorSummary = "";
      state.incidents = [];
      state.checks = [];
      state.agents = [];
      main.replaceChildren();
    },
    suspend: () => groups.recent.suspend(),
    async update(load, signal, loader) {
      const [statusRes, firingRes, readinessRes] = await Promise.allSettled([
        load("/api/v1/status?view=summary", isStatus),
        load("/api/v1/incidents?state=firing&limit=3", isIncidents),
        monitorSection ? load("/api/v1/readiness", isReadiness, true) : null,
      ]);
      signal.throwIfAborted();
      if (readinessRes.status === "fulfilled") updateMonitor(readinessRes.value);
      if (statusRes.status === "rejected") throw statusRes.reason;
      if (firingRes.status === "rejected") throw firingRes.reason;
      const status = statusRes.value;
      const firing = firingRes.value;
      const incidents = overviewSources(status.checks, firing, sources, state.incidents);
      const next = inventorySources(status.checks, sources, incidents);
      const nextKinds = inventoryKinds(status.checks, kinds, firing.incidents);
      for (const [id, source] of next) sources.set(id, source);
      for (const [id, kind] of nextKinds) kinds.set(id, kind);
      state.incidents = firing.incidents;
      state.server = status.server;
      uptimeClock = syncUptimeClock(uptimeClock, status.server, Date.now());
      state.checks = status.checks;
      state.agents = status.agents;
      groups.recent.update(loader, sources, kinds);
      updateView(Boolean(firing.next_cursor));
      if (readinessRes.status === "rejected") throw readinessRes.reason;
    },
  });
}

if (typeof document !== "undefined") initDashboard();
