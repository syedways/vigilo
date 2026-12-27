/** @jsxRuntime classic */
/** @jsx h */
import { rowToggle } from "./controls";
import { rememberView } from "./selection";
import { absolute, localizeTimes, relative } from "./time";
import { type Incident, isIncidents, incidentTitle, overviewSources } from "./incident";
import { inventory, type Inventory } from "./inventory";
import { type FetchPage, startLive } from "./live";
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
  agentCounts,
  type AgentInfo,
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
  // Only administrators receive monitor diagnostics in the initial page.
  const monitorSection = main.querySelector<HTMLElement>("[data-vigilo-monitor]");
  monitorSection?.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("#monitor-summary")) monitorToggled = true;
  });

  const incidentsHost = <div data-vigilo-incidents="" />;
  const checkCount = <strong />;
  const issues = <a class="text-bad" href="/checks?status=attention" />;
  const pendingLink = <a class="text-warn" href="/checks?status=pending" />;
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
      <span class="font-bold text-brand underline">Agents online</span>
      {onlineCount}
      {agentNotes}
    </a>
  );
  const health = doc.createElement("progress");
  health.setAttribute("aria-label", "Healthy checks");
  const uptimeEl = <span />;
  const started = <div />;
  let startMs: number | undefined;

  const overview = (
    <div class="stack">
      <div class="metrics flex gap-(--pad) tablet:grid tablet:grid-cols-2 tablet:gap-[.8rem] phone:gap-[.65rem] phone:p-[.85rem] short:py-4">
        <div class="grow-[1.35] tablet:col-span-full tablet:border-b tablet:border-hair tablet:pb-3">
          <a class="font-bold text-brand underline" href="/checks?status=up">
            Healthy checks
          </a>
          {checkCount}
          {health}
          {checkNotes}
        </div>
        <a class="tablet:border-0 tablet:pl-0" href="/incidents?state=firing">
          <span class="font-bold text-brand underline">Open incidents</span>
          {incidentsCount}
        </a>
        {agentsEl}
      </div>
      <section class="open-incidents panel short:py-4">
        <h2 class="mb-4" id="open-incidents">
          Latest open incidents
        </h2>
        {incidentsHost}
      </section>
      {groups.toolbar}
      {groups.host}
      <div class="server-meta text-[.82rem]">
        <span>Server uptime {uptimeEl}</span>
        {started}
      </div>
    </div>
  );

  const focusInventory = () => {
    const search = doc.getElementById("check-search");
    (!search || search.closest("[hidden]") ? main : search).focus();
  };

  const updateMonitor = (next: Readiness | null) => {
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
        <span class="monitor-heading min-w-0">
          <span>Monitor</span> {next.ready ? pill("Ready", "ok") : pill("Not ready", "bad")}
          {next.dry_run && [" ", pill("Dry run", "warn")]}{" "}
          <span class="monitor-summary phone:basis-full">{summaryText}</span>
        </span>,
      );
    }
    monitorBody.replaceChildren(...monitorFields(next));
    restore();
  };

  const updateSummary = (more: boolean) => {
    const { checks, agents, incidents } = state;
    pageTitle(doc, countLabel(checks.length, "check") + " · " + countLabel(agents.length, "agent"));
    const healthy = checks.filter((c) => checkGroup(c) === "up").length;
    const pending = checks.filter((c) => checkGroup(c) === "pending").length;
    const stale = checks.filter((c) => c.stale).length;
    const skipped = checks.filter((c) => c.latest?.outcome === "skipped").length;
    const failed = checks.filter((c) => c.latest?.outcome === "down").length;
    const checksCard = checkCount.parentElement!;
    const metrics = checksCard.parentElement!;
    const empty = !checks.length && !agents.length && !incidents.length;
    if (!checks.length && (empty ? metrics : checksCard).contains(doc.activeElement)) main.focus();
    checksCard.hidden = !checks.length;
    metrics.hidden = empty;
    checkCount.textContent = `${healthy} / ${checks.length}`;
    health.hidden = !checks.length;
    health.max = checks.length || 1;
    health.value = healthy;
    const issueText = [failed && failed + " failed", stale && stale + " stale", skipped && skipped + " skipped"]
      .filter(Boolean)
      .join(", ");
    if ((doc.activeElement === issues && !issueText) || (doc.activeElement === pendingLink && !pending))
      focusInventory();
    issues.toggleAttribute("hidden", !issueText);
    issues.textContent = issueText;
    checkNotes.toggleAttribute("hidden", !issueText && !pending);
    pendingLink.toggleAttribute("hidden", !pending);
    pendingLink.textContent = pending ? pending + " pending" : "";
    incidentsCount.textContent = more ? "More than " + incidents.length : String(incidents.length);
    incidentsCount.dataset.tone = incidents.length ? "bad" : checks.length ? "ok" : "";
    const { online, offline, never_seen: never } = agentCounts(agents);
    onlineCount.textContent = `${online} / ${agents.length}`;
    agentNotes.textContent = [offline && offline + " offline", never && never + " never seen"]
      .filter(Boolean)
      .join(", ");
    agentNotes.toggleAttribute("hidden", !offline && !never);
    onlineCount.dataset.tone = offline || never ? "warn" : "ok";
  };
  let renderedIncidents = "";
  function renderIncidents() {
    const next = JSON.stringify(state.incidents);
    if (renderedIncidents === next) return;
    renderedIncidents = next;
    const restore = rememberView(incidentsHost, groups.toolbar.hasAttribute("hidden") ? "main" : undefined);
    incidentsHost.replaceChildren(
      ...state.incidents.map((item) => (
        <article class="event incident-row" data-owner={"open:" + item.id}>
          <a data-focus={item.id} href={`/incidents?incident=${item.id}`}>
            {incidentTitle(item)}
          </a>
          <strong data-http={item.status_code} data-owner={"evidence:" + item.id + ":" + item.last_evidence_at_ms}>
            <span>{reasonLabel(item.reason)}</span>
            {item.status_code && " HTTP " + item.status_code}
          </strong>
          <div class="card-label">
            <div>Opened {relative(item.opened_at_ms, "opened-" + item.id)}</div>
          </div>
          <small class="col-span-full">
            Check {item.check_id} · Source {item.source}
          </small>
          <button {...rowToggle(String(item.id), incidentTitle(item))} />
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
    if (state.server && startMs !== state.server.started_at_ms) {
      startMs = state.server.started_at_ms;
      const restore = rememberView(started);
      started.replaceChildren("Started ", absolute(startMs, "server-started"));
      restore();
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
      known = createBindings();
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
        monitorSection ? load("/api/v1/readiness", isReadiness, 403) : null,
      ]);
      signal.throwIfAborted();
      if (readinessRes.status === "fulfilled") updateMonitor(readinessRes.value);
      if (statusRes.status === "rejected") throw statusRes.reason;
      if (firingRes.status === "rejected") throw firingRes.reason;
      const status = statusRes.value;
      const firing = firingRes.value;
      const sources = overviewSources(status.checks, firing, known.sources, state.incidents);
      const next = prepareBindings(known, status.checks, { sources, incidents: firing.incidents });
      commitBindings(known, next);
      state.incidents = firing.incidents;
      state.server = status.server;
      uptimeClock = syncUptimeClock(uptimeClock, status.server, Date.now());
      state.checks = status.checks;
      state.agents = status.agents;
      groups.recent.update(loader, known);
      updateView(Boolean(firing.next_cursor));
      if (readinessRes.status === "rejected") throw readinessRes.reason;
    },
  });
}

if (typeof document !== "undefined") initDashboard();
