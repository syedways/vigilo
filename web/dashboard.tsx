/** @jsxRuntime classic */
/** @jsx h */
import { pill, rowToggle, sourceName } from "./controls";
import { rememberView } from "./selection";
import { localizeTimes, time } from "./time";
import { age, relativeLabel } from "./tables";
import { type Incident, OVERVIEW_INCIDENT_LIMIT, readOpen, incidentTitle, overviewSources } from "./incident";
import { inventory } from "./inventory";
import { healthyGroups } from "./groups";
import { readSummary } from "./check-api";
import { type Loader, bootPage, setMonitorAllowed, stageMain, startLive } from "./live";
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
  type Inventory,
  checkCounts,
  agentCounts,
  type AgentInfo,
  type ResourceSummary,
  createBindings,
  commitBindings,
  prepareBindings,
  formatUptime,
  reasonLabel,
} from "./model";
import { type FetchPage, type UptimeClock, currentUptimeMs, freezeUptimeClock, syncUptimeClock } from "./connection";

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
    return [pill(attemptOutcomeLabel(outcome), attemptOutcomeTone(outcome)), " ", age(at)];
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
      {row("Last sample", "sampled", age(status.sampled_at_ms))}
      {row("Active probes", "active-probes", String(status.active_probes))}
      {row("Overdue probes", "overdue-probes", probes)}
      {row("Report evaluation", "evaluation", evaluation)}
      {row("Last evaluation", "last-evaluation", age(last_evaluation_at_ms))}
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
      {row("Captured", "captured", age(status.captured_at_ms))}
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
  const main = stageMain(doc, "overview");
  if (!main) return;
  localizeTimes(main);

  const state: Inventory & { agents: AgentInfo[]; incidents: Incident[] } = { checks: [], agents: [], incidents: [] };
  let known = createBindings();
  let uptimeClock: UptimeClock | undefined;
  const groups = inventory(doc, state, { healthy: healthyGroups() });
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
    <a href="/reporting/agents">
      <span>Agents online</span>
      {onlineCount}
      {agentNotes}
    </a>
  );
  const gaps = <strong data-tone="warn" />;
  const resources = (
    <a href="/resources" hidden>
      <span>Resource gaps</span>
      {gaps}
      <span>Without fresh readings</span>
    </a>
  );
  function updateResources(summary?: ResourceSummary) {
    const missing = summary ? summary.total - summary.current : 0;
    if (!missing && doc.activeElement === resources) focusInventory();
    resources.toggleAttribute("hidden", !missing);
    if (missing && summary) gaps.textContent = `${missing} / ${summary.total}`;
  }
  const health = doc.createElement("progress");
  health.setAttribute("aria-label", "Healthy checks");
  const uptimeEl = <span />;
  const started = <div />;
  let startMs: number | undefined;

  const overview = (
    <div class="stack">
      <div class="metrics">
        <div>
          <a href="/checks?status=up">Latest results</a>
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
      <section class="open-incidents panel">
        <h2 id="open-incidents">Latest open incidents</h2>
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
      setMonitorAllowed(doc, false);
      renderedReadiness = "";
      renderedMonitorSummary = "";
      if (monitorSection.contains(doc.activeElement)) {
        focusInventory();
      }
      monitorSection.remove();
      return;
    }
    setMonitorAllowed(doc, true);
    monitorSection.hidden = false;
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

  const updateSummary = (open: ReadonlyMap<string, Incident>) => {
    const { checks, agents, incidents } = state;
    const { healthy, pending, stale, skipped, failed } = checkCounts(checks);
    // A stale check can also have failed or skipped its last run.
    const attention = checks.length - healthy - pending;
    const checksCard = checkCount.parentElement!;
    const metrics = checksCard.parentElement!;
    const empty = !checks.length && !agents.length && !incidents.length && resources.hasAttribute("hidden");
    if (!checks.length && (empty ? metrics : checksCard).contains(doc.activeElement)) main.focus();
    checksCard.hidden = !checks.length;
    metrics.hidden = empty;
    checkCount.textContent = `${healthy} / ${checks.length} healthy`;
    health.hidden = !checks.length;
    health.max = checks.length || 1;
    health.value = healthy;
    // A successful measurement can still breach a threshold.
    let recovering = 0;
    let unconfirmed = 0;
    for (const check of checks) {
      if (!check.open || check.stale || (check.latest && check.latest.outcome !== "up")) continue;
      if (check.latest && open.get(check.id)?.consecutive_successes) recovering++;
      else unconfirmed++;
    }
    const reasons = [
      failed && failed + " failed",
      stale && stale + " stale",
      skipped && skipped + " skipped",
      recovering && recovering + " recovering",
      unconfirmed && unconfirmed + " open",
    ].filter(Boolean);
    const issueText =
      reasons.length > 1
        ? attention +
          (attention === 1 ? " needs" : " need") +
          " attention (" +
          reasons.join(", ").replaceAll(/(\d) /g, "$1\u00a0") +
          ")"
        : reasons.join("");
    if ((doc.activeElement === issues && !issueText) || (doc.activeElement === pendingLink && !pending))
      focusInventory();
    issues.toggleAttribute("hidden", !issueText);
    issues.textContent = issueText;
    checkNotes.toggleAttribute("hidden", !issueText && !pending);
    pendingLink.toggleAttribute("hidden", !pending);
    pendingLink.textContent = pending ? pending + " pending" : "";
    incidentsCount.textContent = String(open.size);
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
            <span>
              {item.consecutive_successes > 0 && "Last failure · "}
              {reasonLabel(item.reason)}
            </span>
            {item.status_code && " HTTP " + item.status_code}
          </strong>
          <span class="card-label">Opened {age(item.opened_at_ms)}</span>
          {item.consecutive_successes > 0 && (
            <small>
              Still open · {item.consecutive_successes} consecutive{" "}
              {item.consecutive_successes === 1 ? "success" : "successes"}
            </small>
          )}
          <small class="incident-extra">
            <span>Check {item.check_id}</span>
            <span>Source {sourceName(item.source)}</span>
          </small>
          <button {...rowToggle(String(item.id), incidentTitle(item))} />
        </article>
      )),
    );
    restore();
  }
  const updateView = (open: ReadonlyMap<string, Incident>) => {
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
      started.replaceChildren("Started ", time(startMs));
    }
    agentsEl.toggleAttribute("hidden", !state.agents.length);
    updateSummary(open);
    groups.render();
  };

  // A slow diagnostics request can span multiple inventory polls. A forced
  // refresh supersedes it, and suspension invalidates both owners.
  function diagnostics(load: Loader) {
    const controller = new AbortController();
    const done = load(controller.signal)("/api/v1/readiness", isReadiness, 403).then(
      (result) => {
        if (!controller.signal.aborted && !result) updateMonitor(null);
        return result;
      },
      () => false as const,
    );
    return { controller, done };
  }
  let probe: ReturnType<typeof diagnostics> | undefined;

  return startLive(doc, fetchFn, {
    relativeLabel,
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
    suspend() {
      groups.recent.suspend();
      probe?.controller.abort();
      probe = undefined;
    },
    async update(load, signal, beforeCommit, background, force) {
      const loader = background();
      if (force) {
        probe?.controller.abort();
        probe = undefined;
      }
      if (monitorSection && loader) probe ??= diagnostics(loader);
      const request = probe;
      let result: Readiness | false | null | undefined;
      const ready = request?.done.then((value) => {
        result = value;
        if (probe === request) probe = undefined;
      });
      const [statusRes, firingRes] = await Promise.allSettled([
        readSummary(load),
        readOpen(load, OVERVIEW_INCIDENT_LIMIT),
      ]);
      const show = () => {
        if (!signal.aborted && result) updateMonitor(result);
        return result !== false;
      };
      if (statusRes.status === "rejected" || firingRes.status === "rejected") {
        if (overview.isConnected) {
          await ready;
          await beforeCommit(signal);
          show();
        }
        if (statusRes.status === "rejected") throw statusRes.reason;
        if (firingRes.status === "rejected") throw firingRes.reason;
      }
      const { status, receivedAt, tick } = statusRes.value;
      const firing = firingRes.value;
      const validate = () => {
        const sources = overviewSources(status.checks, firing, known.sources, state.incidents);
        return prepareBindings(known, status.checks, { sources, incidents: firing.incidents });
      };
      // Validate staged cross-endpoint snapshots before committing the new main element.
      const staged = !overview.isConnected ? validate() : undefined;
      await beforeCommit(signal, "inventory");
      signal.throwIfAborted();
      const partial = !show();
      const next = staged ?? validate();
      commitBindings(known, next);
      state.incidents = firing.incidents.slice(0, OVERVIEW_INCIDENT_LIMIT);
      state.server = status.server;
      uptimeClock = syncUptimeClock(uptimeClock, status.server, tick);
      state.checks = status.checks.map((check) => ({ ...check, open: firing.open.get(check.id)?.id }));
      state.agents = status.agents;
      groups.recent.update(background(), known, beforeCommit);
      updateResources(status.resources);
      updateView(firing.open);
      const pending =
        result === undefined && ready
          ? ready.then(async () => {
              if (!signal.aborted) await beforeCommit(signal);
              return show();
            })
          : undefined;
      return { receivedAt, tick, partial, pending };
    },
  });
}

bootPage("overview", initDashboard);
