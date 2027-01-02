// @vitest-environment happy-dom
import { describe, expect, it, mock, onTestFinished, setSystemTime } from "bun:test";
import { initAgents } from "../../web/agents";
import { bindInitialHandle, installRouter } from "../../web/router";
import { localTime, shortTime } from "../../web/time";
import spec from "../../site/public/openapi.json";
import {
  automation,
  clickAndWait,
  createDomHarness,
  evidenceFields,
  forbidden,
  get,
  incident,
  jsonResponse,
  nextTurn,
  notification,
  overviewPath,
  readinessPath,
  result,
  sampleDefaults,
  server,
} from "./fixtures";

const zeroCounts = Object.fromEntries(spec.components.schemas.IncidentActionSummary.required.map(key => [key, 0]));
const firing = { ...incident, reason: null };
const recovered = { ...firing, state: "recovered", recovered_at_ms: 2000 };
const suppressed = {
  ...notification, incident_id: 4, id: 7, status: "suppressed", created_at_ms: 2000, attempt_count: 0, max_attempts: 1,
};
const abandoned = {
  ...automation, incident_id: 4, automation: "wake", status: "abandoned", created_at_ms: 1000,
  detail: "incident recovered before execution",
};

function page(rows: Record<string, readonly unknown[]>, next_cursor: string | null = null) {
  return jsonResponse({ ...rows, next_cursor });
}

function summaries(ids: number[], counts: Record<string, number> = {}) {
  return jsonResponse({
    dry_run: false,
    summaries: ids.map(incident_id => ({ incident_id, counts: { ...zeroCounts, ...counts } })),
  });
}

type Route = (query: URLSearchParams, options: RequestInit) => Response | Promise<Response>;

function firingPage(rows: readonly unknown[], cursor: string | null = null): Route {
  return query => page({ incidents: query.get("state") === "firing" ? rows : [] }, cursor);
}

const elevenIncidents = () => Array.from({ length: 11 }, (_, i) => ({ ...incident, id: 14 - i }));

function incidentApi(routes: Record<string, Route>) {
  return async (path: string, options: RequestInit) => {
    const { pathname, searchParams } = new URL(path, window.location.href);
    const read = routes[pathname];
    if (read) return read(searchParams, options);
    if (pathname.startsWith("/api/v1/checks/")) return jsonResponse({ id: pathname.split("/")[4], group: null });
    if (pathname.endsWith("/transitions")) return page({ transitions: [] });
    if (pathname === "/api/v1/notifications") return page({ notifications: [] });
    if (pathname === "/api/v1/automations") return page({ automations: [] });
    if (pathname === "/api/v1/silences") return page({ silences: [] });
    throw new Error("unexpected request " + path);
  };
}

function expectInterruptedAttempt(root: ParentNode) {
  expect(get('[data-owner="attempt:7:1"] td:nth-child(4)', root).textContent).toBe("Interrupted");
}

describe("Incidents dashboard", () => {
  it("describes empty incident results using the applied filters across submission and Back", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents");
    const form = ui.get("form");
    form.insertAdjacentHTML("beforeend", '<a href="/incidents">Clear filters</a>');
    const clear = ui.get("form a");
    const check = ui.get<HTMLInputElement>("[name=check]");
    const state = ui.get<HTMLSelectElement>("[name=state]");
    const searches: string[] = [];
    ui.start(incidentApi({
      "/api/v1/incidents": query => {
        searches.push(query.toString());
        return page({ incidents: [] });
      },
      "/api/v1/action-summaries": () => summaries([]),
    }));
    await nextTurn();
    expect(ui.get("#incident-list").textContent).toBe("No incidents recorded.");
    expect(clear.hidden).toBe(true);
    check.value = "nightly-02";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTurn();
    expect(searches.slice(-2)).toEqual(["state=firing&check=nightly-02", "state=recovered&check=nightly-02"]);
    expect(ui.get("#incident-list").textContent).toBe("No incidents match the active filters.");
    expect(clear.hidden).toBe(false);
    ui.triggerPopState("/incidents?state=firing");
    await nextTurn();
    expect(check.value).toBe("");
    expect(state.value).toBe("firing");
    expect(ui.get("#incident-list").textContent).toBe("No open incidents.");
    expect(clear.hidden).toBe(false);
    state.value = "recovered";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTurn();
    expect(ui.get("#incident-list").textContent).toBe("No recovered incidents.");
    ui.triggerPopState("/incidents");
    await nextTurn();
    expect(state.value).toBe("");
    expect(clear.hidden).toBe(true);
    expect(ui.get("#incident-list").textContent).toBe("No incidents recorded.");
  });

  it("counts recovered incidents beyond the fold and surfaces a failed delivery under a shared name", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?state=recovered");
    const rows = elevenIncidents().map(row => ({
      ...row, state: "recovered", recovered_at_ms: 2000, check_id: "backup-" + row.id, source: "host-" + row.id,
    }));
    ui.start(incidentApi({
      "/api/v1/incidents": () => page({ incidents: rows }, "older"),
      "/api/v1/action-summaries": () => jsonResponse({
        dry_run: false,
        summaries: rows.map(({ id }) => ({ incident_id: id, counts: { ...zeroCounts, failed: id === 4 ? 1 : 0 } })),
      }),
    }));
    await nextTurn();
    expect(ui.get("#incident-list h2").textContent).toBe("Recovered incidents More than 11");
    const more = ui.get("#more-incidents-recovered");
    expect(more.textContent).toContain("1 needs attention");
    more.click();
    const row = ui.get('[data-owner="incident:4"]');
    expect(row.hidden).toBe(false);
    expect(Array.from(row.querySelectorAll(".history-header small span"), span => span.textContent))
      .toEqual(["backup-4", "Source host-4"]);
    expect(get(".card-label", row).textContent).toContain("Duration 1s");
    expect(get('[data-tone="bad"]', row).textContent).toBe("1 notification failed");
    expect(get("time[data-relative]", row).getAttribute("datetime")).toBe("1970-01-01T00:00:02.000Z");
    get("button", row).click();
    expect(get('[data-field="opened"] time', row).title).toBe(localTime(1000));
    expect(get('[data-field="recovered"] time', row).title).toBe(localTime(2000));
    expect(get("#older-recovered").getAttribute("href")).toBe("/incidents?state=recovered&cursor=older");
  });

  it("shows clock differences for open and recovered incidents without clamping to zero", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/1");
    const form = ui.get("form");
    const input = ui.get<HTMLInputElement>("[name=check]");
    const future = Date.now() + 60_000;
    const item = { ...firing, id: 1, opened_at_ms: future, last_evidence_at_ms: future };
    let closed = false;
    const current = () => ({ ...item, state: closed ? "recovered" : "firing", recovered_at_ms: closed ? future - 1000 : null });
    const live = ui.start(incidentApi({
      "/api/v1/incidents/1": () => jsonResponse(current()),
      "/api/v1/incidents": query => page({ incidents: query.get("state") === "recovered" ? [current()] : [] }),
      "/api/v1/action-summaries": () => summaries([1]),
    }));
    for (closed of [false, true]) {
      await live.refresh();
      expect(form.hidden).toBe(true);
      expect(ui.main.querySelector("#incident-list")).toBeNull();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.get(".check-detail").textContent).toContain("Unavailable (clock difference)");
      expect(ui.get(".incident-facts").textContent).toContain("No notifications or automations recorded.");
      expect(Boolean(ui.main.querySelector("[data-opened]"))).toBe(!closed);
    }
    ui.triggerPopState("/incidents");
    await nextTurn();
    expect(form.hidden).toBe(false);
    expect(ui.get("form")).toBe(form);
    input.focus();
    input.value = "unsubmitted";
    item.check_name = "Renamed";
    await live.refresh();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("unsubmitted");
    expect(ui.get(".incident-row .card-label").textContent).toContain("Unavailable (clock difference)");
  });

  it("keeps later failures distinct from the opening transition", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const item = { ...incident, last_evidence_at_ms: 1000 };
    const step = {
      ...evidenceFields, check_id: "backup", id: 10, incident_id: 4, reason: "missing_report",
      occurred_at_ms: 1000, from_state: "pending", to_state: "firing",
    };
    const live = ui.start(incidentApi({
      "/api/v1/incidents/4": () => jsonResponse(item),
      "/api/v1/incidents/4/transitions": () => page({ transitions: [step] }),
      "/api/v1/action-summaries": () => summaries([item.id]),
    }));
    await live.refresh();
    expect(ui.get(".detail-grid dt").textContent).toBe("Opened · Last evidence");
    expect(ui.get(".check-detail").textContent.match(/Missing report/g)).toHaveLength(1);
    item.last_evidence_at_ms = 2000;
    item.consecutive_failures = 2;
    await live.refresh();
    expect(ui.get(".detail-grid").querySelectorAll("time")).toHaveLength(2);
    expect(ui.get('[data-owner^="diagnostic:"]').textContent).toContain("2 failures");
    expect(ui.get(".timeline").textContent).toContain("1 failure");
  });

  it("shares a recovery time while retaining an earlier observation on a delayed report", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const item = {
      ...recovered, last_success_at_ms: 2000, consecutive_failures: 0, consecutive_successes: 2,
    };
    const live = ui.start(incidentApi({
      "/api/v1/incidents/4": () => jsonResponse(item),
      "/api/v1/action-summaries": () => summaries([item.id]),
    }));
    await live.refresh();
    const dates = () => Array.from(ui.main.querySelectorAll(".detail-grid time"), stamp => stamp.getAttribute("datetime"));
    expect(dates()).toEqual(["1970-01-01T00:00:01.000Z", "1970-01-01T00:00:02.000Z"]);
    expect(Array.from(ui.main.querySelectorAll(".detail-grid dt"), el => el.textContent))
      .toEqual(["Opened", "Recovered", "Duration"]);
    expect(ui.get('[data-owner^="diagnostic:"] p').textContent).toBe("Consecutive results · 2 successes");
    item.last_success_at_ms = 1500;
    await live.refresh();
    expect(ui.get('[data-field="last_success"] time').getAttribute("datetime")).toBe("1970-01-01T00:00:01.500Z");
    expect(Array.from(ui.main.querySelectorAll(".detail-grid dt"), el => el.textContent))
      .toEqual(["Opened", "Recovered", "Last success", "Duration"]);
    expect(ui.get('[data-field="recovered"] time').title).toBe(localTime(2000));
  });

  it("uses the recovery timeline for matching evidence and preserves a different last failure", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const probe = { ...evidenceFields, check_id: "api", incident_id: 4, source: "server" };
    const opening = {
      ...probe, id: 10, occurred_at_ms: 1000, from_state: "pending", to_state: "firing",
      reason: "unexpected_response", status_code: 503, detail: "unexpected HTTP status 503",
    };
    const recovery = {
      ...probe, id: 11, occurred_at_ms: 2000, from_state: "firing", to_state: "recovered",
      consecutive_failures: 0, consecutive_successes: 2, status_code: 200,
    };
    const item = {
      ...recovered, check_id: "api", check_name: "API", source: "server",
      last_success_at_ms: 2000, consecutive_failures: 0, consecutive_successes: 2,
      reason: "unexpected_response", status_code: 503, detail: "unexpected HTTP status 503",
    };
    let transitions = [recovery, opening];
    const live = ui.start(incidentApi({
      "/api/v1/incidents/4": () => jsonResponse(item),
      "/api/v1/incidents/4/transitions": () => page({ transitions }),
      "/api/v1/action-summaries": () => summaries([item.id]),
    }));
    await live.refresh();
    expect(ui.get(".timeline").textContent).toMatch(/Unexpected response HTTP 503.*2 successes.*HTTP 200/s);
    expect(ui.get(".timeline").textContent).not.toContain("server");
    expect(ui.get(".incident-facts .detail-id").textContent).toContain("Source Vigilo server");
    expect(ui.get(".check-detail").textContent.match(/503/g)).toHaveLength(1);
    expect(ui.get(".check-detail").textContent.match(/2 successes/g)).toHaveLength(1);
    item.detail = "gateway refused the request";
    await live.refresh();
    expect(ui.get('[data-owner^="diagnostic:"]').textContent).toContain("gateway refused the request");
    transitions = [];
    item.detail = "unexpected HTTP status 503";
    await live.refresh();
    expect(ui.get('[data-owner^="diagnostic:"]').textContent).toContain("Unexpected response HTTP 503");
  });

  it("accepts extra incident fields but rejects unknown action counters", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const item = { ...firing, new_field: true };
    let counts: Record<string, number> = {};
    const live = ui.start(incidentApi({
      "/api/v1/incidents/4": () => jsonResponse(item),
      "/api/v1/action-summaries": () => summaries([item.id], counts),
    }));
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    const detail = ui.get(".check-detail");
    item.check_name = "Renamed";
    counts = { unknown: 0 };
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.get(".check-detail")).toBe(detail);
    counts = {};
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get(".check-detail h2").textContent).toContain("Renamed");
  });

  it.each(["firing", "recovered"])("keeps server content when the %s incident list is malformed", async state => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?state=" + state + "&check=backup");
    const host = ui.get("[data-vigilo-incidents]");
    host.append("Last known incidents");
    const unexpected: string[] = [];
    const invalid = state === "recovered" ? [{ state, recovered_at_ms: null }] : [
      { recovered_at_ms: 2 }, { state: "recovered", recovered_at_ms: 1 }, { check_id: "other" },
      { opened_at_ms: "now" }, { check_name: "" }, { check_name: "x".repeat(129) },
      { suppressed_by: " " }, { silenced_by: "" }, { source: "" }, { reason: "" }, { detail: "" },
    ];
    let fields = invalid[0];
    const live = ui.start(async (path) => {
      if (path === "/api/v1/incidents?state=" + state + "&check=backup") {
        return page({ incidents: [{ ...firing, id: 1, opened_at_ms: 1, last_evidence_at_ms: 1, ...fields }] });
      }
      if (path !== "/api/v1/silences") unexpected.push(path);
      return jsonResponse({ silences: [] });
    });
    for (fields of invalid) {
      await live.refresh();
      expect(unexpected).toEqual([]);
      expect(host.textContent).toContain("Last known incidents");
      expect(ui.live.textContent).toContain("Disconnected");
    }
  });

  const now = 1797382800000;
  const unavailable = () => jsonResponse({}, 503);
  const selected = {
    ...firing, id: 2, opened_at_ms: now, next_reminder_at_ms: now + 60_000, last_evidence_at_ms: now,
    reason: "future_code", detail: "<script>private evidence</script>", suppressed_by: "router", silenced_by: "deploy",
  };
  const alert = { ...notification, id: 7, attempt_count: 2, max_attempts: 3, status: "failed", created_at_ms: now };
  const totals = {
    ...zeroCounts, failed: 2, automation_succeeded: 1, automation_failed: 2, automation_uncertain: 1,
    automation_suppressed: 1, automation_dry_run: 1,
  };
  const summaryRows = (ids: number[]) => ids.map(incident_id => ({ incident_id, counts: totals }));
  const actions = ["succeeded", "failed", "uncertain", "suppressed", "dry_run"].map((status, i) => ({
    ...automation, id: i + 1, automation: "wake-" + status, status, created_at_ms: now,
  })).reverse();

  async function refreshAndExpect(live: { refresh(): Promise<void> }, state: "Live" | "Disconnected" | "Paused") {
    await live.refresh();
    expect(get("[data-vigilo-live]").textContent).toContain(state);
  }

  function startHistory(ui: ReturnType<typeof createDomHarness>, routes: Record<string, Route>) {
    const requests: string[] = [];
    const summary = mock((query: URLSearchParams) => jsonResponse({
      dry_run: true, summaries: summaryRows(query.get("incidents")?.split(",").map(Number) ?? []),
    }));
    const api = incidentApi({
      "/api/v1/incidents": query => {
        const id = query.has("cursor") ? 1 : 3;
        return page({ incidents: query.get("state") === "recovered" ? [] : [{ ...selected, id }] }, id > 1 ? "old+" : null);
      },
      "/api/v1/incidents/1": () => jsonResponse({ ...selected, id: 1 }),
      "/api/v1/incidents/2": () => jsonResponse(selected),
      "/api/v1/incidents/3": () => jsonResponse({ ...selected, id: 3 }),
      "/api/v1/action-summaries": summary,
      "/api/v1/notifications": query => query.has("cursor") ? page({ notifications: [] })
        : page({ notifications: [{ ...alert, incident_id: Number(query.get("incident")) }] }, "n/1"),
      "/api/v1/automations": query => page({ automations: actions.map(row => ({
        ...row, incident_id: Number(query.get("incident")),
      })) }, query.has("cursor") ? null : "a+1"),
      ...routes,
    });
    const live = ui.start((path, options) => {
      requests.push(path);
      expect(options.cache).toBe("no-store");
      expect(options.credentials).toBe("same-origin");
      return api(path, options);
    });
    return { live, requests, summary };
  }

  function expectDetail(id: number) {
    expect(get("#incident-detail").textContent).toStartWith(`#${id} `);
    expect(get("#notifications").textContent).toBe("Notifications");
    expect(get("#jump-notifications").getAttribute("href")).toBe("#notifications");
  }

  it("shows a recovery once across list reads and keeps the last consistent list and silences", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents");
    const open = { ...selected, id: 4 };
    const closed = { ...open, state: "recovered", recovered_at_ms: now };
    const active = { expired: false, groups: [], ends_at_ms: now, active: true };
    const maintenance = { ...active, id: "deploy", reason: "Planned window", checks: ["backup"], starts_at_ms: 0 };
    const other = { ...active, id: "other", reason: null, checks: [], starts_at_ms: null };
    let rows: unknown[] = summaryRows([2, 4]);
    let recoveredDuringRead = false;
    const firingRows = [open, selected];
    const { live, requests } = startHistory(ui, {
      "/api/v1/incidents": async query => {
        if (query.get("state") === "recovered") return page({ incidents: recoveredDuringRead ? [closed] : [] });
        await Promise.resolve();
        recoveredDuringRead = true;
        return page({ incidents: firingRows });
      },
      "/api/v1/action-summaries": () => jsonResponse({ dry_run: true, summaries: rows }),
      "/api/v1/silences": () => page({ silences: [maintenance, other] }),
    });
    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    expect(requests).toHaveLength(5);
    expect(ui.main.querySelector(".check-detail")).toBeNull();
    expect(requests.at(-1)).toBe("/api/v1/incidents?state=firing");
    expect(requests).toContain("/api/v1/action-summaries?incidents=2%2C4");
    expect(ui.main.querySelectorAll("#incident-4")).toHaveLength(1);
    const fields = () => ui.get<HTMLButtonElement>("#incident-fields-2");
    fields().focus();
    fields().click();
    expect(fields().getAttribute("aria-expanded")).toBe("true");
    expect(ui.get('[data-owner="incident:2"] [data-field="opened"] time').textContent).toBe(localTime(now));
    await live.refresh();
    expect(document.activeElement).toBe(fields());
    expect(fields().getAttribute("aria-expanded")).toBe("true");
    const original = ui.main.textContent;
    expect(original.match(/2 notifications failed/g)).toHaveLength(2);
    firingRows.push(open);
    await refreshAndExpect(live, "Disconnected");
    expect(ui.main.textContent).toBe(original);
    firingRows.pop();
    firingRows.reverse();
    await refreshAndExpect(live, "Disconnected");
    expect(ui.main.textContent).toBe(original);
    firingRows.reverse();
    for (const [row, change] of [
      [other, { id: "deploy" }], [closed, { check_id: "other" }], [closed, { source: "other" }],
      [closed, { opened_at_ms: now - 1000 }],
    ] as const) {
      const before = { ...row };
      Object.assign(row, change);
      await refreshAndExpect(live, "Disconnected");
      expect(ui.main.textContent).toBe(original);
      Object.assign(row, before);
    }
    await refreshAndExpect(live, "Live");
    for (rows of [
      [...summaryRows([2]), { incident_id: 4, counts: { ...totals, failed: undefined } }],
      ...[[2], [4, 2], [2, 2], [2, 4, 5]].map(summaryRows),
    ]) {
      await refreshAndExpect(live, "Disconnected");
      expect(ui.main.textContent).toBe(original);
      expect(ui.main.querySelector("#incident-4")).not.toBeNull();
    }
    expect(requests.some(p => p.endsWith("/attempts"))).toBe(false);
    const text = ui.main.textContent;
    const failedCounts = Array.from(ui.main.querySelectorAll('.incident-row [data-tone="bad"]'), node => node.textContent);
    expect(failedCounts).toContain("2 notifications failed");
    expect(failedCounts.join()).not.toContain("automation ok");
    expect(text).toContain("Dry-run mode");
    expect(text).toContain("Planned window");
    expect(ui.get('[data-list="silences"] time').textContent).toBe(shortTime(0));
    expect(ui.get('[data-list="silences"] time').title).toBe(localTime(0));
    expect(text).toContain(shortTime(0) + " to ");
    expect(text).toContain("Until " + shortTime(now));
  });

  it("distinguishes historical suppression, active group maintenance and removed checks", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const maintenance = { reason: null, starts_at_ms: null, ends_at_ms: now, expired: false, checks: ["backup"], groups: [] };
    let removed = false;
    const live = ui.start(incidentApi({
      "/api/v1/incidents/4": () => jsonResponse({ ...incident, silenced_by: "old" }),
      "/api/v1/checks/backup": () => removed ? jsonResponse({}, 404) : jsonResponse({ id: "backup", group: "edge" }),
      "/api/v1/silences": () => page({ silences: [
        { ...maintenance, id: "old", active: false, expired: true },
        { ...maintenance, id: "new", active: true, checks: [], groups: ["edge"] },
      ] }),
      "/api/v1/action-summaries": () => summaries([4]),
    }));
    await live.refresh();
    expect(ui.main.textContent).toContain("Silenced then by old");
    expect(ui.main.textContent).toContain("Maintenance now · new");
    expect(ui.get("#incident-check-4").getAttribute("href")).toBe("/checks/backup");
    removed = true;
    await live.refresh();
    expect(ui.main.textContent).toContain("Removed check");
    expect(ui.main.textContent).not.toContain("Maintenance now");
    expect(ui.main.querySelector("#incident-check-4")).toBeNull();
  });

  it("validates only the requested incident and its actions and retains the last consistent detail", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/2");
    const message = { ...alert, incident_id: 2 };
    const executions = actions.map(row => ({ ...row, incident_id: 2 }));
    const step = { ...selected, id: 100, incident_id: 2, occurred_at_ms: now, from_state: "pending", to_state: "firing" };
    const pending = { ...step, id: 99, occurred_at_ms: now - 500, from_state: "unknown", to_state: "pending" };
    const transitions = [step, pending];
    const { live, requests } = startHistory(ui, {
      "/api/v1/incidents/2/transitions": () => page({ transitions }),
      "/api/v1/notifications": () => page({ notifications: [message] }, "n/1"),
      "/api/v1/automations": () => page({ automations: executions }, "a+1"),
    });
    await nextTurn();
    expect(requests).toEqual([
      "/api/v1/incidents/2", "/api/v1/checks/backup", "/api/v1/silences", "/api/v1/action-summaries?incidents=2", "/api/v1/incidents/2/transitions",
      "/api/v1/notifications?incident=2", "/api/v1/automations?incident=2", "/api/v1/incidents/2",
    ]);
    expect(ui.main.querySelector("#incident-list, [data-list=silences]")).toBeNull();
    expectDetail(2);

    transitions.push(...Array.from({ length: 9 }, (_, i) => ({ ...pending, id: 98 - i, occurred_at_ms: now - 1000 - i })));
    await live.refresh();
    const steps = ui.main.querySelectorAll(".timeline li:not([hidden])");
    expect(steps).toHaveLength(10);
    expect(steps[9]?.textContent).toContain("Pending → Open");
    // keep the live duration stable across full-panel comparisons
    onTestFinished(() => setSystemTime());
    setSystemTime(now + 1_000);
    transitions.splice(2);
    await live.refresh();
    const original = ui.main.textContent;
    expect(original.match(/2 notifications failed/g)).toHaveLength(1);
    const detail = ui.get("#incident-detail");
    const conflicts = [
      [step, { check_id: "other" }], [message, { check_id: "other" }], [executions[0]!, { check_id: "other" }],
      [executions[0]!, { automation: executions[1]!.automation }], [step, { source: "other" }],
      [message, { incident_id: 99 }], [pending, { id: 101 }], [executions[1]!, { id: 6 }],
    ] as const;
    for (const [row, change] of conflicts) {
      const before = { ...row };
      Object.assign(row, change);
      await live.refresh();
      expect(ui.live.textContent, JSON.stringify(change)).toContain("Disconnected");
      expect(ui.get("#incident-detail")).toBe(detail);
      expect(ui.main.textContent).toBe(original);
      Object.assign(row, before);
    }
    await refreshAndExpect(live, "Live");
    expect(ui.main.querySelector("#incident-check-2")?.getAttribute("href")).toBe("/checks/backup");
    const text = ui.main.textContent;
    expect(ui.get('[data-owner="notification:7"] .pill').dataset.tone).toBe("bad");
    expect(ui.get('[data-owner="automation:1"]').textContent).toContain("HTTP GET");
    expect(ui.get('[data-owner="automation:1"] .pill').dataset.tone).toBe("ok");
    expect(ui.get('[data-owner="automation:2"] .pill').dataset.tone).toBe("bad");
    expect(ui.get('[data-owner="automation:3"] .pill').dataset.tone).toBe("warn");
    for (const part of ["Dry-run mode", "future_code", "private evidence", "2 notifications failed, 1 automation ok",
      "Suppressed then by router", "Silenced then by deploy", "Next reminder",
      "Uncertain", "Suppressed", "Dry run", "Succeeded"]) expect(text).toContain(part);
    expect(ui.get(".timeline time").textContent).toBe(shortTime(now - 500));
    expect(ui.get(".timeline time").title).toBe(localTime(now - 500));
    expect(ui.get(".timeline").textContent).toMatch(/Unknown → Pending.*Pending → Open/s);
    expect(ui.main.querySelector("script")).toBeNull();
  });

  it("retains paused attempt history through expansion errors and duplicate rows", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/2");
    const sample = { ...result, notification_id: 7 };
    const attemptsPage = [
      { ...sample, id: 8, attempt_number: 3, attempted_at_ms: now + 200, outcome: "sent",
        detail: "newer-attempt", duration_ms: 10 },
      { ...sample, id: 2, attempt_number: 2, attempted_at_ms: now + 100, outcome: "retryable_error",
        status_code: 502, error_code: "http_status", detail: "HTTP 502", duration_ms: 15 },
      { ...sample, id: 1, attempt_number: 1, attempted_at_ms: now, outcome: "interrupted", duration_ms: 0 },
    ];
    const notifications = [{ ...alert, incident_id: 2 }];
    const owner = { ...alert, incident_id: 2, attempt_count: 3, status: "sent" };
    const read = mock(() => jsonResponse({ notification: owner, attempts: attemptsPage, next_cursor: null }));
    const { live, requests, summary } = startHistory(ui, {
      "/api/v1/notifications": () => page({ notifications }, notifications.length === 1 ? "n/1" : null),
      "/api/v1/notifications/7/attempts": read,
    });
    await nextTurn();
    const pause = get("button", ui.live);
    pause.click();
    const beforeExpand = requests.length;
    const attempts = ui.get("#attempts-7");
    expect(attempts.textContent).toContain("notification #7");
    attempts.focus();
    await clickAndWait(attempts);
    expect(document.activeElement).toBe(ui.main.querySelector("#attempts-7"));
    expectInterruptedAttempt(ui.main);
    const attemptTime = ui.main.querySelector(`time[datetime="${new Date(now + 100).toISOString()}"]`);
    expect(attemptTime?.textContent).toBe(shortTime(now + 100));
    const failed = ui.get('[data-owner="attempt:7:2"]');
    expect(Array.from(failed.children, cell => cell.textContent).slice(-3)).toEqual(["Retryable error", "502", "http_status"]);
    expect(requests.slice(beforeExpand)).toEqual(["/api/v1/notifications/7/attempts"]);
    expect(ui.main.textContent).not.toContain("newer-attempt");
    ui.triggerPopState("/incidents/2#main-content");
    ui.triggerPopState("/incidents/2");
    await nextTurn();
    expect(requests).toHaveLength(beforeExpand + 1);
    expectDetail(2);
    expectInterruptedAttempt(ui.main);
    read.mockImplementationOnce(unavailable);
    attempts.click();
    expect(requests).toHaveLength(beforeExpand + 1);
    expect(ui.main.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
    expect(attempts.getAttribute("aria-expanded")).toBe("false");
    await clickAndWait(attempts);
    expect(ui.get("#retry-7").textContent).toContain("Retry loading attempts");
    expect(ui.get("#retry-7").textContent).toContain("notification #7");
    attempts.click();
    read.mockReturnValueOnce(jsonResponse({
      notification: owner, attempts: attemptsPage.map(row => ({ ...row, notification_id: 99 })), next_cursor: null,
    }));
    await clickAndWait(attempts);
    expect(ui.get("#retry-7").textContent).toContain("Retry loading attempts");
    expect(ui.main.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
    attempts.click();
    await clickAndWait(attempts);
    await clickAndWait(pause);
    expectDetail(2);
    expectInterruptedAttempt(ui.main);
    expect(ui.main.querySelector("#incident-list")).toBeNull();
    summary.mockReturnValueOnce(summaries([]));
    await refreshAndExpect(live, "Disconnected");
    expect(ui.main.textContent).not.toContain("No incidents on this page.");
    await live.refresh();
    const refreshedAttempts = ui.get("#attempts-7");
    refreshedAttempts.focus();
    for (const id of [7, 8]) {
      notifications.push({ ...notifications[0]!, id });
      await refreshAndExpect(live, "Disconnected");
      expect(document.activeElement).toBe(refreshedAttempts);
      expect(refreshedAttempts.getAttribute("aria-expanded")).toBe("true");
      expectInterruptedAttempt(ui.main);
      notifications.pop();
    }
    await refreshAndExpect(live, "Live");
  });

  it("cancels a pending route when an open attempt history loses authorization", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/2");
    const attempts = Promise.withResolvers<Response>();
    const agents = Promise.withResolvers<Response>();
    let pending: AbortSignal | null | undefined;
    const router = installRouter(document, {
      fetchFn: async (path, options) => {
        if (path !== "/api/v1/agents") throw new Error(path);
        pending = options.signal;
        return agents.promise;
      },
      importModule: async () => ({ initAgents }),
      skipStyles: true,
    });
    if (!router) throw new Error("missing router");
    onTestFinished(() => router.destroy());
    const path = "/api/v1/notifications/7/attempts";
    const { live, requests } = startHistory(ui, { [path]: () => attempts.promise });
    bindInitialHandle(document, live);
    await nextTurn();
    ui.get("#attempts-7").click();
    expect(requests).toContain(path);
    await router.go(new URL("/reporting/agents", window.location.href), "push");
    expect(pending?.aborted).toBe(false);

    attempts.resolve(forbidden());
    await nextTurn();
    expect(pending?.aborted).toBe(true);
    expect(ui.main.hasAttribute("aria-busy")).toBe(false);
    agents.resolve(jsonResponse({ captured_at_ms: now, agents: [] }));
    await nextTurn();
    expect(window.location.pathname).toBe("/incidents/2");
    expect(ui.get("main").childNodes).toHaveLength(0);
    expect(ui.live.dataset.state).toBe("unauthorized");
  });

  it("cancels an attempt read on navigation and pages each history independently", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/2");
    let delayedAttempt: AbortSignal | undefined;
    const { live, requests } = startHistory(ui, {
      "/api/v1/notifications/7/attempts": async (_, { signal }) => {
        if (!signal) throw new Error("expected an abortable attempt read");
        delayedAttempt = signal;
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return jsonResponse({}, 403);
      },
    });
    await nextTurn();
    ui.get("#attempts-7").click();
    expect(delayedAttempt?.aborted).toBe(false);
    ui.get("#older-notifications").click();
    expect(delayedAttempt?.aborted).toBe(true);
    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    await clickAndWait(ui.get("#older-automations"));
    expect(window.location.href).toContain("notif_cursor=n%2F1");
    expect(window.location.href).toContain("automation_cursor=a%2B1");
    expect(requests).toContain("/api/v1/notifications?incident=2&cursor=n%2F1");
    expect(ui.main.textContent).toContain("No older notifications recorded.");
    await clickAndWait(ui.get("#latest-notifications"));
    expect(window.location.href).not.toContain("notif_cursor");
    expect(window.location.href).toContain("automation_cursor=a%2B1");
    expect(ui.main.querySelector("#attempts-7")).not.toBeNull();
    ui.triggerPopState("/incidents");
    await nextTurn();
    expect(ui.main.querySelector(".check-detail")).toBeNull();
    await clickAndWait(ui.get("#older-firing"));
    await live.refresh();
    expect(window.location.href).toContain("cursor=old%2B");
    expect(ui.get("#incident-list h2").textContent).toBe("Open incidents 1 on this page");
    const list = window.location.href;
    const row = ui.get("#incident-1");
    expect(row.getAttribute("href")).toBe("/incidents/1?state=firing&cursor=old%2B");
    await clickAndWait(row);
    expectDetail(1);
    expect(ui.main.querySelector("#incident-list")).toBeNull();
    expect(document.activeElement).toBe(ui.get("#incident-detail"));
    await clickAndWait(ui.get("#older-notifications"));
    expect(document.activeElement).toBe(ui.get("#notifications"));
    ui.triggerPopState(list);
    await nextTurn();
    expect(document.activeElement).toBe(ui.get("#incident-1"));

    ui.get<HTMLInputElement>("[name=check]").value = "backup";
    ui.get<HTMLSelectElement>("[name=state]").value = "recovered";
    ui.get("form").dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTurn();
    expect(window.location.href).toContain("state=recovered&check=backup");
    expect(ui.main.textContent).toContain("No incidents match the active filters.");
  });

  it.each(["Apply", "Back"])("preserves a newer draft when polling resumes after a failed %s", async action => {
    using ui = createDomHarness("incidents", "http://localhost/incidents");
    const check = ui.get<HTMLInputElement>("[name=check]");
    let offline = false;
    const live = ui.start(incidentApi({
      "/api/v1/incidents": () => offline ? unavailable() : page({ incidents: [] }),
      "/api/v1/action-summaries": () => summaries([]),
    }));
    await nextTurn();
    offline = true;
    check.value = "first";
    if (action === "Back") ui.triggerPopState("/incidents?check=first");
    else ui.get("form").dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTurn();
    expect(ui.banner.textContent).toContain("Showing the previous view");
    check.focus();
    check.value = "second";
    check.dispatchEvent(new Event("input", { bubbles: true }));
    offline = false;
    await live.refresh();
    expect(window.location.search).toBe(action === "Back" ? "?check=first" : "");
    expect(check.value).toBe("second");
    expect(document.activeElement).toBe(check);
  });

  it("restores the displayed filters in the URL when Apply supersedes a failed Back", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?check=a");
    let offline = false;
    ui.start(incidentApi({
      "/api/v1/incidents": () => offline ? unavailable() : page({ incidents: [] }),
      "/api/v1/action-summaries": () => summaries([]),
    }));
    await nextTurn();
    offline = true;
    ui.triggerPopState("/incidents?check=b");
    await nextTurn();
    expect(ui.banner.textContent).toContain("Showing the previous view");
    expect(window.location.search).toBe("?check=b");
    const check = ui.get<HTMLInputElement>("[name=check]");
    check.value = "a";
    check.dispatchEvent(new Event("input", { bubbles: true }));
    ui.get("form").dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTurn();
    expect(ui.banner.textContent).toContain("Showing the previous view");
    expect(window.location.search).toBe("?check=b");
    offline = false;
    ui.get("form").dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTurn();
    expect(window.location.search).toBe("?check=a");
    expect(check.value).toBe("a");
    expect(ui.live.dataset.state).toBe("live");
  });

  it("keeps the filtered list and its URL through a failed detail read and commits them on retry", async () => {
    const list = "/incidents?state=firing&check=backup&cursor=old%2B";
    using ui = createDomHarness("incidents", "http://localhost" + list);
    ui.root.insertAdjacentHTML("afterbegin", `
      <div class="page-title" data-page="Incidents"><div class="crumb" hidden><a></a></div><h1>Incidents</h1></div>
      <div class="list-return" hidden><a></a></div>`);
    const pending = Promise.withResolvers<Response>();
    let retry = false;
    ui.start(incidentApi({
      "/api/v1/incidents": firingPage([incident]),
      "/api/v1/incidents/4": () => retry ? jsonResponse(incident) : pending.promise,
      "/api/v1/action-summaries": () => summaries([4]),
    }));
    await nextTurn();
    const row = ui.get("#incident-4");
    row.focus();
    row.click();
    expect(ui.main.inert).toBe(true);
    expect(ui.main.getAttribute("aria-busy")).toBe("true");
    expect(row.isConnected).toBe(true);
    expect(window.location.href).toBe("http://localhost" + list);
    pending.resolve(unavailable());
    await nextTurn();
    expect(ui.banner.textContent).toContain("Showing the previous view");
    expect(ui.main.inert).toBe(false);
    expect(ui.main.hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(row);
    expect(window.location.href).toBe("http://localhost" + list);
    expect(ui.get(".crumb").hidden).toBe(true);
    retry = true;
    await clickAndWait(get("button", ui.banner));
    expect(window.location.href).toBe("http://localhost" + list.replace("/incidents?", "/incidents/4?"));
    expect(ui.get("#incident-detail").textContent).toStartWith("#4 ");
    const top = ui.get<HTMLAnchorElement>(".crumb a");
    const bottom = ui.get<HTMLAnchorElement>(".list-return a");
    for (const link of [top, bottom]) {
      expect(link.closest("[hidden]")).toBeNull();
      expect(link.getAttribute("href")).toBe(list);
    }
    top.focus();
    ui.triggerPopState(top.href);
    await nextTurn();
    expect(document.activeElement).toBe(ui.get("#incident-4"));
    expect(top.hasAttribute("href")).toBe(false);
  });

  it("keeps expanded delivery evidence on failed pagination and ignores an obsolete denial", async () => {
    const list = "http://localhost/incidents/2";
    using ui = createDomHarness("incidents", list);
    const obsolete = Promise.withResolvers<Response>();
    const older = mock<() => Promise<Response> | Response>(() => unavailable());
    startHistory(ui, {
      "/api/v1/notifications": query => query.has("cursor") ? older() : page({ notifications: [{ ...alert, incident_id: 2 }] }, "older"),
      "/api/v1/notifications/7/attempts": unavailable,
    });
    await nextTurn();
    await clickAndWait(ui.get("#attempts-7"));
    const panel = ui.get("#retry-7");
    const link = ui.get("#older-notifications");
    link.focus();
    await clickAndWait(link);
    expect(panel.isConnected).toBe(true);
    expect(document.activeElement).toBe(link);
    expect(ui.banner.textContent).toContain("Showing the previous view");
    expect(window.location.href).toBe(list);
    older.mockReturnValueOnce(obsolete.promise);
    link.click();
    expect(ui.main.inert).toBe(true);
    ui.triggerPopState(list);
    obsolete.resolve(forbidden());
    await nextTurn();
    expect(ui.live.dataset.state).toBe("live");
    expect(ui.main.inert).toBe(false);
    expect(panel.isConnected).toBe(true);
    older.mockReturnValueOnce(forbidden());
    await clickAndWait(link);
    expect(ui.live.dataset.state).toBe("unauthorized");
    expect(ui.main.childNodes).toHaveLength(0);
  });

  it("keeps focus when an incident history repeats its own cursor", async () => {
    const path = "/incidents/2?transition_cursor=t&notif_cursor=n&automation_cursor=a";
    using ui = createDomHarness("incidents", "http://localhost" + path);
    let repeated = "";
    const next = (cursor: string) => repeated === cursor ? cursor : null;
    const { live } = startHistory(ui, {
      "/api/v1/incidents/2/transitions": () => page({ transitions: [] }, next("t")),
      "/api/v1/notifications": () => page({ notifications: [] }, next("n")),
      "/api/v1/automations": () => page({ automations: [] }, next("a")),
    });
    await nextTurn();
    const link = ui.get("#latest-automations");
    link.focus();
    for (const cursor of ["t", "n", "a"]) {
      repeated = cursor;
      await refreshAndExpect(live, "Disconnected");
      expect(document.activeElement).toBe(link);
      repeated = "";
      await refreshAndExpect(live, "Live");
    }
  });

  it("keeps the focused incident when a page repeats its cursor or exceeds the limit", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?state=firing&cursor=old");
    let rows = [incident];
    let next: string | null = null;
    const live = ui.start(incidentApi({
      "/api/v1/incidents": () => page({ incidents: rows }, next),
      "/api/v1/action-summaries": () => summaries(rows.map(row => row.id)),
    }));
    await nextTurn();
    const link = ui.get("#incident-4");
    link.focus();
    next = "old";
    await refreshAndExpect(live, "Disconnected");
    expect(document.activeElement).toBe(link);
    expect(ui.main.querySelector("#older-firing")).toBeNull();
    next = null;
    rows = Array.from({ length: 101 }, (_, i) => ({ ...incident, id: 101 - i }));
    await refreshAndExpect(live, "Disconnected");
    expect(document.activeElement).toBe(link);
    expect(ui.main.querySelector("#incident-101")).toBeNull();
    rows = [incident];
    await refreshAndExpect(live, "Live");
  });

  it("returns to the expanded row after it moves past ten and avoids restoring a reused ID", async () => {
    const list = "http://localhost/incidents?state=firing&check=backup&cursor=old%2B";
    using ui = createDomHarness("incidents", list);
    const newer = elevenIncidents();
    const item = newer.pop()!;
    const rows = [item];
    const form = ui.get("form");
    const live = ui.start(incidentApi({
      "/api/v1/incidents": () => page({ incidents: rows }),
      "/api/v1/incidents/4": () => jsonResponse(item),
      "/api/v1/action-summaries": query => summaries(query.get("incidents") === "4" ? [4] : rows.map(row => row.id)),
    }));
    await nextTurn();
    const fields = () => ui.get("#incident-fields-4");
    const link = () => ui.get<HTMLAnchorElement>("#incident-4");
    expect(link().href).toBe(list.replace("/incidents?", "/incidents/4?"));
    fields().click();
    link().focus();
    await clickAndWait(link());
    expect(form.hidden).toBe(true);
    expect(document.activeElement).toBe(ui.get("#incident-detail"));
    rows.unshift(...newer);
    ui.triggerPopState(list);
    await nextTurn();
    expect(form.hidden).toBe(false);
    expect(document.activeElement).toBe(link());
    expect(link().closest("[hidden]")).toBeNull();
    expect(fields().getAttribute("aria-expanded")).toBe("true");

    await clickAndWait(link());
    item.opened_at_ms++;
    ui.triggerPopState(list);
    await nextTurn();
    expect(document.activeElement).toBe(ui.get("#incident-list"));
    expect(fields().getAttribute("aria-expanded")).toBe("false");

    await clickAndWait(link());
    ui.triggerPopState(list);
    const refresh = get("button + button", ui.live);
    refresh.focus();
    await nextTurn();
    expect(document.activeElement).toBe(refresh);
    const input = ui.get<HTMLInputElement>("[name=check]");
    input.focus();
    input.value = "another";
    await live.refresh();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("another");
  });

  it.each(["#incident-4", "#older-firing", "[name=check]"])(
    "keeps focus on %s when taking over the server list", async selector => {
      using ui = createDomHarness("incidents", "http://localhost/incidents");
      ui.get("[data-vigilo-incidents]").insertAdjacentHTML("beforeend", `
        <a id="incident-4" data-parent="4:backup:host:1000" href="/incidents/4">4</a>
        <a id="older-firing" href="?cursor=old">Older</a>`);
      ui.get(selector).focus();
      ui.start(incidentApi({
        "/api/v1/incidents": firingPage([firing], "older"),
        "/api/v1/action-summaries": () => summaries([4]),
      }));
      await nextTurn();
      expect(ui.live.textContent).toContain("Live");
      expect(document.activeElement).toBe(ui.get(selector));
    },
  );

  it.each(["/01", "/0", "?transition_cursor=x", "?notif_cursor=x", "?automation_cursor=x"])(
    "does not read a different incident or list for %s", async query => {
      using ui = createDomHarness("incidents", "http://localhost/incidents" + query);
      const read = mock(async () => unavailable());
      ui.start(read);
      await nextTurn();
      expect(read).not.toHaveBeenCalled();
      expect(ui.live.textContent).toContain("Disconnected");
    },
  );

  it("keeps the last valid detail during page changes and never substitutes a default for an invalid ID", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/2");
    const { live } = startHistory(ui, {});
    await nextTurn();
    await clickAndWait(ui.get("#older-notifications"));
    expect(ui.main.textContent).toContain("No older notifications recorded.");

    const previous = ui.get(".check-detail");
    ui.get("#latest-notifications").click();
    expect(previous.isConnected).toBe(true);
    expect(ui.main.inert).toBe(true);
    await nextTurn();
    expect(previous.isConnected).toBe(false);
    expect(ui.main.querySelector("#attempts-7")).not.toBeNull();

    // Invalid selectors keep the last valid, explicitly identified evidence.
    ui.triggerPopState("/incidents/abc");
    expectDetail(2);
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.banner.textContent).toContain("Showing the previous view");
    expectDetail(2);
    ui.triggerPopState("/incidents/2");
    await nextTurn();
    expectDetail(2);
    ui.triggerPopState("/incidents");
    expectDetail(2);
    await nextTurn();
    expect(ui.get("#incident-3").textContent).toStartWith("#3 ");
    expect(ui.main.querySelector(".check-detail")).toBeNull();
  });

  it("protects paused navigation during interruptions, retries and access loss", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/3");
    const read = (id: number) => mock<() => Response | Promise<Response>>(() => jsonResponse({ ...selected, id }));
    const second = read(2);
    const third = read(3);
    const { live, requests, summary } = startHistory(ui, {
      "/api/v1/incidents/2": second, "/api/v1/incidents/3": third,
    });
    function holdNextRead(id: number, route: ReturnType<typeof read>) {
      const { promise, resolve } = Promise.withResolvers<Response>();
      route.mockReturnValueOnce(promise);
      return () => resolve(jsonResponse({ ...selected, id }));
    }
    await nextTurn();
    const pause = get("button", ui.live);
    ui.triggerPopState("/incidents/2");
    await nextTurn();
    summary.mockImplementationOnce(unavailable);
    await refreshAndExpect(live, "Disconnected");
    expect(ui.main.textContent).toContain("private evidence");
    ui.setVisibility("hidden");
    const hiddenCount = requests.length;
    await live.refresh();
    expect(requests).toHaveLength(hiddenCount);
    ui.setVisibility("visible");
    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    ui.triggerPopState("/incidents/3");
    await clickAndWait(pause);
    expect(window.location.pathname).toBe("/incidents/3");
    expectDetail(2);
    expect(ui.main.inert).toBe(false);
    expect(ui.banner.textContent).toContain("Refresh to retry");
    summary.mockImplementationOnce(unavailable);
    ui.triggerPopState("/incidents/3");
    await nextTurn();
    expect(ui.banner.textContent).toContain("Refresh to retry");
    expectDetail(2);
    const releaseRefresh = holdNextRead(3, third);
    const retry = live.refresh();
    expect(ui.main.inert).toBe(true);
    expectDetail(2);
    releaseRefresh();
    await retry;
    expectDetail(3);
    ui.triggerPopState("/incidents/2");
    await nextTurn();
    expectDetail(2);
    const releaseNavigation = holdNextRead(3, third);
    ui.triggerPopState("/incidents/3");
    await nextTurn();
    expectDetail(2);
    expect(ui.main.inert).toBe(true);
    expect(ui.main.querySelector(".skeleton")).toBeNull();
    releaseNavigation();
    await nextTurn();
    expectDetail(3);
    const pausedCount = requests.length;
    ui.setVisibility("hidden");
    ui.setVisibility("visible");
    expect(requests).toHaveLength(pausedCount);
    summary.mockImplementationOnce(unavailable);
    await refreshAndExpect(live, "Paused");
    expect(ui.banner.textContent).toContain("Refresh failed");
    expect(ui.announce.textContent).toBe("Live updates paused. " + ui.banner.textContent);
    expectDetail(3);
    await live.refresh();
    expect(ui.banner.hidden).toBe(true);
    expect(ui.announce.textContent).toContain("Live updates paused");
    expect(ui.live.textContent).toContain("Paused");
    await clickAndWait(pause);
    expect(ui.announce.textContent).toBe("Live updates resumed.");
    summary.mockImplementationOnce(forbidden);
    await live.refresh();
    expect(ui.main.textContent).toBe("");
    expect(ui.live.textContent).toContain("Sign in required");
    const count = requests.length;
    await live.refresh();
    expect(requests).toHaveLength(count);
  });

  const transition = {
    ...evidenceFields, check_id: "backup", id: 1, incident_id: 4,
    from_state: "firing", to_state: "recovered", occurred_at_ms: 2000,
  };
  const recoverySignals = [
    ["transition", "/api/v1/incidents/4/transitions", {}, { transitions: [transition] }],
    ["notification", "/api/v1/notifications", { suppressed: 1 }, {
      notifications: [{ ...suppressed, event_kind: "recover", suppression_reason: "silence" }],
    }],
    ["superseded opening", "/api/v1/notifications", { suppressed: 1 }, {
      notifications: [{ ...suppressed, suppression_reason: "superseded" }],
    }],
    ["queued automation", "/api/v1/automations", { automation_abandoned: 1 }, { automations: [abandoned] }],
  ] as const;

  it("rechecks selected totals when an older notification page hides a recovery", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4?state=firing&notif_cursor=older");
    const opening = { ...transition, id: 1, from_state: "pending", to_state: "firing", occurred_at_ms: 1000 };
    const read = Promise.withResolvers<void>();
    let closed = false;
    ui.start(incidentApi({
      "/api/v1/incidents/4": () => jsonResponse(closed ? recovered : firing),
      "/api/v1/incidents/4/transitions": () => {
        read.resolve();
        return page({ transitions: closed ? [{ ...transition, id: 2 }, opening] : [opening] });
      },
      "/api/v1/action-summaries": async () => {
        await read.promise;
        closed = true;
        return summaries([4], { sent: 102 });
      },
      "/api/v1/notifications": () => page({ notifications: [
        { ...suppressed, status: "sent", created_at_ms: 1000, attempt_count: 1, last_status_code: 200 },
      ] }),
    }));
    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.main.querySelector("#incident-4")).toBeNull();
    expect(ui.get(".action-counts").textContent).toContain("102 notifications sent");
    expect(ui.get(".detail-header .pill").textContent).toBe("Recovered");
  });

  it("retries when an incident recovers between the list and action counts", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?state=firing");
    const other = { ...firing, check_id: "api", check_name: "API", id: 3 };
    let closed = false;
    const live = ui.start(incidentApi({
      "/api/v1/incidents": () => page({ incidents: closed ? [firing] : [firing, other] }),
      "/api/v1/action-summaries": query => {
        // recovery committed a second delivery for #3 after the first list read.
        closed = true;
        const rows = [{ incident_id: 4, counts: zeroCounts }];
        if (query.get("incidents") === "4,3") rows.push({ incident_id: 3, counts: { ...zeroCounts, sent: 2 } });
        return jsonResponse({ dry_run: false, summaries: rows });
      },
    }));
    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.main.querySelector("#incident-3")).toBeNull();
    expect(ui.main.textContent).not.toContain("2 notifications sent");
    await live.refresh();
    expect(ui.get("#incident-4").textContent).toStartWith("#4 ");
  });

  for (const [evidence, path, counts, rows] of recoverySignals) {
    it("retries a selected incident when recovery appears in a " + evidence, async () => {
      using ui = createDomHarness("incidents", "http://localhost/incidents/4?state=firing");
      let closed = false;
      let rescheduling = false;
      let deadline = 2000;
      let reads = 0;
      const live = ui.start(incidentApi({
        "/api/v1/incidents/4": () => jsonResponse(
          rescheduling ? { ...firing, next_reminder_at_ms: deadline++ } : closed ? recovered : firing,
        ),
        "/api/v1/action-summaries": () => {
          reads++;
          return summaries([4], counts);
        },
        [path]: () => {
          closed = true;
          return page(rows);
        },
      }));
      await nextTurn();
      expect(reads).toBe(2);
      expect(ui.main.querySelector("#incident-list")).toBeNull();
      expect(ui.get(".detail-header .pill").textContent).toBe("Recovered");
      const previous = ui.main.textContent;
      rescheduling = true;
      await live.refresh();
      expect(reads).toBe(4);
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.textContent).toBe(previous);
    });
  }

  it.each(["dispatch", "supersession"])("rechecks the reminder deadline after %s", async cause => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    let deadline = 2000;
    let reads = 0;
    const row = () => ({ ...firing, opened_at_ms: 500, last_evidence_at_ms: 1000, next_reminder_at_ms: deadline });
    const live = ui.start(incidentApi({
      "/api/v1/incidents/4": () => jsonResponse(row()),
      "/api/v1/action-summaries": () => {
        reads++;
        return summaries([4], { suppressed: 1 });
      },
      "/api/v1/notifications": () => {
        deadline = 3000;
        return page({ notifications: [{
          ...suppressed, event_kind: "reminder", created_at_ms: cause === "supersession" ? 1000 : 2000,
          suppression_reason: cause === "supersession" ? "superseded" : "silence",
        }] });
      },
    }));
    await nextTurn();
    expect(reads).toBe(2);
    expect(ui.main.textContent).toContain("Next reminder" + shortTime(3000));
    expect(ui.main.textContent).not.toContain("Next reminder" + shortTime(2000));
    await live.refresh();
    expect(reads).toBe(3);
    expect(ui.live.textContent).toContain("Live");
  });

  it.each(["restart", "recovery"])(
    "rechecks an off-list pinned incident when an automation is abandoned on %s", async cause => {
      using ui = createDomHarness("incidents", "http://localhost/incidents/4?state=firing&transition_cursor=old");
      let closed = false;
      let reads = 0;
      ui.start(incidentApi({
        "/api/v1/incidents/4": () => jsonResponse(closed ? recovered : firing),
        "/api/v1/action-summaries": () => {
          reads++;
          return summaries([4], { automation_abandoned: 1 });
        },
        "/api/v1/automations": () => {
          closed = cause === "recovery";
          return page({ automations: [closed ? abandoned : { ...abandoned, detail: "server restarted" }] });
        },
      }));
      await nextTurn();
      expect(ui.main.textContent).toContain("Abandoned");
      expect(reads).toBe(cause === "restart" ? 1 : 2);
      expect(ui.main.textContent).toContain(cause === "restart" ? "Open" : "Recovered");
      expect(ui.main.textContent).toContain(cause === "restart" ? "server restarted" : "incident recovered before execution");
    },
  );

  it("retries when selected action totals and detail disagree in either read order", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/1");
    let reads = 0;
    let staleSummary = true;
    let automationFailed = false;
    let staleAutomation = false;
    let missingNotification = false;
    let olderNotifications = false;
    let sent = 1;
    const live = ui.start(incidentApi({
      "/api/v1/incidents/1": () => {
        reads++;
        return jsonResponse({ ...firing, id: 1, last_evidence_at_ms: 1000 });
      },
      "/api/v1/action-summaries": () => {
        const counts = {
          [staleSummary ? "pending" : "sent"]: sent,
          ...(sent < 0 ? { failed: 2 } : {}),
          [automationFailed ? "automation_failed" : "automation_pending"]: 1,
        };
        staleSummary = false;
        if (olderNotifications) sent = 2;
        return summaries([1], counts);
      },
      "/api/v1/notifications": () => {
        if (missingNotification) {
          missingNotification = false;
          return page({ notifications: [] });
        }
        const row = {
          ...notification, incident_id: 1, id: 2, status: "sent", created_at_ms: 1000, attempt_count: 1, max_attempts: 1,
        };
        return page({ notifications: [row] }, olderNotifications ? "older" : null);
      },
      "/api/v1/automations": () => {
        const status = automationFailed && !staleAutomation ? "failed" : "in_flight";
        staleAutomation = false;
        return page({ automations: [{ ...automation, incident_id: 1, automation: "wake", status, created_at_ms: 1000 }] });
      },
    }));
    await nextTurn();
    expect(reads).toBe(2);
    expect(ui.main.textContent).toContain("1 notification sent, 1 automation pending");
    expect(ui.main.textContent).toContain("In flight");
    sent = -1;
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.textContent).toContain("1 notification sent, 1 automation pending");
    expect(ui.main.textContent).not.toContain("2 notifications failed");
    sent = 1;
    expect(reads).toBe(3);
    automationFailed = true;
    staleAutomation = true;
    await live.refresh();
    expect(reads).toBe(5);
    expect(ui.main.textContent).toContain("1 notification sent, 1 automation failed");
    expect(ui.main.textContent).not.toContain("In flight");
    missingNotification = true;
    await live.refresh();
    expect(reads).toBe(7);
    olderNotifications = true;
    await live.refresh();
    expect(reads).toBe(10);
    expect(ui.main.textContent).toContain("2 notifications sent, 1 automation failed");
    expect(ui.main.textContent).toContain("Older notifications");
    expect(ui.live.textContent).toContain("Live");
  });

  it.each([401, 403])("clears incident evidence when expanding an attempt returns %i", async denied => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/1");
    let attemptReads = 0;
    ui.start(incidentApi({
      "/api/v1/incidents/1": () => jsonResponse({ ...firing, id: 1, check_name: "private", last_evidence_at_ms: 1000 }),
      "/api/v1/action-summaries": () => summaries([1], { failed: 1 }),
      "/api/v1/notifications": () => page({ notifications: [{
        ...notification, incident_id: 1, id: 9, status: "failed", attempt_count: 1, max_attempts: 1, created_at_ms: 1000,
      }] }),
      "/api/v1/notifications/9/attempts": () => {
        attemptReads++;
        return new Response(null, { status: denied });
      },
    }));
    await nextTurn();
    expect(ui.main.textContent).toContain("private");
    expect(attemptReads).toBe(0);
    await clickAndWait(ui.get("#attempts-9"));
    expect(attemptReads).toBe(1);
    expect(ui.main.textContent).toBe("");
    expect(ui.live.textContent).toContain("Sign in required");
  });

  it.each([
    ["list", '[data-owner="incident:4"] [data-field="reason"]'],
    ["detail", '[data-owner="detail:4"] [data-field="detail"]'],
    ["notification", '[data-owner="notification:7"] [data-field="detail"]'],
  ] as const)("does not carry repeated %s text to later evidence", async (kind, selector) => {
    using ui = createDomHarness("incidents", "http://localhost/incidents" + (kind === "list" ? "" : "/4"));
    const row = { ...incident, detail: "Repeated error" };
    let count = 1;
    const live = ui.start(incidentApi({
      "/api/v1/incidents": firingPage([row]),
      "/api/v1/incidents/4": () => jsonResponse(row),
      "/api/v1/action-summaries": () => summaries([4], { failed: 1 }),
      "/api/v1/notifications": () => page({ notifications: [{
        ...notification, incident_id: 4, id: 7, status: "failed", created_at_ms: 2000,
        attempt_count: count, max_attempts: 2, last_error: "Repeated error",
      }] }),
    }));
    const selection = document.getSelection()!;
    await live.refresh();
    const range = document.createRange();
    range.selectNodeContents(ui.get(selector));
    selection.removeAllRanges();
    selection.addRange(range);
    const text = selection.toString();
    expect(text).toBeTruthy();
    row.check_name = "Renamed";
    await live.refresh();
    expect(selection.toString()).toBe(text);
    if (kind === "notification") count++;
    else row.last_evidence_at_ms++;
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get(selector).textContent).toBe(text);
    expect(selection.toString()).toBe("");
  });

  it("refreshes paused duration and keeps inspected incidents visible until Show less", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const rows = elevenIncidents();
    onTestFinished(() => setSystemTime());
    setSystemTime(11_000);
    const live = ui.start(incidentApi({
      "/api/v1/incidents": firingPage(rows),
      "/api/v1/incidents/4": () => jsonResponse(rows.at(-1)),
      "/api/v1/action-summaries": query => summaries(query.get("incidents") === "4" ? [4] : rows.map(({ id }) => id)),
    }));
    await live.refresh();
    const duration = () => ui.get("[data-opened]").textContent;
    expect(duration()).toBe("10s");
    get("[aria-pressed]", ui.live).click();
    setSystemTime(191_000);
    expect(duration()).toBe("10s");
    await live.refresh();
    expect(duration()).toBe("3m10s");
    ui.triggerPopState("/incidents");
    await nextTurn();
    expect(ui.get("#more-incidents-firing").textContent).toContain("1 needs attention");
    const fields = () => ui.get("#incident-fields-5");
    fields().click();
    ui.get("[name=check]").focus();
    rows.unshift({ ...incident, id: 15 });
    await live.refresh();
    expect(fields().getAttribute("aria-expanded")).toBe("true");
    expect(fields().closest("[hidden]")).toBeNull();
    ui.get("#more-incidents-firing").click();
    rows[0]!.check_name = "New name";
    await live.refresh();
    expect(fields().closest("[hidden]")).not.toBeNull();

    const reason = () => ui.get('[data-owner="incident:6"] [data-field="reason"]');
    const text = reason().textContent.slice(0, 3);
    const selection = ui.selectText(reason(), 0, 3);
    rows.unshift({ ...incident, id: 16 });
    await live.refresh();
    expect(reason().closest("[hidden]")).toBeNull();
    expect(selection.toString()).toBe(text);
  });

  const attempt = { ...result, duration_ms: 0, notification_id: 7, outcome: "interrupted" };
  const latest = { ...attempt, id: 3, attempt_number: 2, attempted_at_ms: 2000 };
  const earliest = { ...attempt, id: 1, attempt_number: 1, attempted_at_ms: 1000 };
  const owner = { ...suppressed, status: "sent", attempt_count: 2, max_attempts: 2 };
  function attemptPage(attempts: unknown[], next_cursor: string | null = null) {
    return jsonResponse({ notification: owner, attempts, next_cursor });
  }
  const validAttempts = () => attemptPage([latest, earliest]);

  it("rejects attempts for a reused notification id after a restore while paused", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    let parent = owner;
    ui.start(incidentApi({
      "/api/v1/incidents/4": () => jsonResponse(firing),
      "/api/v1/action-summaries": () => summaries([4], { sent: 1 }),
      "/api/v1/notifications": () => page({ notifications: [owner] }),
      "/api/v1/notifications/7/attempts": () => jsonResponse({
        notification: parent, attempts: [latest, earliest], next_cursor: null,
      }),
    }));
    await nextTurn();
    ui.get("button", ui.live).click();
    for (const change of [{ check_id: "api" }, { incident_id: 8 }, { event_id: "other" }, { attempt_count: 1 }]) {
      parent = { ...owner, ...change };
      await clickAndWait(ui.get("#attempts-7"));
      expect(ui.main.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
      expect(ui.get("#retry-7").textContent).toContain("Retry");
      ui.get("#attempts-7").click();
    }
    parent = owner;
    await clickAndWait(ui.get("#attempts-7"));
    expectInterruptedAttempt(ui.main);
  });

  function serverHistory(ui: ReturnType<typeof createDomHarness>) {
    const host = ui.get("[data-vigilo-incidents]");
    host.insertAdjacentHTML("beforeend", `
      <article data-owner="notification:7" data-notification="4:backup:incident:4:open:alerts:alerts:ntfy:open:2000:2">
        <details open><summary id="attempts-7" tabindex="0">1/2</summary>
          <div id="history-7" class="table-scroll" tabindex="0"><table>
            <tr data-owner="attempt:7:2"><td>Obsolete attempt</td></tr>
            <tr data-owner="attempt:7:1"><td>Server attempt</td></tr>
          </table></div>
        </details>
      </article>
      <h2 data-parent="4:backup:host:1000">#4 Backup</h2>
      <a id="incident-check-4" href="/checks/backup">Find check</a>
      <a id="incident-source-4" href="/reporting/sources?source=host">Source</a>`);
    const parent = { ...incident };
    const alerts = Array.from({ length: 11 }, (_, i) => {
      const id = 16 - i;
      return {
        ...notification, id, incident_id: 4, destination: id === 8 ? "pager" : "alerts",
        created_at_ms: 2000, max_attempts: 2, attempt_count: 1, status: i < 10 ? "sent" : "failed",
      };
    });
    const attempts = mock<() => Response | Promise<Response>>(unavailable);
    const start = () => ui.start(incidentApi({
      "/api/v1/incidents/4": () => jsonResponse(parent),
      "/api/v1/action-summaries": () => {
        const { status } = alerts.at(-1)!;
        const bucket = status === "in_flight" ? "pending" : status;
        const counts = {
          ...zeroCounts, automation_succeeded: 10, automation_uncertain: 1,
          ...(status === "sent" ? { sent: 11 } : { sent: 10, [bucket]: 1 }),
        };
        return jsonResponse({
          dry_run: false,
          summaries: [{ incident_id: 4, counts }],
        });
      },
      "/api/v1/notifications": () => page({ notifications: alerts.map(row => ({
        ...row, check_id: parent.check_id,
        last_status_code: row.status === "pending" && row.attempt_count ? 503 : null,
        next_attempt_at_ms: row.status === "pending" ? 3000 : null,
      })) }),
      "/api/v1/notifications/7/attempts": attempts,
      "/api/v1/automations": () => page({ automations: alerts.map(({ id }, i) => ({
        ...automation, check_id: parent.check_id, id, incident_id: 4, automation: "wake-" + i,
        created_at_ms: 2000, status: i < 10 ? "succeeded" : "uncertain",
      })) }),
    }));
    const expanded = alerts.find(row => row.id === 7)!;
    return { host, parent, alerts, expanded, attempts, start, retry: () => get("#retry-7", host) };
  }

  const focusTargets = ["#attempts-7", "#incident-check-4", "#incident-source-4"];
  it.each(focusTargets)("keeps focus on %s when taking over expanded server history", async selector => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const { parent, host, attempts, start } = serverHistory(ui);
    ui.get(selector).focus();
    parent.check_id = "reassigned";
    const live = start();
    await refreshAndExpect(live, "Disconnected");
    expect(attempts).toHaveBeenCalledTimes(0);
    expect(host.textContent).toContain("Server attempt");
    parent.check_id = incident.check_id;
    await refreshAndExpect(live, "Live");
    expect(document.activeElement).toBe(ui.main.querySelector(selector));
    expect(get("#attempts-7", host).getAttribute("aria-expanded")).toBe("true");
    await nextTurn();
    expect(host.textContent).toContain("Server attempt");
    expect(host.textContent).toContain("Could not load attempts");
    expect(host.textContent).not.toContain("Obsolete attempt");
  });

  it("blocks new and in-flight attempt reads when the incident or notification changes owner", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const { host, parent, expanded, attempts, retry, start } = serverHistory(ui);
    const live = start();
    await nextTurn();
    const samePanel = retry();
    attempts.mockImplementation(validAttempts);
    async function expectBlocked() {
      await refreshAndExpect(live, "Disconnected");
      expect(host.textContent).not.toContain("reassigned");
      expect(retry()).toBe(samePanel);
      const calls = attempts.mock.calls.length;
      retry().click();
      get("#attempts-7", host).click();
      await clickAndWait(get("#attempts-8", host));
      expect(attempts).toHaveBeenCalledTimes(calls);
      expect(host.textContent).toContain("Server attempt");
      expect(get("#attempts-8", host).getAttribute("aria-expanded")).toBe("false");
      expect(retry().getAttribute("aria-disabled")).toBe("true");
    }
    expanded.destination = "reassigned";
    await expectBlocked();
    expanded.destination = "alerts";
    for (const changed of [{ check_id: "other" }, { source: "remote" }, { opened_at_ms: 999 }]) {
      Object.assign(parent, changed);
      await expectBlocked();
      Object.assign(parent, incident);
      await refreshAndExpect(live, "Live");
    }

    const delayed = Promise.withResolvers<Response>();
    attempts.mockReturnValueOnce(delayed.promise);
    expect(retry().getAttribute("aria-disabled")).not.toBe("true");
    await clickAndWait(retry());
    parent.check_id = "other";
    await live.refresh();
    delayed.resolve(validAttempts());
    await nextTurn();
    expect(host.textContent).toContain("Server attempt");
    expect(host.textContent).not.toContain("Loading attempts");
    attempts.mockImplementation(unavailable);
    Object.assign(parent, incident);
    await live.refresh();
    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    expect(host.querySelector("#retry-7")).not.toBeNull();
  });

  it("preserves server attempts across invalid counts, malformed responses and retry", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const { host, expanded, attempts, retry, start } = serverHistory(ui);
    const live = start();
    await nextTurn();
    const restoredRetry = retry();
    expanded.attempt_count = 3;
    await refreshAndExpect(live, "Disconnected");
    expect(host.textContent).not.toContain("3 of 2");
    expect(retry()).toBe(restoredRetry);
    expanded.attempt_count = 1;
    await refreshAndExpect(live, "Live");
    retry().focus();
    const before = attempts.mock.calls.length;
    for (expanded.attempt_count of [2, 1]) {
      await live.refresh();
      await nextTurn();
      expect(document.activeElement).toBe(host.querySelector("#attempts-7"));
    }
    expect(attempts).toHaveBeenCalledTimes(before + 2);
    await clickAndWait(retry());
    expect(host.textContent).toContain("Server attempt");
    expect(host.textContent).toContain("Could not load attempts");

    const malformed = {
      duplicate: () => attemptPage([{ ...latest, id: 1 }, earliest]),
      ascending: () => attemptPage([latest, { ...earliest, id: 4 }]),
      numbers: () => attemptPage([{ ...latest, attempt_number: 1 }, { ...earliest, attempt_number: 2 }]),
      gap: () => attemptPage([{ ...latest, attempt_number: 3 }, earliest]),
      outcome: () => attemptPage([{ ...latest, outcome: "unknown" }, earliest]),
      cursor: () => attemptPage([latest, earliest], "more"),
    };
    for (const [fault, invalid] of Object.entries(malformed)) {
      attempts.mockImplementationOnce(invalid);
      await clickAndWait(retry());
      expect(host.textContent, fault).toContain("Could not load attempts");
      expect(host.textContent, fault).toContain("Server attempt");
    }
    attempts.mockImplementation(validAttempts);
    await clickAndWait(retry());
    expectInterruptedAttempt(host);
    expect(host.textContent).not.toContain("Server attempt");
    expect(host.querySelector("#retry-7")).toBeNull();
    const toggle = get("#attempts-7", host);
    expect(toggle.textContent).toContain("Hide 1 of 2 attempts for alerts");
    expect(get("#attempts-8", host).textContent).toContain("Show 1 of 2 attempts for pager");
    toggle.click();
    expect(toggle.textContent).toContain("Show 1 of 2 attempts for alerts");
    toggle.click();
    expect(toggle.textContent).toContain("Hide 1 of 2 attempts for alerts");
    await nextTurn();
    expectInterruptedAttempt(host);
    expect(host.textContent).not.toContain("Server attempt");
  });

  it.each([1, 2])("keeps the selected time only for the same server attempt (initial ID %i)", async id => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const { host, attempts, start } = serverHistory(ui);
    const row = get('[data-owner="attempt:7:1"]', host);
    row.dataset.version = String(id);
    row.innerHTML = `<td>#1</td><td><time datetime="${new Date(earliest.attempted_at_ms).toISOString()}"></time></td>`;
    const pending = Promise.withResolvers<Response>();
    attempts.mockReturnValueOnce(pending.promise);
    await start().refresh();
    const selection = ui.selectText(get("time", row), 1, 6);
    pending.resolve(validAttempts());
    await nextTurn();
    const current = get('[data-owner="attempt:7:1"]', host);
    expect(selection.toString()).toBe(id === earliest.id ? localTime(earliest.attempted_at_ms).slice(1, 6) : "");
    expect(get(".row-toggle", current).getAttribute("aria-expanded")).toBe(String(id === earliest.id));
  });

  it.each([1, 2])("keeps focus and expansion only for the same live attempt (new ID %i)", async id => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const { expanded, attempts, start } = serverHistory(ui);
    attempts.mockImplementation(validAttempts);
    const live = start();
    await nextTurn();
    const toggle = () => ui.get('[data-owner="attempt:7:1"] .row-toggle');
    toggle().click();
    toggle().focus();
    attempts.mockImplementation(() => attemptPage([latest, { ...earliest, id }]));
    expanded.attempt_count = 2;
    await live.refresh();
    await nextTurn();
    expect(toggle().getAttribute("aria-expanded")).toBe(String(id === earliest.id));
    expect(document.activeElement).toBe(id === earliest.id ? toggle() : ui.get("#attempts-7"));
  });

  it("preserves scroll and removes obsolete attempts immediately on rollback", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const { host, expanded, attempts, start } = serverHistory(ui);
    attempts.mockImplementation(validAttempts);
    const live = start();
    await nextTurn();
    const scroller = get('[data-owner="attempt:7:1"]', host).closest<HTMLElement>(".table-scroll")!;
    expect(scroller.tabIndex).toBe(0);
    scroller.focus();
    scroller.scrollLeft = 121;
    expanded.attempt_count = 2;
    await live.refresh();
    await nextTurn();
    expect(document.activeElement).toBe(scroller);
    expect(scroller.scrollLeft).toBe(121);
    expect(scroller.querySelector("tbody tr")?.getAttribute("data-owner")).toBe("attempt:7:1");
    const second = () => host.querySelector('[data-owner="attempt:7:2"]');
    expect(second()).not.toBeNull();

    const rollback = Promise.withResolvers<Response>();
    attempts.mockReturnValueOnce(rollback.promise);
    expanded.attempt_count = 1;
    await live.refresh();
    expect(second()).toBeNull();
    rollback.resolve(unavailable());
    await nextTurn();
    expect(second()).toBeNull();
    expect(host.querySelector('[data-owner="attempt:7:1"]')).not.toBeNull();
    expect(host.querySelector("#retry-7")).not.toBeNull();
  });

  it("flags hidden notifications and automations that need attention", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const { host, alerts, start } = serverHistory(ui);
    const hidden = alerts.at(-1)!;
    const live = start();
    await nextTurn();
    for (const key of ["notifications", "automations"]) {
      const button = get("#more-" + key, host);
      expect(button.textContent).toContain("1 needs attention");
      button.click();
      expect(host.querySelector('[data-list="' + key + '"] > [hidden]')).toBeNull();
    }
    const toggle = () => get("#more-notifications", host);
    toggle().click();
    for (const [status, count, warning] of [
      ["failed", 0, true], ["pending", 0, false], ["pending", 1, true], ["in_flight", 1, true],
      ["suppressed", 0, false], ["suppressed", 1, true], ["dry_run", 0, false], ["dry_run", 1, true], ["sent", 2, false],
    ] as const) {
      hidden.status = status;
      hidden.attempt_count = count;
      await refreshAndExpect(live, "Live");
      expect(toggle().textContent).toBe(warning ? "Show more (1 needs attention)" : "Show more");
    }
  });

  it("reveals moved attempts until collapsed and ignores retries after removal", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents/4");
    const { host, parent, expanded, alerts, attempts, retry, start } = serverHistory(ui);
    const toggle = () => get("#more-notifications", host);
    alerts.at(-1)!.status = "sent";
    attempts.mockImplementation(validAttempts);
    const live = start();
    await nextTurn();
    const checkLink = () => ui.get("#incident-check-4");
    checkLink().focus();
    attempts.mockImplementation(unavailable);
    const oldest = alerts.pop()!;
    alerts.unshift({ ...oldest, id: 17 });
    for (const row of alerts) row.attempt_count = 2;
    await live.refresh();
    await nextTurn();
    expectInterruptedAttempt(host);
    expect(host.textContent).toContain("Could not load attempts");
    expect(get("#attempts-7", host).getAttribute("aria-expanded")).toBe("true");
    expect(get("#attempts-7", host).closest("[hidden]")).toBeNull();
    expect(toggle().textContent).toBe("Show less");
    expect(document.activeElement).toBe(checkLink());
    toggle().click();
    parent.check_name = "Updated";
    await live.refresh();
    expect(get("#attempts-7", host).closest("[hidden]")).not.toBeNull();
    expect(toggle().textContent).toContain("needs attention");
    toggle().click();
    expect(get("#retry-7", host).closest("[hidden]")).toBeNull();

    const staleRetry = retry();
    const delayed = Promise.withResolvers<Response>();
    attempts.mockReturnValueOnce(delayed.promise);
    await clickAndWait(staleRetry);
    const started = attempts.mock.calls.length;
    alerts.shift();
    alerts.push(oldest);
    expanded.destination = "reassigned";
    await refreshAndExpect(live, "Disconnected");
    expect(host.textContent).toContain("Interrupted");
    expanded.destination = "alerts";
    expanded.attempt_count = 0;
    await live.refresh();
    expect(host.querySelector("#attempts-7")).toBeNull();
    expanded.attempt_count = 1;
    await live.refresh();
    staleRetry.click();
    delayed.resolve(validAttempts());
    await nextTurn();
    expect(get("#attempts-7", host).getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
    expect(host.querySelector("#retry-7")).toBeNull();
    expect(attempts).toHaveBeenCalledTimes(started);
  });

  it("reveals a focused recovery past row ten without replaying disclosure clicks", async () => {
    using ui = createDomHarness("overview");
    const up = { ...sampleDefaults, source: "server", checked_at_ms: 10, duration_ms: 5, outcome: "up" };
    const checks = Array.from({ length: 11 }, (_, i) => ({
      id: "probe-" + (10 + i), name: "Shared name", kind: "tcp", group: null, link: null, stale: false, latest: up,
    }));
    let recovering = false;
    const live = ui.start(async path => {
      if (path === readinessPath) return forbidden();
      if (path === overviewPath) return page({ incidents: [] });
      const rows = checks.map((item, i) => i === 10 && !recovering
        ? { ...item, latest: { ...up, outcome: "down", reason: "timeout" } } : item);
      return jsonResponse({ captured_at_ms: 10, server, checks: rows, agents: [] });
    });
    await live.refresh();
    const link = () => ui.get('[data-check-id="probe-20"] a');
    link().focus();
    let clicks = 0;
    ui.main.addEventListener("click", () => clicks++);
    recovering = true;
    await live.refresh();
    expect(document.activeElement).toBe(link());
    expect(link().closest("details")?.open).toBe(true);
    expect(link().closest("[hidden]")).toBeNull();
    expect(clicks).toBe(0);
    const less = ui.get(".show-more");
    less.click();
    await live.refresh();
    expect(link().closest("tr")?.hidden).toBe(true);
    expect(document.activeElement).toBe(less);
  });
});
