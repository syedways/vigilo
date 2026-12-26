/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { rememberSelection, rememberView } from "./selection";
import { pageTitle } from "./shell";
import { localizeTimes, relative, time } from "./time";
import { DataTable, limitList } from "./controls";
import { Fragment, h } from "./dom";
import { type Load, startLive } from "./live";
import { cursor, formatUptime, formatDurationMs, reasonLabel, record, nonnegative, identity, timestamp } from "./model";
import {
  type Incident,
  parentKey,
  incidentTitle,
  isIncident,
  isIncidents,
  type Decoded,
  list,
  shape,
  nullable,
  positive,
  text,
  maybeText,
  maybeStatus,
  maybeTime,
  evidenceFields,
} from "./incident";

function elapsed(start: number, end: number) {
  return end < start ? "Unavailable (clock difference)" : formatUptime(end - start);
}

const bool = (value: unknown) => typeof value === "boolean";
const related = { id: positive, check_id: identity, incident_id: positive };
const isTransition = shape({
  ...related,
  ...evidenceFields,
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
  id: positive,
  duration_ms: nonnegative,
  notification_id: positive,
  attempt_number: positive,
  attempted_at_ms: timestamp,
  outcome: (v): v is string => text(v) && ["sent", "retryable_error", "permanent_error", "interrupted"].includes(v),
});
const actionFields = {
  ...related,
  status: text,
  suppression_reason: maybeText,
  created_at_ms: timestamp,
  completed_at_ms: maybeTime,
};
const isNotification = shape({
  ...actionFields,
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
const isTransitions = shape({ transitions: list(isTransition), next_cursor: cursor });
const isNotifications = shape({ notifications: list(isNotification), next_cursor: cursor });
const isAutomations = shape({ automations: list(isAutomation), next_cursor: cursor });
const isAttempts = shape({ attempts: list(isAttempt), next_cursor: (v) => v === null });
const isSilences = shape({ silences: list(isSilence) });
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

function label(value: string) {
  if (value === "firing") return "Open";
  return value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
}

function counters(item: Evidence) {
  const failures = item.consecutive_failures;
  const successes = item.consecutive_successes;
  return `${failures} ${failures === 1 ? "failure" : "failures"} and ${successes} ${successes === 1 ? "success" : "successes"}`;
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
      <strong data-field="reason">{reasonLabel(item.reason)}</strong>
      {item.status_code && <code class="response"> HTTP {item.status_code}</code>}
      {item.detail && <div data-field="detail">{item.detail}</div>}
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
  return (
    <>
      <strong>{label(item.status)}</strong>
      {item.suppression_reason && " (" + label(item.suppression_reason) + ")"}
      <div class="card-label">
        Created {time(item.created_at_ms)}
        {item.completed_at_ms != null && <> Completed {time(item.completed_at_ms)}</>}
      </div>
    </>
  );
}

// Reject all inconsistent reads at the same boundary. startLive keeps the
// last validated view and reports a failed refresh without exposing payloads.
function invalidSnapshot(): never {
  throw new Error("Inconsistent incident snapshot");
}

function requireUniqueIds(ids: (number | string)[]) {
  if (new Set(ids).size !== ids.length) invalidSnapshot();
}

function identityOf(n: Notification) {
  return [n.incident_id, n.destination, n.destination_kind, n.event_kind, n.created_at_ms, n.max_attempts].join(":");
}

function requireSameIncident(key: string, item: Incident) {
  if (key !== parentKey(item)) invalidSnapshot();
}

async function readDetail(load: Load, selected: number, params: URLSearchParams, visible: Map<number, Incident>) {
  const path = "/api/v1/incidents/" + selected;
  const item = visible.get(selected) ?? (await load(path, isIncident));
  if (item.id !== selected) invalidSnapshot();
  const [transitions, notifications, automations] = await Promise.all([
    load(path + "/transitions" + query({ cursor: params.get("transition_cursor") }), isTransitions),
    load("/api/v1/notifications" + query({ incident: selected, cursor: params.get("notif_cursor") }), isNotifications),
    load("/api/v1/automations" + query({ incident: selected, cursor: params.get("automation_cursor") }), isAutomations),
  ]);
  if (notifications.notifications.some((n) => n.attempt_count > n.max_attempts || n.max_attempts > 20))
    invalidSnapshot();
  requireUniqueIds(automations.automations.map((row) => row.automation));
  if (transitions.transitions.some((step) => step.source !== item.source)) invalidSnapshot();
  for (const rows of [transitions.transitions, notifications.notifications, automations.automations]) {
    requireUniqueIds(rows.map((row) => row.id));
    if (rows.some((row) => row.incident_id !== selected || row.check_id !== item.check_id)) invalidSnapshot();
  }
  return { item, transitions, notifications, automations };
}

async function incidentLists(load: Load, params: URLSearchParams) {
  const cursor = params.get("cursor");
  const state = params.get("state");
  const check = params.get("check");
  const page = async (filter: string | null) => {
    const data = await load("/api/v1/incidents" + query({ state: filter, check, cursor }), isIncidents);
    requireUniqueIds(data.incidents.map((row) => row.id));
    if (data.incidents.some((item) => (filter && item.state !== filter) || (check && item.check_id !== check)))
      invalidSnapshot();
    return { ...data, filter };
  };
  if (state || cursor) return [await page(state)];

  // read firing first so a recovery can appear twice but cannot fall between the reads.
  const firing = await page("firing");
  const recovered = await page("recovered");
  const recoveries = new Map(recovered.incidents.map((item) => [item.id, item]));
  firing.incidents = firing.incidents.filter((item) => {
    const recovery = recoveries.get(item.id);
    if (!recovery) return true;
    requireSameIncident(parentKey(item), recovery);
    return false;
  });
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
  requireSameIncident(parentKey(item), current);
  return current.state !== item.state || current.next_reminder_at_ms !== due;
}

async function snapshot(load: Load, params: URLSearchParams, pinned: number, host: Element) {
  // recovery or action completion can commit between the list and history reads.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [lists, silences] = await Promise.all([incidentLists(load, params), load("/api/v1/silences", isSilences)]);
    requireUniqueIds(silences.silences.map((row) => row.id));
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
      invalidSnapshot();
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
    // A numerically identical incident can belong to another check after a
    // database change. Validate list and off-list parents before reusing evidence.
    for (const n of detail?.notifications.notifications ?? []) {
      const prior = host.querySelector<HTMLElement>(`[data-owner="notification:${n.id}"]`)?.dataset.notification;
      if (prior && prior !== identityOf(n)) invalidSnapshot();
    }
    if (detail) visible.set(detail.item.id, detail.item);
    for (const node of host.querySelectorAll<HTMLElement>("[data-parent]")) {
      const key = node.dataset.parent!;
      const current = visible.get(Number(key.split(":")[0]));
      if (current) requireSameIncident(key, current);
    }
    return { lists, summary, detail, silences: silences.silences };
  }
  return invalidSnapshot();
}

export function initIncidents(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const main = doc.querySelector<HTMLElement>("main[data-vigilo-page='incidents']");
  const host = main?.querySelector<HTMLElement>("[data-vigilo-incidents]");
  const form = main?.querySelector<HTMLFormElement>("form");
  const checkInput = form?.querySelector<HTMLInputElement>("[name=check]");
  const stateInput = form?.querySelector<HTMLSelectElement>("[name=state]");
  const win = doc.defaultView;
  if (!win || !main || !host || !form || !checkInput || !stateInput) return;

  localizeTimes(main);
  let params = new URL(win.location.href).searchParams;
  let pinned = Number(host.getAttribute("data-vigilo-incidents"));
  let signature = "";
  let focusAfterNavigation = "";
  const expanded = new Map<number, { count: number; controller: AbortController; panel: Element }>();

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
      // the retry budget caps attempts at 20, within a single page.
      if (!live) return;
      const load = live.loader(controller.signal);
      const page = await load("/api/v1/notifications/" + n.id + "/attempts", isAttempts);
      if (controller.signal.aborted) return;
      const rows = page.attempts.toReversed();
      if (
        rows.length < n.attempt_count ||
        rows.length > n.max_attempts ||
        rows.some(
          (a, i) => a.notification_id !== n.id || a.attempt_number !== i + 1 || (i > 0 && a.id <= rows[i - 1]!.id),
        )
      )
        throw new Error("Invalid attempts");
      const selection = rememberSelection(panel);
      panel.replaceChildren(
        <DataTable columns={["Attempt", "Time", "Duration", "Outcome", "HTTP status", "Detail"]}>
          {rows.slice(0, n.attempt_count).map((a) => (
            <tr data-owner={"attempt:" + n.id + ":" + a.attempt_number} data-version={a.id}>
              <td>{"#" + a.attempt_number}</td>
              <td>{time(a.attempted_at_ms)}</td>
              <td>{a.duration_ms + "ms"}</td>
              <td>
                {a.outcome}
                {a.detail && a.error_code && <small> {a.error_code}</small>}
              </td>
              <td>{a.status_code ?? "—"}</td>
              <td>{a.detail ?? a.error_code ?? "—"}</td>
            </tr>
          ))}
        </DataTable>,
      );
      selection?.();
    } catch {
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
          <span class="sr-only">
            {" "}
            for {n.destination} on {label(n.event_kind)}
          </span>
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
          <span class="sr-only">
            {" "}
            for {n.destination} on {label(n.event_kind)}
          </span>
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
  let pending: AbortSignal | undefined;

  const navigate = (target?: string, focus = "incident-list") => {
    if (target) win.history.pushState(null, "", target);
    const next = new URL(win.location.href).searchParams;
    if (!target && next.toString() === params.toString()) return;
    params = next;
    checkInput.value = params.get("check") ?? "";
    stateInput.value = params.get("state") ?? "";
    pinned = 0;
    signature = "";
    pageTitle(doc, "Incident history and actions");
    host.replaceChildren(loading);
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
      <section
        data-parent={parentKey(item)}
        data-owner={"detail:" + item.id}
        class="check-detail"
        aria-labelledby="incident-detail">
        <div class="incident-facts panel">
          <div class="detail-header">
            <h2 id="incident-detail" tabindex="-1">
              #{item.id} {item.check_name}
            </h2>
            <span class="pill" data-tone={item.state === "firing" ? "bad" : "ok"}>
              {label(item.state)}
            </span>
          </div>
          <p class="detail-id">
            <a id={"incident-check-" + item.id} href={"/checks?q=" + encodeURIComponent(item.check_id)}>
              Find check <code>{item.check_id}</code>
            </a>{" "}
            <span>
              Source{" "}
              {item.source === "server" ? (
                "Vigilo server"
              ) : (
                <a id={"incident-source-" + item.id} href={"/sources?q=" + encodeURIComponent(item.source)}>
                  {item.source}
                </a>
              )}
            </span>
          </p>
          <dl class="detail-grid">
            <div>
              <dt>Opened</dt>
              <dd data-field="opened">{time(item.opened_at_ms)}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd data-opened={item.recovered_at_ms === null ? item.opened_at_ms : null}>
                {elapsed(item.opened_at_ms, item.recovered_at_ms ?? Date.now())}
              </dd>
            </div>
            {item.last_success_at_ms != null && (
              <div>
                <dt>Last success</dt>
                <dd data-field="last_success">{time(item.last_success_at_ms)}</dd>
              </div>
            )}
            {item.next_reminder_at_ms != null && (
              <div>
                <dt>Next reminder</dt>
                <dd data-field="next_reminder">{time(item.next_reminder_at_ms)}</dd>
              </div>
            )}
            {item.recovered_at_ms != null && (
              <div>
                <dt>Recovered</dt>
                <dd data-field="recovered">{time(item.recovered_at_ms)}</dd>
              </div>
            )}
            <div>
              <dt>Last evidence</dt>
              <dd data-field="last_evidence">{time(item.last_evidence_at_ms)}</dd>
            </div>
          </dl>
          <div class="diagnostic" data-owner={"diagnostic:" + item.id + ":" + item.last_evidence_at_ms}>
            <p>Consecutive results · {counters(item)}</p>
            {item.reason && <p>Failure evidence</p>}
            {evidence(item)}
          </div>
        </div>
        <div class="incident-events panel">
          {transitions.transitions.length > 0 || params.has("transition_cursor") ? (
            <>
              <h3 id="transitions" tabindex="-1">
                Transitions
              </h3>
              {pager("transitions", "transition_cursor", transitions.next_cursor)}
              {transitions.transitions.length ? (
                <ol class="timeline" data-list="transitions">
                  {transitions.transitions.toReversed().map((step) => (
                    <li data-owner={"transition:" + step.id} data-state={step.to_state}>
                      <strong>
                        {label(step.from_state)} → {label(step.to_state)}
                      </strong>{" "}
                      {time(step.occurred_at_ms)}
                      <div>
                        {counters(step)} <span>{step.source}</span>
                      </div>
                      {evidence(step)}
                    </li>
                  ))}
                </ol>
              ) : (
                <p>No {params.get("transition_cursor") && "older "}transitions recorded.</p>
              )}
            </>
          ) : (
            <p>No transitions recorded.</p>
          )}
          {(notifications.notifications.length > 0 || params.has("notif_cursor")) && (
            <>
              <h3 id="notifications" tabindex="-1">
                Notifications
              </h3>
              {pager("notifications", "notif_cursor", notifications.next_cursor)}
              {!notifications.notifications.length && (
                <p>No {params.get("notif_cursor") && "older "}notifications recorded.</p>
              )}
              <div data-list="notifications">
                {notifications.notifications.map((n) => {
                  return (
                    <article
                      class="event"
                      data-owner={"notification:" + n.id}
                      data-notification={identityOf(n)}
                      data-attention={n.status === "failed" || (n.attempt_count > 0 && n.status !== "sent")}>
                      <div>
                        <strong>{n.destination}</strong> <span>{label(n.destination_kind)}</span>{" "}
                        <span>{label(n.event_kind)}</span> {actionStatus(n)}
                      </div>
                      {n.next_attempt_at_ms != null && <div>Next attempt {time(n.next_attempt_at_ms)}</div>}
                      <div data-owner={"result:" + n.id + ":" + n.attempt_count}>
                        {httpResult(n.last_status_code, n.last_error)}
                      </div>
                      {attemptHistory(n)}
                    </article>
                  );
                })}
              </div>
            </>
          )}
          {(automations.automations.length > 0 || params.has("automation_cursor")) && (
            <>
              <h3 id="automations" tabindex="-1">
                Automations
              </h3>
              {pager("automations", "automation_cursor", automations.next_cursor)}
              {!automations.automations.length && (
                <p>No {params.get("automation_cursor") && "older "}automations recorded.</p>
              )}
              <div data-list="automations">
                {automations.automations.map((a) => (
                  <article
                    data-owner={"automation:" + a.id}
                    class="event"
                    data-attention={["failed", "uncertain", "abandoned"].includes(a.status)}>
                    <strong>{a.automation}</strong> <span>{label(a.kind)}</span> {actionStatus(a)}
                    {a.attempted_at_ms != null && <div>Attempted {time(a.attempted_at_ms)}</div>}
                    {result(a)}
                  </article>
                ))}
              </div>
            </>
          )}
        </div>
      </section>
    );
  }

  const expandedLists = new Set<string>();
  const render = (data: Awaited<ReturnType<typeof snapshot>>) => {
    const { lists, detail, summary, silences } = data;
    const check = params.get("check");
    const state = params.get("state");
    const cursor = params.get("cursor");
    const labels = new Map(summary.summaries.map((row) => [row.incident_id, countsLabel(row.counts)]));
    const selected = params.has("incident") && detail?.item;
    const attention = new Set(
      summary.summaries
        .filter(({ counts: c }) => c.failed || c.automation_failed || c.automation_uncertain || c.automation_abandoned)
        .map((row) => row.incident_id),
    );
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
    // Retain only disclosures that were visible before this poll. Respect “Show less”.
    const visible = new Set(
      Array.from(host.querySelectorAll("details[open] > summary, [aria-expanded=true][id^=attempts-], [aria-current]"))
        .filter((node) => !node.closest("[hidden]"))
        .map((node) => node.id),
    );
    if (focusId) visible.add(focusId);
    if (focusAfterNavigation) visible.add("incident-" + pinned);
    if (active && active !== doc.body) focusAfterNavigation = "";
    host.replaceChildren(
      <>
        {summary.dry_run && (
          <p class="diag-callout" data-tone="warn">
            <strong>Dry-run mode</strong> Notifications and automations are recorded only.
          </p>
        )}
        {selected && historyRows(detail)}
        <div id="incident-list" tabindex="-1">
          {(state || cursor) && <h2>Incident history</h2>}
          {cursor && link(query({ check, state }), "Latest incidents", "latest")}
          {!labels.size &&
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
                        class="event"
                        data-attention={i.state === "firing" || attention.has(i.id)}>
                        <div class="history-header">
                          {link(
                            query({ state, check, cursor, incident: i.id }),
                            incidentTitle(i),
                            "incident-" + i.id,
                            "incident-detail",
                            pinned === i.id,
                          )}
                          <span class="pill" data-tone={i.state === "firing" ? "bad" : "ok"}>
                            {label(i.state)}
                          </span>
                        </div>
                        <div data-owner={"evidence:" + i.id + ":" + i.last_evidence_at_ms}>
                          {i.status_code && <code class="response">HTTP {i.status_code}</code>}
                          <span data-field="reason">{reasonLabel(i.reason)}</span>
                          {notes(i)}
                          <div>{labels.get(i.id)}</div>
                        </div>
                        <div class="card-label">
                          <div>Opened {relative(i.opened_at_ms, "opened-" + i.id)}</div>
                          {i.recovered_at_ms != null && (
                            <div>Duration {elapsed(i.opened_at_ms, i.recovered_at_ms)}</div>
                          )}
                          {i.recovered_at_ms != null && (
                            <div>Recovered {relative(i.recovered_at_ms, "recovered-" + i.id)}</div>
                          )}
                          {i.next_reminder_at_ms != null && (
                            <div>Next reminder {relative(i.next_reminder_at_ms, "next_reminder-" + i.id)}</div>
                          )}
                        </div>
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
      </>,
    );
    for (const list of host.querySelectorAll<HTMLElement>("[data-list]")) {
      const key = list.dataset.list!;
      limitList(list, expandedLists, key, key === "transitions", visible);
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
    tick(state, now) {
      if (state === "live") updateDuration(now);
      if (loading.isConnected && (!pending || pending.aborted)) loading.replaceWith(retry);
    },
    unauthorized() {
      closeAttempts();
      signature = "";
      main.replaceChildren();
    },
    async update(load, signal) {
      if (retry.isConnected) retry.replaceWith(loading);
      pending = signal;
      const data = await snapshot(load, params, pinned, host)
        .catch((error: unknown) => {
          if (!signal.aborted) blockAttempts(true);
          throw error;
        })
        .finally(() => {
          if (pending === signal) pending = undefined;
        });
      if (signal.aborted) return;
      blockAttempts(false);
      const next = JSON.stringify([params.toString(), data]);
      // A manual refresh while paused has no live tick, even when the payload is unchanged.
      if (signature === next && !focusAfterNavigation) return updateDuration(Date.now());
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
  form.addEventListener("submit", submit);
  return {
    refresh: live.refresh,
    destroy() {
      closeAttempts();
      live.destroy();
      form.removeEventListener("submit", submit);
    },
  };
}

if (typeof document !== "undefined") initIncidents();
