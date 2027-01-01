/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { inspectedRows, rememberView } from "./selection";
import { pageTitle } from "./shell";
import { absolute, localizeTimes, relative, time } from "./time";
import { DataTable, limitList, rowToggle, sourceLink } from "./controls";
import { Fragment, h } from "./dom";
import { bootPage, currentHref, stageMain, startLive } from "./live";
import type { FetchPage } from "./connection";
import { formatUptime, formatDurationMs, probeDetail, reasonLabel } from "./model";
import { type Incident, parentKey, incidentTitle } from "./incident";
import {
  type Action,
  type Counts,
  type Detail,
  type Evidence,
  type Notification,
  type Result,
  type Snapshot,
  invalidSnapshot,
  notificationKey,
  query,
  readAttempts,
  snapshot,
} from "./incident-api";

function statePill(state: Incident["state"]) {
  return (
    <span class="pill rounded-full" data-tone={state === "firing" ? "bad" : "ok"}>
      {label(state)}
    </span>
  );
}

function attemptLabel(n: Notification) {
  return (
    <span class="sr-only">
      {" "}
      for {n.destination} on {label(n.event_kind)} · notification #{n.id}
    </span>
  );
}

function incidentDates(item: Incident) {
  const dates = new Map<number, string[]>();
  for (const key of ["opened", "recovered", "last_success", "last_evidence", "next_reminder"] as const) {
    const at = item[`${key}_at_ms`];
    if (at !== null) dates.set(at, [...(dates.get(at) ?? []), key]);
  }
  return Array.from(dates, ([at, keys]) => (
    <div>
      <dt>{keys.map(label).join(" · ")}</dt>
      <dd data-field={keys[0]}>{absolute(at, "incident-" + keys[0])}</dd>
    </div>
  ));
}

function elapsed(start: number, end: number) {
  return end < start ? "Unavailable (clock difference)" : formatUptime(end - start);
}

function label(value: string) {
  if (value === "firing") return "Open";
  return value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
}

function counters(item: Evidence) {
  const failures = item.consecutive_failures;
  const successes = item.consecutive_successes;
  if (!failures && !successes) return "0 failures and 0 successes";
  return [
    failures && `${failures} ${failures === 1 ? "failure" : "failures"}`,
    successes && `${successes} ${successes === 1 ? "success" : "successes"}`,
  ]
    .filter(Boolean)
    .join(" and ");
}

function notes(item: Evidence) {
  return (
    <>
      {item.suppressed_by && <div>Suppressed by {item.suppressed_by}</div>}
      {item.silenced_by && <div>Silenced by {item.silenced_by}</div>}
    </>
  );
}

function evidence(item: Evidence) {
  const detail = probeDetail(item);
  return (
    <>
      {item.reason && (
        <strong class="mr-1.5" data-field="reason">
          {reasonLabel(item.reason)}
        </strong>
      )}
      {item.status_code && <code class="response">{(item.reason ? " HTTP " : "HTTP ") + item.status_code}</code>}
      {detail && <div data-field="detail">{detail}</div>}
      {notes(item)}
    </>
  );
}

function incidentDiagnostic({ item, transitions }: Detail) {
  // Recovery updates the counters but retains the last failure. Either can
  // differ from the opening and recovery events shown on this page.
  const [latest, previous] = transitions;
  const opening = item.state === "recovered" ? previous : latest;
  const fields = ["reason", "status_code", "detail", "silenced_by", "suppressed_by"] as const;
  const countsShown =
    latest?.to_state === item.state &&
    latest.occurred_at_ms === item.last_evidence_at_ms &&
    latest.consecutive_failures === item.consecutive_failures &&
    latest.consecutive_successes === item.consecutive_successes;
  if (
    countsShown &&
    opening?.to_state === "firing" &&
    opening.occurred_at_ms === item.opened_at_ms &&
    fields.every((key) => opening[key] === item[key])
  )
    return null;
  return (
    <div
      class="diagnostic mt-4 rounded-[.6rem] bg-subtle p-3.5"
      data-owner={"diagnostic:" + item.id + ":" + item.last_evidence_at_ms}>
      {!countsShown && <p class="mb-2 font-sans text-label text-muted">Consecutive results · {counters(item)}</p>}
      {item.reason && <p class="mb-2 font-sans text-label text-muted">Failure evidence</p>}
      {evidence(item)}
    </div>
  );
}

function actionSummary(counts: Counts) {
  const label = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(
      ([status, count]) =>
        count + " " + (status === "automation_succeeded" ? "automation ok" : status.replaceAll("_", " ")),
    )
    .join(", ");
  const attention = Boolean(
    counts.failed || counts.automation_failed || counts.automation_uncertain || counts.automation_abandoned,
  );
  return { label, attention, pending: counts.pending + counts.automation_pending };
}

function httpResult(status: number | null, detail: string | null) {
  const code = status && "HTTP " + status;
  return (
    <>
      {code && code !== detail && code + " "}
      {detail && <span data-field="detail">{detail}</span>}
    </>
  );
}

function result(item: Result) {
  return (
    <>
      {item.duration_ms != null && formatDurationMs(item.duration_ms) + " "}
      {item.detail && item.error_code && item.error_code + " "}
      {httpResult(item.status_code, item.detail ?? item.error_code)}
    </>
  );
}

function actionStatus(item: Action) {
  const id = ("automation" in item ? "automation-" : "notification-") + item.id;
  return (
    <>
      <strong>{label(item.status)}</strong>
      {item.suppression_reason && " (" + label(item.suppression_reason) + ")"}
      <div class="card-label">
        <div>Created {absolute(item.created_at_ms, "created-" + id)}</div>
        {item.completed_at_ms != null && <div>Completed {absolute(item.completed_at_ms, "completed-" + id)}</div>}
      </div>
    </>
  );
}

// the same numeric id may identify a different incident after a database change
function validateOwners(host: Element, { data: { detail }, visible }: Awaited<ReturnType<typeof snapshot>>) {
  for (const row of detail?.notifications ?? []) {
    const prior = host.querySelector<HTMLElement>(`[data-owner="notification:${row.id}"]`)?.dataset.notification;
    if (prior && prior !== notificationKey(row)) invalidSnapshot();
  }
  for (const node of host.querySelectorAll<HTMLElement>("[data-parent]")) {
    const key = node.dataset.parent!;
    const current = visible.get(Number(key.split(":")[0]));
    if (current && key !== parentKey(current)) invalidSnapshot();
  }
}

export function initIncidents(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = stageMain(doc, "incidents");
  const host = main?.querySelector<HTMLElement>("[data-vigilo-incidents]");
  const form = main?.querySelector<HTMLFormElement>("form");
  const checkInput = form?.querySelector<HTMLInputElement>("[name=check]");
  const stateInput = form?.querySelector<HTMLSelectElement>("[name=state]");
  const win = doc.defaultView;
  if (!win || !main || !host || !form || !checkInput || !stateInput) return;

  localizeTimes(main);
  let params = new URL(currentHref(doc)).searchParams;
  let pinned = Number(host.getAttribute("data-vigilo-incidents"));
  let signature = "";
  let focusAfterNavigation = "";
  let activeAtNavigation: Element | null = null;
  let lastData: Snapshot | undefined;
  let lastListKey = "";
  let lastDetailPaged = false;
  let navigating = false;
  let loadingTimer: ReturnType<typeof setTimeout> | undefined;
  const expanded = new Map<number, { count: number; controller: AbortController; panel: Element }>();

  function clearLoadingTimer() {
    clearTimeout(loadingTimer);
    loadingTimer = undefined;
  }

  function listKey(p: URLSearchParams) {
    return query({ check: p.get("check"), state: p.get("state"), cursor: p.get("cursor") });
  }

  let blocked = false;
  function blockAttempts(value: boolean) {
    if (blocked === value) return;
    blocked = value;
    for (const button of host!.querySelectorAll("button[id^=attempts-],button[id^=retry-]"))
      button.setAttribute("aria-disabled", String(value));
    if (!value) return;
    for (const entry of expanded.values()) {
      const loading = entry.panel.querySelector("[role=status]:not([data-attempt-error])");
      if (!loading) continue;
      entry.controller.abort();
      loading.textContent = "Refresh to retry.";
      // A matching snapshot must restart an interrupted read even if unchanged.
      entry.count = 0;
      signature = "";
    }
  }

  function closeAttempts(visible: Notification[] = []) {
    if (!expanded.size) return;
    const ids = new Set(visible.filter((n) => n.attempt_count).map((n) => n.id));
    for (const [id, entry] of expanded) {
      if (ids.has(id)) continue;
      entry.controller.abort();
      expanded.delete(id);
    }
  }

  async function loadAttempts(n: Notification, panel: Element) {
    expanded.get(n.id)?.controller.abort();
    const controller = new AbortController();
    expanded.set(n.id, { count: n.attempt_count, controller, panel });
    // Both server and live tables identify rows by notification and attempt number.
    // A shorter snapshot must take effect even if the new request fails.
    for (const row of panel.querySelectorAll<HTMLElement>("tr[data-owner]")) {
      if (Number(row.dataset.owner!.split(":")[2]) > n.attempt_count) row.remove();
    }
    const status = <p role="status">Loading attempts…</p>;
    panel.querySelector("[role=status]")?.remove();
    panel.append(status);
    panel.dispatchEvent(new Event("attemptstatus", { bubbles: true }));
    try {
      if (!live) return;
      const rows = await readAttempts(live.loader(controller.signal), n);
      await live.beforeCommit(controller.signal);
      if (controller.signal.aborted) return;
      const restore = rememberView(panel, "#attempts-" + n.id);
      panel.replaceChildren(
        <DataTable columns={["Attempt", "Time", "Duration", "Outcome", "HTTP status", "Detail"]}>
          {rows.map((a) => {
            const owner = "attempt:" + n.id + ":" + a.attempt_number;
            const detail = a.status_code !== null && a.detail === "HTTP " + a.status_code ? null : a.detail;
            return (
              <tr data-owner={owner} data-version={a.id}>
                <td data-label="Attempt">
                  {"#" + a.attempt_number}
                  <button
                    {...rowToggle(owner + ":" + a.id, "attempt " + a.attempt_number + " of notification #" + n.id)}
                  />
                </td>
                <td data-label="Time">{time(a.attempted_at_ms)}</td>
                <td data-label="Duration">{a.duration_ms + " ms"}</td>
                <td data-label="Outcome">
                  {a.outcome}
                  {detail && a.error_code && <small> {a.error_code}</small>}
                </td>
                <td data-label="HTTP status">{a.status_code ?? "—"}</td>
                <td data-label="Detail">{detail ?? a.error_code ?? "—"}</td>
              </tr>
            );
          })}
        </DataTable>,
      );
      restore();
    } catch {
      await live?.beforeCommit(controller.signal);
      if (controller.signal.aborted) return;
      const retry = (
        <button
          type="button"
          id={"retry-" + n.id}
          onClick={() => {
            if (blocked || controller.signal.aborted) return;
            doc.getElementById("attempts-" + n.id)?.focus({ preventScroll: true });
            void loadAttempts(n, panel);
          }}>
          Retry loading attempts
          {attemptLabel(n)}
        </button>
      );
      status.setAttribute("data-attempt-error", "");
      status.replaceChildren("Could not load attempts. ", retry);
      panel.dispatchEvent(new Event("attemptstatus", { bubbles: true }));
    }
  }

  function attemptHistory(n: Notification) {
    const count = n.attempt_count + " of " + n.max_attempts + " attempts";
    if (!n.attempt_count) return <div>{count}</div>;
    // Keep the scroller through first takeover and later table replacements.
    const entry = expanded.get(n.id);
    const id = "attempts-" + n.id;
    const initial = host?.querySelector("details[open] > #" + id)?.nextElementSibling;
    const panel = entry?.panel ?? initial ?? (
      <div id={"history-" + n.id} class="table-scroll" role="region" aria-labelledby={id} tabindex="0" hidden />
    );
    if (initial || (entry && entry.count !== n.attempt_count)) void loadAttempts(n, panel);
    const action = <span>{entry || initial ? "Hide" : "Show"}</span>;
    const toggle = (event: MouseEvent & { currentTarget: Element }) => {
      if (blocked) return;
      const open = expanded.get(n.id);
      if (open) {
        open.controller.abort();
        expanded.delete(n.id);
        panel.replaceChildren();
      } else {
        void loadAttempts(n, panel);
      }
      panel.toggleAttribute("hidden", !!open);
      event.currentTarget.setAttribute("aria-expanded", String(!open));
      action.textContent = open ? "Show" : "Hide";
    };
    return (
      <div>
        <button type="button" id={id} aria-expanded={String(!!(entry || initial))} onClick={toggle}>
          {action} {count}
          {attemptLabel(n)}
        </button>
        {panel}
      </div>
    );
  }

  const loading = (
    <div class="skeleton" role="status">
      Loading incidents…
      <div />
      <div />
      <div />
    </div>
  );
  const retry = <p role="status">Select Refresh to retry.</p>;

  const navigate = (target?: string, focus = "incident-list") => {
    if (target) win.history.pushState(null, "", target);
    const next = new URL(win.location.href).searchParams;
    if (!target && next.toString() === params.toString()) return;
    params = next;
    checkInput.value = params.get("check") ?? "";
    stateInput.value = params.get("state") ?? "";
    const hasIncident = params.has("incident");
    const requestedIncident = Number(params.get("incident")) || 0;
    const defaultIncident = lastData?.lists.flatMap((page) => page.incidents)[0]?.id ?? 0;
    const detailPaged = Boolean(
      params.get("transition_cursor") || params.get("notif_cursor") || params.get("automation_cursor"),
    );
    const sameDetail =
      Boolean(lastData) &&
      !lastDetailPaged &&
      !detailPaged &&
      listKey(params) === lastListKey &&
      (hasIncident
        ? requestedIncident > 0 && lastData?.detail?.item.id === requestedIncident
        : (lastData?.detail?.item.id ?? 0) === defaultIncident);
    clearLoadingTimer();
    signature = "";
    focusAfterNavigation = focus;
    activeAtNavigation = host.contains(doc.activeElement) ? doc.activeElement : null;
    if (sameDetail && lastData) {
      navigating = false;
      pinned = lastData.detail?.item.id ?? 0;
      render(lastData);
    } else {
      pinned = 0;
      navigating = true;
      closeAttempts();
      host.querySelector(".check-detail")?.remove();
      loadingTimer = setTimeout(() => {
        loadingTimer = undefined;
        if (navigating && !retry.isConnected) {
          lastData = undefined;
          lastDetailPaged = false;
          host.replaceChildren(loading);
        }
      }, 150);
    }
    void live?.refresh();
  };

  function link(search: string, title: string, id: string, focus = "incident-list", current = false) {
    const href = "/incidents" + search;
    return (
      <a
        id={id}
        href={href}
        aria-current={current || undefined}
        onClick={(e: MouseEvent) => {
          if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          navigate(href, focus);
        }}>
        {title}
      </a>
    );
  }

  function historySection(title: string, key: string, next: string | null, rows: JSX.Element[]) {
    if (!rows.length && !params.has(key)) return title === "transitions" ? <p>No transitions recorded.</p> : null;
    const page = (cursor: string | null) => {
      const copy = new URLSearchParams(params);
      copy.set("incident", String(pinned));
      if (cursor) copy.set(key, cursor);
      else copy.delete(key);
      return "?" + copy.toString();
    };
    return (
      <>
        <h3 id={title} tabindex="-1">
          {label(title)}
        </h3>
        {params.get(key) && link(page(null), "Latest " + title, "latest-" + title, title)}
        {next && link(page(next), "Older " + title, "older-" + title, title)}
        {!rows.length && (
          <p>
            No {params.get(key) && "older "}
            {title} recorded.
          </p>
        )}
        {title === "transitions" ? (
          rows.length > 0 && (
            <ol class="timeline mt-4 list-none pt-2 pl-2" data-list={title}>
              {rows}
            </ol>
          )
        ) : (
          <div data-list={title}>{rows}</div>
        )}
      </>
    );
  }

  function incidentFacts(detail: Detail) {
    const { item } = detail;
    const notifications = !!detail.notifications.length || params.has("notif_cursor");
    const automations = !!detail.automations.length || params.has("automation_cursor");
    return (
      <div class="incident-facts panel wide:col-start-2 wide:row-start-1">
        <div class="detail-header">
          <h2 id="incident-detail" tabindex="-1">
            {incidentTitle(item)}
          </h2>
          {statePill(item.state)}
        </div>
        <p class="detail-id mt-1.5">
          <a id={"incident-check-" + item.id} href={"/checks?q=" + encodeURIComponent(item.check_id)}>
            Find check <code>{item.check_id}</code>
          </a>{" "}
          <span>Source {sourceLink(item.source, "incident-source-" + item.id)}</span>
        </p>
        <dl class="detail-grid">
          {incidentDates(item)}
          <div>
            <dt>Duration</dt>
            <dd data-opened={item.recovered_at_ms === null ? item.opened_at_ms : null}>
              {elapsed(item.opened_at_ms, item.recovered_at_ms ?? Date.now())}
            </dd>
          </div>
        </dl>
        <p class="monitor-links">
          {notifications && (
            <a id="jump-notifications" href="#notifications">
              Notifications
            </a>
          )}
          {automations && (
            <a id="jump-automations" href="#automations">
              Automations
            </a>
          )}
          {!notifications && !automations && "No notifications or automations recorded."}
        </p>
        {incidentDiagnostic(detail)}
      </div>
    );
  }

  function incidentEvents(detail: Detail) {
    const { transitions, notifications, automations } = detail;
    return (
      <div class="panel">
        {historySection(
          "transitions",
          "transition_cursor",
          detail.nextTransitions,
          transitions.toReversed().map((step) => (
            <li class="relative py-3 pl-6.5 phone:pl-5" data-owner={"transition:" + step.id} data-state={step.to_state}>
              <strong class="mr-2.5 text-[1.07rem]">
                {label(step.from_state)} → {label(step.to_state)}
              </strong>{" "}
              {absolute(step.occurred_at_ms, "transition-" + step.id)}
              <div class="mt-1 mb-2 text-label text-soft">{counters(step)}</div>
              {evidence(step)}
            </li>
          )),
        )}
        {historySection(
          "notifications",
          "notif_cursor",
          detail.nextNotifications,
          notifications.map((n) => (
            <article
              class="event"
              data-owner={"notification:" + n.id}
              data-notification={notificationKey(n)}
              data-attention={n.status === "failed" || (n.attempt_count > 0 && n.status !== "sent")}>
              <div>
                <strong>{n.destination}</strong> <span>{label(n.destination_kind)}</span>{" "}
                <span>{label(n.event_kind)}</span> {actionStatus(n)}
              </div>
              {n.next_attempt_at_ms != null && <div>Next attempt {absolute(n.next_attempt_at_ms, "next-" + n.id)}</div>}
              <div data-owner={"result:" + n.id + ":" + n.attempt_count}>
                {httpResult(n.last_status_code, n.last_error)}
              </div>
              {attemptHistory(n)}
            </article>
          )),
        )}
        {historySection(
          "automations",
          "automation_cursor",
          detail.nextAutomations,
          automations.map((a) => (
            <article
              data-owner={"automation:" + a.id}
              class="event"
              data-attention={["failed", "uncertain", "abandoned"].includes(a.status)}>
              <strong>{a.automation}</strong> <span>{label(a.kind)}</span> {actionStatus(a)}
              {a.attempted_at_ms != null && <div>Attempted {absolute(a.attempted_at_ms, "attempted-" + a.id)}</div>}
              {result(a)}
            </article>
          )),
        )}
      </div>
    );
  }

  function historyRows(detail: Detail) {
    const { item } = detail;
    return (
      <section
        data-parent={parentKey(item)}
        data-owner={"detail:" + item.id}
        class="check-detail stack items-start"
        aria-labelledby="incident-detail">
        {incidentFacts(detail)}
        {incidentEvents(detail)}
      </section>
    );
  }

  const expandedLists = new Set<string>();
  const render = ({ lists, detail, summaries, dry_run, silences }: Snapshot) => {
    const check = params.get("check");
    const state = params.get("state");
    const cursor = params.get("cursor");
    const actions = new Map(summaries.map(({ incident_id, counts }) => [incident_id, actionSummary(counts)]));
    const selected = params.has("incident") && detail?.item;
    const active = doc.activeElement;
    const restore = rememberView(host, "#incident-list");
    // Browsers reset scroll offsets when the open panels are reparented.
    const offsets = Array.from(host.querySelectorAll("[id^=history-]"), (el) => [el, el.scrollLeft] as const);
    pageTitle(
      doc,
      selected ? selected.check_name + " · " + label(selected.state) : "Incident history and actions",
      selected
        ? { title: "Incident #" + selected.id, back: "/incidents" + query({ state, check, cursor }) }
        : undefined,
    );
    const focusId = active && host.contains(active) ? active.getAttribute("id") : null;
    const visible = inspectedRows(host);
    if (focusAfterNavigation) visible.add("incident:" + pinned);
    if (active && active !== doc.body && active !== activeAtNavigation) focusAfterNavigation = "";
    activeAtNavigation = null;
    host.replaceChildren(
      <>
        {dry_run && (
          <p class="diag-callout" data-tone="warn">
            <strong>Dry-run mode</strong> Notifications and automations are recorded only.
          </p>
        )}
        {selected && historyRows(detail)}
        <div id="incident-list" tabindex="-1">
          {(state || cursor) && <h2>Incident history</h2>}
          {cursor && link(query({ check, state }), "Latest incidents", "latest")}
          {!actions.size &&
            (detail || cursor ? (
              <p>No incidents on this page.</p>
            ) : check || state ? (
              <p>No incidents match the active filters.</p>
            ) : (
              <p>No incidents recorded.</p>
            ))}
          {lists.map(({ filter, incidents, next_cursor }) => {
            const title = filter ? label(filter).toLowerCase() + " incidents" : "incidents";
            return (
              (incidents.length > 0 || next_cursor) && (
                <section>
                  {filter && <h2>{label(title)}</h2>}
                  <div data-list={"incidents-" + filter}>
                    {incidents.map((i) => (
                      <article
                        data-owner={"incident:" + i.id}
                        data-parent={parentKey(i)}
                        class="event incident-row"
                        data-attention={i.state === "firing" || actions.get(i.id)?.attention}>
                        <div class="history-header justify-start">
                          {link(
                            query({ state, check, cursor, incident: i.id }),
                            incidentTitle(i),
                            "incident-" + i.id,
                            "incident-detail",
                            pinned === i.id,
                          )}
                          {!filter && statePill(i.state)}
                        </div>
                        <div data-owner={"evidence:" + i.id + ":" + i.last_evidence_at_ms}>
                          {i.status_code && <code class="response">HTTP {i.status_code}</code>}
                          <span class="text-label text-muted" data-field="reason">
                            {reasonLabel(i.reason)}
                          </span>
                          {notes(i)}
                          <span
                            class="action-count"
                            data-attention={actions.get(i.id)?.attention}
                            data-pending={!!actions.get(i.id)?.pending}>
                            {actions.get(i.id)?.label}
                          </span>
                        </div>
                        <div class="card-label gap-y-1">
                          <div class={i.recovered_at_ms == null ? undefined : "also-opened"}>
                            Opened {relative(i.opened_at_ms, "opened-" + i.id)}
                          </div>
                          {i.recovered_at_ms != null && (
                            <>
                              <div>Duration {elapsed(i.opened_at_ms, i.recovered_at_ms)}</div>
                              <div>
                                <span>Recovered </span>
                                {relative(i.recovered_at_ms, "recovered-" + i.id)}
                              </div>
                            </>
                          )}
                          {i.next_reminder_at_ms != null && (
                            <div class="reminder">
                              Next reminder {relative(i.next_reminder_at_ms, "next_reminder-" + i.id)}
                            </div>
                          )}
                        </div>
                        <small class="col-span-full">
                          Check {i.check_id} · Source {i.source}
                        </small>
                        <button {...rowToggle(parentKey(i), incidentTitle(i))} id={"incident-fields-" + i.id} />
                      </article>
                    ))}
                  </div>
                  {next_cursor &&
                    link(
                      query({ state: filter, check, cursor: next_cursor }),
                      "Older " + title,
                      "older-" + (filter ?? ""),
                    )}
                </section>
              )
            );
          })}
        </div>
        {!selected && detail && historyRows(detail)}
        {silences.length > 0 && <h2>Maintenance silences</h2>}
        <div data-list="silences">
          {silences.map((s) => (
            <article class="event" data-owner={"silence:" + s.id}>
              <strong>
                {s.id} {s.active ? "Active" : s.expired ? "Expired" : "Scheduled"}
              </strong>
              <div>
                {s.starts_at_ms != null ? <>{absolute(s.starts_at_ms, "starts-" + s.id)} to </> : "Until "}
                {absolute(s.ends_at_ms, "ends-" + s.id)}
              </div>
              {!s.checks.length && !s.groups.length && "All checks"}
              {s.checks.length > 0 && <div>Checks {s.checks.join(", ")}</div>}
              {s.groups.length > 0 && <div>Groups {s.groups.join(", ")}</div>}
              {s.reason && <div data-field="reason">{s.reason}</div>}
            </article>
          ))}
        </div>
      </>,
    );
    for (const list of host.querySelectorAll<HTMLElement>("[data-list]")) {
      const key = list.dataset.list!;
      limitList(list, expandedLists, key, visible, key === "transitions");
    }
    for (const [el, x] of offsets) el.scrollLeft = x;
    const retry =
      focusId?.startsWith("retry-") && !doc.getElementById(focusId)
        ? doc.getElementById("attempts-" + focusId.slice(6))
        : null;
    restore(
      focusAfterNavigation
        ? () => doc.getElementById(focusAfterNavigation)?.focus()
        : retry
          ? () => retry.focus({ preventScroll: true })
          : undefined,
    );
    focusAfterNavigation = "";
  };

  const updateDuration = (now: number) => {
    const duration = host.querySelector<HTMLElement>("[data-opened]");
    if (!duration) return;
    const value = elapsed(Number(duration.dataset.opened), now);
    if (duration.textContent !== value) duration.textContent = value;
  };

  const live = startLive(doc, fetchFn, {
    popstate: () => navigate(),
    tick(state, now, refreshing) {
      if (state === "live") updateDuration(now);
      if (!refreshing && (loading.isConnected || navigating)) {
        clearLoadingTimer();
        lastData = undefined;
        lastDetailPaged = false;
        if (loading.isConnected) loading.replaceWith(retry);
        else if (!retry.isConnected) {
          pageTitle(doc, "Incident history and actions");
          host.replaceChildren(retry);
        }
      }
    },
    unauthorized() {
      clearLoadingTimer();
      navigating = false;
      lastData = undefined;
      lastDetailPaged = false;
      closeAttempts();
      signature = "";
      main.replaceChildren();
    },
    async update(load, signal, beforeCommit) {
      if (retry.isConnected) retry.replaceWith(loading);
      let data: Snapshot;
      try {
        const result = await snapshot(load, params, pinned);
        await beforeCommit(signal);
        if (signal.aborted) return;
        if (!navigating) validateOwners(host, result);
        data = result.data;
      } catch (error) {
        if (!signal.aborted) {
          blockAttempts(true);
          if (navigating) {
            clearLoadingTimer();
            lastData = undefined;
            lastDetailPaged = false;
            pageTitle(doc, "Incident history and actions");
            host.replaceChildren(retry);
          }
        }
        throw error;
      }
      clearLoadingTimer();
      navigating = false;
      blockAttempts(false);
      const next = JSON.stringify([params.toString(), data]);
      // A manual refresh while paused has no live tick, even when the payload is unchanged.
      if (signature === next && !focusAfterNavigation) return updateDuration(Date.now());
      pinned = data.detail?.item.id ?? 0;
      lastData = data;
      lastListKey = listKey(params);
      lastDetailPaged = Boolean(
        params.get("transition_cursor") || params.get("notif_cursor") || params.get("automation_cursor"),
      );
      closeAttempts(data.detail?.notifications);
      render(data);
      signature = next;
    },
  });
  if (!live) return;
  const submit = (e: Event) => {
    e.preventDefault();
    navigate("/incidents" + query({ state: stateInput.value, check: checkInput.value }));
  };
  form.addEventListener("submit", submit);
  return {
    refresh: live.refresh,
    destroy() {
      clearLoadingTimer();
      navigating = false;
      lastData = undefined;
      closeAttempts();
      live.destroy();
      form.removeEventListener("submit", submit);
    },
  };
}

bootPage("incidents", initIncidents);
