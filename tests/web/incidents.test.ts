// @vitest-environment happy-dom
import { describe, expect, it, setSystemTime } from "bun:test";
import { initDashboard } from "../../web/dashboard";
import { isIncident } from "../../web/incident";
import { initIncidents } from "../../web/incidents";
import { localTime } from "../../web/time";
import {
  action,
  automation,
  createDomHarness,
  evidenceFields,
  forbidden,
  incident,
  incidentFields,
  jsonResponse,
  notification,
  overviewPath,
  readinessPath,
  result,
  sampleDefaults,
  server,
  zeroCounts,
} from "./fixtures";

describe("Incidents dashboard", () => {
  it("shows clock differences for open and recovered incidents without clamping to zero", async () => {
    const ui = createDomHarness("incidents", "http://localhost/incidents?incident=1");
    const future = Date.now() + 60_000;
    const item = { ...incidentFields, id: 1, check_name: "Backup", opened_at_ms: future, last_evidence_at_ms: future };
    let recovered = false;
    const live = initIncidents(document, async input => {
      const url = new URL(String(input), window.location.href);
      const state = recovered ? "recovered" : "firing";
      const row = { ...item, state, recovered_at_ms: recovered ? future - 1000 : null };
      switch (url.pathname) {
        case "/api/v1/incidents":
          return jsonResponse({ incidents: url.searchParams.get("state") === state ? [row] : [], next_cursor: null });
        case "/api/v1/action-summaries":
          return jsonResponse({ dry_run: false, summaries: [{ incident_id: 1, counts: zeroCounts }] });
        default:
          return jsonResponse({ [url.pathname.split("/").at(-1)!]: [], next_cursor: null });
      }
    })!;
    try {
      for (recovered of [false, true]) {
        await live.refresh();
        expect(ui.live.textContent).toContain("Live");
        expect(ui.main.querySelector(".check-detail")?.textContent).toContain("Unavailable (clock difference)");
        expect(!!ui.main.querySelector("[data-opened]")).toBe(!recovered);
      }
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("requires incident recovery times to agree with state",()=>{
    const row={...incidentFields, id:1,check_name:"Backup",opened_at_ms:1,last_evidence_at_ms:2};
    for(const state of ["firing","recovered"]) {
      expect(isIncident({...row,state,recovered_at_ms:null})).toBe(state==="firing");
      expect(isIncident({...row,state,recovered_at_ms:2})).toBe(state==="recovered");
    }
  });

  it("keeps server content when an incident response is malformed", async () => {
    const ui = createDomHarness("incidents", "http://localhost/incidents?state=firing&check=backup");
    const host = ui.main.querySelector("[data-vigilo-incidents]")!;
    host.textContent = "Last known incidents";
    const unexpected: string[] = [];
    const invalid = [
      { recovered_at_ms: 2 }, { state: "recovered", recovered_at_ms: 1 }, { check_id: "other" },
      { opened_at_ms: "now" }, { check_name: "" }, { check_name: "x".repeat(129) },
      { suppressed_by: " " }, { silenced_by: "" }, { source: "" }, { reason: "" }, { detail: "" },
    ];
    let fields = invalid[0];
    const live = initIncidents(document, async (path) => {
      if (String(path) === "/api/v1/incidents?state=firing&check=backup") {
        return jsonResponse({ incidents: [{
          ...incidentFields, id: 1, state: "firing", check_name: "Backup", opened_at_ms: 1, last_evidence_at_ms: 1, ...fields,
        }], next_cursor: null });
      }
      if (String(path) !== "/api/v1/silences") unexpected.push(String(path));
      return jsonResponse({ silences: [] });
    })!;
    try {
      for (fields of invalid) {
        await live.refresh();
        expect(unexpected).toEqual([]);
        expect(host.textContent).toBe("Last known incidents");
        expect(ui.live.textContent).toContain("Disconnected");
      }
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("keeps incident detail, independent cursors and expanded attempts across refreshes", async () => {
    const ui = createDomHarness("incidents", "http://localhost/incidents");
    const requests: string[] = [];
    const now = 1797382800000;
    const incident = { ...incidentFields,
      id: 2, check_id: "backup", check_name: "Backup", source: "host", state: "firing",
      opened_at_ms: now, next_reminder_at_ms: now + 60_000, last_evidence_at_ms: now,
      reason: "future_code", detail: "<script>private evidence</script>", suppressed_by: "router", silenced_by: "deploy",
    };
    let conflict = "";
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
    const fetchFn = async (path: string, opts: RequestInit) => {
      requests.push(path);
      expect(opts.cache).toBe("no-store");
      expect(opts.credentials).toBe("same-origin");
      const { pathname, searchParams: q } = new URL(path, window.location.href);
      switch (pathname) {
        case "/api/v1/incidents": {
          if (incidentGate) await incidentGate;
          if (overlap) {
            if (q.get("state") === "firing") {
              await Promise.resolve();
              recoveredDuringRead = true;
              return jsonResponse({ incidents: [{ ...incident, id: 4 }, incident], next_cursor: null });
            }
            const recovered = {
              ...incident, id: 4, state: "recovered", recovered_at_ms: now,
              check_id: conflict === "check" ? "other" : incident.check_id,
              source: conflict === "source" ? "other" : incident.source,
              opened_at_ms: conflict === "opened" ? now - 1000 : now,
            };
            return jsonResponse({ incidents: recoveredDuringRead ? [recovered] : [], next_cursor: null });
          }
          const id = q.get("cursor") ? 1 : newest;
          return jsonResponse({
            incidents: q.get("state") === "recovered" ? [] : Array(duplicate === "incidents" ? 2 : 1).fill({ ...incident, id }),
            next_cursor: id > 1 ? "old+" : null,
          });
        }
        case "/api/v1/action-summaries":
          if (mode !== 200) return jsonResponse({}, mode);
          return jsonResponse({
            dry_run: true, summaries: (summaryIds ?? q.get("incidents")?.split(",") ?? []).map(id => ({
              incident_id: Number(id), counts: {
                ...zeroCounts, failed: omitFailure && id === "4" ? undefined : 2, automation_succeeded: 1, automation_failed: 2, automation_uncertain: 1,
                automation_suppressed: 1, automation_dry_run: 1,
              },
            })),
          });
        case "/api/v1/silences":
          return jsonResponse({ next_cursor: null, silences: [
            { expired: false, id: "deploy", reason: "Planned window", checks: ["backup"], groups: [], starts_at_ms: 0, ends_at_ms: now, active: true },
            { expired: false, reason: null, id: conflict === "silence" ? "deploy" : "other", checks: [], groups: [], starts_at_ms: null, ends_at_ms: now, active: true },
          ] });
        case "/api/v1/incidents/2":
          return jsonResponse(incident);
        case "/api/v1/notifications":
          if (q.has("cursor")) return jsonResponse({ notifications: [], next_cursor: null });
          return jsonResponse({
            notifications: Array(duplicate === "notifications" ? 2 : 1).fill({
              ...notification, check_id: conflict === "notificationCheck" ? "other" : incident.check_id, incident_id: wrongOwner ? 99 : Number(q.get("incident")), id: 7, destination: "alerts", destination_kind: "ntfy", event_kind: "open",
              attempt_count: 2, max_attempts: 3, status: "failed", created_at_ms: now,
            }),
            next_cursor: duplicate === "notifications" ? null : "n/1",
          });
        case "/api/v1/notifications/7/attempts":
          if (delayAttempts) {
            delayedAttempt = opts.signal!;
            await new Promise(resolve => delayedAttempt!.addEventListener("abort", resolve));
            return jsonResponse({}, 403);
          }
          if (mode !== 200) return jsonResponse({}, mode);
          return jsonResponse({ next_cursor: null, attempts: [
            { ...result, id: 8, notification_id: wrongOwner ? 99 : 7, attempt_number: 3, attempted_at_ms: now + 200, outcome: "sent", detail: "newer-attempt", duration_ms: 10 },
            { ...result, id: 2, notification_id: wrongOwner ? 99 : 7, attempt_number: 2, attempted_at_ms: now + 100, outcome: "retryable_error", status_code: 502, detail: "HTTP 502", duration_ms: 15 },
            { ...result, id: 1, notification_id: wrongOwner ? 99 : 7, attempt_number: 1, attempted_at_ms: now, outcome: "interrupted", duration_ms: 0 },
          ] });
        case "/api/v1/automations":
          return jsonResponse({
            automations: ["succeeded", "failed", "uncertain", "suppressed", "dry_run"].map((status,i) => ({
              ...automation, check_id: conflict === "automationCheck" ? "other" : incident.check_id, id: i+1, incident_id: Number(q.get("incident")), automation: conflict === "automation" ? "wake" : "wake-" + status, kind: "http_get", status, created_at_ms: now,
            })),
            next_cursor: "a+1",
          });
        default:
          if (pathname.endsWith("/transitions")) return jsonResponse({ next_cursor: null, transitions: [
            { ...incident, id: 100, check_id: conflict === "transitionCheck" ? "other" : incident.check_id, source: conflict === "transition" ? "other" : incident.source, incident_id: Number(pathname.split("/")[4]), occurred_at_ms: now, from_state: "pending", to_state: "firing" },
            { ...incident, id: 99, incident_id: Number(pathname.split("/")[4]), occurred_at_ms: now - 500, from_state: "unknown", to_state: "pending" },
            ...Array.from({ length: olderTransitions ? 9 : 0 }, (_, i) => ({
              ...incident, id: 98-i, incident_id: 2, occurred_at_ms: now - 1000 - i, from_state: "unknown", to_state: "pending",
            })),
          ] });
          throw new Error("unexpected request " + path);
      }
    };
    const live = initIncidents(document, fetchFn as typeof fetch)!;
    try {
      await Bun.sleep(0);
      expect(ui.live.textContent).toContain("Live");
      expect(requests).toHaveLength(7);
      expect(requests).toContain("/api/v1/action-summaries?incidents=2%2C4");
      expect(ui.main.querySelectorAll("#incident-4")).toHaveLength(1);
      const opened = () => ui.main.querySelector<HTMLElement>("#opened-2")!;
      opened().focus();
      opened().click();
      expect(opened().closest("details")?.open).toBe(true);
      expect(opened().nextElementSibling?.textContent).toBe(localTime(now));
      expect(ui.main.querySelector("#opened-4")?.closest("details")?.open).toBe(false);
      await live.refresh();
      expect(opened().closest("details")?.open).toBe(true);
      expect(document.activeElement).toBe(opened());
      opened().click();
      expect(ui.main.querySelector("#incident-detail")?.textContent).toStartWith("#2 ");
      expect(ui.main.querySelector("#notifications")?.textContent).toBe("Notifications");
      olderTransitions = true;
      await live.refresh();
      const steps = ui.main.querySelectorAll(".timeline li:not([hidden])");
      expect(steps).toHaveLength(10);
      expect(steps[9].textContent).toContain("Pending → Open");
      // Keep the live duration stable across full-panel comparisons.
      setSystemTime(now + 1_000);
      olderTransitions = false;
      await live.refresh();
      const original = ui.main.textContent;
      expect(original.match(/2 failed/g)).toHaveLength(2);
      const detail = ui.main.querySelector("#incident-detail")!;
      for (conflict of ["transitionCheck", "notificationCheck", "automationCheck", "automation", "silence", "transition", "check", "source", "opened"]) {
        await live.refresh();
        expect(ui.live.textContent, conflict).toContain("Disconnected");
        expect(ui.main.querySelector("#incident-detail")).toBe(detail);
        expect(ui.main.textContent).toBe(original);
      }
      conflict = "";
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
      expect(ui.main.querySelector(".timeline time")?.textContent).toBe(localTime(now - 500));
      expect(text.indexOf("Unknown → Pending")).toBeLessThan(text.indexOf("Pending → Open"));
      expect(ui.main.querySelector("script")).toBeNull();

      wrongOwner = true;
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.textContent).toBe(text);
      wrongOwner = false;
      await live.refresh();
      const pause = ui.live.querySelector("button")!;
      pause.click();
      newest = 3;
      const beforeExpand = requests.length;
      const attempts = ui.main.querySelector("#attempts-7")!;
      attempts.focus();
      attempts.click();
      await Bun.sleep(0);
      expect(document.activeElement).toBe(ui.main.querySelector("#attempts-7"));
      expect(ui.main.querySelector('[data-owner="attempt:7:1"] td:nth-child(4)')?.textContent).toBe("interrupted");
      const attemptTime = ui.main.querySelector(`time[datetime="${new Date(now + 100).toISOString()}"]`);
      expect(attemptTime?.textContent).toBe(localTime(now + 100));
      expect(ui.main.textContent.match(/HTTP 502/g)).toHaveLength(1);
      expect(requests.slice(beforeExpand)).toEqual(["/api/v1/notifications/7/attempts"]);
      expect(ui.main.querySelector("#incident-3")).toBeNull();
      expect(ui.main.textContent).not.toContain("newer-attempt");
      ui.triggerPopState("/incidents#main-content");
      ui.triggerPopState("/incidents");
      await Bun.sleep(0);
      expect(requests).toHaveLength(beforeExpand + 1);
      expect(ui.main.querySelector("#incident-detail")?.textContent).toStartWith("#2 ");
      expect(ui.main.querySelector("#notifications")?.textContent).toBe("Notifications");
      expect(ui.main.querySelector('[data-owner="attempt:7:1"] td:nth-child(4)')?.textContent).toBe("interrupted");
      mode = 503;
      attempts.click();
      expect(requests).toHaveLength(beforeExpand + 1);
      expect(ui.main.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
      expect(attempts.getAttribute("aria-expanded")).toBe("false");
      attempts.click();
      await Bun.sleep(0);
      expect(ui.main.querySelector("#retry-7")?.textContent).toContain("Retry loading attempts");
      attempts.click();
      mode = 200;
      wrongOwner = true;
      attempts.click();
      await Bun.sleep(0);
      expect(ui.main.querySelector("#retry-7")?.textContent).toContain("Retry loading attempts");
      expect(ui.main.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
      attempts.click();
      wrongOwner = false;
      attempts.click();
      await Bun.sleep(0);
      pause.click();
      await Bun.sleep(0);
      expect(ui.main.querySelector("#incident-detail")?.textContent).toStartWith("#2 ");
      expect(ui.main.querySelector("#notifications")?.textContent).toBe("Notifications");
      expect(ui.main.querySelector('[data-owner="attempt:7:1"] td:nth-child(4)')?.textContent).toBe("interrupted");
      expect(ui.main.querySelector("#incident-3")).not.toBeNull();
      summaryIds = [];
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.textContent).not.toContain("No incidents on this page.");
      summaryIds = undefined;
      await live.refresh();
      const refreshedAttempts = ui.main.querySelector<HTMLButtonElement>("#attempts-7")!;
      refreshedAttempts.focus();
      for (duplicate of ["incidents", "notifications"] as const) {
        await live.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(document.activeElement).toBe(refreshedAttempts);
        expect(refreshedAttempts.getAttribute("aria-expanded")).toBe("true");
        expect(ui.main.querySelector('[data-owner="attempt:7:1"] td:nth-child(4)')?.textContent).toBe("interrupted");
      }
      duplicate = undefined;
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      refreshedAttempts.click();
      delayAttempts = true;
      refreshedAttempts.click();
      expect(delayedAttempt?.aborted).toBe(false);
      ui.main.querySelector("#older-notifications")!.click();
      expect(delayedAttempt?.aborted).toBe(true);
      delayAttempts = false;
      await Bun.sleep(0);
      expect(ui.live.textContent).toContain("Live");
      ui.main.querySelector("#older-automations")!.click();
      await Bun.sleep(0);
      expect(window.location.href).toContain("notif_cursor=n%2F1");
      expect(window.location.href).toContain("automation_cursor=a%2B1");
      expect(requests).toContain("/api/v1/notifications?incident=2&cursor=n%2F1");
      expect(ui.main.textContent).toContain("No older notifications recorded.");
      ui.main.querySelector("#latest-notifications")!.click();
      await Bun.sleep(0);
      expect(window.location.href).not.toContain("notif_cursor");
      expect(window.location.href).toContain("automation_cursor=a%2B1");
      expect(ui.main.querySelector("#attempts-7")).not.toBeNull();
      ui.main.querySelector("#older-firing")!.click();
      await Bun.sleep(0);
      await live.refresh();
      expect(window.location.href).toContain("cursor=old%2B");
      expect(ui.main.querySelector("#incident-1")).not.toBeNull();
      ui.triggerPopState("/incidents?incident=2");
      await Bun.sleep(0);
      expect(ui.main.querySelector("#incident-detail")?.textContent).toStartWith("#2 ");
      expect(ui.main.querySelector("#notifications")?.textContent).toBe("Notifications");
      ui.main.querySelector("#incident-3")!.click();
      await Bun.sleep(0);
      expect(window.location.href).toContain("incident=3");
      expect(document.activeElement).toBe(ui.main.querySelector("#incident-detail"));

      ui.main.querySelector("[name=check]")!.value = "backup";
      ui.main.querySelector("[name=state]")!.value = "recovered";
      ui.main.querySelector("form")!.dispatchEvent(new Event("submit", {cancelable:true}));
      await Bun.sleep(0);
      expect(window.location.href).toContain("state=recovered&check=backup");
      expect(ui.main.textContent).toContain("No incidents recorded.");
      ui.triggerPopState("/incidents?incident=2");
      await Bun.sleep(0);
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
      await Bun.sleep(0);
      expect(ui.live.textContent).toContain("Live");
      ui.main.querySelector("#incident-3")!.click();
      pause.click();
      await Bun.sleep(0);
      expect(window.location.href).toContain("incident=3");
      expect(ui.main.textContent).not.toContain("private evidence");
      expect(ui.main.textContent).toContain("Refresh to retry");
      mode = 503;
      ui.triggerPopState("/incidents?incident=2");
      await Bun.sleep(0);
      expect(ui.main.textContent).toContain("Refresh to retry");
      expect(ui.main.textContent).not.toContain("private evidence");
      mode = 200;
      let release!: () => void;
      incidentGate = new Promise(resolve => release = resolve);
      const retry = live.refresh();
      // Recompute the live indicator while the paused view has a manual request in flight.
      ui.setVisibility("visible");
      expect(ui.main.querySelector(".skeleton")).not.toBeNull();
      expect(ui.main.textContent).not.toContain("Refresh to retry");
      release();
      await retry;
      expect(ui.main.querySelector("#incident-detail")?.textContent).toStartWith("#2 ");
      expect(ui.main.querySelector("#notifications")?.textContent).toBe("Notifications");
      incidentGate = new Promise(resolve => release = resolve);
      ui.triggerPopState("/incidents?incident=3");
      ui.setVisibility("visible");
      expect(ui.main.querySelector(".skeleton")).not.toBeNull();
      expect(ui.main.textContent).not.toContain("Refresh to retry");
      release();
      incidentGate = undefined;
      await Bun.sleep(0);
      expect(ui.main.querySelector("#incident-detail")?.textContent).toStartWith("#3 ");
      expect(ui.main.querySelector("#notifications")?.textContent).toBe("Notifications");
      const pausedCount = requests.length;
      ui.setVisibility("hidden");
      ui.setVisibility("visible");
      expect(requests).toHaveLength(pausedCount);
      mode = 503;
      await live.refresh();
      expect(ui.live.textContent).toContain("Paused");
      expect(ui.banner.textContent).toContain("Refresh failed");
      expect(ui.main.querySelector("#incident-detail")?.textContent).toStartWith("#3 ");
      expect(ui.main.querySelector("#notifications")?.textContent).toBe("Notifications");
      mode = 200;
      await live.refresh();
      expect(ui.banner.hidden).toBe(true);
      expect(ui.announce.textContent).toContain("Live updates paused");
      expect(ui.live.textContent).toContain("Paused");
      pause.click();
      await Bun.sleep(0);
      mode = 403;
      await live.refresh();
      expect(ui.main.textContent).toBe("Incidents");
      expect(ui.live.textContent).toContain("Sign in required");
      const count = requests.length;
      await live.refresh();
      expect(requests).toHaveLength(count);
    } finally {
      setSystemTime();
      live.destroy();
      ui.restoreGlobal();
    }
  });

  for (const evidence of ["transition", "notification", "superseded opening", "queued automation"]) {
    it("retries a filtered firing list when recovery appears in a " + evidence, async () => {
      const ui = createDomHarness("incidents", "http://localhost/incidents?state=firing&incident=4");
      const row = { ...incidentFields, id: 4, check_name: "Backup", opened_at_ms: 1000, last_evidence_at_ms: 2000 };
      let reads = 0;
      let persistent = false;
      const fetchFn = async (path: string) => {
        switch (new URL(path, window.location.href).pathname) {
          case "/api/v1/incidents":
            reads++;
            return jsonResponse({ next_cursor: null, incidents: reads === 1 || persistent ? [{ ...row, state: "firing" }] : [] });
          case "/api/v1/action-summaries": {
            const counts = evidence === "queued automation" ? { automation_abandoned: 1 }
              : evidence === "transition" ? {} : { suppressed: 1 };
            return jsonResponse({ dry_run: false, next_cursor: null, summaries: reads === 1 || persistent ? [{ incident_id: 4, counts: { ...zeroCounts, ...counts } }] : [] });
          }
          case "/api/v1/incidents/4":
            return jsonResponse({ ...row, state: "recovered", recovered_at_ms: 2000 });
          case "/api/v1/incidents/4/transitions":
            return jsonResponse({ next_cursor: null, transitions: evidence === "transition" ? [
              { ...evidenceFields, check_id: "backup", id: 1, incident_id: 4, from_state: "firing", to_state: "recovered", occurred_at_ms: 2000 },
            ] : [] });
          case "/api/v1/notifications":
            return jsonResponse({ next_cursor: null, notifications: evidence === "notification" || evidence === "superseded opening" ? [{
              ...notification, incident_id: 4, id: 7, event_kind: evidence === "notification" ? "recover" : "open", status: "suppressed",
              suppression_reason: evidence === "notification" ? "silence" : "superseded",
              created_at_ms: 2000, attempt_count: 0, max_attempts: 1,
            }] : [] });
          case "/api/v1/automations":
            return jsonResponse({ next_cursor: null, automations: evidence === "queued automation" ? [
              { ...automation, incident_id: 4, automation: "wake", status: "abandoned", created_at_ms: 1000, detail: "incident recovered before execution" },
            ] : [] });
          default:
            return jsonResponse({ dry_run: false, next_cursor: null, summaries: [], automations: [], silences: [] });
        }
      };
      const live = initIncidents(document, fetchFn as typeof fetch)!;
      try {
        await Bun.sleep(0);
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
      } finally {
        live.destroy();
        ui.restoreGlobal();
      }
    });
  }

  for (const replaced of [false, true]) {
    it("rechecks the reminder deadline after " + (replaced ? "supersession" : "dispatch"), async () => {
      const ui = createDomHarness("incidents", "http://localhost/incidents?state=firing");
      let deadline = 2000;
      let reads = 0;
      const row = () => ({ ...incidentFields, id: 4, check_name: "Backup", state: "firing", opened_at_ms: 500,
        last_evidence_at_ms: 1000, next_reminder_at_ms: deadline });
      const fetchFn = async (path: string) => {
        switch (new URL(path, window.location.href).pathname) {
          case "/api/v1/incidents":
            reads++;
            return jsonResponse({ next_cursor: null, incidents: [row()] });
          case "/api/v1/incidents/4":
            return jsonResponse(row());
          case "/api/v1/action-summaries":
            return jsonResponse({ dry_run: false, next_cursor: null, summaries: [{ incident_id: 4, counts: { ...zeroCounts, suppressed: 1 } }] });
          case "/api/v1/notifications":
            deadline = 3000;
            return jsonResponse({ next_cursor: null, notifications: [{
              ...notification, incident_id: 4, id: 7, event_kind: "reminder", status: "suppressed", created_at_ms: replaced ? 1000 : 2000,
              suppression_reason: replaced ? "superseded" : "silence", attempt_count: 0, max_attempts: 1,
            }] });
          default:
            return jsonResponse({ next_cursor: null, silences: [], transitions: [], automations: [] });
        }
      };
      const live = initIncidents(document, fetchFn as typeof fetch)!;
      try {
        await Bun.sleep(0);
        expect(reads).toBe(2);
        expect(ui.main.textContent).toContain("Next reminder" + localTime(3000));
        expect(ui.main.textContent).not.toContain("Next reminder" + localTime(2000));
        await live.refresh();
        expect(reads).toBe(3);
        expect(ui.live.textContent).toContain("Live");
      } finally {
        live.destroy();
        ui.restoreGlobal();
      }
    });
  }

  for (const cause of ["restart", "recovery"]) {
    it("rechecks an off-list pinned incident when an automation is abandoned on " + cause, async () => {
      const ui = createDomHarness("incidents", "http://localhost/incidents?state=firing&incident=4&transition_cursor=old");
      let recovered = false;
      let reads = 0;
      const fetchFn = async (path: string) => {
        switch (new URL(path, window.location.href).pathname) {
          case "/api/v1/incidents":
            reads++;
            return jsonResponse({ next_cursor: null, incidents: [] });
          case "/api/v1/incidents/4":
            return jsonResponse({ ...incidentFields, id: 4, check_name: "Backup", opened_at_ms: 1000, last_evidence_at_ms: 2000,
              state: recovered ? "recovered" : "firing", recovered_at_ms: recovered ? 2000 : null });
          case "/api/v1/automations":
            recovered = cause === "recovery";
            return jsonResponse({ next_cursor: null, automations: [{
              ...automation, incident_id: 4, automation: "wake", status: "abandoned", created_at_ms: 1000,
              detail: recovered ? "incident recovered before execution" : "server restarted",
            }] });
          default:
            return jsonResponse({ next_cursor: null, transitions: [], notifications: [], silences: [], dry_run: false, summaries: [] });
        }
      };
      const live = initIncidents(document, fetchFn as typeof fetch)!;
      try {
        await Bun.sleep(0);
        expect(ui.main.textContent).toContain("Abandoned");
        if (cause === "restart") {
          expect(reads).toBe(1);
          expect(ui.main.textContent).toContain("Open");
          expect(ui.main.textContent).toContain("server restarted");
        } else {
          expect(reads).toBe(2);
          expect(ui.main.textContent).toContain("Recovered");
          expect(ui.main.textContent).toContain("incident recovered before execution");
        }
      } finally {
        live.destroy();
        ui.restoreGlobal();
      }
    });
  }

  it("retries when selected action totals and detail disagree in either read order", async () => {
    const ui = createDomHarness("incidents", "http://localhost/incidents?state=firing");
    let reads = 0;
    let staleSummary = true;
    let automationFailed = false;
    let staleAutomation = false;
    let missingNotification = false;
    let olderNotifications = false;
    let sent = 1;
    const fetchFn = async (path: string) => {
      switch (new URL(path, window.location.href).pathname) {
        case "/api/v1/incidents":
          reads++;
          return jsonResponse({ next_cursor: null, incidents: [
            { ...incidentFields, id: 1, state: "firing", check_name: "Backup", opened_at_ms: 1000, last_evidence_at_ms: 1000 },
          ] });
        case "/api/v1/action-summaries": {
          const counts = {
            ...zeroCounts,
            [staleSummary ? "pending" : "sent"]: sent,
            ...(sent < 0 ? { failed: 2 } : {}),
            [automationFailed ? "automation_failed" : "automation_pending"]: 1,
          };
          staleSummary = false;
          if (olderNotifications) sent = 2;
          return jsonResponse({ dry_run: false, next_cursor: null, summaries: [{ incident_id: 1, counts }] });
        }
        case "/api/v1/notifications":
          if (missingNotification) {
            missingNotification = false;
            return jsonResponse({ next_cursor: null, notifications: [] });
          }
          return jsonResponse({ notifications: [
            { ...notification, incident_id: 1, id: 2, status: "sent", created_at_ms: 1000, attempt_count: 1, max_attempts: 1 },
          ], next_cursor: olderNotifications ? "older" : null });
        case "/api/v1/automations": {
          const status = automationFailed && !staleAutomation ? "failed" : "in_flight";
          staleAutomation = false;
          return jsonResponse({ next_cursor: null, automations: [{ ...automation, incident_id: 1, automation: "wake", status, created_at_ms: 1000 }] });
        }
        default:
          return jsonResponse({ next_cursor: null, silences: [], transitions: [] });
      }
    };
    const live = initIncidents(document, fetchFn as typeof fetch)!;
    try {
      await Bun.sleep(0);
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
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  for (const denied of [401, 403]) {
    it("clears incident evidence when expanding an attempt returns " + denied, async () => {
      const ui = createDomHarness("incidents", "http://localhost/incidents?incident=1");
      let attemptReads = 0;
      const fetchFn = async (path: string) => {
        const url = new URL(path, window.location.href);
        switch (url.pathname) {
          case "/api/v1/incidents":
            return jsonResponse({ next_cursor: null, incidents: url.searchParams.get("state") === "firing" ? [{
              ...incidentFields, id: 1, state: "firing", check_name: "private", opened_at_ms: 1000, last_evidence_at_ms: 1000,
            }] : [] });
          case "/api/v1/action-summaries":
            return jsonResponse({ dry_run: false, next_cursor: null, summaries: [{ incident_id: 1, counts: { ...zeroCounts, failed: 1 } }] });
          case "/api/v1/notifications":
            return jsonResponse({ next_cursor: null, notifications: [{ ...notification, incident_id: 1, id: 9, status: "failed", attempt_count: 1, max_attempts: 1, created_at_ms: 1000 }] });
          case "/api/v1/notifications/9/attempts":
            attemptReads++;
            return new Response(null, { status: denied });
          default:
            return jsonResponse({ next_cursor: null, transitions: [], automations: [], silences: [] });
        }
      };
      const live = initIncidents(document, fetchFn as typeof fetch)!;
      try {
        await Bun.sleep(0);
        expect(ui.main.textContent).toContain("private");
        expect(attemptReads).toBe(0);
        ui.main.querySelector("#attempts-9")!.click();
        await Bun.sleep(0);
        expect(attemptReads).toBe(1);
        expect(ui.main.textContent).toBe("Incidents");
        expect(ui.live.textContent).toContain("Sign in required");
      } finally {
        live.destroy();
        ui.restoreGlobal();
      }
    });
  }

  it.each(["list", "detail", "notification"])("does not carry repeated %s text to later evidence", async kind => {
    const ui = createDomHarness("incidents", "http://localhost/incidents?incident=4");
    const row = { ...incident, detail: "Repeated error" };
    let count = 1;
    const live = initIncidents(document, async input => {
      const url = new URL(String(input), window.location.href);
      switch (url.pathname) {
        case "/api/v1/incidents":
          return jsonResponse({ incidents: url.searchParams.get("state") === "firing" ? [row] : [], next_cursor: null });
        case "/api/v1/action-summaries":
          return jsonResponse({ dry_run: false, summaries: [{ incident_id: 4, counts: { ...zeroCounts, failed: 1 } }] });
        case "/api/v1/notifications":
          return jsonResponse({ next_cursor: null, notifications: [{ ...notification, incident_id: 4, id: 7,
            status: "failed", attempt_count: count, max_attempts: 2, created_at_ms: 2000, last_error: "Repeated error" }] });
        default: return jsonResponse({ [url.pathname.split("/").at(-1)!]: [], next_cursor: null });
      }
    })!;
    const selection = document.getSelection()!;
    try {
      await live.refresh();
      const selector = kind === "list" ? '[data-owner="incident:4"] [data-field="reason"]'
        : kind === "detail" ? '[data-owner="detail:4"] [data-field="detail"]' : '[data-owner="notification:7"] [data-field="detail"]';
      const range = document.createRange();
      range.selectNodeContents(ui.main.querySelector(selector)!);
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
      expect(ui.main.querySelector(selector)?.textContent).toBe(text);
      expect(selection.toString()).toBe("");
    } finally {
      selection.removeAllRanges();
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("refreshes paused duration and retains only visible expanded timestamps", async () => {
    const ui = createDomHarness("incidents", "http://localhost/incidents?incident=4");
    const rows = Array.from({ length: 11 }, (_, i) => ({ ...incident, id: i + 4 }));
    setSystemTime(11_000);
    const live = initIncidents(document, async input => {
      const url = new URL(String(input), window.location.href);
      switch (url.pathname) {
        case "/api/v1/incidents":
          return jsonResponse({ incidents: url.searchParams.get("state") === "firing" ? rows : [], next_cursor: null });
        case "/api/v1/action-summaries":
          return jsonResponse({ dry_run: false, summaries: rows.map(({ id }) => ({ incident_id: id, counts: zeroCounts })) });
        default:
          return jsonResponse({ [url.pathname.split("/").at(-1)!]: [], next_cursor: null });
      }
    })!;
    try {
      await live.refresh();
      const duration = () => ui.main.querySelector("[data-opened]")?.textContent;
      expect(duration()).toBe("10s");
      ui.live.querySelector<HTMLButtonElement>("[aria-pressed]")!.click();
      setSystemTime(191_000);
      expect(duration()).toBe("10s");
      await live.refresh();
      expect(duration()).toBe("3m10s");
      const opened = () => ui.main.querySelector<HTMLElement>("#opened-13")!;
      opened().click();
      ui.main.querySelector<HTMLInputElement>("[name=check]")!.focus();
      rows.unshift(rows.pop()!);
      await live.refresh();
      expect(opened().closest("details")?.open).toBe(true);
      expect(opened().closest("[hidden]")).toBeNull();
      ui.main.querySelector<HTMLButtonElement>("#more-incidents-firing")!.click();
      rows[0].check_name = "New name";
      await live.refresh();
      expect(opened().closest("[hidden]")).not.toBeNull();
    } finally {
      setSystemTime();
      live.destroy();
      ui.restoreGlobal();
    }
  });


  it.each(["#attempts-7", "#incident-4", "#older-firing", "[name=check]"])(
    "preserves %s during takeover and flags exceptions beyond the first ten rows", async selector => {
    const ui = createDomHarness("incidents", "http://localhost/incidents?incident=4");
    const host = ui.main.querySelector("[data-vigilo-incidents]")!;
    host.innerHTML = '<article data-owner="notification:7" data-notification="4:alerts:ntfy:open:2000:2"><details open><summary id="attempts-7" tabindex="0">1/2</summary><div id="history-7" class="table-scroll" tabindex="0"><table><tr data-owner="attempt:7:2"><td>Obsolete attempt</td></tr><tr data-owner="attempt:7:1"><td>Server attempt</td></tr></table></div></details></article>';
    let destination = "alerts";
    let failAttempts = true;
    let firstCount = 1;
    let malformed = "";
    let pending: Promise<void> | undefined;
    let attemptRequests = 0;
    host.insertAdjacentHTML("beforeend", '<a id="incident-4" data-parent="4:backup:host:1000" href="?incident=4">4</a><a id="older-firing" href="?cursor=old">Older</a>');
    ui.main.querySelector<HTMLElement>(selector)!.focus();
    let shifted = false;
    let delivery = "failed";
    let attemptsMade = 1;
    const incidents = Array.from({ length: 11 }, (_, i) => ({ ...incident, id: i + 4 }));
    const parent = incidents[0]!;
    parent.check_id = "reassigned";
    const live = initIncidents(document, async path => {
      const { pathname, searchParams: q } = new URL(String(path), window.location.href);
      switch (pathname) {
        case "/api/v1/incidents":
          return jsonResponse({ incidents: q.get("state") === "firing" ? incidents : [], next_cursor: "older" });
        case "/api/v1/action-summaries":
          return jsonResponse({ dry_run: false, summaries: incidents.map(({ id }) => ({
            incident_id: id, counts: id === 4
              ? { ...zeroCounts, sent: delivery === "sent" ? 11 : 10, failed: Number(delivery === "failed"),
                  pending: Number(delivery === "pending" || delivery === "in_flight"),
                  suppressed: Number(delivery === "suppressed"), dry_run: Number(delivery === "dry_run"),
                  automation_succeeded: 10, automation_uncertain: 1 }
              : zeroCounts,
          })) });
        case "/api/v1/silences": return jsonResponse({ silences: [], next_cursor: null });
        case "/api/v1/incidents/4/transitions": return jsonResponse({ transitions: [], next_cursor: null });
        case "/api/v1/notifications":
          return jsonResponse({ next_cursor: null, notifications: incidents.map((_, i) => ({
            ...notification, check_id: parent.check_id, destination: (shifted ? i === 0 : i === 1) ? "pager" : destination, incident_id: 4, id: shifted ? (i === 10 ? 7 : 8 + i) : 7 + i, created_at_ms: 2000,
            attempt_count: shifted ? 2 : i === 0 ? firstCount : i < 10 ? 1 : attemptsMade, max_attempts: 2, status: i < 10 ? "sent" : delivery,
            last_status_code: i === 10 && delivery === "pending" && attemptsMade ? 503 : null,
            next_attempt_at_ms: i === 10 && delivery === "pending" ? 3000 : null,
          })) });
        case "/api/v1/notifications/7/attempts":
          attemptRequests++;
          if (pending) await pending;
          if (failAttempts) return jsonResponse({}, 503);
          const attempts = [
            { ...result, id: 3, duration_ms: 0, notification_id: 7, attempt_number: 2, attempted_at_ms: 2000, outcome: "interrupted" },
            { ...result, id: 1, duration_ms: 0, notification_id: 7, attempt_number: 1, attempted_at_ms: 1000, outcome: "interrupted" },
          ];
          switch (malformed) {
            case "duplicate": attempts[0]!.id = 1; break;
            case "ascending": attempts[1]!.id = 4; break;
            case "numbers": attempts[0]!.attempt_number = 1; attempts[1]!.attempt_number = 2; break;
            case "gap": attempts[0]!.attempt_number = 3; break;
            case "outcome": attempts[0]!.outcome = "unknown"; break;
          }
          return jsonResponse({ attempts, next_cursor: malformed === "cursor" ? "more" : null });
        case "/api/v1/automations":
          return jsonResponse({ next_cursor: null, automations: incidents.map((_, i) => ({
            ...automation, check_id: parent.check_id, id: i+1, incident_id: 4, automation: "wake-" + i, created_at_ms: 2000,
            status: i < 10 ? "succeeded" : "uncertain",
          })) });
        default: throw new Error("unexpected request " + path);
      }
    })!;
    try {
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(attemptRequests).toBe(0);
      expect(host.textContent).toContain("Server attempt");
      parent.check_id = incident.check_id;
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(document.activeElement).toBe(ui.main.querySelector(selector));
      expect(host.querySelector("#attempts-7")?.getAttribute("aria-expanded")).toBe("true");
      await Bun.sleep(0);
      expect(host.textContent).toContain("Server attempt");
      expect(host.textContent).toContain("Could not load attempts");
      expect(host.textContent).not.toContain("Obsolete attempt");
      const retry = () => host.querySelector<HTMLButtonElement>("#retry-7")!;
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
        host.querySelector<HTMLButtonElement>("#attempts-7")!.click();
        host.querySelector<HTMLButtonElement>("#attempts-8")!.click();
        await Bun.sleep(0);
        expect(attemptRequests).toBe(calls);
        expect(host.textContent).toContain("Server attempt");
        expect(host.querySelector("#attempts-8")?.getAttribute("aria-expanded")).toBe("false");
        expect(retry().getAttribute("aria-disabled")).toBe("true");
        failAttempts = true;
      };
      const samePanel = retry();
      await blocked();
      for (const changed of [{check_id: "other"}, {source: "remote"}, {opened_at_ms: 999}]) {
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
      retry().click();
      await Bun.sleep(0);
      parent.check_id = "other";
      await live.refresh();
      failAttempts = false;
      delayedConflict.resolve();
      await Bun.sleep(0);
      expect(host.textContent).toContain("Server attempt");
      expect(host.textContent).not.toContain("Loading attempts");
      pending = undefined;
      failAttempts = true;
      Object.assign(parent, incident);
      await live.refresh();
      await Bun.sleep(0);
      expect(ui.live.textContent).toContain("Live");
      expect(retry()).not.toBeNull();
      const recovered = retry();
      firstCount = 3;
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(host.textContent).not.toContain("3 of 2");
      expect(retry()).toBe(recovered);
      firstCount = 1;
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      retry().focus();
      const before = attemptRequests;
      for (firstCount of [2, 1]) {
        await live.refresh();
        await Bun.sleep(0);
        expect(document.activeElement).toBe(host.querySelector("#attempts-7"));
      }
      expect(attemptRequests).toBe(before + 2);
      retry().click();
      await Bun.sleep(0);
      expect(host.textContent).toContain("Server attempt");
      expect(host.textContent).toContain("Could not load attempts");
      failAttempts = false;
      for (malformed of ["duplicate", "ascending", "numbers", "gap", "outcome", "cursor"]) {
        retry().click();
        await Bun.sleep(0);
        expect(host.textContent, malformed).toContain("Could not load attempts");
        expect(host.textContent, malformed).toContain("Server attempt");
      }
      malformed = "";
      retry().click();
      await Bun.sleep(0);
      expect(host.querySelector('[data-owner="attempt:7:1"] td:nth-child(4)')?.textContent).toBe("interrupted");
      expect(host.textContent).not.toContain("Server attempt");
      expect(retry()).toBeNull();
      const attempts = host.querySelector<HTMLButtonElement>("#attempts-7")!;
      expect(attempts.textContent).toContain("Hide 1 of 2 attempts for alerts");
      expect(host.querySelector("#attempts-8")?.textContent).toContain("Show 1 of 2 attempts for pager");
      attempts.click();
      expect(attempts.textContent).toContain("Show 1 of 2 attempts for alerts");
      attempts.click();
      expect(attempts.textContent).toContain("Hide 1 of 2 attempts for alerts");
      await Bun.sleep(0);
      expect(host.querySelector('[data-owner="attempt:7:1"] td:nth-child(4)')?.textContent).toBe("interrupted");
      expect(host.textContent).not.toContain("Server attempt");
      const scroller = host.querySelector('[data-owner="attempt:7:1"]')!.closest<HTMLElement>(".table-scroll")!;
      expect(scroller.tabIndex).toBe(0);
      scroller.focus();
      scroller.scrollLeft = 121;
      firstCount = 2;
      await live.refresh();
      await Bun.sleep(0);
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
      await Bun.sleep(0);
      pending = undefined;
      expect(second()).toBeNull();
      expect(host.querySelector('[data-owner="attempt:7:1"]')).not.toBeNull();
      expect(retry()).not.toBeNull();
      for (const key of ["incidents-firing", "notifications", "automations"]) {
        const button = host.querySelector<HTMLButtonElement>("#more-" + key)!;
        expect(button.textContent).toContain("1 needs attention");
        button.click();
        expect(host.querySelector('[data-list="' + key + '"] > [hidden]')).toBeNull();
      }
      const toggle = () => host.querySelector<HTMLButtonElement>("#more-notifications")!;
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
      const search = ui.main.querySelector<HTMLInputElement>("[name=check]")!;
      search.focus();
      shifted = true;
      await live.refresh();
      await Bun.sleep(0);
      expect(host.querySelector('[data-owner="attempt:7:1"] td:nth-child(4)')?.textContent).toBe("interrupted");
      expect(host.textContent).toContain("Could not load attempts");
      expect(host.querySelector("#attempts-7")?.getAttribute("aria-expanded")).toBe("true");
      expect(host.querySelector("#attempts-7")?.closest("[hidden]")).toBeNull();
      expect(toggle().textContent).toBe("Show less");
      expect(document.activeElement).toBe(search);
      toggle().click();
      incidents[0]!.check_name = "Updated";
      await live.refresh();
      expect(host.querySelector("#attempts-7")?.closest("[hidden]")).not.toBeNull();
      expect(toggle().textContent).toContain("needs attention");
      toggle().click();
      expect(host.querySelector("#retry-7")?.closest("[hidden]")).toBeNull();
      const staleRetry = retry();
      const delayed = Promise.withResolvers<void>();
      pending = delayed.promise;
      staleRetry.click();
      await Bun.sleep(0);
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
      await Bun.sleep(0);
      expect(host.querySelector("#attempts-7")?.getAttribute("aria-expanded")).toBe("false");
      expect(host.querySelector('[data-owner="attempt:7:1"]')).toBeNull();
      expect(retry()).toBeNull();
      expect(attemptRequests).toBe(started);
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("reveals a focused recovery past row ten without replaying disclosure clicks", async () => {
    const ui = createDomHarness("overview");
    const up = { ...sampleDefaults, source: "server", checked_at_ms: 10, duration_ms: 5, outcome: "up" };
    const checks = Array.from({ length: 11 }, (_, i) => ({
      id: "probe-" + (10 + i), name: "Shared name", kind: "tcp", group: null, link: null, stale: false, latest: up,
    }));
    let recovering = false;
    const live = initDashboard(document, async path => path === readinessPath ? forbidden() : jsonResponse(path === overviewPath
      ? { incidents: [], next_cursor: null }
      : { captured_at_ms: 10, server, checks: checks.map((item, i) => i === 10 && !recovering
        ? { ...item, latest: { ...up, outcome: "down", reason: "timeout" } } : item), agents: [] }))!;
    try {
      await live.refresh();
      const link = () => ui.main.querySelector<HTMLAnchorElement>('[data-check-id="probe-20"] a')!;
      link().focus();
      let clicks = 0;
      ui.main.addEventListener("click", () => clicks++);
      recovering = true;
      await live.refresh();
      expect(document.activeElement).toBe(link());
      expect(link().closest("details")?.open).toBe(true);
      expect(link().closest("[hidden]")).toBeNull();
      expect(clicks).toBe(0);
      const less = ui.main.querySelector<HTMLButtonElement>(".show-more")!;
      less.click();
      await live.refresh();
      expect(link().closest("tr")?.hidden).toBe(true);
      expect(document.activeElement).toBe(less);
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });
});
