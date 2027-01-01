// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { isReadiness, type Readiness } from "../../web/readiness";
import {
  backup,
  createDomHarness,
  emptyIncidents,
  forbidden,
  jsonResponse,
  nextTurn,
  nextFrame,
  overviewPath,
  readinessPath,
  ready,
  server,
  statusPath,
} from "./fixtures";

describe("Readiness diagnostics", () => {
  const healthy = {
    ...ready, captured_at_ms: 3000, sampled_at_ms: 2900, active_probes: 1, last_evaluation_at_ms: null,
  } satisfies Readiness;
  const failed = {
    ...healthy, ready: false, storage: "failed", overdue_reports: null, actions: null,
  } satisfies Readiness;

  it("validates readiness invariants before rendering", () => {
    expect(isReadiness(ready)).toBe(true);
    expect(isReadiness({
      ...ready, ready: false, storage: "failed", overdue_reports: null, actions: null, overdue_probes: ["api", "web"],
    })).toBe(true);
    expect(isReadiness({
      ...ready, ready: false, storage: "stale", overdue_reports: 1,
      actions: { pending_notifications: 2, pending_automations: 1, last_attempt_at_ms: 1700000090000, last_attempt_outcome: "retryable_error" },
    })).toBe(true);
    expect(isReadiness({
      ready: true, captured_at_ms: 1700000100000, storage: "unused", sampled_at_ms: null,
      active_probes: 0, overdue_probes: [], last_evaluation_at_ms: null, evaluation_overdue: false,
      overdue_reports: null, dry_run: true, actions: null,
    })).toBe(true);

    for (const invalid of [
      null,
      { ...ready, extra: 1 },
      { ...ready, storage: "unknown" },
      { ...ready, ready: false },
      { ...ready, overdue_probes: ["api"] },
      { ...ready, ready: false, overdue_probes: ["web", "api"] },
      { ...ready, ready: false, overdue_probes: ["api", "api"] },
      { ...ready, ready: false, active_probes: 1, overdue_probes: ["api", "web"] },
      { ...ready, ready: false, overdue_probes: ["Bad ID"] },
      { ...ready, ready: false, last_evaluation_at_ms: null, evaluation_overdue: true },
      { ...ready, ready: false, storage: "failed", overdue_reports: 0, actions: null },
      { ...ready, ready: false, storage: "failed", overdue_reports: null },
      { ...ready, ready: true, storage: "failed", overdue_reports: null, actions: null },
      { ...ready, ready: true, storage: "stale" },
      { ...ready, ready: false, storage: "stale", actions: null },
      { ...ready, storage: "writable", sampled_at_ms: null },
      { ...ready, ready: true, storage: "unused", sampled_at_ms: 1, overdue_reports: null, actions: null, active_probes: 0, last_evaluation_at_ms: null },
      { ...ready, ready: false, storage: "unused", sampled_at_ms: null, overdue_reports: null, actions: null, active_probes: 0, last_evaluation_at_ms: null },
      { ...ready, actions: { ...ready.actions, pending_notifications: -1 } },
      { ...ready, actions: { ...ready.actions, last_attempt_at_ms: 1000 } },
      { ...ready, actions: { ...ready.actions, last_attempt_outcome: "sent" } },
      { ...ready, actions: { ...ready.actions, last_attempt_at_ms: 1000, last_attempt_outcome: "unknown" } },
      { ...ready, actions: { ...ready.actions, extra: true } },
    ]) {
      expect(isReadiness(invalid)).toBe(false);
    }
  });

  it("renders monitor diagnostics, preserves disclosures and selection, and moves focus on probe recovery", async () => {
    using ui = createDomHarness("overview");
    const status = { captured_at_ms: 1700000100000, checks: [], agents: [], server };
    let readiness: Readiness = ready;
    const handle = ui.start(async path => {
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      if (path === readinessPath) return jsonResponse(readiness);
      return jsonResponse(status);
    });
    const selection = document.getSelection()!;
    await handle.refresh();
    const details = () => ui.get<HTMLDetailsElement>("[data-vigilo-monitor] details");
    const summary = () => ui.get("#monitor-summary");
    expect(details().open).toBe(false);
    expect(summary().textContent).toContain("Ready");
    expect(summary().textContent).toContain("Storage writable · 2 active probes");

    readiness = {
      ...readiness,
      ready: false,
      captured_at_ms: 1700000105000,
      storage: "stale",
      overdue_probes: ["api", "web"],
      evaluation_overdue: true,
      overdue_reports: 2,
      dry_run: true,
      actions: {
        pending_notifications: 1,
        pending_automations: 2,
        last_attempt_at_ms: 1700000090000,
        last_attempt_outcome: "permanent_error",
      },
    };
    await handle.refresh();
    expect(details().open).toBe(true);
    expect(summary().textContent).toContain("Not ready");
    expect(summary().textContent).toContain("Dry run");
    expect(summary().textContent).toContain("Storage stale · 2 overdue probes · Report evaluation overdue · 2 overdue reports · 3 pending actions · Last delivery permanent error");
    expect(ui.get('[data-field="overdue-probes"]').textContent).toBe("2 api, web");
    const apiLink = ui.get<HTMLAnchorElement>('[data-focus="overdue:api"]');
    expect(apiLink.getAttribute("href")).toBe("/checks?check=api");
    expect(ui.main.querySelector('[data-focus="monitor-incidents"]')?.getAttribute("href")).toBe("/incidents");
    expect(ui.main.querySelector('[data-field="pending-actions"]')?.textContent).toBe("1 notification, 2 automations");
    expect(ui.main.querySelector('[data-field="last-attempt"]')?.textContent).toContain("Permanent error");

    // preserve expanded timestamp disclosure and text selection across a new captured_at_ms poll.
    const sampleStamp = ui.get("#monitor-sampled");
    sampleStamp.click();
    expect(sampleStamp.closest("details")?.open).toBe(true);
    selection.selectAllChildren(ui.get('[data-field="storage"]'));
    expect(selection.toString()).toBe("Stale");
    apiLink.focus();

    readiness = { ...readiness, captured_at_ms: 1700000110000 };
    await handle.refresh();
    expect(ui.get("#monitor-sampled").closest("details")?.open).toBe(true);
    expect(selection.toString()).toBe("Stale");
    expect(document.activeElement).toBe(ui.main.querySelector('[data-focus="overdue:api"]'));

    // preserve text selection inside the summary line across captured_at_ms-only refreshes.
    selection.selectAllChildren(ui.get(".monitor-summary"));
    const selectedSummary = selection.toString();
    expect(selectedSummary).toContain("Storage stale");
    readiness = { ...readiness, captured_at_ms: 1700000112000 };
    await handle.refresh();
    expect(selection.toString()).toBe(selectedSummary);
    apiLink.focus();

    // when the focused overdue probe recovers, focus moves safely to the monitor summary.
    readiness = {
      ...readiness,
      ready: true,
      captured_at_ms: 1700000115000,
      storage: "writable",
      overdue_probes: [],
      evaluation_overdue: false,
      overdue_reports: 0,
    };
    await handle.refresh();
    expect(ui.main.querySelector('[data-focus="overdue:api"]')).toBeNull();
    expect(document.activeElement).toBe(summary());

    // manual collapse is respected even when readiness fails again, while faults remain in summary.
    summary().click();
    details().open = false;
    readiness = {
      ...readiness,
      ready: false,
      captured_at_ms: 1700000120000,
      storage: "failed",
      overdue_reports: null,
      actions: null,
    };
    await handle.refresh();
    expect(details().open).toBe(false);
    expect(summary().textContent).toContain("Not ready");
    expect(summary().textContent).toContain("Storage failed");
  });

  it("updates monitor diagnostics during a storage outage when status and incidents return 503", async () => {
    using ui = createDomHarness("overview");
    const status = { captured_at_ms: 3000, checks: [backup], agents: [], server };
    let storageOutage = false;
    const handle = ui.start(async path => {
      if (path === readinessPath) {
        return jsonResponse(storageOutage ? { ...failed, captured_at_ms: 8000, sampled_at_ms: 7500 } : healthy);
      }
      if (storageOutage) return new Response("unavailable", { status: 503 });
      return jsonResponse(path === overviewPath ? emptyIncidents : status);
    });
    await handle.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.main.querySelector("[data-vigilo-monitor]")?.textContent).toContain("Ready");
    expect(ui.main.querySelector('[data-check-id="backup"]')).not.toBeNull();

    storageOutage = true;
    await handle.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.querySelector('[data-check-id="backup"]')).not.toBeNull();
    const monitor = ui.get("[data-vigilo-monitor]");
    expect(monitor.textContent).toContain("Not ready");
    expect(monitor.textContent).toContain("Storage failed");
    expect(monitor.querySelector('[data-field="overdue-reports"]')?.textContent).toBe("Unavailable");
    expect(monitor.querySelector('[data-field="pending-actions"]')?.textContent).toBe("Unavailable");
    expect(monitor.querySelector('[data-field="last-attempt"]')?.textContent).toBe("Unavailable");
  });

  it("rejects malformed readiness without replacing prior diagnostics and clears on 403 while staying live", async () => {
    using ui = createDomHarness("overview");
    const status = { captured_at_ms: 3000, checks: [backup], agents: [], server };
    let mode: "ok" | "malformed" | "forbidden" | "unauthorized" = "ok";
    const handle = ui.start(async path => {
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      if (path === statusPath) return jsonResponse(status);
      if (mode === "malformed") return jsonResponse({ ready: true, storage: "failed" });
      if (mode === "forbidden") return forbidden();
      if (mode === "unauthorized") return new Response("unauthorized", { status: 401 });
      return jsonResponse(healthy);
    });
    await handle.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.main.querySelector("[data-vigilo-monitor]")?.textContent).toContain("Storage writable");

    mode = "malformed";
    status.checks = [];
    await handle.refresh();
    expect(ui.live.textContent).toContain("Partial");
    expect(ui.banner.textContent).toContain("Monitor diagnostics may be out of date");
    expect(ui.announce.textContent).toBe(ui.banner.textContent);
    expect(ui.main.textContent).toContain("No checks configured.");
    expect(ui.main.querySelector("[data-vigilo-monitor]")?.textContent).toContain("Storage writable");

    mode = "ok";
    status.checks = [backup];
    await handle.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.banner.hidden).toBe(true);

    // 403 clears protected monitor diagnostics immediately while leaving Overview checks live.
    const summary = ui.get("#monitor-summary");
    summary.focus();
    summary.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    mode = "ok";
    void handle.refresh();
    await nextTurn();
    mode = "forbidden";
    void handle.refresh();
    await nextTurn();
    expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
    window.dispatchEvent(new Event("pointercancel"));
    await nextFrame();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
    expect(ui.main.querySelector('[data-check-id="backup"]')).not.toBeNull();
    expect(document.activeElement).toBe(ui.main.querySelector("#check-search"));

    // 401 on readiness also cancels pending refreshes before the pointer is released.
    ui.get("#check-search").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    mode = "ok";
    void handle.refresh();
    await nextTurn();
    expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
    mode = "unauthorized";
    await handle.refresh();
    expect(ui.live.textContent).toContain("Sign in required");
    expect(ui.main.textContent).toBe("");
    window.dispatchEvent(new Event("pointerup"));
    await nextFrame();
    expect(ui.main.textContent).toBe("");
  });

  it("clears denied diagnostics before a stalled refresh is paused and ignores obsolete denials", async () => {
    using ui = createDomHarness("overview");
    const status = { captured_at_ms: 3000, checks: [backup], agents: [], server };
    const stalled = Promise.withResolvers<Response>();
    const obsolete = Promise.withResolvers<Response>();
    let mode: "ok" | "stall" | "obsolete" = "ok";
    const handle = ui.start(async path => {
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      if (path === statusPath) return mode === "stall" ? stalled.promise : jsonResponse(status);
      if (mode === "obsolete") return obsolete.promise;
      return mode === "stall" ? forbidden() : jsonResponse(healthy);
    });
    await handle.refresh();
    mode = "obsolete";
    const old = handle.refresh();
    mode = "ok";
    await handle.refresh();
    obsolete.resolve(forbidden());
    await old;
    expect(ui.get("[data-vigilo-monitor]").textContent).toContain("Storage writable");

    mode = "stall";
    const poll = handle.refresh();
    await nextTurn();
    ui.get("button", ui.live).click();
    stalled.resolve(jsonResponse(status));
    await poll;
    expect(ui.live.textContent).toContain("Paused");
    expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
    expect(ui.main.querySelector('[data-check-id="backup"]')).not.toBeNull();
  });

  it("respects a collapsed server-rendered monitor when the first refresh is unready", async () => {
    using ui = createDomHarness("overview");
    ui.main.setAttribute("tabindex", "-1");
    ui.get("[data-vigilo-monitor]").innerHTML = `<details open><summary id="monitor-summary">Monitor Not ready</summary></details>`;
    const status = { captured_at_ms: 3000, checks: [], agents: [], server };
    const first = Promise.withResolvers<Response>();
    let firstDone = false;
    const handle = ui.start(async path => {
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      if (path === statusPath) return firstDone ? jsonResponse(status) : first.promise;
      return jsonResponse(failed);
    });
    const ssrDetails = ui.get<HTMLDetailsElement>("[data-vigilo-monitor] details");
    const ssrSummary = ui.get("#monitor-summary");
    ssrSummary.click();
    ssrDetails.open = false;
    firstDone = true;
    first.resolve(jsonResponse(status));
    await handle.refresh();
    expect(ui.main.querySelector<HTMLDetailsElement>("[data-vigilo-monitor] details")?.open).toBe(false);

  });

  it("moves focus from the server-rendered monitor to main on initial 403", async () => {
    using ui = createDomHarness("overview");
    ui.main.setAttribute("tabindex", "-1");
    ui.get("[data-vigilo-monitor]").innerHTML = `<details><summary id="monitor-summary">Monitor Ready</summary></details>`;
    ui.get("#monitor-summary").focus();
    const handle = ui.start(async path => {
      if (path === readinessPath) return forbidden();
      return new Response("unavailable", { status: 503 });
    });
    await handle.refresh();
    expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
    expect(document.activeElement).toBe(ui.main);
  });
});
