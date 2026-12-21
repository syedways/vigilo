/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from "./dom";
import { type Load, startLive } from "./live";
import {
  identity,
  cursor,
  formatDurationMs,
  formatUtcTimestamp,
  reasonLabel,
  record,
  timestamp,
  nonnegative,
  statusCode,
} from "./model";

type Guard<T> = (value: unknown) => value is T;
type Decoded<G> = G extends Guard<infer T> ? T : never;

function shape<T>(fields: { [K in keyof T]: Guard<T[K]> }): Guard<T> {
  return (value): value is T => {
    if (!record(value)) return false;
    for (const key in fields) if (!fields[key](value[key])) return false;
    return true;
  };
}

function list<T>(valid: Guard<T>): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(valid);
}

function nullable<T>(valid: Guard<T>): Guard<T | null> {
  return (value): value is T | null => value === null || valid(value);
}

const text = (value: unknown) => typeof value === "string";
const positive = (value: unknown): value is number => nonnegative(value) && value > 0;
const bool = (value: unknown) => typeof value === "boolean";
const maybeText = nullable(text);
const maybeStatus = nullable(statusCode);
const maybeTime = nullable(timestamp);
const evidenceFields = {
  source: text,
  reason: maybeText,
  status_code: maybeStatus,
  detail: maybeText,
  suppressed_by: maybeText,
  silenced_by: maybeText,
  consecutive_failures: nonnegative,
  consecutive_successes: nonnegative,
};
const isIncident = shape({
  ...evidenceFields,
  id: positive,
  check_id: identity,
  check_name: text,
  state: (v): v is "firing" | "recovered" => v === "firing" || v === "recovered",
  opened_at_ms: timestamp,
  recovered_at_ms: maybeTime,
  last_success_at_ms: maybeTime,
  last_evidence_at_ms: timestamp,
  next_reminder_at_ms: maybeTime,
});
const isTransition = shape({
  ...evidenceFields,
  incident_id: positive,
  occurred_at_ms: timestamp,
  from_state: text,
  to_state: text,
});
const resultFields = {
  status_code: maybeStatus,
  duration_ms: nullable(nonnegative),
  error_code: maybeText,
  detail: maybeText,
};
const isAttempt = shape({
  ...resultFields,
  notification_id: positive,
  attempt_number: positive,
  attempted_at_ms: timestamp,
  outcome: text,
});
const actionFields = {
  incident_id: positive,
  status: text,
  suppression_reason: maybeText,
  created_at_ms: timestamp,
  completed_at_ms: maybeTime,
};
const isNotification = shape({
  ...actionFields,
  id: positive,
  event_kind: text,
  destination: text,
  destination_kind: text,
  attempt_count: nonnegative,
  max_attempts: positive,
  last_status_code: maybeStatus,
  last_error: maybeText,
  next_attempt_at_ms: maybeTime,
});
const isAutomation = shape({
  ...actionFields,
  ...resultFields,
  automation: text,
  kind: text,
  attempted_at_ms: maybeTime,
});
const isSilence = shape({
  id: identity,
  reason: maybeText,
  active: bool,
  expired: bool,
  starts_at_ms: maybeTime,
  ends_at_ms: timestamp,
  checks: list(text),
  groups: list(text),
});
const countKeys = [
  "sent",
  "pending",
  "failed",
  "dry_run",
  "suppressed",
  "automation_succeeded",
  "automation_pending",
  "automation_failed",
  "automation_uncertain",
  "automation_dry_run",
  "automation_suppressed",
  "automation_abandoned",
];
const isCounts = (value: unknown): value is Record<string, number> =>
  record(value) && Object.keys(value).length === countKeys.length && countKeys.every((key) => nonnegative(value[key]));
const isSummaries = shape({ dry_run: bool, summaries: list(shape({ incident_id: positive, counts: isCounts })) });
const isIncidents = shape({ incidents: list(isIncident), next_cursor: cursor });
const isTransitions = shape({ transitions: list(isTransition), next_cursor: cursor });
const isNotifications = shape({ notifications: list(isNotification), next_cursor: cursor });
const isAutomations = shape({ automations: list(isAutomation), next_cursor: cursor });
const isAttempts = shape({ attempts: list(isAttempt) });
const isSilences = shape({ silences: list(isSilence) });
type Incident = Decoded<typeof isIncident>;
type Notification = Decoded<typeof isNotification>;
type Evidence = Incident | Decoded<typeof isTransition>;
type Action = Notification | Decoded<typeof isAutomation>;
type Result = Decoded<typeof isAttempt> | Decoded<typeof isAutomation>;

function query(fields: Record<string, string | number | null>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value) params.set(key, String(value));
  }
  return params.size ? "?" + params.toString() : "";
}

function time(ms: number) {
  const iso = formatUtcTimestamp(ms);
  return <time datetime={iso}>{iso}</time>;
}

function label(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
}

function counters(item: Evidence) {
  const failures = item.consecutive_failures;
  const successes = item.consecutive_successes;
  return (
    failures +
    (failures === 1 ? " failure" : " failures") +
    " · " +
    successes +
    (successes === 1 ? " success" : " successes")
  );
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
  return (
    <>
      <strong>{reasonLabel(item.reason)}</strong>
      {item.status_code && " HTTP " + item.status_code}
      {item.detail && <div>{item.detail}</div>}
      {notes(item)}
    </>
  );
}

function countsLabel(counts: Record<string, number>) {
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(
      ([status, count]) =>
        count + " " + (status === "automation_succeeded" ? "automation ok" : status.replaceAll("_", " ")),
    )
    .join(", ");
}

function httpResult(status: number | null, detail: string | null) {
  const code = status && "HTTP " + status;
  return [code, detail !== code && detail].filter(Boolean).join(" · ");
}

function result(item: Result) {
  return [
    item.duration_ms != null && formatDurationMs(item.duration_ms),
    item.error_code,
    httpResult(item.status_code, item.detail),
  ]
    .filter(Boolean)
    .join(" · ");
}

function actionStatus(item: Action) {
  return (
    <>
      <strong>{item.status}</strong>
      {item.suppression_reason && " (" + item.suppression_reason + ")"}
      <div class="card-label">
        Created {time(item.created_at_ms)}
        {item.completed_at_ms != null && <> · Completed {time(item.completed_at_ms)}</>}
      </div>
    </>
  );
}

async function readDetail(load: Load, selected: number, params: URLSearchParams, visible: Map<number, Incident>) {
  const path = "/api/v1/incidents/" + selected;
  const item = visible.get(selected) ?? (await load(path, isIncident));
  if (item.id !== selected) throw new Error("Incident ID mismatch");
  const [transitions, notifications, automations] = await Promise.all([
    load(path + "/transitions" + query({ cursor: params.get("transition_cursor") }), isTransitions),
    load("/api/v1/notifications" + query({ incident: selected, cursor: params.get("notif_cursor") }), isNotifications),
    load("/api/v1/automations" + query({ incident: selected, cursor: params.get("automation_cursor") }), isAutomations),
  ]);
  for (const rows of [transitions.transitions, notifications.notifications, automations.automations]) {
    if (rows.some((row) => row.incident_id !== selected)) throw new Error("Incident ID mismatch");
  }
  return { item, transitions, notifications, automations };
}

async function incidentLists(load: Load, params: URLSearchParams) {
  const cursor = params.get("cursor");
  const state = params.get("state");
  const check = params.get("check");
  const page = async (filter: string | null) => ({
    ...(await load("/api/v1/incidents" + query({ state: filter, check, cursor }), isIncidents)),
    filter,
  });
  if (state || cursor) return [await page(state)];

  // read firing first so a recovery can appear twice but cannot fall between the reads.
  const firing = await page("firing");
  const recovered = await page("recovered");
  const ids = new Set(recovered.incidents.map((item) => item.id));
  firing.incidents = firing.incidents.filter((item) => !ids.has(item.id));
  return [firing, recovered];
}

function countsMatchPage(
  counts: Record<string, number>,
  rows: Action[],
  prefix: "" | "automation_",
  cursor: string | null,
  next: string | null,
) {
  const remaining = new Map<string, number>();
  let total = 0;
  for (const [key, count] of Object.entries(counts)) {
    if (key.startsWith("automation_") !== (prefix === "automation_")) continue;
    remaining.set(key, count);
    total += count;
  }
  if (next ? total <= rows.length : !cursor && total !== rows.length) return false;
  for (const row of rows) {
    const key = prefix + (row.status === "in_flight" ? "pending" : row.status);
    const count = remaining.get(key);
    if (!count) return false;
    remaining.set(key, count - 1);
  }
  return true;
}

async function incidentChanged(load: Load, detail: Awaited<ReturnType<typeof readDetail>>) {
  const { item, transitions, notifications, automations } = detail;
  if (item.state !== "firing") return false;
  if (
    transitions.transitions.some((step) => step.to_state === "recovered") ||
    notifications.notifications.some((n) => n.event_kind === "recover")
  )
    return true;

  // restart or rescheduling can leave canceled actions and old reminders in history.
  const due = item.next_reminder_at_ms;
  const dispatched =
    due != null && notifications.notifications.some((n) => n.event_kind === "reminder" && n.created_at_ms >= due);
  const canceled =
    automations.automations.some((a) => a.status === "abandoned") ||
    notifications.notifications.some((n) => n.suppression_reason === "superseded");
  if (!dispatched && !canceled) return false;
  const current = await load("/api/v1/incidents/" + item.id, isIncident);
  if (current.id !== item.id) throw new Error("Incident ID mismatch");
  return current.state !== item.state || current.next_reminder_at_ms !== due;
}

async function snapshot(load: Load, params: URLSearchParams, pinned: number) {
  // recovery or action completion can commit between the list and history reads.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [lists, silences] = await Promise.all([incidentLists(load, params), load("/api/v1/silences", isSilences)]);
    const visible = new Map<number, Incident>();
    for (const list of lists) {
      for (const item of list.incidents) visible.set(item.id, item);
    }
    const ids = [...visible.keys()];
    const selected = Number(params.get("incident")) || pinned || ids[0];
    const [summary, detail] = await Promise.all([
      load("/api/v1/action-summaries" + query({ incidents: ids.join(",") }), isSummaries),
      selected ? readDetail(load, selected, params, visible) : undefined,
    ]);
    if (summary.summaries.length !== ids.length || summary.summaries.some((row, i) => row.incident_id !== ids[i])) {
      throw new Error("Incident summaries do not match the requested IDs");
    }
    if (detail && visible.has(detail.item.id)) {
      const counts = summary.summaries.find((row) => row.incident_id === detail.item.id)?.counts;
      const { notifications, automations } = detail;
      if (
        !counts ||
        !countsMatchPage(counts, notifications.notifications, "", params.get("notif_cursor"), notifications.next_cursor)
      )
        continue;
      if (
        !countsMatchPage(
          counts,
          automations.automations,
          "automation_",
          params.get("automation_cursor"),
          automations.next_cursor,
        )
      )
        continue;
    }
    if (detail && (await incidentChanged(load, detail))) continue;
    return { lists, summary, detail, silences: silences.silences };
  }
  throw new Error("Incident changed while loading history");
}

export function initIncidents(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const main = doc.querySelector<HTMLElement>("main[data-vigilo-page='incidents']");
  const host = main?.querySelector<HTMLElement>("[data-vigilo-incidents]");
  const form = main?.querySelector<HTMLFormElement>("form");
  const checkInput = form?.querySelector<HTMLInputElement>("[name=check]");
  const stateInput = form?.querySelector<HTMLSelectElement>("[name=state]");
  const win = doc.defaultView;
  if (!win || !main || !host || !form || !checkInput || !stateInput) return;

  let params = new URL(win.location.href).searchParams;
  let pinned = Number(host.getAttribute("data-vigilo-incidents"));
  let signature = "";
  let focusAfterNavigation = params.has("incident") ? "incident-detail" : "";
  const expanded = new Map<number, { count: number; controller: AbortController; panel: Element }>();

  function closeAttempts(visible: Notification[] = []) {
    if (!expanded.size) return;
    const ids = new Set(visible.map((n) => n.id));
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
    panel.textContent = "Loading attempts…";
    try {
      // the retry budget caps attempts at 20, within a single page.
      if (!live) return;
      const load = live.loader(controller.signal);
      const page = await load("/api/v1/notifications/" + n.id + "/attempts", isAttempts);
      if (controller.signal.aborted) return;
      if (page.attempts.some((a) => a.notification_id !== n.id)) throw new Error("Notification ID mismatch");
      const rows = page.attempts.filter((a) => a.attempt_number <= n.attempt_count);
      panel.replaceChildren(
        <ol class="timeline">
          {rows.toReversed().map((a) => (
            <li>
              <strong>
                #{a.attempt_number} {a.outcome}
              </strong>{" "}
              · {time(a.attempted_at_ms)}
              <div>{result(a)}</div>
            </li>
          ))}
        </ol>,
      );
    } catch {
      if (!controller.signal.aborted) panel.textContent = "Could not load attempts. Close and reopen to retry.";
    }
  }

  function attemptHistory(n: Notification) {
    const count = n.attempt_count + " of " + n.max_attempts + " attempts";
    if (!n.attempt_count) return <div>{count}</div>;
    const entry = expanded.get(n.id);
    const panel = entry?.panel ?? <div />;
    if (entry && entry.count !== n.attempt_count) void loadAttempts(n, panel);
    const toggle = (event: MouseEvent & { currentTarget: Element }) => {
      const open = expanded.get(n.id);
      if (open) {
        open.controller.abort();
        expanded.delete(n.id);
        panel.replaceChildren();
      } else {
        void loadAttempts(n, panel);
      }
      event.currentTarget.setAttribute("aria-expanded", String(!open));
    };
    return (
      <div>
        <button
          type="button"
          id={"attempts-" + n.id}
          aria-expanded={String(!!entry)}
          aria-label={n.destination + " " + n.event_kind + " · " + count}
          onClick={toggle}>
          {count}
        </button>
        {panel}
      </div>
    );
  }

  const navigate = (target?: string, focus = "incident-list") => {
    if (target) win.history.pushState(null, "", target);
    const next = new URL(win.location.href).searchParams;
    if (!target && next.toString() === params.toString()) return;
    params = next;
    checkInput.value = params.get("check") ?? "";
    stateInput.value = params.get("state") ?? "";
    pinned = 0;
    signature = "";
    host.replaceChildren(<p role="status">Waiting for incidents. Select Refresh to retry.</p>);
    closeAttempts();
    focusAfterNavigation = focus;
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

  function pager(title: string, key: string, next: string | null) {
    const page = (cursor: string | null) => {
      const copy = new URLSearchParams(params);
      copy.set("incident", String(pinned));
      if (cursor) copy.set(key, cursor);
      else copy.delete(key);
      return "?" + copy.toString();
    };
    return (
      <>
        {params.get(key) && link(page(null), "Latest " + title, "latest-" + title, title)}
        {next && link(page(next), "Older " + title, "older-" + title, title)}
      </>
    );
  }

  function historyRows(detail: NonNullable<Awaited<ReturnType<typeof snapshot>>["detail"]>) {
    const { item, transitions, notifications, automations } = detail;
    return (
      <section class="check-detail" aria-labelledby="incident-detail">
        <div class="detail-header">
          <h2 id="incident-detail" tabindex="-1">
            #{item.id} · {item.check_name}
          </h2>
          <span class="pill" data-tone={item.state === "firing" ? "bad" : "ok"}>
            {label(item.state)}
          </span>
        </div>
        <p class="detail-id">
          {item.check_id} · {item.source}
        </p>
        <dl class="detail-grid">
          <div>
            <dt>Opened</dt>
            <dd>{time(item.opened_at_ms)}</dd>
          </div>
          {item.last_success_at_ms != null && (
            <div>
              <dt>Last success</dt>
              <dd>{time(item.last_success_at_ms)}</dd>
            </div>
          )}
          {item.next_reminder_at_ms != null && (
            <div>
              <dt>Next reminder</dt>
              <dd>{time(item.next_reminder_at_ms)}</dd>
            </div>
          )}
          {item.recovered_at_ms != null && (
            <div>
              <dt>Recovered</dt>
              <dd>{time(item.recovered_at_ms)}</dd>
            </div>
          )}
          <div>
            <dt>Last evidence</dt>
            <dd>{time(item.last_evidence_at_ms)}</dd>
          </div>
        </dl>
        <p>{counters(item)}</p>
        {evidence(item)}
        <h3 id="transitions" tabindex="-1">
          Transitions for #{item.id}
        </h3>
        {pager("transitions", "transition_cursor", transitions.next_cursor)}
        {transitions.transitions.length ? (
          <ol class="timeline">
            {transitions.transitions.toReversed().map((step) => (
              <li>
                <strong>
                  {label(step.from_state)} → {label(step.to_state)}
                </strong>{" "}
                · {time(step.occurred_at_ms)}
                <div>
                  {counters(step)} · {step.source}
                </div>
                {evidence(step)}
              </li>
            ))}
          </ol>
        ) : (
          <p>No {params.get("transition_cursor") && "older "}transitions recorded.</p>
        )}
        <h3 id="notifications" tabindex="-1">
          Notifications for #{item.id}
        </h3>
        {pager("notifications", "notif_cursor", notifications.next_cursor)}
        {!notifications.notifications.length && (
          <p>No {params.get("notif_cursor") && "older "}notifications recorded.</p>
        )}
        {notifications.notifications.map((n) => {
          return (
            <article class="event">
              <div>
                <strong>{n.destination}</strong> · {n.destination_kind} · {n.event_kind} · {actionStatus(n)}
              </div>
              {n.next_attempt_at_ms != null && <div>Next attempt {time(n.next_attempt_at_ms)}</div>}
              {httpResult(n.last_status_code, n.last_error)}
              {attemptHistory(n)}
            </article>
          );
        })}
        <h3 id="automations" tabindex="-1">
          Automations for #{item.id}
        </h3>
        {pager("automations", "automation_cursor", automations.next_cursor)}
        {!automations.automations.length && (
          <p>No {params.get("automation_cursor") && "older "}automations recorded.</p>
        )}
        {automations.automations.map((a) => (
          <article class="event">
            <strong>{a.automation}</strong> · {a.kind} · {actionStatus(a)}
            {a.attempted_at_ms != null && <div>Attempted {time(a.attempted_at_ms)}</div>}
            {result(a)}
          </article>
        ))}
      </section>
    );
  }

  const render = (data: Awaited<ReturnType<typeof snapshot>>) => {
    const { lists, detail, summary, silences } = data;
    const check = params.get("check");
    const state = params.get("state");
    const cursor = params.get("cursor");
    const labels = new Map(summary.summaries.map((row) => [row.incident_id, countsLabel(row.counts)]));
    const active = doc.activeElement;
    const focusId = active && host.contains(active) ? active.getAttribute("id") : null;
    host.replaceChildren(
      <>
        {summary.dry_run && (
          <p class="diag-callout" data-tone="warn">
            <strong>Dry-run mode</strong> · Intended notifications and automations are recorded without network sends.
          </p>
        )}
        <div id="incident-list" tabindex="-1">
          {cursor && link(query({ check, state }), "Latest incidents", "latest")}
          {!labels.size &&
            (detail ? <p>No incidents on this page.</p> : <p>No {cursor && "older "}incidents recorded.</p>)}
          {lists.map(({ filter, incidents, next_cursor }) => {
            const title = filter ? filter + " incidents" : "incidents";
            return (
              (incidents.length > 0 || next_cursor) && (
                <section>
                  <h2>
                    {label(title)} <span class="group-summary">({incidents.length})</span>
                  </h2>
                  {incidents.map((i) => (
                    <article class="event">
                      <div class="history-header">
                        {link(
                          query({ state, check, cursor, incident: i.id }),
                          "#" + i.id + " · " + i.check_name,
                          "incident-" + i.id,
                          "incident-detail",
                          pinned === i.id,
                        )}
                        <span class="pill" data-tone={i.state === "firing" ? "bad" : "ok"}>
                          {label(i.state)}
                        </span>
                      </div>
                      <div class="card-label">
                        {i.check_id} · Opened {time(i.opened_at_ms)}
                        {i.last_success_at_ms != null && <> · Last success {time(i.last_success_at_ms)}</>}
                        {i.next_reminder_at_ms != null && <> · Next reminder {time(i.next_reminder_at_ms)}</>}
                      </div>
                      {reasonLabel(i.reason)}
                      {notes(i)}
                      <div>{labels.get(i.id)}</div>
                    </article>
                  ))}
                  {next_cursor &&
                    link(query({ state: filter, check, cursor: next_cursor }), "Older " + title, "older-" + filter)}
                </section>
              )
            );
          })}
        </div>
        {detail && historyRows(detail)}
        <h2>Maintenance silences</h2>
        {!silences.length && <p>No maintenance silences configured.</p>}
        {silences.map((s) => (
          <article class="event">
            <strong>
              {s.id} · {s.active ? "Active" : s.expired ? "Expired" : "Scheduled"}
            </strong>
            <div>
              {s.starts_at_ms != null ? <>{time(s.starts_at_ms)} to </> : "Until "}
              {time(s.ends_at_ms)}
            </div>
            {!s.checks.length && !s.groups.length && "All checks"}
            {s.checks.length > 0 && <div>Checks · {s.checks.join(", ")}</div>}
            {s.groups.length > 0 && <div>Groups · {s.groups.join(", ")}</div>}
            {s.reason && <div>{s.reason}</div>}
          </article>
        ))}
      </>,
    );
    if (focusAfterNavigation) {
      host.querySelector<HTMLElement>("#" + focusAfterNavigation)?.focus();
    } else if (focusId) {
      const target =
        host.querySelector<HTMLElement>("#" + focusId) ?? host.querySelector<HTMLElement>("#incident-list");
      target?.focus({ preventScroll: true });
    }
    focusAfterNavigation = "";
  };

  const live = startLive(doc, fetchFn, {
    unauthorized() {
      closeAttempts();
      signature = "";
      main.replaceChildren(<h1>Incidents</h1>);
    },
    async update(load, signal) {
      const data = await snapshot(load, params, pinned);
      if (signal.aborted) return;
      const next = JSON.stringify([params.toString(), data]);
      if (signature === next && !focusAfterNavigation) return;
      pinned = data.detail?.item.id ?? 0;
      closeAttempts(data.detail?.notifications.notifications);
      render(data);
      signature = next;
    },
  });
  if (!live) return;
  const submit = (e: Event) => {
    e.preventDefault();
    navigate("/incidents" + query({ state: stateInput.value, check: checkInput.value }));
  };
  const pop = () => navigate();
  form.addEventListener("submit", submit);
  win.addEventListener("popstate", pop);
  return {
    refresh: live.refresh,
    destroy() {
      closeAttempts();
      live.destroy();
      form.removeEventListener("submit", submit);
      win.removeEventListener("popstate", pop);
    },
  };
}

if (typeof document !== "undefined") initIncidents();
