// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { initDashboard } from "../../web/dashboard";
import { isReadiness, type Readiness } from "../../web/readiness";
import {
  backup,
  createDomHarness,
  emptyIncidents,
  forbidden,
  jsonResponse,
  overviewPath,
  readinessPath,
  server,
  statusPath,
} from "./fixtures";

describe("Readiness diagnostics", () => {
  it("validates readiness invariants before rendering", () => {
    const base: Readiness = {
      ready: true,
      captured_at_ms: 1700000100000,
      storage: "writable",
      sampled_at_ms: 1700000099000,
      active_probes: 2,
      overdue_probes: [],
      last_evaluation_at_ms: 1700000099500,
      evaluation_overdue: false,
      overdue_reports: 0,
      dry_run: false,
      actions: {
        pending_notifications: 0,
        pending_automations: 0,
        last_attempt_at_ms: null,
        last_attempt_outcome: null,
      },
    };
    expect(isReadiness(base)).toBe(true);
    expect(isReadiness({
      ...base, ready: false, storage: "failed", overdue_reports: null, actions: null, overdue_probes: ["api", "web"],
    })).toBe(true);
    expect(isReadiness({
      ...base, ready: false, storage: "stale", overdue_reports: 1,
      actions: { pending_notifications: 2, pending_automations: 1, last_attempt_at_ms: 1700000090000, last_attempt_outcome: "retryable_error" },
    })).toBe(true);
    expect(isReadiness({
      ready: true, captured_at_ms: 1700000100000, storage: "unused", sampled_at_ms: null,
      active_probes: 0, overdue_probes: [], last_evaluation_at_ms: null, evaluation_overdue: false,
      overdue_reports: null, dry_run: true, actions: null,
    })).toBe(true);

    for (const invalid of [
      null,
      { ...base, extra: 1 },
      { ...base, storage: "unknown" },
      { ...base, ready: false },
      { ...base, overdue_probes: ["api"] },
      { ...base, ready: false, overdue_probes: ["web", "api"] },
      { ...base, ready: false, overdue_probes: ["api", "api"] },
      { ...base, ready: false, active_probes: 1, overdue_probes: ["api", "web"] },
      { ...base, ready: false, overdue_probes: ["Bad ID"] },
      { ...base, ready: false, last_evaluation_at_ms: null, evaluation_overdue: true },
      { ...base, ready: false, storage: "failed", overdue_reports: 0, actions: null },
      { ...base, ready: false, storage: "failed", overdue_reports: null },
      { ...base, ready: true, storage: "failed", overdue_reports: null, actions: null },
      { ...base, ready: true, storage: "stale" },
      { ...base, ready: false, storage: "stale", actions: null },
      { ...base, storage: "writable", sampled_at_ms: null },
      { ...base, ready: true, storage: "unused", sampled_at_ms: 1, overdue_reports: null, actions: null, active_probes: 0, last_evaluation_at_ms: null },
      { ...base, ready: false, storage: "unused", sampled_at_ms: null, overdue_reports: null, actions: null, active_probes: 0, last_evaluation_at_ms: null },
      { ...base, actions: { pending_notifications: -1, pending_automations: 0, last_attempt_at_ms: null, last_attempt_outcome: null } },
      { ...base, actions: { pending_notifications: 0, pending_automations: 0, last_attempt_at_ms: 1000, last_attempt_outcome: null } },
      { ...base, actions: { pending_notifications: 0, pending_automations: 0, last_attempt_at_ms: null, last_attempt_outcome: "sent" } },
      { ...base, actions: { pending_notifications: 0, pending_automations: 0, last_attempt_at_ms: 1000, last_attempt_outcome: "unknown" } },
      { ...base, actions: { ...base.actions!, extra: true } },
    ]) {
      expect(isReadiness(invalid)).toBe(false);
    }
  });

  it("renders monitor diagnostics, preserves disclosures and selection, and moves focus on probe recovery", async () => {
    const ui = createDomHarness("overview");
    const status = { captured_at_ms: 1700000100000, checks: [], agents: [], server };
    let readiness: Readiness = {
      ready: true,
      captured_at_ms: 1700000100000,
      storage: "writable",
      sampled_at_ms: 1700000099000,
      active_probes: 2,
      overdue_probes: [],
      last_evaluation_at_ms: 1700000099500,
      evaluation_overdue: false,
      overdue_reports: 0,
      dry_run: false,
      actions: { pending_notifications: 0, pending_automations: 0, last_attempt_at_ms: null, last_attempt_outcome: null },
    };
    const handle = initDashboard(document, async path => {
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      if (path === readinessPath) return jsonResponse(readiness);
      return jsonResponse(status);
    })!;
    const selection = document.getSelection()!;
    try {
      await handle.refresh();
      const details = () => ui.main.querySelector<HTMLDetailsElement>("[data-vigilo-monitor] details")!;
      const summary = () => ui.main.querySelector<HTMLElement>("#monitor-summary")!;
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
      const apiLink = ui.main.querySelector<HTMLAnchorElement>('[data-focus="overdue:api"]')!;
      expect(apiLink.getAttribute("href")).toBe("/checks?check=api");
      expect(ui.main.querySelector('[data-focus="monitor-incidents"]')?.getAttribute("href")).toBe("/incidents");
      expect(ui.main.querySelector('[data-field="pending-actions"]')?.textContent).toBe("1 notification, 2 automations");
      expect(ui.main.querySelector('[data-field="last-attempt"]')?.textContent).toContain("Permanent error");

      // Preserve expanded timestamp disclosure and text selection across a new captured_at_ms poll.
      const sampleStamp = ui.main.querySelector<HTMLElement>("#monitor-sampled")!;
      sampleStamp.click();
      expect(sampleStamp.closest("details")?.open).toBe(true);
      const storageField = ui.main.querySelector('[data-field="storage"]')!;
      const range = document.createRange();
      range.selectNodeContents(storageField);
      selection.removeAllRanges();
      selection.addRange(range);
      expect(selection.toString()).toBe("Stale");
      apiLink.focus();

      readiness = { ...readiness, captured_at_ms: 1700000110000 };
      await handle.refresh();
      expect(ui.main.querySelector<HTMLElement>("#monitor-sampled")?.closest("details")?.open).toBe(true);
      expect(selection.toString()).toBe("Stale");
      expect(document.activeElement).toBe(ui.main.querySelector('[data-focus="overdue:api"]'));

      // Preserve text selection inside the summary line across captured_at_ms-only refreshes.
      const summaryText = ui.main.querySelector(".monitor-summary")!;
      const summaryRange = document.createRange();
      summaryRange.selectNodeContents(summaryText);
      selection.removeAllRanges();
      selection.addRange(summaryRange);
      const selectedSummary = selection.toString();
      expect(selectedSummary).toContain("Storage stale");
      readiness = { ...readiness, captured_at_ms: 1700000112000 };
      await handle.refresh();
      expect(selection.toString()).toBe(selectedSummary);
      apiLink.focus();

      // When the focused overdue probe recovers, focus moves safely to the monitor summary.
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

      // Manual collapse is respected even when readiness fails again, while faults remain in summary.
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
    } finally {
      selection.removeAllRanges();
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("updates monitor diagnostics during a storage outage when status and incidents return 503", async () => {
    const ui = createDomHarness("overview");
    const status = { captured_at_ms: 3000, checks: [backup], agents: [], server };
    let storageOutage = false;
    const handle = initDashboard(document, async path => {
      if (path === readinessPath) {
        return jsonResponse(storageOutage
          ? {
              ready: false, captured_at_ms: 8000, storage: "failed", sampled_at_ms: 7500,
              active_probes: 1, overdue_probes: [], last_evaluation_at_ms: null, evaluation_overdue: false,
              overdue_reports: null, dry_run: false, actions: null,
            }
          : {
              ready: true, captured_at_ms: 3000, storage: "writable", sampled_at_ms: 2900,
              active_probes: 1, overdue_probes: [], last_evaluation_at_ms: null, evaluation_overdue: false,
              overdue_reports: 0, dry_run: false,
              actions: { pending_notifications: 0, pending_automations: 0, last_attempt_at_ms: null, last_attempt_outcome: null },
            });
      }
      if (storageOutage) return new Response("unavailable", { status: 503 });
      return jsonResponse(path === overviewPath ? emptyIncidents : status);
    })!;
    try {
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector("[data-vigilo-monitor]")?.textContent).toContain("Ready");
      expect(ui.main.querySelector('[data-check-id="backup"]')).not.toBeNull();

      storageOutage = true;
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector('[data-check-id="backup"]')).not.toBeNull();
      const monitor = ui.main.querySelector("[data-vigilo-monitor]")!;
      expect(monitor.textContent).toContain("Not ready");
      expect(monitor.textContent).toContain("Storage failed");
      expect(monitor.querySelector('[data-field="overdue-reports"]')?.textContent).toBe("Unavailable");
      expect(monitor.querySelector('[data-field="pending-actions"]')?.textContent).toBe("Unavailable");
      expect(monitor.querySelector('[data-field="last-attempt"]')?.textContent).toBe("Unavailable");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("rejects malformed readiness without replacing prior diagnostics and clears on 403 while staying live", async () => {
    const ui = createDomHarness("overview");
    const status = { captured_at_ms: 3000, checks: [backup], agents: [], server };
    let mode: "ok" | "malformed" | "forbidden" | "unauthorized" = "ok";
    const handle = initDashboard(document, async path => {
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      if (path === statusPath) return jsonResponse(status);
      if (mode === "malformed") return jsonResponse({ ready: true, storage: "failed" });
      if (mode === "forbidden") return forbidden();
      if (mode === "unauthorized") return new Response("unauthorized", { status: 401 });
      return jsonResponse({
        ready: true, captured_at_ms: 3000, storage: "writable", sampled_at_ms: 2900,
        active_probes: 1, overdue_probes: [], last_evaluation_at_ms: null, evaluation_overdue: false,
        overdue_reports: 0, dry_run: false,
        actions: { pending_notifications: 0, pending_automations: 0, last_attempt_at_ms: null, last_attempt_outcome: null },
      });
    })!;
    try {
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector("[data-vigilo-monitor]")?.textContent).toContain("Storage writable");

      mode = "malformed";
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector("[data-vigilo-monitor]")?.textContent).toContain("Storage writable");

      // 403 clears protected monitor diagnostics immediately while leaving Overview checks live.
      ui.main.querySelector<HTMLElement>("#monitor-summary")!.focus();
      mode = "forbidden";
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
      expect(ui.main.querySelector('[data-check-id="backup"]')).not.toBeNull();
      expect(document.activeElement).toBe(ui.main.querySelector("#check-search"));

      // 401 on readiness halts polling and clears all Overview content.
      mode = "unauthorized";
      await handle.refresh();
      expect(ui.live.textContent).toContain("Sign in required");
      expect(ui.main.textContent).toBe("");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("respects pre-hydration SSR collapse when unready and moves focus to main on initial 403", async () => {
    const ui = createDomHarness("overview");
    ui.main.setAttribute("tabindex", "-1");
    ui.main.querySelector("[data-vigilo-monitor]")!.innerHTML =
      `<details open><summary id="monitor-summary">Monitor Not ready</summary></details>`;
    const status = { captured_at_ms: 3000, checks: [], agents: [], server };
    let forbid = false;
    const first = Promise.withResolvers<Response>();
    let firstDone = false;
    const handle = initDashboard(document, async path => {
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      if (path === statusPath) return firstDone ? jsonResponse(status) : first.promise;
      if (forbid) return forbidden();
      return jsonResponse({
        ready: false, captured_at_ms: 3000, storage: "failed", sampled_at_ms: 2900,
        active_probes: 1, overdue_probes: [], last_evaluation_at_ms: null, evaluation_overdue: false,
        overdue_reports: null, dry_run: false, actions: null,
      });
    })!;
    try {
      const ssrDetails = ui.main.querySelector<HTMLDetailsElement>("[data-vigilo-monitor] details")!;
      const ssrSummary = ui.main.querySelector<HTMLElement>("#monitor-summary")!;
      ssrSummary.click();
      ssrDetails.open = false;
      firstDone = true;
      first.resolve(jsonResponse(status));
      await handle.refresh();
      expect(ui.main.querySelector<HTMLDetailsElement>("[data-vigilo-monitor] details")?.open).toBe(false);
      expect(ui.main.querySelector("#check-search")?.closest("[hidden]")).not.toBeNull();
      ui.main.querySelector<HTMLElement>("#monitor-summary")!.focus();
      forbid = true;
      await handle.refresh();
      expect(document.activeElement).toBe(ui.main);
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }

    // Initial 403 while SSR monitor holds focus before overview mounts falls back to main.
    const ui2 = createDomHarness("overview");
    ui2.main.setAttribute("tabindex", "-1");
    ui2.main.querySelector("[data-vigilo-monitor]")!.innerHTML =
      `<details><summary id="monitor-summary">Monitor Ready</summary></details>`;
    ui2.main.querySelector<HTMLElement>("#monitor-summary")!.focus();
    forbid = true;
    const handle2 = initDashboard(document, async path => {
      if (path === readinessPath) return forbidden();
      return new Response("unavailable", { status: 503 });
    })!;
    try {
      await handle2.refresh();
      expect(ui2.main.querySelector("[data-vigilo-monitor]")).toBeNull();
      expect(document.activeElement).toBe(ui2.main);
    } finally {
      handle2.destroy();
      ui2.restoreGlobal();
    }
  });
});
