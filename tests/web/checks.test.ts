// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { initChecks } from "../../web/checks";
import { initDashboard } from "../../web/dashboard";
import { configuredGroups, historyFor, isDetail, isStatus, summarizeSamples } from "../../web/model";
import {
  createDomHarness,
  forbidden,
  invalidDiagnostics,
  jsonResponse,
  overviewPath,
  policy,
  readinessPath,
  reportedPolicy,
  sampleDefaults,
  server,
  statusPath,
} from "./fixtures";

describe("Checks dashboard", () => {
  it.each(["all", "failures"])("keeps %s group and history disclosures independent", async filter => {
    const ui = createDomHarness("checks", "http://localhost/checks?check=group&by=group&history=" + filter);
    const checks = Array.from({ length: 11 }, (_, i) => ({
      id: i ? "probe-" + (i + 10) : "group", name: "Probe " + i, kind: "tcp", group: filter, link: null, stale: false, latest: null,
    }));
    const samples = checks.map((_, i) => ({
      ...sampleDefaults, source: "server", checked_at_ms: 20 - i, duration_ms: 2, outcome: "down", reason: "timeout",
    }));
    const handle = initChecks(document, async input => {
      if (input === statusPath) return jsonResponse({ captured_at_ms: 21, server, checks, agents: [] });
      if (input === "/api/v1/checks/group") return jsonResponse({
        ...checks[0], ...policy, interval_ms: 1000, timeout_ms: 100, expected_status: null, follow_redirects: null,
      });
      return jsonResponse({ samples, next_cursor: null });
    })!;
    try {
      await handle.refresh();
      const buttons = [...ui.main.querySelectorAll<HTMLButtonElement>(".show-more")];
      expect(buttons).toHaveLength(2);
      expect(buttons[0].id).not.toBe(buttons[1].id);
      expect(buttons[0].dataset.focus).not.toBe(buttons[1].dataset.focus);
      buttons[0].click();
      expect(buttons.map(button => button.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it.each(["collapse", "filter", "selection"])("respects a later %s choice while older results load", async choice => {
    const ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const css = document.createElement("style");
    css.textContent = await Bun.file("web/styles.css").text();
    document.head.append(css);
    const check = { id: "a", name: "First", kind: "tcp", group: null, link: null, stale: false, latest: null };
    const second = { ...check, id: "b", name: "Second" };
    const samples = Array.from({ length: 12 }, (_, i) => ({
      ...sampleDefaults, source: "server", checked_at_ms: 20 - i, duration_ms: 2, outcome: "down", reason: "timeout",
    }));
    let failed = false;
    let release!: () => void;
    const older = new Promise<void>(resolve => release = resolve);
    const handle = initChecks(document, async input => {
      if (input === statusPath) return jsonResponse({ captured_at_ms: 21, server, checks: [check, second], agents: [] });
      if (input === "/api/v1/checks/a" || input === "/api/v1/checks/b") return jsonResponse({
        ...(input.endsWith("/b") ? second : check), ...policy, interval_ms: 1000, timeout_ms: 100, expected_status: null, follow_redirects: null,
      });
      if (String(input).includes("cursor=")) {
        await older;
        if (failed) return jsonResponse({}, 503);
        return jsonResponse({ samples: samples.slice(11), next_cursor: "even-older" });
      }
      return jsonResponse({ samples: samples.slice(0, 11), next_cursor: "older" });
    })!;
    try {
      await handle.refresh();
      const toggle = () => ui.main.querySelector<HTMLButtonElement>("[data-vigilo-history] .show-more")!;
      const display = () => window.getComputedStyle(ui.main.querySelector(".history-actions")!).display;
      expect(display()).toBe("none");
      toggle().click();
      const load = ui.main.querySelector<HTMLButtonElement>(".history-actions button")!;
      load.focus();
      load.click();
      expect(toggle().textContent).toBe("Show less");
      if (choice === "selection") {
        ui.triggerPopState("/checks?check=b");
        release();
        await Bun.sleep(0);
        expect(ui.main.querySelector(".check-detail h2")?.textContent).toBe("Second");
        expect(ui.main.textContent).not.toContain("Could not load older results.");
        expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(11);
        return;
      }
      if (choice === "collapse") toggle().click();
      else ui.triggerPopState("/checks?check=a&history=failures");
      expect(toggle().textContent).toBe("Show more (1 needs attention)");
      release();
      await Bun.sleep(0);
      expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(12);
      expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr:not([hidden])")).toHaveLength(10);
      expect(toggle().textContent).toBe("Show more (2 need attention)");
      if (choice === "filter") ui.triggerPopState("/checks?check=a");
      else toggle().click();
      expect(toggle().textContent).toBe("Show less");
      failed = true;
      ui.main.querySelector<HTMLButtonElement>(".history-actions button")!.click();
      if (choice === "filter") ui.triggerPopState("/checks?check=a&history=failures");
      else toggle().click();
      expect(display()).not.toBe("none");
      await Bun.sleep(0);
      expect(toggle().textContent).toBe("Show more (2 need attention)");
      expect(display()).not.toBe("none");
      expect(ui.main.querySelector(".history-actions [role=alert]")?.textContent).toContain("Could not load older results.");
      expect(ui.main.querySelector(".history-actions button")?.textContent).toBe("Retry");
    } finally {
      css.remove();
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("switches pending checks on Back without replacing server evidence before validation", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks?check=b&q=b");
    const checks = ["a", "b"].map(id => ({ id, name: id, group: null, kind: "tcp", link: null, stale: false, latest: null }));
    let previous: AbortSignal | null | undefined;
    const previousPanel = ui.main.querySelector<HTMLElement>("[data-check-settings]")!;
    previousPanel.dataset.checkSettings = "b";
    previousPanel.innerHTML = '<div class="table-scroll" data-focus="samples" tabindex="0"></div>';
    const old = previousPanel.querySelector<HTMLElement>(".table-scroll")!;
    old.focus();
    old.scrollLeft = 120;
    const handle = initChecks(document, async (input, options) => {
      if (input === statusPath) return jsonResponse({ captured_at_ms: 10, server, checks, agents: [] });
      if (input === "/api/v1/checks/b") previous = options?.signal;
      const check = checks.find(item => input === "/api/v1/checks/" + item.id);
      return jsonResponse(check
        ? { ...check, ...policy, interval_ms: 1000, timeout_ms: 100, expected_status: null, follow_redirects: null }
        : { samples: [{ ...sampleDefaults, source: "server", checked_at_ms: 5, duration_ms: 2, outcome: "down", reason: "timeout" }], next_cursor: null });
    })!;
    try {
      ui.triggerPopState("/checks?check=a&q=a&history=failures");
      expect(previous?.aborted).toBe(true);
      expect(ui.main.querySelector("[data-check-settings]")).not.toBeNull();
      await Bun.sleep(0);
      expect(ui.main.querySelector(".check-detail h2")?.textContent).toBe("a");
      expect(ui.main.querySelector('[data-focus="samples"]')?.scrollLeft).toBe(0);
      expect(ui.main.querySelector<HTMLInputElement>("#check-search")?.value).toBe("a");
      expect(ui.main.querySelectorAll("tr[data-check-id]")).toHaveLength(1);
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("shows the inventory until an explicit selection and preserves the URL on Back", async () => {
    const ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?group=group%3AWeb");
    ui.main.querySelector(".table-scroll")!.innerHTML = '<table><tbody><tr data-check-id="a" data-owner="check:a"><th><a href="?check=a">First</a> <a data-check-ext href="https://example.com">Open target</a></th></tr></tbody></table>';
    const first = { id: "a", name: "First", kind: "tcp", group: "Web", link: "https://example.com", stale: false, latest: null };
    const checks = [{ ...first, id: "z", name: "Last" }, first];
    let info = server;
    const requests: string[] = [];
    const handle = initChecks(document, async input => {
      if (input === statusPath) return jsonResponse({ captured_at_ms: 10, server: info, checks, agents: [] });
      requests.push(String(input));
      return jsonResponse(input === "/api/v1/checks/a"
        ? { ...first, ...policy, interval_ms: 1000, timeout_ms: 100, expected_status: null, follow_redirects: null }
        : { samples: [], next_cursor: null });
    })!;
    try {
      await handle.refresh();
      expect(requests).toEqual([]);
      expect(ui.live.textContent).toContain("Disconnected");
      const external = ui.main.querySelector<HTMLAnchorElement>("[data-check-ext]")!;
      ui.triggerPopState("/checks?group=group%3AWeb#main-content");
      expect(external.isConnected).toBe(true);
      expect(window.location.search).toBe("?group=group%3AWeb");
      external.focus();
      checks.reverse();
      await handle.refresh();
      expect(document.activeElement).toBe(ui.main.querySelector("[data-check-ext] a"));
      const search = ui.main.querySelector("#check-search");
      ui.triggerPopState("/checks?group=group%3AWeb#check-search");
      expect(ui.main.querySelector("#check-search")).toBe(search);
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector(".check-detail")).toBeNull();
      expect(requests).toEqual([]);
      const currentLink = ui.main.querySelector<HTMLAnchorElement>("tr[data-check-id] a")!;
      const sort=ui.main.querySelector<HTMLSelectElement>('[aria-label^="Sort checks"]')!;
      sort.value="name";
      sort.dispatchEvent(new Event("change"));
      checks[1].name="Updated";
      await handle.refresh();
      expect(ui.main.querySelector("tr[data-check-id] a")).toBe(currentLink);
      expect(ui.main.textContent).toContain("Updated");
      currentLink.click();
      await Bun.sleep(0);
      const panel = ui.main.querySelector(".check-detail")!;
      expect(panel.querySelector("h2")?.textContent).toBe("First");
      expect(window.location.href).toBe(currentLink.href);
      expect(window.location.search).toBe("?group=group%3AWeb&sort=name&check=a");
      expect(document.activeElement).toBe(ui.main.querySelector("[data-vigilo-detail]"));
      const before = [requests.length, history.length];
      currentLink.click();
      expect([requests.length, history.length]).toEqual(before);
      info = { ...server, in_startup_grace: false };
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBe(panel);
      info=server;
      ui.triggerPopState("/checks?sort=name");
      await Bun.sleep(0);
      expect(ui.main.querySelector(".check-detail")).toBeNull();
      expect(ui.main.querySelector<HTMLSelectElement>('[aria-label^="Sort checks"]')!.value).toBe("name");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("validates labels and links in both summaries and details", () => {
    const id = "a".repeat(129);
    const probe = { id, name: id, group: null, link: null, kind: "tcp", stale: false, latest: null,
      ...policy, interval_ms: 1000, timeout_ms: 2, expected_status: null, follow_redirects: null };
    const boundary = { name: "é".repeat(64), group: "😀".repeat(16), link: "https://example.com/" + "%C3%A9".repeat(400) };
    for (const [fields, valid] of [
      [{}, true], [boundary, true],
      [{ name: "a\tb", group: "\uFEFF", link: "http://[fe80::1%25eth0]:80/path@host?q=a b" }, true],
      [{ group: "" }, false], [{ group: "g".repeat(65) }, false], [{ group: boundary.group + "x" }, false],
      [{ group: "\u0085" }, false], [{ group: " g" }, false], [{ group: "g\nh" }, false],
      [{ name: " " }, false], [{ name: "a\u0001b" }, false], [{ name: boundary.name + "x" }, false],
      [{ link: "" }, false], [{ link: "https:///missing" }, false], [{ link: "https://user@host" }, false],
      [{ link: "javascript:alert(1)" }, false],
    ] as const) {
      const check = { ...probe, ...fields };
      expect(isStatus({ captured_at_ms: 10, server, checks: [check], agents: [] })).toBe(valid);
      expect(isDetail(check)).toBe(valid);
    }
    // U+FEFF is a valid group distinct from an unset group.
    expect(configuredGroups([{ ...probe, group: "\uFEFF" }, probe])).toHaveLength(2);
  });

  it("keeps the runner link focused and rejects inconsistent guests before rendering", async () => {
    const ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=web");
    const latest = { source: "server", checked_at_ms: 2, duration_ms: 1, outcome: "down", reason: "connect", status_code: null };
    const web = { id: "web", name: "Website", kind: "tcp", group: null, link: null, stale: false, latest };
    const runner = { ...web, id: "runner", name: "Runner", kind: "reported", latest: null };
    const dns = { ...web, id: "dns", name: "DNS" };
    const guest = { runner: "runner", source: "host", expected: "expected-running", name: "App.1",
      services: ["web"], state: "running", observed_at_ms: 1 };
    let patch = {};
    const handle = initChecks(document, async input => {
      if (input === statusPath) return jsonResponse({ captured_at_ms: 10, server, checks: [dns, runner, web], agents: [] });
      if (input === "/api/v1/checks/web") return jsonResponse({
        ...web, ...policy, guest: { ...guest, ...patch }, interval_ms: 1000, timeout_ms: 100,
        expected_status: null, follow_redirects: null, latest: { ...latest, tls_expires_at_ms: null, result: null, detail: "refused" },
      });
      return jsonResponse({ samples: [], next_cursor: null });
    })!;
    const serverPanel = ui.main.querySelector("[data-check-settings]")!;
    serverPanel.innerHTML = '<a href="?check=web" data-focus="guest:web">Website</a>';
    serverPanel.querySelector("a")!.focus();
    const panel = () => ui.main.querySelector(".guest-details")!;
    const link = () => panel().querySelector<HTMLAnchorElement>("a")!;
    try {
      await handle.refresh();
      expect(document.activeElement).toBe(panel().querySelectorAll("a")[1]);
      expect(panel().textContent).toContain("Guest App.1 on host");
      expect(panel().textContent).toContain("runner running");
      expect(panel().textContent).toContain("Website Down");
      patch = { services: ["dns", "web"] };
      await handle.refresh();
      const selected = document.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(panel().querySelector('[data-check="dns"] + span')!);
      selected.removeAllRanges();
      selected.addRange(range);
      expect(selected.toString()).toBe("Down");
      patch = { services: ["dns", "web"], observed_at_ms: 2 };
      await handle.refresh();
      expect(selected.toString()).toBe("Down");
      expect(panel().querySelector('[data-check="dns"] + span')!.contains(selected.anchorNode)).toBe(true);
      patch = {};
      await handle.refresh();
      expect(panel().querySelector('[data-check="dns"]')).toBeNull();
      expect(panel().textContent).toContain("Website Down");
      expect(selected.toString()).toBe("");
      expect(link().getAttribute("href")).toBe("/checks?check=runner");
      const filter = ui.main.querySelector<HTMLInputElement>("#check-search")!;
      filter.value = "web site";
      filter.dispatchEvent(new Event("input"));
      expect(link().getAttribute("href")).toBe("/checks?check=runner&q=web+site");
      expect(panel().querySelectorAll("a")[1]?.getAttribute("href")).toBe("/checks?check=web&q=web+site");
      link().focus();
      patch = { state: "missing" };
      await handle.refresh();
      expect(panel().textContent).toContain("missing host evidence");
      expect(document.activeElement).toBe(link());
      const current = panel();
      for (patch of [
        { runner: "absent" }, { runner: "web" }, { source: "other" }, { name: "../guest" }, { services: ["unknown", "web"] },
        { services: [] }, { services: ["web", "web"] }, { services: ["runner", "web"] }, { expected: "stopped-by-design" },
        { state: "pending" }, { state: "unknown" }, { observed_at_ms: null },
      ]) {
        await handle.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(panel()).toBe(current);
      }
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("keeps the focused group and detail when a refresh has malformed metadata or evidence", async () => {
    const ui = createDomHarness("checks","http://localhost/checks?check=db");
    const latest = { source: "server", checked_at_ms: 1, duration_ms: 2, outcome: "down", reason: "timeout", status_code: null };
    const probe = { id: "db", name: "DB", kind: "tcp", group: "Hosts", link: null, stale: false, latest };
    let metadata = {};
    let detail = "";
    const handle = initChecks(document, async input => {
      const check = { ...probe, ...metadata };
      if (input === statusPath) return jsonResponse({ captured_at_ms: 10, server, checks: [check], agents: [] });
      if (input === "/api/v1/checks/db") return jsonResponse({
        ...check, latest: { ...latest, tls_expires_at_ms: null, result: null, detail },
        ...policy, interval_ms: 1000, timeout_ms: 100, expected_status: null, follow_redirects: null,
      });
      return jsonResponse({ samples: [], next_cursor: null });
    })!;
    try {
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBeNull();
      detail = "é".repeat(128);
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      const panel = ui.main.querySelector(".check-detail")!;
      expect(panel.textContent).toContain(detail);
      const select = ui.main.querySelector<HTMLSelectElement>("#check-group-filter")!;
      select.value = "group:Hosts";
      select.dispatchEvent(new Event("change"));
      select.focus();
      for ([metadata, detail] of [
        [{ group: "" }, "timeout"], [{ group: "g".repeat(65) }, "timeout"], [{ link: "" }, "timeout"],
        ...invalidDiagnostics.map(message => [{}, message] as const),
      ] as const) {
        await handle.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(ui.main.querySelector(".check-detail")).toBe(panel);
        expect(select.hidden).toBe(false);
        expect(document.activeElement).toBe(select);
        expect(select.value).toBe("group:Hosts");
      }
      metadata = { group: null };
      detail = "probe timed out";
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(select.hidden).toBe(true);
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });


  it("searches for retained incident checks without fetching removed detail", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks?q=backup");
    const check = { id: "backup", name: "Backup", kind: "tcp", group: null, link: null, stale: false, latest: null };
    const other = { ...check, id: "other", name: "Other" };
    const requests: string[] = [];
    let checks = [check, other];
    const live = initChecks(document, async path => {
      requests.push(String(path));
      return jsonResponse({ captured_at_ms: 10, server, checks, agents: [] });
    })!;
    try {
      for (checks of [[check, other], [other], []]) {
        await live.refresh();
        expect(ui.live.textContent).toContain("Live");
        expect(ui.main.querySelector<HTMLInputElement>("#check-search")?.value).toBe("backup");
        expect(ui.main.querySelectorAll("tr[data-check-id]")).toHaveLength(Number(checks.includes(check)));
        expect(ui.main.querySelector(".check-detail")).toBeNull();
      }
      expect([...new Set(requests)]).toEqual([statusPath]);
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it.each(["reported", "tcp"])("scopes empty history to the loaded page for %s checks", async kind => {
    const ui = createDomHarness("checks", "http://localhost/checks?check=db");
    const reported = kind === "reported";
    const latest = { ...sampleDefaults, source: reported ? "host" : "server", checked_at_ms: 2,
      duration_ms: reported ? 0 : 12, outcome: "up",
      result: reported ? { check: "db", source: "host", run_id: "a", observed_at_ms: 2, outcome: "success" } : null };
    const check = { id: "db", name: "Database", kind, group: null, link: null, stale: false, latest };
    let samples: unknown[] = [];
    const live = initChecks(document, async input => {
      if (input === statusPath) return jsonResponse({ captured_at_ms: 10, server, checks: [check], agents: [] });
      if (input === "/api/v1/checks/db") return jsonResponse({
        ...check, ...(reported ? reportedPolicy : policy), interval_ms: 1000, timeout_ms: reported ? 0 : 100,
        expected_status: null, follow_redirects: null,
      });
      return jsonResponse({ samples, next_cursor: null });
    })!;
    try {
      for (samples of [[], [latest], []]) {
        await live.refresh();
        expect(ui.live.textContent).toContain("Live");
        const panel = ui.main.querySelector(".check-detail")!;
        expect(panel.textContent).toContain("Latest check");
        expect(panel.textContent).not.toContain("No observations yet");
        expect(panel.textContent.includes("No results in the loaded history.")).toBe(!samples.length);
      }
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("distinguishes an overdue success from a missing report and omits probe timing", async () => {
    const harness = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=backup");
    const now = Date.now();
    const result = { source: "storage", check: "backup", observed_at_ms: now, run_id: "1", outcome: "failure" };
    const latest = { ...sampleDefaults, result, detail: "run 1", source: "storage", checked_at_ms: now, duration_ms: 0, outcome: "down", reason: "job_failed" };
    let check: CheckDetail = { id: "backup", name: "backup", group: null, link: null, kind: "reported", stale: true, latest, ...reportedPolicy, source: "storage", interval_ms: 60000, timeout_ms: 0, expected_status: null, follow_redirects: null };
    let history = [latest];
    let mismatch: Record<string, unknown> = {};
    const handle = initChecks(document, async (input) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (String(input) === statusPath) return jsonResponse({
        captured_at_ms: now, server: { ...server, started_at_ms: now, uptime_ms: 0 }, checks: [check], agents: [],
      });
      if (path === "/api/v1/checks/backup") return jsonResponse({ ...check, ...mismatch });
      if (path === "/api/v1/checks/backup/history") return jsonResponse({ samples: history, next_cursor: null });
      return new Response(null, { status: 404 });
    });
    try {
      await handle.refresh();
      const panel = harness.main.querySelector(".check-detail")!;
      expect(panel.querySelector(".diag-callout")?.textContent).toContain("Job failed");
      expect(panel.querySelector(".diag-callout")?.textContent).toContain("Report or success overdue");
      expect(panel.textContent).not.toContain("No recent result");
      for (const label of ["Failure threshold3","Recovery threshold2","Report within3m","RemindersOff"]) {
        expect(panel.textContent).toContain(label);
      }
      expect(panel.querySelector("svg.chart-svg")).toBeNull();
      expect(panel.querySelector("svg.avail-svg")).not.toBeNull();
      expect(panel.querySelector("details.chart-alt")?.textContent).toContain("Job failed: 1");
      expect(panel.querySelector('[data-field="Run ID"]')?.textContent).toBe("1");
      expect(panel.querySelector('[data-focus="source"]')?.getAttribute("href")).toBe("/sources?q=storage");
      expect([...panel.querySelectorAll("thead th")].map(cell => cell.textContent)).toEqual(["Time", "Result", "Reason", "Run ID", "Evidence", "Detail"]);
      expect(panel.querySelector(".detail-grid")?.textContent).not.toContain("Duration");
      expect(panel.querySelector("tbody")?.textContent).not.toContain("0 ms");
      expect(harness.main.querySelector('tr[data-check-id="backup"]')?.textContent).not.toContain("0 ms");

      for (mismatch of [
        { source: "other" }, { depends_on: ["unknown"] }, { name: "other" }, { kind: "tcp", latest: null, timeout_ms: 1 }, { group: "other" }, { link: "https://other.example/" },
        { latest: { ...latest, source: "other" } }, { latest: { ...latest, duration_ms: 500 } },
      ]) {
        await handle.refresh();
        expect(harness.main.querySelector(".check-detail")).toBe(panel);
        expect(harness.live.textContent).toContain("Disconnected");
      }
      mismatch = {};
      check = { ...check, latest: null, stale: false };
      history = [{ ...latest, checked_at_ms: now - 1, outcome: "up", reason: null, detail: null,
        result: { ...result, observed_at_ms: now - 1, run_id: "previous", outcome: "success" } }];
      await handle.refresh();
      const pending = harness.main.querySelector(".check-detail")!;
      expect(pending.querySelector(".detail-badges")?.textContent).toContain("Pending");
      expect(pending.querySelector(".check-detail > .detail-grid")?.textContent).not.toContain("Latest check");
      expect(pending.querySelector("tbody")?.textContent).toContain("Up");

      const skipped = { ...latest, outcome: "skipped", reason: null, detail: "run 2", checked_at_ms: now + 1,
        result: { ...result, outcome: "skipped", run_id: "2", observed_at_ms: now + 1 } };
      check = { ...check, latest: skipped };
      history = [skipped, ...history];
      await handle.refresh();
      const updated = harness.main.querySelector(".check-detail")!;
      expect(updated.querySelector(".detail-badges")?.textContent).toContain("Skipped");
      expect(updated.querySelector(".diag-callout")).toBeNull();
      expect(updated.querySelector("tbody")?.textContent).toContain("Skipped");
      expect(updated.querySelector("svg.avail-svg")?.textContent).toContain("100.0% (1 of 1 passed)");
      const failures = Array.from(updated.querySelectorAll("button")).find((b) => b.textContent.startsWith("Failures only"))!;
      expect(failures.textContent).toBe("Failures only");
      failures.click();
      expect(updated.querySelector("[data-vigilo-history]")?.textContent).toContain("No failed samples");
      updated.querySelector<HTMLButtonElement>(".history-header button")!.click();
      history = [skipped];
      await handle.refresh();
      expect(harness.main.querySelector(".charts-grid")).toBeNull();
      expect(harness.main.querySelector("[data-vigilo-history] tbody")?.textContent).toContain("Skipped");
      expect(summarizeSamples([skipped])).toMatchObject({ down: 0, availabilityPct: null });
    } finally {
      handle.destroy();
      harness.restoreGlobal();
    }
  });

  it("binds history to the selected source before fallback, refresh and pagination", async () => {
    const ui = createDomHarness("checks","http://localhost/checks?check=db");
    const result = { check: "db", source: "storage", run_id: "2", observed_at_ms: 2, outcome: "success" };
    const sample = { ...sampleDefaults, source: "storage", result, checked_at_ms: 2, duration_ms: 0, outcome: "up" };
    const other = { ...sample, source: "remote", outcome: "down", reason: "job_failed", detail: "run 2",
      result: { ...result, source: "remote", outcome: "failure" } };
    const probe = { ...sample, source: "server", result: null };
    const detail = {
      id: "db", name: "DB", kind: "tcp", group: null, link: null, stale: false, latest: null,
      ...policy, interval_ms: 1000, timeout_ms: 100, expected_status: null, follow_redirects: null,
    };
    let latest: unknown = null;
    let configured = true;
    let samples = [other];
    let older = [other];
    const handle = initChecks(document, async input => {
      if (input === statusPath) return jsonResponse({ captured_at_ms: 10, server, checks: configured ? [{ ...detail, latest }] : [], agents: [] });
      if (input === "/api/v1/checks/db") return jsonResponse(detail);
      return jsonResponse(String(input).includes("cursor=") ? { samples: older, next_cursor: null } : { samples, next_cursor: "next" });
    })!;
    try {
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.textContent).not.toContain("Job failed");
      Object.assign(detail, reportedPolicy, { source: "storage", report_within_ms: null, success_within_ms: 60900 });
      detail.kind = "reported";
      detail.timeout_ms = 0;
      samples = [sample];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      const panel = ui.main.querySelector(".check-detail")!;
      expect(panel.textContent).toContain("Pending");
      expect(panel.textContent).toContain("60.9s");
      expect(panel.querySelector("tbody")?.textContent).toContain("Up");
      const foreign = { ...sample, result: { ...result, check: "other" } };
      const local = { ...sample, detail: "file · absent · run 2", result: { ...result, collector: "file", outcome: "healthy",
        reason: "absent", evidence: { stage: "file" } } };
      const badPages = [
        [local], [other], [sample, other], [probe], [foreign], [{ ...local, result: { ...local.result, check: "other" } }],
        [sample, { ...sample, checked_at_ms: 1, result: { ...result, observed_at_ms: 1 } }],
        [sample, { ...sample, result: { ...result, stage: "backup" } }],
        [sample, { ...sample, result: { ...result, exit_status: 0 } }],
        Array(101).fill(sample),
        [{ ...sample, duration_ms: 500 }],
        ...invalidDiagnostics.map(detail => [{ ...sample, outcome: "skipped", result: { ...result, outcome: "skipped" }, detail }]),
      ];
      for (const page of badPages) {
        samples = page;
        await handle.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(ui.main.querySelector(".check-detail")).toBe(panel);
      }
      samples = [];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      const emptyPanel = ui.main.querySelector(".check-detail")!;
      for (latest of [other, { ...sample, outcome: "down", reason: "local_unhealthy" }, { ...sample, status_code: 503 }, { ...sample, outcome: "down", reason: "tls" }]) {
        await handle.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(ui.main.querySelector(".check-detail")).toBe(emptyPanel);
      }
      latest = null;
      samples = [sample];
      await handle.refresh();
      const loadMore = () => ui.main.querySelector<HTMLButtonElement>(".history-actions button");
      for (const page of badPages) {
        older = page;
        loadMore()!.click();
        await Bun.sleep(0);
        expect(ui.main.querySelectorAll("[data-vigilo-history] tr")).toHaveLength(2);
        expect(loadMore()?.getAttribute("aria-disabled")).toBe("false");
        expect(loadMore()?.textContent).toBe("Retry");
        expect(ui.main.querySelector(".history-actions [role=alert]")?.textContent).toContain("Could not load older results.");
      }
      older = [{ ...sample, checked_at_ms: 1, result: { ...result, observed_at_ms: 1, run_id: "1" } }];
      loadMore()!.click();
      await Bun.sleep(0);
      expect(ui.main.querySelectorAll("[data-vigilo-history] tr")).toHaveLength(3);
      expect(ui.main.querySelector(".history-actions [role=alert]")).toBeNull();
      // a stale detail read cannot replace the selected check after inventory removal.
      configured = false;
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelectorAll("[data-vigilo-history] tr")).toHaveLength(3);
      configured = true;
      samples = [other];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelectorAll("[data-vigilo-history] tr")).toHaveLength(3);
      expect(ui.main.textContent).not.toContain("Job failed");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("binds collector or job evidence only after a complete valid check and history refresh", async () => {
    const ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=volume");
    const check = { id: "volume", name: "Volume", kind: "reported", group: null, link: null, stale: false };
    const deadline = { ...sampleDefaults, source: "host", checked_at_ms: 5, duration_ms: 0, outcome: "down", reason: "missing_report" };
    const result = { source: "host", check: "volume", run_id: "abc", observed_at_ms: 4 };
    const job = { ...deadline, checked_at_ms: 4, outcome: "up", reason: null, result: { ...result, outcome: "success" } };
    const mount = { ...job, detail: "mount · mounted · run abc", result: {
      ...result, collector: "mount", outcome: "healthy", reason: "mounted", evidence: { stage: "mount" },
    } };
    const file = { ...job, detail: "file · absent · run abc", result: {
      ...result, collector: "file", outcome: "healthy", reason: "absent", evidence: { stage: "file" },
    } };
    const malformed = [
      { ...file, result: { ...file.result, evidence: { stage: "file", path: "/private" } } },
      { ...mount, result: { ...mount.result, extra: "private" } },
      { ...mount, result: { ...mount.result, evidence: { stage: "access" } } },
      { ...mount, result: { ...mount.result, collector: "systemd", reason: "completed",
        evidence: { load_state: "loaded", active_state: "activating", result: "success" } } },
      { ...job, result: { ...job.result, stage: "not an id" } },
      { ...job, result: { ...job.result, exit_status: 256 } },
    ];
    let latest: unknown = deadline;
    let samples: unknown[] = [deadline];
    let older: unknown[] = [];
    let summary = deadline;
    let report: number | null = reportedPolicy.report_within_ms;
    const handle = initChecks(document, async input => {
      if (input === statusPath) return jsonResponse({ captured_at_ms: 10, server, checks: [{ ...check, latest: summary }], agents: [] });
      if (input === "/api/v1/checks/volume") return jsonResponse({
        ...check, latest, ...reportedPolicy, report_within_ms: report, success_within_ms: 60000, interval_ms: 1000, timeout_ms: 0, expected_status: null, follow_redirects: null,
      });
      return jsonResponse(String(input).includes("cursor=") ? { samples: older, next_cursor: null } : { samples, next_cursor: "next" });
    })!;
    const rejected = async () => {
      const panel = ui.main.querySelector(".check-detail")!;
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBe(panel);
    };
    try {
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      for (const bad of malformed) {
        latest = bad;
        await rejected();
      }
      for (latest of [job, file, mount]) {
        samples = [deadline, latest === mount ? file : mount];
        await rejected();
      }
      latest = mount;
      const missing = { ...mount, outcome: "down", reason: "local_unhealthy", detail: "mount · missing · run abc",
        result: { ...mount.result, outcome: "unhealthy", reason: "missing" } };
      samples = [missing];
      await rejected();
      latest = deadline;
      samples = [file, { ...missing, detail: "file · missing · run abc",
        result: { ...missing.result, collector: "file", evidence: { stage: "file" } } }];
      await rejected();
      samples = [mount, missing];
      await rejected();
      const conflictingTimes = [file, { ...file, checked_at_ms: 3, result: { ...file.result, observed_at_ms: 3 } }];
      samples = conflictingTimes;
      await rejected();
      samples = [deadline, job, file];
      await rejected();
      samples = [deadline];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      const more = () => ui.main.querySelector<HTMLButtonElement>(".history-actions button")!;
      // a deadline leaves the collector unknown until the first valid result, even on an older page.
      for (older of [[job, file], [file, mount], [mount, missing], conflictingTimes, ...malformed.map(row => [row])]) {
        more().click();
        await Bun.sleep(0);
        expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(1);
      }
      report = null;
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      older = [mount];
      more().click();
      await Bun.sleep(0);
      expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(1);
      samples = [mount];
      await rejected();
      samples = [deadline];
      report = reportedPolicy.report_within_ms;
      await handle.refresh();
      more().click();
      await Bun.sleep(0);
      expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(2);
      for (latest of [job, file]) await rejected();
      latest = null;
      for (samples of [[job], [file]]) await rejected();
      samples = [];
      summary = { ...deadline, reason: "job_failed" };
      await rejected();
      summary = { ...deadline, reason: "local_unavailable" };
      latest = mount;
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector(".check-detail")?.textContent).toContain("mount · mounted");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("validates retries across concurrent history pages and polls before replacing or merging rows", async () => {
    const ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=log");
    const file = (run_id: string, observed_at_ms: number, modified_at_ms = 1) => ({
      ...sampleDefaults, source: "host", checked_at_ms: observed_at_ms, duration_ms: 0, outcome: "up",
      detail: "file · present · run " + run_id, result: {
        check: "log", source: "host", run_id, observed_at_ms, outcome: "healthy", collector: "file",
        reason: "present", evidence: { stage: "file", modified_at_ms },
      },
    });
    const first = file("a", 4);
    const afterRetention = 8 * 86_400_000;
    const retry = { ...first, result: Object.fromEntries(Object.entries({
      ...first.result, evidence: { modified_at_ms: 1, stage: "file" },
    }).reverse()) };
    const check = { id: "log", name: "Log", kind: "reported", group: null, link: null, stale: false };
    let latest = first;
    let samples: unknown[] = [first, file("a", 3)];
    let refresh: Promise<Response> | undefined;
    let page = Promise.withResolvers<Response>();
    const cursors: string[] = [];
    const handle = initChecks(document, async input => {
      if (input === statusPath) return jsonResponse({
        captured_at_ms: latest.checked_at_ms + server.uptime_ms, server: { ...server, started_at_ms: latest.checked_at_ms },
        checks: [{ ...check, latest }], agents: [],
      });
      if (input === "/api/v1/checks/log") return jsonResponse({
        ...check, latest, ...reportedPolicy, interval_ms: 1000, timeout_ms: 0, expected_status: null, follow_redirects: null,
      });
      const cursor = new URL(String(input), window.location.href).searchParams.get("cursor");
      if (!cursor) return refresh ?? jsonResponse({ samples, next_cursor: "next" });
      cursors.push(cursor);
      return page.promise;
    })!;
    const rows = () => ui.main.querySelectorAll("[data-vigilo-history] tbody tr").length;
    const more = () => ui.main.querySelector<HTMLButtonElement>(".history-actions button")!.click();
    try {
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(rows()).toBe(0);
      const valid = historyFor("log");
      expect(valid({ samples, next_cursor: null })).toBe(false);
      expect(valid({ samples: [first, file("a", 4, 2)], next_cursor: null })).toBe(false);
      expect(valid({ samples: [file("a", afterRetention)], next_cursor: null })).toBe(true);
      samples = [first, retry, file("b", 4)];
      expect(valid({ samples, next_cursor: null })).toBe(true);
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(rows()).toBe(2);

      // the poll finishes first. the requested page must agree with both snapshots.
      more();
      latest = file("a", afterRetention);
      samples = [latest];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      page.resolve(jsonResponse({ samples: [file("a", 4, 2)], next_cursor: null }));
      await Bun.sleep(0);
      expect(rows()).toBe(1);
      page = Promise.withResolvers<Response>();
      more();
      latest = file("c", afterRetention + 1);
      samples = [latest];
      await handle.refresh();
      page.resolve(jsonResponse({ samples: [file("c", afterRetention + 1, 2)], next_cursor: null }));
      await Bun.sleep(0);
      expect(rows()).toBe(1);

      // the page finishes first. a bad poll cannot overwrite the paged panel or advance its cursor.
      page = Promise.withResolvers<Response>();
      more();
      const pending = Promise.withResolvers<Response>();
      refresh = pending.promise;
      const poll = handle.refresh();
      page.resolve(jsonResponse({ samples: [first], next_cursor: "older" }));
      await Bun.sleep(0);
      expect(rows()).toBe(2);
      const panel = ui.main.querySelector(".check-detail")!;
      pending.resolve(jsonResponse({ samples: [file("a", 4, 2)], next_cursor: null }));
      await poll;
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBe(panel);
      refresh = undefined;
      samples = [latest, retry];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(rows()).toBe(2);
      page = Promise.withResolvers<Response>();
      more();
      page.resolve(jsonResponse({ samples: [retry, file("d", 3)], next_cursor: null }));
      await Bun.sleep(0);
      expect(rows()).toBe(3);
      expect(cursors).toEqual(["next", "next", "next", "older"]);
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it.each(["checks", "overview"] as const)("keeps selected names with visible checks across %s status changes", async page => {
    const ui = createDomHarness(page, "http://localhost/" + (page === "checks" ? page : ""));
    const up = { ...sampleDefaults, source: "server", checked_at_ms: 1000, duration_ms: 20, outcome: "up" };
    const down = { ...up, outcome: "down", reason: "timeout" };
    const check = { id: "a", name: "Shared name", kind: "tcp", group: "Edge", link: null, stale: false, latest: down };
    const other = { ...check, id: "b", latest: up };
    const live = (page === "overview" ? initDashboard : initChecks)(document, async path => path === readinessPath
      ? forbidden()
      : jsonResponse(path === overviewPath
        ? { incidents: [], next_cursor: null }
        : { captured_at_ms: 3000, server, checks: [check, other], agents: [] }))!;
    const selection = document.getSelection()!;
    try {
      await live.refresh();
      const group = ui.main.querySelector("details");
      if (group) group.open = true;
      const link = () => ui.main.querySelector('[data-check-id="a"] a')!;
      const range = document.createRange();
      range.selectNodeContents(link());
      selection.removeAllRanges();
      selection.addRange(range);
      for (const latest of [up, down]) {
        check.latest = latest;
        await live.refresh();
        expect(selection.toString()).toBe("Shared name");
        expect(link().contains(selection.anchorNode)).toBe(true);
      }
      for (const index of [0, 1, 2, 3]) {
        const cell = () => ui.main.querySelectorAll('[data-check-id="a"] td')[index]!;
        const target = cell().firstElementChild ?? cell();
        const field = document.createRange();
        field.selectNodeContents(target);
        selection.removeAllRanges();
        selection.addRange(field);
        const text = selection.toString();
        expect(text).toBeTruthy();
        down.checked_at_ms++;
        await live.refresh();
        expect(ui.live.textContent).toContain("Live");
        expect(selection.toString()).toBe(index < 2 ? text : "");
      }
      selection.removeAllRanges();
      const name = document.createRange();
      name.selectNodeContents(link());
      selection.addRange(name);
      if (group) group.open = false;
      else check.name = "Changed";
      check.latest = up;
      await live.refresh();
      expect(selection.toString()).toBe("");
    } finally {
      selection.removeAllRanges();
      live.destroy();
      ui.restoreGlobal();
    }
  });

});
