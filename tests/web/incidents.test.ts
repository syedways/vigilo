// @vitest-environment happy-dom
import { describe, expect, it, onTestFinished, setSystemTime } from "bun:test";
import { isIncident } from "../../web/incident";
import { localTime } from "../../web/time";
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
  zeroCounts,
} from "./fixtures";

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

type Route = (query: URLSearchParams) => Response | Promise<Response>;

function firingPage(rows: readonly unknown[], cursor: string | null = null): Route {
  return query => page({ incidents: query.get("state") === "firing" ? rows : [] }, cursor);
}

const elevenIncidents = () => Array.from({ length: 11 }, (_, i) => ({ ...incident, id: i + 4 }));

function incidentApi(routes: Record<string, Route>) {
  return async (path: string) => {
    const { pathname, searchParams } = new URL(path, window.location.href);
    const read = routes[pathname];
    if (read) return read(searchParams);
    if (pathname.endsWith("/transitions")) return page({ transitions: [] });
    if (pathname === "/api/v1/notifications") return page({ notifications: [] });
    if (pathname === "/api/v1/automations") return page({ automations: [] });
    if (pathname === "/api/v1/silences") return page({ silences: [] });
    throw new Error("unexpected request " + path);
  };
}

function expectInterruptedAttempt(root: ParentNode) {
  expect(get('[data-owner="attempt:7:1"] td:nth-child(4)', root).textContent).toBe("interrupted");
}

describe("Incidents dashboard", () => {
  it("shows clock differences for open and recovered incidents without clamping to zero", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?incident=1");
    const future = Date.now() + 60_000;
    const item = { ...firing, id: 1, opened_at_ms: future, last_evidence_at_ms: future };
    let closed = false;
    const live = ui.start(incidentApi({
      "/api/v1/incidents": query => {
        const state = closed ? "recovered" : "firing";
        const row = { ...item, state, recovered_at_ms: closed ? future - 1000 : null };
        return page({ incidents: query.get("state") === state ? [row] : [] });
      },
      "/api/v1/action-summaries": () => summaries([1]),
    }));
    for (closed of [false, true]) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.get(".check-detail").textContent).toContain("Unavailable (clock difference)");
      expect(Boolean(ui.main.querySelector("[data-opened]"))).toBe(!closed);
    }
  });

  it("requires incident recovery times to agree with state", () => {
    const row = { ...firing, id: 1, opened_at_ms: 1, last_evidence_at_ms: 2 };
    for (const state of ["firing", "recovered"]) {
      expect(isIncident({ ...row, state, recovered_at_ms: null })).toBe(state === "firing");
      expect(isIncident({ ...row, state, recovered_at_ms: 2 })).toBe(state === "recovered");
    }
  });

  it("accepts extra incident fields but rejects unknown action counters", async () => {
    using ui = createDomHarness("incidents");
    const item = { ...firing, new_field: true };
    let counts: Record<string, number> = {};
    const live = ui.start(incidentApi({
      "/api/v1/incidents": firingPage([item]),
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

  it("keeps server content when an incident response is malformed", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?state=firing&check=backup");
    const host = ui.get("[data-vigilo-incidents]");
    host.textContent = "Last known incidents";
    const unexpected: string[] = [];
    const invalid = [
      { recovered_at_ms: 2 }, { state: "recovered", recovered_at_ms: 1 }, { check_id: "other" },
      { opened_at_ms: "now" }, { check_name: "" }, { check_name: "x".repeat(129) },
      { suppressed_by: " " }, { silenced_by: "" }, { source: "" }, { reason: "" }, { detail: "" },
    ];
    let fields = invalid[0];
    const live = ui.start(async (path) => {
      if (path === "/api/v1/incidents?state=firing&check=backup") {
        return page({ incidents: [{ ...firing, id: 1, opened_at_ms: 1, last_evidence_at_ms: 1, ...fields }] });
      }
      if (path !== "/api/v1/silences") unexpected.push(path);
      return jsonResponse({ silences: [] });
    });
    for (fields of invalid) {
      await live.refresh();
      expect(unexpected).toEqual([]);
      expect(host.textContent).toBe("Last known incidents");
      expect(ui.live.textContent).toContain("Disconnected");
    }
  });

  it("keeps incident detail, independent cursors and expanded attempts across refreshes", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents");
    const requests: string[] = [];
    const now = 1797382800000;
    const selected = {
      ...firing, id: 2, opened_at_ms: now, next_reminder_at_ms: now + 60_000, last_evidence_at_ms: now,
      reason: "future_code", detail: "<script>private evidence</script>", suppressed_by: "router", silenced_by: "deploy",
    };
    const conflicts = [
      "transitionCheck", "notificationCheck", "automationCheck", "automation", "silence",
      "transition", "check", "source", "opened",
    ] as const;
    let conflict: typeof conflicts[number] | undefined;
    const owner = (field: typeof conflicts[number]) => conflict === field ? "other" : selected.check_id;
    let omitFailure = false;
    let summaryIds: string[] | undefined;
    let duplicate: "incidents" | "notifications" | undefined;
    let wrongOwner = false;
    let overlap = true;
    let recoveredDuringRead = false;
    let olderTransitions = false;
    let delayedAttempt: AbortSignal | undefined;
    let delayAttempts = false;
    let newest = 2;
    let incidentGate: Promise<void> | undefined;
    let mode = 200;
    const live = ui.start(async (path, { cache, credentials, signal }) => {
      requests.push(path);
      expect(cache).toBe("no-store");
      expect(credentials).toBe("same-origin");
      const { pathname, searchParams: q } = new URL(path, window.location.href);
      switch (pathname) {
        case "/api/v1/incidents": {
          if (incidentGate) await incidentGate;
          if (overlap) {
            if (q.get("state") === "firing") {
              await Promise.resolve();
              recoveredDuringRead = true;
              return page({ incidents: [{ ...selected, id: 4 }, selected] });
            }
            const closed = {
              ...selected, id: 4, state: "recovered", recovered_at_ms: now, check_id: owner("check"),
              source: conflict === "source" ? "other" : selected.source,
              opened_at_ms: conflict === "opened" ? now - 1000 : now,
            };
            return page({ incidents: recoveredDuringRead ? [closed] : [] });
          }
          const id = q.get("cursor") ? 1 : newest;
          const item = { ...selected, id };
          const rows = duplicate === "incidents" ? [item, item] : [item];
          return page({ incidents: q.get("state") === "recovered" ? [] : rows }, id > 1 ? "old+" : null);
        }
        case "/api/v1/action-summaries": {
          if (mode !== 200) return jsonResponse({}, mode);
          const ids = summaryIds ?? q.get("incidents")?.split(",") ?? [];
          const counts = {
            ...zeroCounts, automation_succeeded: 1, automation_failed: 2, automation_uncertain: 1,
            automation_suppressed: 1, automation_dry_run: 1,
          };
          return jsonResponse({
            dry_run: true,
            summaries: ids.map(id => ({
              incident_id: Number(id), counts: { ...counts, failed: omitFailure && id === "4" ? undefined : 2 },
            })),
          });
        }
        case "/api/v1/silences": {
          const active = { expired: false, groups: [], ends_at_ms: now, active: true };
          return page({ silences: [
            { ...active, id: "deploy", reason: "Planned window", checks: ["backup"], starts_at_ms: 0 },
            { ...active, id: conflict === "silence" ? "deploy" : "other", reason: null, checks: [], starts_at_ms: null },
          ] });
        }
        case "/api/v1/incidents/2":
          return jsonResponse(selected);
        case "/api/v1/notifications": {
          if (q.has("cursor")) return page({ notifications: [] });
          const row = {
            ...notification, check_id: owner("notificationCheck"), incident_id: wrongOwner ? 99 : Number(q.get("incident")),
            id: 7, attempt_count: 2, max_attempts: 3, status: "failed", created_at_ms: now,
          };
          return duplicate === "notifications" ? page({ notifications: [row, row] }) : page({ notifications: [row] }, "n/1");
        }
        case "/api/v1/notifications/7/attempts": {
          if (delayAttempts) {
            if (!signal) throw new Error("expected an abortable attempt read");
            delayedAttempt = signal;
            await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
            return jsonResponse({}, 403);
          }
          if (mode !== 200) return jsonResponse({}, mode);
          const attempt = { ...result, notification_id: wrongOwner ? 99 : 7 };
          return page({ attempts: [
            { ...attempt, id: 8, attempt_number: 3, attempted_at_ms: now + 200, outcome: "sent",
              detail: "newer-attempt", duration_ms: 10 },
            { ...attempt, id: 2, attempt_number: 2, attempted_at_ms: now + 100, outcome: "retryable_error",
              status_code: 502, detail: "HTTP 502", duration_ms: 15 },
            { ...attempt, id: 1, attempt_number: 1, attempted_at_ms: now, outcome: "interrupted", duration_ms: 0 },
          ] });
        }
        case "/api/v1/automations": {
          const statuses = ["succeeded", "failed", "uncertain", "suppressed", "dry_run"];
          return page({ automations: statuses.map((status, i) => ({
            ...automation, check_id: owner("automationCheck"), id: i + 1, incident_id: Number(q.get("incident")),
            automation: conflict === "automation" ? "wake" : "wake-" + status, status, created_at_ms: now,
          })) }, "a+1");
        }
        default: {
          if (!pathname.endsWith("/transitions")) throw new Error("unexpected request " + path);
          const incident_id = Number(pathname.split("/")[4]);
          const pending = { ...selected, incident_id, from_state: "unknown", to_state: "pending" };
          return page({ transitions: [
            { ...selected, incident_id, id: 100, check_id: owner("transitionCheck"), occurred_at_ms: now,
              source: conflict === "transition" ? "other" : selected.source, from_state: "pending", to_state: "firing" },
            { ...pending, id: 99, occurred_at_ms: now - 500 },
            ...Array.from({ length: olderTransitions ? 9 : 0 }, (_, i) => ({
              ...pending, id: 98 - i, incident_id: 2, occurred_at_ms: now - 1000 - i,
            })),
          ] });
        }
      }
    });
    function expectDetail(id: number) {
      expect(ui.get("#incident-detail").textContent).toStartWith(`#${id} `);
      expect(ui.get("#notifications").textContent).toBe("Notifications");
    }

    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    expect(requests).toHaveLength(7);
    expect(requests).toContain("/api/v1/action-summaries?incidents=2%2C4");
    expect(ui.main.querySelectorAll("#incident-4")).toHaveLength(1);
    const opened = () => ui.get("#opened-2");
    opened().focus();
    opened().click();
    expect(opened().closest("details")?.open).toBe(true);
    expect(opened().nextElementSibling?.textContent).toBe(localTime(now));
    expect(ui.main.querySelector("#opened-4")?.closest("details")?.open).toBe(false);
    await live.refresh();
    expect(opened().closest("details")?.open).toBe(true);
    expect(document.activeElement).toBe(opened());
    opened().click();
    expectDetail(2);

    olderTransitions = true;
    await live.refresh();
    const steps = ui.main.querySelectorAll(".timeline li:not([hidden])");
    expect(steps).toHaveLength(10);
    expect(steps[9]?.textContent).toContain("Pending → Open");
    // keep the live duration stable across full-panel comparisons
    onTestFinished(() => setSystemTime());
    setSystemTime(now + 1_000);
    olderTransitions = false;
    await live.refresh();
    const original = ui.main.textContent;
    expect(original.match(/2 failed/g)).toHaveLength(2);
    const detail = ui.get("#incident-detail");
    for (conflict of conflicts) {
      await live.refresh();
      expect(ui.live.textContent, conflict).toContain("Disconnected");
      expect(ui.main.querySelector("#incident-detail")).toBe(detail);
      expect(ui.main.textContent).toBe(original);
    }
    conflict = undefined;
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.main.querySelector("#incident-check-2")?.getAttribute("href")).toBe("/checks?q=backup");
    omitFailure = true;
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.textContent).toBe(original);
    omitFailure = false;
    for (summaryIds of [["2"], ["4", "2"], ["2", "2"], ["2", "4", "5"]]) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector("#incident-4")).not.toBeNull();
    }
    summaryIds = undefined;
    overlap = false;
    expect(requests.some(p => p.endsWith("/attempts"))).toBe(false);
    const text = ui.main.textContent;
    for (const part of ["Dry-run mode", "future_code", "private evidence", "2 failed, 1 automation ok",
      "Suppressed by router", "Silenced by deploy", "Planned window", "Next reminder",
      "Uncertain", "Suppressed", "Dry run", "Succeeded"]) expect(text).toContain(part);
    expect(text).toContain(localTime(0) + " to ");
    expect(text).toContain("Until " + localTime(now));
    expect(ui.get(".timeline time").textContent).toBe(localTime(now - 500));
    expect(text.indexOf("Unknown → Pending")).toBeLessThan(text.indexOf("Pending → Open"));
    expect(ui.main.querySelector("script")).toBeNull();

    wrongOwner = true;
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.textContent).toBe(text);
    wrongOwner = false;
    await live.refresh();

    const pause = get("button", ui.live);
    pause.click();
    newest = 3;
    const beforeExpand = requests.length;
    const attempts = ui.get("#attempts-7");
    attempts.focus();
    await clickAndWait(attempts);
    expect(document.activeElement).toBe(ui.main.querySelector("#attempts-7"));
    expectInterruptedAttempt(ui.main);
    const attemptTime = ui.main.querySelector(`time[datetime="${new Date(now + 100).toISOString()}"]`);
    expect(attemptTime?.textContent).toBe(localTime(now + 100));
    expect(ui.main.textContent.match(/HTTP 502/g)).toHaveLength(1);
    expect(requests.slice(beforeExpand)).toEqual(["/api/v1/notifications/7/attempts"]);
    expect(ui.main.querySelector("#incident-3")).toBeNull();
    expect(ui.main.textContent).not.toContain("newer-attempt");
    ui.triggerPopState("/incidents#main-content");
    ui.triggerPopState("/incidents");
    await nextTurn();
    expect(requests).toHaveLength(beforeExpand + 1);
    expectDetail(2);
    expectInterruptedAttempt(ui.main);
    mode = 503;
    attempts.click();
    expect(requests).toHaveLength(beforeExpand + 1);
    expect(ui.main.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
    expect(attempts.getAttribute("aria-expanded")).toBe("false");
    await clickAndWait(attempts);
    expect(ui.get("#retry-7").textContent).toContain("Retry loading attempts");
    attempts.click();
    mode = 200;
    wrongOwner = true;
    await clickAndWait(attempts);
    expect(ui.get("#retry-7").textContent).toContain("Retry loading attempts");
    expect(ui.main.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
    attempts.click();
    wrongOwner = false;
    await clickAndWait(attempts);
    await clickAndWait(pause);
    expectDetail(2);
    expectInterruptedAttempt(ui.main);
    expect(ui.main.querySelector("#incident-3")).not.toBeNull();
    summaryIds = [];
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.textContent).not.toContain("No incidents on this page.");
    summaryIds = undefined;
    await live.refresh();
    const refreshedAttempts = ui.get("#attempts-7");
    refreshedAttempts.focus();
    for (duplicate of ["incidents", "notifications"] as const) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(document.activeElement).toBe(refreshedAttempts);
      expect(refreshedAttempts.getAttribute("aria-expanded")).toBe("true");
      expectInterruptedAttempt(ui.main);
    }
    duplicate = undefined;
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");

    refreshedAttempts.click();
    delayAttempts = true;
    refreshedAttempts.click();
    expect(delayedAttempt?.aborted).toBe(false);
    ui.get("#older-notifications").click();
    expect(delayedAttempt?.aborted).toBe(true);
    delayAttempts = false;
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
    await clickAndWait(ui.get("#older-firing"));
    await live.refresh();
    expect(window.location.href).toContain("cursor=old%2B");
    expect(ui.main.querySelector("#incident-1")).not.toBeNull();
    ui.triggerPopState("/incidents?incident=2");
    await nextTurn();
    expectDetail(2);
    await clickAndWait(ui.get("#incident-3"));
    expect(window.location.href).toContain("incident=3");
    expect(document.activeElement).toBe(ui.main.querySelector("#incident-detail"));

    ui.get<HTMLInputElement>("[name=check]").value = "backup";
    ui.get<HTMLSelectElement>("[name=state]").value = "recovered";
    ui.get("form").dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTurn();
    expect(window.location.href).toContain("state=recovered&check=backup");
    expect(ui.main.textContent).toContain("No incidents recorded.");
    ui.triggerPopState("/incidents?incident=2");
    await nextTurn();
    mode = 503;
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.textContent).toContain("private evidence");
    mode = 200;
    ui.setVisibility("hidden");
    const hiddenCount = requests.length;
    await live.refresh();
    expect(requests).toHaveLength(hiddenCount);
    ui.setVisibility("visible");
    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    ui.get("#incident-3").click();
    await clickAndWait(pause);
    expect(window.location.href).toContain("incident=3");
    expect(ui.main.textContent).not.toContain("private evidence");
    expect(ui.main.textContent).toContain("Refresh to retry");
    mode = 503;
    ui.triggerPopState("/incidents?incident=2");
    await nextTurn();
    expect(ui.main.textContent).toContain("Refresh to retry");
    expect(ui.main.textContent).not.toContain("private evidence");
    mode = 200;
    // refresh the live indicator while a paused view has a request in flight
    function expectLoading() {
      ui.setVisibility("visible");
      expect(ui.main.querySelector(".skeleton")).not.toBeNull();
      expect(ui.main.textContent).not.toContain("Refresh to retry");
    }
    const manual = Promise.withResolvers<void>();
    incidentGate = manual.promise;
    const retry = live.refresh();
    expectLoading();
    manual.resolve();
    await retry;
    expectDetail(2);
    const navigation = Promise.withResolvers<void>();
    incidentGate = navigation.promise;
    ui.triggerPopState("/incidents?incident=3");
    expectLoading();
    navigation.resolve();
    incidentGate = undefined;
    await nextTurn();
    expectDetail(3);
    const pausedCount = requests.length;
    ui.setVisibility("hidden");
    ui.setVisibility("visible");
    expect(requests).toHaveLength(pausedCount);
    mode = 503;
    await live.refresh();
    expect(ui.live.textContent).toContain("Paused");
    expect(ui.banner.textContent).toContain("Refresh failed");
    expectDetail(3);
    mode = 200;
    await live.refresh();
    expect(ui.banner.hidden).toBe(true);
    expect(ui.announce.textContent).toContain("Live updates paused");
    expect(ui.live.textContent).toContain("Paused");
    await clickAndWait(pause);
    mode = 403;
    await live.refresh();
    expect(ui.main.textContent).toBe("Incidents");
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

  for (const [evidence, path, counts, rows] of recoverySignals) {
    it("retries a filtered firing list when recovery appears in a " + evidence, async () => {
      using ui = createDomHarness("incidents", "http://localhost/incidents?state=firing&incident=4");
      let reads = 0;
      let persistent = false;
      const listed = () => reads === 1 || persistent;
      const live = ui.start(incidentApi({
        "/api/v1/incidents": () => {
          reads++;
          return page({ incidents: listed() ? [firing] : [] });
        },
        "/api/v1/action-summaries": () => summaries(listed() ? [4] : [], counts),
        "/api/v1/incidents/4": () => jsonResponse(recovered),
        [path]: () => page(rows),
      }));
      await nextTurn();
      expect(reads).toBe(2);
      expect(ui.main.querySelector("#incident-4")).toBeNull();
      expect(ui.main.textContent).toContain("No incidents on this page.");
      expect(ui.main.textContent).toContain("Recovered");
      const previous = ui.main.textContent;
      persistent = true;
      await live.refresh();
      expect(reads).toBe(4);
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.textContent).toBe(previous);
    });
  }

  it.each(["dispatch", "supersession"])("rechecks the reminder deadline after %s", async cause => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?state=firing");
    let deadline = 2000;
    let reads = 0;
    const row = () => ({ ...firing, opened_at_ms: 500, last_evidence_at_ms: 1000, next_reminder_at_ms: deadline });
    const live = ui.start(incidentApi({
      "/api/v1/incidents": () => {
        reads++;
        return page({ incidents: [row()] });
      },
      "/api/v1/incidents/4": () => jsonResponse(row()),
      "/api/v1/action-summaries": () => summaries([4], { suppressed: 1 }),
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
    expect(ui.main.textContent).toContain("Next reminder" + localTime(3000));
    expect(ui.main.textContent).not.toContain("Next reminder" + localTime(2000));
    await live.refresh();
    expect(reads).toBe(3);
    expect(ui.live.textContent).toContain("Live");
  });

  it.each(["restart", "recovery"])(
    "rechecks an off-list pinned incident when an automation is abandoned on %s", async cause => {
      using ui = createDomHarness("incidents", "http://localhost/incidents?state=firing&incident=4&transition_cursor=old");
      let closed = false;
      let reads = 0;
      ui.start(incidentApi({
        "/api/v1/incidents": () => {
          reads++;
          return page({ incidents: [] });
        },
        "/api/v1/incidents/4": () => jsonResponse(closed ? recovered : firing),
        "/api/v1/action-summaries": () => summaries([]),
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
    using ui = createDomHarness("incidents", "http://localhost/incidents?state=firing");
    let reads = 0;
    let staleSummary = true;
    let automationFailed = false;
    let staleAutomation = false;
    let missingNotification = false;
    let olderNotifications = false;
    let sent = 1;
    const live = ui.start(incidentApi({
      "/api/v1/incidents": () => {
        reads++;
        return page({ incidents: [{ ...firing, id: 1, last_evidence_at_ms: 1000 }] });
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
    expect(ui.main.textContent).toContain("1 sent, 1 automation pending");
    expect(ui.main.textContent).toContain("In flight");
    sent = -1;
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.textContent).toContain("1 sent, 1 automation pending");
    expect(ui.main.textContent).not.toContain("2 failed");
    sent = 1;
    expect(reads).toBe(3);
    automationFailed = true;
    staleAutomation = true;
    await live.refresh();
    expect(reads).toBe(5);
    expect(ui.main.textContent).toContain("1 sent, 1 automation failed");
    expect(ui.main.textContent).not.toContain("In flight");
    missingNotification = true;
    await live.refresh();
    expect(reads).toBe(7);
    olderNotifications = true;
    await live.refresh();
    expect(reads).toBe(9);
    expect(ui.main.textContent).toContain("2 sent, 1 automation failed");
    expect(ui.main.textContent).toContain("Older notifications");
    expect(ui.live.textContent).toContain("Live");
  });

  it.each([401, 403])("clears incident evidence when expanding an attempt returns %i", async denied => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?incident=1");
    let attemptReads = 0;
    ui.start(incidentApi({
      "/api/v1/incidents": firingPage([{ ...firing, id: 1, check_name: "private", last_evidence_at_ms: 1000 }]),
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
    expect(ui.main.textContent).toBe("Incidents");
    expect(ui.live.textContent).toContain("Sign in required");
  });

  it.each([
    ["list", '[data-owner="incident:4"] [data-field="reason"]'],
    ["detail", '[data-owner="detail:4"] [data-field="detail"]'],
    ["notification", '[data-owner="notification:7"] [data-field="detail"]'],
  ] as const)("does not carry repeated %s text to later evidence", async (kind, selector) => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?incident=4");
    const row = { ...incident, detail: "Repeated error" };
    let count = 1;
    const live = ui.start(incidentApi({
      "/api/v1/incidents": firingPage([row]),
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

  it("refreshes paused duration and retains only visible expanded timestamps", async () => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?incident=4");
    const rows = elevenIncidents();
    onTestFinished(() => setSystemTime());
    setSystemTime(11_000);
    const live = ui.start(incidentApi({
      "/api/v1/incidents": firingPage(rows),
      "/api/v1/action-summaries": () => summaries(rows.map(({ id }) => id)),
    }));
    await live.refresh();
    const duration = () => ui.get("[data-opened]").textContent;
    expect(duration()).toBe("10s");
    get("[aria-pressed]", ui.live).click();
    setSystemTime(191_000);
    expect(duration()).toBe("10s");
    await live.refresh();
    expect(duration()).toBe("3m10s");
    const opened = () => ui.get("#opened-13");
    opened().click();
    ui.get("[name=check]").focus();
    rows.unshift(rows.pop()!);
    await live.refresh();
    expect(opened().closest("details")?.open).toBe(true);
    expect(opened().closest("[hidden]")).toBeNull();
    ui.get("#more-incidents-firing").click();
    rows[0]!.check_name = "New name";
    await live.refresh();
    expect(opened().closest("[hidden]")).not.toBeNull();
  });

  const focusTargets = ["#attempts-7", "#incident-4", "#older-firing", "[name=check]"];
  it.each(focusTargets)("preserves %s during takeover and flags exceptions beyond the first ten rows", async selector => {
    using ui = createDomHarness("incidents", "http://localhost/incidents?incident=4");
    const host = ui.get("[data-vigilo-incidents]");
    host.innerHTML = `
      <article data-owner="notification:7" data-notification="4:alerts:ntfy:open:2000:2">
        <details open><summary id="attempts-7" tabindex="0">1/2</summary>
          <div id="history-7" class="table-scroll" tabindex="0"><table>
            <tr data-owner="attempt:7:2"><td>Obsolete attempt</td></tr>
            <tr data-owner="attempt:7:1"><td>Server attempt</td></tr>
          </table></div>
        </details>
      </article>
      <a id="incident-4" data-parent="4:backup:host:1000" href="?incident=4">4</a>
      <a id="older-firing" href="?cursor=old">Older</a>`;
    ui.get(selector).focus();
    let destination = "alerts";
    let failAttempts = true;
    let firstCount = 1;
    let pending: Promise<void> | undefined;
    let attemptRequests = 0;
    let shifted = false;
    let delivery = "failed";
    let attemptsMade = 1;
    const incidents = elevenIncidents();
    const parent = incidents[0]!;
    parent.check_id = "reassigned";
    const ids = incidents.map((_, index) => 7 + index);
    const attempt = { ...result, duration_ms: 0, notification_id: 7, outcome: "interrupted" };
    const latest = { ...attempt, id: 3, attempt_number: 2, attempted_at_ms: 2000 };
    const earliest = { ...attempt, id: 1, attempt_number: 1, attempted_at_ms: 1000 };
    const validAttempts = () => page({ attempts: [latest, earliest] });
    let respond = validAttempts;
    const live = ui.start(incidentApi({
      "/api/v1/incidents": firingPage(incidents, "older"),
      "/api/v1/action-summaries": () => {
        const bucket = delivery === "in_flight" ? "pending" : delivery;
        const counts = {
          ...zeroCounts, automation_succeeded: 10, automation_uncertain: 1,
          ...(delivery === "sent" ? { sent: 11 } : { sent: 10, [bucket]: 1 }),
        };
        return jsonResponse({
          dry_run: false,
          summaries: incidents.map(({ id }) => ({ incident_id: id, counts: id === 4 ? counts : zeroCounts })),
        });
      },
      "/api/v1/notifications": () => {
        const order = shifted ? [...ids.slice(1), 7] : ids;
        return page({ notifications: order.map((id, i) => {
          const status = i < 10 ? "sent" : delivery;
          const count = i === 0 ? firstCount : i < 10 ? 1 : attemptsMade;
          return {
            ...notification, id, incident_id: 4, check_id: parent.check_id, destination: id === 8 ? "pager" : destination,
            status, created_at_ms: 2000, max_attempts: 2, attempt_count: shifted ? 2 : count,
            last_status_code: status === "pending" && attemptsMade ? 503 : null,
            next_attempt_at_ms: status === "pending" ? 3000 : null,
          };
        }) });
      },
      "/api/v1/notifications/7/attempts": async () => {
        attemptRequests++;
        if (pending) await pending;
        return failAttempts ? jsonResponse({}, 503) : respond();
      },
      "/api/v1/automations": () => page({ automations: incidents.map((_, i) => ({
        ...automation, check_id: parent.check_id, id: i + 1, incident_id: 4, automation: "wake-" + i,
        created_at_ms: 2000, status: i < 10 ? "succeeded" : "uncertain",
      })) }),
    }));

    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(attemptRequests).toBe(0);
    expect(host.textContent).toContain("Server attempt");
    parent.check_id = incident.check_id;
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(document.activeElement).toBe(ui.main.querySelector(selector));
    expect(get("#attempts-7", host).getAttribute("aria-expanded")).toBe("true");
    await nextTurn();
    expect(host.textContent).toContain("Server attempt");
    expect(host.textContent).toContain("Could not load attempts");
    expect(host.textContent).not.toContain("Obsolete attempt");
    const retry = () => get("#retry-7", host);
    destination = "reassigned";
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(host.textContent).not.toContain("reassigned");
    expect(host.textContent).toContain("Server attempt");
    destination = "alerts";
    const blocked = async () => {
      const calls = attemptRequests;
      failAttempts = false;
      retry().click();
      get("#attempts-7", host).click();
      await clickAndWait(get("#attempts-8", host));
      expect(attemptRequests).toBe(calls);
      expect(host.textContent).toContain("Server attempt");
      expect(get("#attempts-8", host).getAttribute("aria-expanded")).toBe("false");
      expect(retry().getAttribute("aria-disabled")).toBe("true");
      failAttempts = true;
    };
    const samePanel = retry();
    await blocked();
    for (const changed of [{ check_id: "other" }, { source: "remote" }, { opened_at_ms: 999 }]) {
      Object.assign(parent, changed);
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(retry()).toBe(samePanel);
      await blocked();
      Object.assign(parent, incident);
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
    }

    const delayedConflict = Promise.withResolvers<void>();
    pending = delayedConflict.promise;
    expect(retry().getAttribute("aria-disabled")).not.toBe("true");
    await clickAndWait(retry());
    parent.check_id = "other";
    await live.refresh();
    failAttempts = false;
    delayedConflict.resolve();
    await nextTurn();
    expect(host.textContent).toContain("Server attempt");
    expect(host.textContent).not.toContain("Loading attempts");
    pending = undefined;
    failAttempts = true;
    Object.assign(parent, incident);
    await live.refresh();
    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    expect(host.querySelector("#retry-7")).not.toBeNull();
    const restoredRetry = retry();
    firstCount = 3;
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(host.textContent).not.toContain("3 of 2");
    expect(retry()).toBe(restoredRetry);
    firstCount = 1;
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    retry().focus();
    const before = attemptRequests;
    for (firstCount of [2, 1]) {
      await live.refresh();
      await nextTurn();
      expect(document.activeElement).toBe(host.querySelector("#attempts-7"));
    }
    expect(attemptRequests).toBe(before + 2);
    await clickAndWait(retry());
    expect(host.textContent).toContain("Server attempt");
    expect(host.textContent).toContain("Could not load attempts");
    failAttempts = false;

    const malformed = {
      duplicate: () => page({ attempts: [{ ...latest, id: 1 }, earliest] }),
      ascending: () => page({ attempts: [latest, { ...earliest, id: 4 }] }),
      numbers: () => page({ attempts: [{ ...latest, attempt_number: 1 }, { ...earliest, attempt_number: 2 }] }),
      gap: () => page({ attempts: [{ ...latest, attempt_number: 3 }, earliest] }),
      outcome: () => page({ attempts: [{ ...latest, outcome: "unknown" }, earliest] }),
      cursor: () => page({ attempts: [latest, earliest] }, "more"),
    };
    for (const [fault, invalid] of Object.entries(malformed)) {
      respond = invalid;
      await clickAndWait(retry());
      expect(host.textContent, fault).toContain("Could not load attempts");
      expect(host.textContent, fault).toContain("Server attempt");
    }
    respond = validAttempts;
    await clickAndWait(retry());
    expectInterruptedAttempt(host);
    expect(host.textContent).not.toContain("Server attempt");
    expect(host.querySelector("#retry-7")).toBeNull();
    const attempts = get("#attempts-7", host);
    expect(attempts.textContent).toContain("Hide 1 of 2 attempts for alerts");
    expect(get("#attempts-8", host).textContent).toContain("Show 1 of 2 attempts for pager");
    attempts.click();
    expect(attempts.textContent).toContain("Show 1 of 2 attempts for alerts");
    attempts.click();
    expect(attempts.textContent).toContain("Hide 1 of 2 attempts for alerts");
    await nextTurn();
    expectInterruptedAttempt(host);
    expect(host.textContent).not.toContain("Server attempt");
    const scroller = get('[data-owner="attempt:7:1"]', host).closest<HTMLElement>(".table-scroll")!;
    expect(scroller.tabIndex).toBe(0);
    scroller.focus();
    scroller.scrollLeft = 121;
    firstCount = 2;
    await live.refresh();
    await nextTurn();
    expect(document.activeElement).toBe(scroller);
    expect(scroller.scrollLeft).toBe(121);
    expect(scroller.querySelector("tbody tr")?.getAttribute("data-owner")).toBe("attempt:7:1");
    const second = () => host.querySelector('[data-owner="attempt:7:2"]');
    expect(second()).not.toBeNull();

    const rollback = Promise.withResolvers<void>();
    pending = rollback.promise;
    failAttempts = true;
    firstCount = 1;
    await live.refresh();
    expect(second()).toBeNull();
    rollback.resolve();
    await nextTurn();
    pending = undefined;
    expect(second()).toBeNull();
    expect(host.querySelector('[data-owner="attempt:7:1"]')).not.toBeNull();
    expect(host.querySelector("#retry-7")).not.toBeNull();
    for (const key of ["incidents-firing", "notifications", "automations"]) {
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
      delivery = status;
      attemptsMade = count;
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(toggle().textContent).toBe(warning ? "Show more (1 needs attention)" : "Show more");
    }
    const search = ui.get("[name=check]");
    search.focus();
    shifted = true;
    await live.refresh();
    await nextTurn();
    expectInterruptedAttempt(host);
    expect(host.textContent).toContain("Could not load attempts");
    expect(get("#attempts-7", host).getAttribute("aria-expanded")).toBe("true");
    expect(get("#attempts-7", host).closest("[hidden]")).toBeNull();
    expect(toggle().textContent).toBe("Show less");
    expect(document.activeElement).toBe(search);
    toggle().click();
    parent.check_name = "Updated";
    await live.refresh();
    expect(get("#attempts-7", host).closest("[hidden]")).not.toBeNull();
    expect(toggle().textContent).toContain("needs attention");
    toggle().click();
    expect(get("#retry-7", host).closest("[hidden]")).toBeNull();

    const staleRetry = retry();
    const delayed = Promise.withResolvers<void>();
    pending = delayed.promise;
    await clickAndWait(staleRetry);
    const started = attemptRequests;
    shifted = false;
    destination = "reassigned";
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(host.textContent).toContain("interrupted");
    destination = "alerts";
    firstCount = 0;
    await live.refresh();
    expect(host.querySelector("#attempts-7")).toBeNull();
    firstCount = 1;
    await live.refresh();
    staleRetry.click();
    failAttempts = false;
    delayed.resolve();
    await nextTurn();
    expect(get("#attempts-7", host).getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
    expect(host.querySelector("#retry-7")).toBeNull();
    expect(attemptRequests).toBe(started);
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
