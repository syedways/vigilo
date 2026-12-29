/** @jsxRuntime classic */
/** @jsx h */
import { rememberView } from "./selection";
import { localTime, localizeTimes, relative } from "./time";
import { type Incident, isIncidents, incidentTitle, overviewSources } from "./incident";
import { inventory, type Inventory } from "./inventory";
import { type FetchPage, startAfterPress, startLive } from "./live";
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
  agentCounts,
  type AgentInfo,
  type ResourceSummary,
  createBindings,
  commitBindings,
  prepareBindings,
  formatUptime,
  isStatus,
  reasonLabel,
  type Tone,
} from "./model";
import { type UptimeClock, currentUptimeMs, freezeUptimeClock, syncUptimeClock } from "./connection";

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

function monitorFields(status: Readiness) {
  const { storage, actions, overdue_probes, overdue_reports, last_evaluation_at_ms } = status;
  const unavailable = () => (storage === "failed" ? pill("Unavailable", "warn") : "—");
  const pending = actions ? actions.pending_notifications + actions.pending_automations : 0;
  function lastAttempt() {
    if (!actions) return unavailable();
    const { last_attempt_outcome: outcome, last_attempt_at_ms: at } = actions;
    if (outcome === null || at === null) return "None";
    return [pill(attemptOutcomeLabel(outcome), attemptOutcomeTone(outcome)), " ", relative(at, "monitor-attempt")];
  }
  const probes = overdue_probes.length
    ? [
        pill(String(overdue_probes.length), "bad"),
        " ",
        ...overdue_probes.flatMap((id, index) => [
          index > 0 ? ", " : null,
          <a data-focus={"overdue:" + id} href={"/checks?check=" + encodeURIComponent(id)}>
            {id}
          </a>,
        ]),
      ]
    : "None";
  const evaluation = status.evaluation_overdue
    ? pill("Overdue", "bad")
    : last_evaluation_at_ms === null
      ? "Unused"
      : "On schedule";
  const fields = (
    <dl>
      {row("Storage", "storage", pill(storageLabel(storage), storageTone(storage)))}
      {row(
        "Last sample",
        "sampled",
        status.sampled_at_ms === null ? "—" : relative(status.sampled_at_ms, "monitor-sampled"),
      )}
      {row("Active probes", "active-probes", String(status.active_probes))}
      {row("Overdue probes", "overdue-probes", probes)}
      {row("Report evaluation", "evaluation", evaluation)}
      {row(
        "Last evaluation",
        "last-evaluation",
        last_evaluation_at_ms === null ? "—" : relative(last_evaluation_at_ms, "monitor-eval"),
      )}
      {row(
        "Overdue reports",
        "overdue-reports",
        overdue_reports === null
          ? unavailable()
          : pill(String(overdue_reports), overdue_reports > 0 ? "bad" : undefined),
      )}
      {row("Action mode", "action-mode", status.dry_run ? pill("Dry run", "warn") : "Live")}
      {row(
        "Pending actions",
        "pending-actions",
        actions ? pill(pendingActionsLabel(actions), pending > 0 ? "warn" : undefined) : unavailable(),
      )}
      {row("Last delivery attempt", "last-attempt", lastAttempt())}
      {row("Captured", "captured", relative(status.captured_at_ms, "monitor-captured"))}
    </dl>
  );
  if (!actions || (pending === 0 && actions.last_attempt_outcome === null)) return [fields];
  return [
    fields,
    <p class="monitor-links">
      <a data-focus="monitor-incidents" href="/incidents">
        View incidents and actions
      </a>
    </p>,
  ];
}

export function initDashboard(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = doc.querySelector<HTMLElement>('main[data-vigilo-page="overview"]');
  if (!main) return;
  localizeTimes(main);

  const state: Inventory & { agents: AgentInfo[]; incidents: Incident[] } = { checks: [], agents: [], incidents: [] };
  let known = createBindings();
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
  const monitorSection = main.querySelector<HTMLElement>("[data-vigilo-monitor]") ?? (
    <section data-vigilo-monitor="" aria-label="Monitor diagnostics" />
  );
  monitorSection.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("#monitor-summary")) monitorToggled = true;
  });

  const incidentsHost = <div data-vigilo-incidents="" />;
  const checkCount = <strong />;
  const issues = <a href="/checks?status=attention" />;
  const pendingLink = <a href="/checks?status=pending" />;
  const checkNotes = (
    <span>
      {issues}
      {pendingLink}
    </span>
  );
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
  const coverage = <strong />;
  const peaks = <span />;
  const resources = (
    <a href="/resources" hidden>
      <span>Current resources</span>
      {coverage}
      {peaks}
    </a>
  );
  function updateResources(summary?: ResourceSummary) {
    if (!summary && doc.activeElement === resources) doc.getElementById("check-search")?.focus();
    resources.toggleAttribute("hidden", !summary);
    if (!summary) return;
    const { current, total, highest_load_1m: load, least_free_percent: free, largest_cgroup_bytes: memory } = summary;
    coverage.textContent = `${current} / ${total}`;
    coverage.dataset.tone = current < total ? "warn" : "ok";
    peaks.textContent =
      [
        load !== null && `Peak 1m load ${load.toFixed(2)}`,
        free !== null && `Least space ${free.toFixed(1)}% free`,
        memory !== null && `Largest cgroup ${(memory / 1048576).toFixed(1)} MiB`,
      ]
        .filter(Boolean)
        .join(" · ") || "Compare readings";
  }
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
          {checkNotes}
        </div>
        <a href="/incidents?state=firing">
          <span>Open incidents</span>
          {incidentsCount}
        </a>
        {agentsEl}
        {resources}
      </div>
      <section class="open-incidents">
        <h2 id="open-incidents">Latest open incidents</h2>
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

  const updateMonitor = (next: Readiness | null) => {
    if (!next) {
      renderedReadiness = "";
      renderedMonitorSummary = "";
      if (monitorSection.contains(doc.activeElement)) {
        (doc.getElementById("check-search") ?? main).focus();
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
          <span>Monitor</span> {next.ready ? pill("Ready", "ok") : pill("Not ready", "bad")}
          {next.dry_run && [" ", pill("Dry run", "warn")]} <span class="monitor-summary">{summaryText}</span>
        </span>,
      );
    }
    monitorBody.replaceChildren(...monitorFields(next));
    restore();
  };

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
    issues.toggleAttribute("hidden", !issueText);
    issues.textContent = issueText;
    checkNotes.toggleAttribute("hidden", !issueText && !pending);
    pendingLink.toggleAttribute("hidden", !pending);
    pendingLink.textContent = pending ? pending + " pending" : "";
    incidentsCount.textContent = more ? "More than " + incidents.length : String(incidents.length);
    incidentsCount.dataset.tone = incidents.length ? "bad" : "ok";
    const { online, offline, never_seen: never } = agentCounts(agents);
    onlineCount.textContent = `${online} / ${agents.length}`;
    agentNotes.textContent = [offline && offline + " offline", never && never + " never seen"]
      .filter(Boolean)
      .join(", ");
    agentNotes.toggleAttribute("hidden", !offline && !never);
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
      doc.getElementById("check-search")?.focus();
    section.hidden = !state.incidents.length;
    renderIncidents();
    footerMeta?.remove();
    if (state.server) {
      started.textContent = "Started " + localTime(state.server.started_at_ms);
    }
    agentsEl.toggleAttribute("hidden", !state.agents.length);
    updateSummary(more);
    groups.render();
  };

  return startLive(doc, fetchFn, {
    popstate() {
      if (groups.restoreFilters() && overview.isConnected) groups.render();
    },
    tick(eff) {
      if (!uptimeClock) return;
      const nowMs = performance.now();
      if (eff !== "live") uptimeClock = freezeUptimeClock(uptimeClock, nowMs);
      uptimeEl.textContent = formatUptime(currentUptimeMs(uptimeClock, eff, nowMs));
    },
    unauthorized() {
      known = createBindings();
      renderedIncidents = "";
      renderedReadiness = "";
      renderedMonitorSummary = "";
      state.incidents = [];
      state.checks = [];
      state.agents = [];
      main.replaceChildren();
    },
    async update(load, signal, beforeCommit) {
      const [statusRes, firingRes, readinessRes] = await Promise.allSettled([
        load("/api/v1/status?view=summary", isStatus),
        load("/api/v1/incidents?state=firing&limit=3", isIncidents),
        load("/api/v1/readiness", isReadiness, 403).then((result) => {
          // losing access takes effect even if another request never settles.
          if (!result && !signal.aborted) updateMonitor(null);
          return result;
        }),
      ]);
      await beforeCommit(signal);
      signal.throwIfAborted();
      if (readinessRes.status === "fulfilled" && readinessRes.value) updateMonitor(readinessRes.value);
      if (statusRes.status === "rejected") throw statusRes.reason;
      if (firingRes.status === "rejected") throw firingRes.reason;
      const status = statusRes.value;
      const firing = firingRes.value;
      const sources = overviewSources(status.checks, firing, known.sources, state.incidents);
      const next = prepareBindings(known, status.checks, { sources, incidents: firing.incidents });
      commitBindings(known, next);
      state.incidents = firing.incidents;
      state.server = status.server;
      uptimeClock = syncUptimeClock(uptimeClock, status.server, performance.now());
      state.checks = status.checks;
      state.agents = status.agents;
      updateResources(status.resources);
      updateView(Boolean(firing.next_cursor));
      if (readinessRes.status === "rejected") throw readinessRes.reason;
    },
  });
}

startAfterPress(initDashboard);
