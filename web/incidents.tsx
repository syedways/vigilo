/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { inspectedRows, rememberView } from "./selection";
import { pageTitle } from "./shell";
import { listReturn } from "./list-return";
import { localizeTimes, time } from "./time";
import { age, relativeLabel } from "./tables";
import { DataTable, limitList, pill, rowToggle, sourceLink, sourceName } from "./controls";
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
  return pill(label(state), state === "firing" ? "bad" : "ok");
}

function attemptLabel(n: Notification) {
  return (
    <span class="sr-only">
      {" "}
      for {n.destination} on {label(n.event_kind)} · notification #{n.id}
    </span>
  );
}

function incidentDates(item: Incident, summary = false) {
  const dates = new Map<number, string[]>();
  for (const key of ["opened", "recovered", "last_success", "last_evidence", "next_reminder"] as const) {
    const at = item[`${key}_at_ms`];
    if (at === null || (at === item.recovered_at_ms && key.startsWith("last"))) continue;
    dates.set(at, [...(dates.get(at) ?? []), key]);
  }
  return (
    <>
      {Array.from(dates, ([at, keys]) => (
        <div>
          <dt>{keys.map(label).join(" · ")}</dt>
          <dd data-field={keys[0]}>{time(at)}</dd>
        </div>
      ))}
      {!summary && (
        <div>
          <dt>Duration</dt>
          <dd data-opened={item.recovered_at_ms === null ? item.opened_at_ms : null}>
            {elapsed(item.opened_at_ms, item.recovered_at_ms ?? Date.now())}
          </dd>
        </div>
      )}
    </>
  );
}

function elapsed(start: number, end: number) {
  return end < start ? "Unavailable (clock difference)" : formatUptime(end - start);
}

function label(value: string) {
  if (value === "firing") return "Open";
  if (value === "http_get") return "HTTP GET";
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

function notes({ suppressed_by, silenced_by }: Evidence) {
  return (
    <>
      {suppressed_by && <div>Suppressed then by {suppressed_by}</div>}
      {silenced_by && <div>Silenced then by {silenced_by}</div>}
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
      class="diagnostic"
      data-state={item.state}
      data-owner={"diagnostic:" + item.id + ":" + item.last_evidence_at_ms}>
      {!countsShown && <p>Consecutive results · {counters(item)}</p>}
      {item.reason && <p>Failure evidence</p>}
      {evidence(item)}
    </div>
  );
}

function actionTone(status: string) {
  if (status === "failed" || status === "abandoned") return "bad";
  if (status === "pending" || status === "uncertain" || status === "in_flight") return "warn";
  if (status === "sent" || status === "succeeded") return "ok";
}

function actionSummary(counts: Counts) {
  let attention = false;
  const label = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([status, count], index) => {
      const tone = actionTone(status.replace("automation_", ""));
      if (tone === "bad" || status === "automation_uncertain") attention = true;
      const text = status === "automation_succeeded" ? "automation ok" : status.replaceAll("_", " ");
      return [
        index > 0 && ", ",
        <span data-tone={tone === "ok" ? undefined : tone}>
          {count} {status.startsWith("automation_") ? "" : count === 1 ? "notification " : "notifications "}
          {text}
        </span>,
      ];
    });
  return { label: label.length > 0 && <div class="action-counts">Actions · {label}</div>, attention };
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

function actionHeader(item: Action, name: string, kind: string, event?: string) {
  return (
    <div>
      <div class="flow gap-x-2 gap-y-1">
        <strong>{name}</strong>
        <span>
          {label(kind)}
          {event && " · " + label(event)}
        </span>
        {pill(label(item.status), actionTone(item.status))}
        {item.suppression_reason && "(" + label(item.suppression_reason) + ")"}
      </div>
      <div class="card-label">
        <div data-field="created">Created {time(item.created_at_ms)}</div>
        {item.completed_at_ms != null && <div data-field="completed">Completed {time(item.completed_at_ms)}</div>}
      </div>
    </div>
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

const INCIDENTS_FORM =
  '<div data-vigilo-incidents><form class="toolbar">' +
  '<input name="check" type="search" aria-label="Filter by exact check ID" placeholder="Exact check ID" pattern="[a-z0-9_\\-]+">' +
  '<select name="state" aria-label="Filter by incident state">' +
  '<option value="">All states</option><option value="firing">Open</option><option value="recovered">Recovered</option>' +
  "</select>" +
  '<button type="submit">Apply</button><a href="/incidents">Clear filters</a>' +
  "</form></div>";

export function initIncidents(doc: Document = document, fetchFn: FetchPage = fetch) {
  const main = stageMain(doc, "incidents");
  if (main && !main.firstChild) main.innerHTML = INCIDENTS_FORM;
  const host = main?.querySelector<HTMLElement>("[data-vigilo-incidents]");
  const form = main?.querySelector<HTMLFormElement>("form");
  const checkInput = form?.querySelector<HTMLInputElement>("[name=check]");
  const stateInput = form?.querySelector<HTMLSelectElement>("[name=state]");
  const win = doc.defaultView;
  if (!win || !main || !host || !form || !checkInput || !stateInput) return;

  localizeTimes(main);
  let params = new URL(currentHref(doc)).searchParams;
  const clear = form.querySelector("a");
  const syncForm = (update: boolean) => {
    if (update) {
      checkInput.value = params.get("check") ?? "";
      stateInput.value = params.get("state") ?? "";
    }
    form.hidden = Boolean(params.get("incident"));
    clear?.toggleAttribute("hidden", !params.get("check") && !params.get("state"));
  };
  syncForm(!main.isConnected);
  const point = listReturn(doc);
  let returnToRow = false;
  let signature = "";
  let focusAfterNavigation = "";
  let activeAtNavigation: Element | null = null;
  let navigation: { next: URLSearchParams; target: string | undefined; focus: string } | undefined;
  const expanded = new Map<number, { count: number; controller: AbortController; panel: Element }>();
  function busy(value: boolean) {
    main!.inert = value;
    if (value) main!.setAttribute("aria-busy", "true");
    else main!.removeAttribute("aria-busy");
  }

  function listKey(p: URLSearchParams) {
    return query({ state: p.get("state"), check: p.get("check"), cursor: p.get("cursor") });
  }

  function title(id: number | undefined) {
    pageTitle(doc, "", id ? { title: "Incident #" + id, back: "/incidents" + listKey(params) } : undefined);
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
                  {label(a.outcome)}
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

  // Keep the filter form connected so a poll never interrupts typing or a native select.
  const paint = (body: Node, dryRun = false) => {
    for (const child of Array.from(host.childNodes)) if (child !== form) child.remove();
    if (dryRun)
      host.prepend(
        <p class="diag-callout" data-tone="warn">
          <strong>Dry-run mode</strong> Notifications and automations are recorded only.
        </p>,
      );
    host.append(body);
  };

  const navigate = (target?: string, focus?: string) => {
    const current = new URL(win.location.href);
    const next = target ? new URL(target, current).searchParams : current.searchParams;
    // Back can change the URL before its read succeeds. Applying the rendered
    // filters must still commit their URL when that happens.
    if (String(next) === String(params) && String(next) === String(current.searchParams)) {
      if (target || navigation) {
        navigation = undefined;
        busy(false);
        void live?.refresh();
      }
      return;
    }
    const id = next.get("incident");
    if (!params.has("incident") && id) point.save("incident:" + id);
    navigation = { next, target, focus: focus ?? (id ? "incident-detail" : "incident-list") };
    activeAtNavigation = doc.activeElement;
    blockAttempts(true);
    void live?.refresh();
  };

  // Only the request whose snapshot has validated owns the form, title and URL.
  function commit({ next, target, focus }: NonNullable<typeof navigation>) {
    const from = params.get("incident");
    const to = next.get("incident");
    if (listKey(next) !== listKey(params) || (from && to && from !== to)) returnToRow = false;
    else if (!from) returnToRow = !!to;
    if (target) {
      if (live?.push) live.push(target);
      else win!.history.pushState(null, "", target);
    }
    params = next;
    navigation = undefined;
    busy(false);
    signature = "";
    focusAfterNavigation = focus;
    syncForm(!!focus);
    closeAttempts();
  }

  function link(search: string, title: string, id: string, focus?: string) {
    const href = "/incidents" + search;
    return (
      <a
        id={id}
        href={href}
        onClick={(e: MouseEvent & { currentTarget: Element }) => {
          if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          if (e.currentTarget.isConnected) navigate(href, focus);
        }}>
        {title}
      </a>
    );
  }

  function historySection(title: string, key: string, next: string | null, rows: JSX.Element[]) {
    if (!rows.length && !params.has(key)) return title === "transitions" ? <p>No transitions recorded.</p> : null;
    const page = (cursor: string | null) => {
      const copy = new URLSearchParams(params);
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
            <ol class="timeline" data-list={title}>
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
    const { item, removed, maintenance } = detail;
    const check = <code>{item.check_id}</code>;
    const notifications = !!detail.notifications.length || params.has("notif_cursor");
    const automations = !!detail.automations.length || params.has("automation_cursor");
    return (
      <div class="incident-facts panel">
        <div class="detail-header">
          <h2 id="incident-detail" tabindex="-1">
            {incidentTitle(item)}
          </h2>
          {statePill(item.state)}
        </div>
        <p class="detail-id mt-1.5">
          {removed ? (
            <span>Removed check {check}</span>
          ) : (
            <a id={"incident-check-" + item.id} href={"/checks?check=" + item.check_id}>
              Check {check}
            </a>
          )}{" "}
          <span>Source {sourceLink(item.source, "incident-source-" + item.id)}</span>
        </p>
        {!removed && <p>{maintenance ? "Maintenance now · " + maintenance : "No active maintenance"}</p>}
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
          {!notifications && !automations && "No notifications or automations recorded. "}
          <a href="https://vigilo.syed.page/operate/investigate/#trace-an-alert" rel="noopener noreferrer">
            Trace an alert
          </a>
        </p>
        {actionSummary(detail.counts).label}
        <dl class="detail-grid">{incidentDates(item)}</dl>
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
            <li data-owner={"transition:" + step.id} data-state={step.to_state}>
              <strong class="mr-2.5 text-[1.07rem]">
                {label(step.from_state)} → {label(step.to_state)}
              </strong>{" "}
              {time(step.occurred_at_ms)}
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
              {actionHeader(n, n.destination, n.destination_kind, n.event_kind)}
              {n.next_attempt_at_ms != null && (
                <div data-field="next-attempt">Next attempt {time(n.next_attempt_at_ms)}</div>
              )}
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
              {actionHeader(a, a.automation, a.kind)}
              {a.attempted_at_ms != null && <div data-field="attempted">Attempted {time(a.attempted_at_ms)}</div>}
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
        class="check-detail stack"
        aria-labelledby="incident-detail">
        {incidentFacts(detail)}
        {incidentEvents(detail)}
      </section>
    );
  }

  function incidentList({ lists, summaries, silences }: Extract<Snapshot, { detail: undefined }>) {
    const check = params.get("check");
    const state = params.get("state");
    const cursor = params.get("cursor");
    const actions = new Map(summaries.map(({ incident_id, counts }) => [incident_id, actionSummary(counts)]));
    return (
      <>
        <div id="incident-list" tabindex="-1">
          {cursor && link(query({ check, state }), "Latest incidents", "latest")}
          {!actions.size &&
            (cursor ? (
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
                  <h2>
                    {filter ? label(title) : "Incident history"}{" "}
                    <small>
                      {!cursor && next_cursor && "More than "}
                      {incidents.length}
                      {cursor && " on this page"}
                    </small>
                  </h2>
                  <div data-list={"incidents-" + filter}>
                    {incidents.map((i) => {
                      const action = actions.get(i.id)!;
                      return (
                        <article
                          data-owner={"incident:" + i.id}
                          data-parent={parentKey(i)}
                          class="event incident-row"
                          data-attention={i.state === "firing" || action.attention}>
                          <div class="history-header">
                            {link(
                              query({ state, check, cursor, incident: i.id }),
                              incidentTitle(i),
                              "incident-" + i.id,
                            )}
                            {!filter && statePill(i.state)}
                            <small>
                              {i.check_id !== i.check_name && <span>{i.check_id}</span>}
                              <span>Source {sourceName(i.source)}</span>
                            </small>
                          </div>
                          <div data-state={i.state} data-owner={"evidence:" + i.id + ":" + i.last_evidence_at_ms}>
                            {i.status_code && <code class="response">HTTP {i.status_code}</code>}
                            <span data-field="reason">{reasonLabel(i.reason) || (!i.status_code && "—")}</span>
                            {notes(i)}
                            {action.label}
                          </div>
                          <div class="card-label">
                            {i.recovered_at_ms !== null && (
                              <span>Duration {elapsed(i.opened_at_ms, i.recovered_at_ms)}</span>
                            )}
                            <div>
                              {i.recovered_at_ms === null ? "Opened " : "Recovered "}
                              {age(i.recovered_at_ms ?? i.opened_at_ms)}
                            </div>
                          </div>
                          <dl class="incident-extra flow">{incidentDates(i, true)}</dl>
                          <button {...rowToggle(parentKey(i), incidentTitle(i))} id={"incident-fields-" + i.id} />
                        </article>
                      );
                    })}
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
        {silences.length > 0 && <h2>Maintenance silences</h2>}
        <div data-list="silences">
          {silences.map((s) => (
            <article class="event" data-owner={"silence:" + s.id}>
              <strong>
                {s.id} {s.active ? "Active" : s.expired ? "Expired" : "Scheduled"}
              </strong>
              <div>
                {s.starts_at_ms != null ? <>{time(s.starts_at_ms)} to </> : "Until "}
                {time(s.ends_at_ms)}
              </div>
              {!s.checks.length && !s.groups.length && "All checks"}
              {s.checks.length > 0 && <div>Checks {s.checks.join(", ")}</div>}
              {s.groups.length > 0 && <div>Groups {s.groups.join(", ")}</div>}
              {s.reason && <div data-field="reason">{s.reason}</div>}
            </article>
          ))}
        </div>
      </>
    );
  }

  const expandedLists = new Set<string>();
  const render = (data: Snapshot) => {
    const { detail, dry_run } = data;
    const active = doc.activeElement;
    const restore = rememberView(host, "#incident-list");
    // Browsers reset scroll offsets when the open panels are reparented.
    const offsets = Array.from(host.querySelectorAll("[id^=history-]"), (el) => [el, el.scrollLeft] as const);
    title(detail?.item.id);
    const focusId = active && host.contains(active) ? active.getAttribute("id") : null;
    const visible = inspectedRows(host);
    if (active && active !== doc.body && active !== activeAtNavigation) focusAfterNavigation = "";
    activeAtNavigation = null;
    const returning = !detail && returnToRow && focusAfterNavigation;
    if (returning) visible.add(point.owner);
    paint(detail ? historyRows(detail) : incidentList(data), dry_run);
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
      returning
        ? () => point.restore("#incident-list")
        : focusAfterNavigation
          ? () => doc.getElementById(focusAfterNavigation)?.focus()
          : retry
            ? () => retry.focus({ preventScroll: true })
            : undefined,
    );
    if (focusAfterNavigation === "incident-detail") win.scrollTo(0, 0);
    if (!detail) returnToRow = false;
    focusAfterNavigation = "";
  };

  const updateDuration = (now: number) => {
    const duration = host.querySelector<HTMLElement>("[data-opened]");
    if (!duration) return;
    const value = elapsed(Number(duration.dataset.opened), now);
    if (duration.textContent !== value) duration.textContent = value;
  };

  const live = startLive(doc, fetchFn, {
    relativeLabel,
    popstate: navigate,
    navigationError: () =>
      navigation && "Requested incidents unavailable. Showing the previous view. Refresh to retry.",
    tick(state, now, refreshing) {
      if (state === "live") updateDuration(now);
      if (navigation && !refreshing && main.inert) {
        busy(false);
        if (doc.activeElement === doc.body && activeAtNavigation instanceof HTMLElement)
          activeAtNavigation.focus({ preventScroll: true });
      }
    },
    unauthorized() {
      navigation = undefined;
      busy(false);
      closeAttempts();
      signature = "";
      main.replaceChildren();
    },
    async update(load, signal, beforeCommit) {
      if (navigation) {
        if (doc.activeElement?.closest("[data-vigilo-banner]")) activeAtNavigation = doc.activeElement;
        if (navigation.focus) busy(true);
      }
      let data: Snapshot;
      try {
        const result = await snapshot(load, navigation?.next ?? params);
        if (
          !navigation ||
          (navigation.next.has("incident") &&
            (!params.has("incident") || navigation.next.get("incident") === params.get("incident")))
        )
          validateOwners(host, result);
        await beforeCommit(signal);
        if (signal.aborted) return;
        if (navigation) commit(navigation);
        data = result.data;
      } catch (error) {
        if (!signal.aborted) blockAttempts(!navigation);
        throw error;
      }
      blockAttempts(false);
      const next = JSON.stringify(data);
      // A manual refresh while paused has no live tick, even when the payload is unchanged.
      if (signature === next) return updateDuration(Date.now());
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
  // A draft entered after a failed push supersedes the automatic retry.
  const edit = () => {
    if (navigation?.target) navigation = undefined;
    else if (navigation && !navigation.next.has("incident")) navigation.focus = "";
  };
  form.addEventListener("input", edit);
  form.addEventListener("submit", submit);
  return {
    refresh: live.refresh,
    destroy() {
      navigation = undefined;
      closeAttempts();
      live.destroy();
      form.removeEventListener("input", edit);
      form.removeEventListener("submit", submit);
    },
  };
}

bootPage("incidents", initIncidents);
