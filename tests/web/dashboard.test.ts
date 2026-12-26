// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { initChecks } from "../../web/checks";
import { initDashboard } from "../../web/dashboard";
import { bindTheme } from "../../web/shell";
import { rememberSelection } from "../../web/selection";
import { axisTime, localTime } from "../../web/time";
import {
  type AgentInfo,
  type CheckDetail,
  type CheckInfo,
  type HistoryPage,
  historyFor,
  isDetail,
  isStatus,
  MAX_BACKOFF_MS,
  POLL_INTERVAL_MS,
  STALE_AFTER_MS,
  type Sample,
  type ServerInfo,
  type StatusSnapshot,
  UNGROUPED_KEY,
  buildAvailabilitySlots,
  buildLatencySeries,
  checkDisplayName,
  checkOutcomeLabel,
  checkOutcomeTone,
  configuredGroups,
  currentUptimeMs,
  deriveConnectionState,
  filterAgents,
  inventoryRows,
  formatDurationMs,
  formatExpectedStatus,
  formatTlsExpiry,
  formatUptime,
  freezeUptimeClock,
  filterChecks,
  kindLabel,
  mergeHistorySamples,
  nextBackoffMs,
  niceScaleMax,
  reasonLabel,
  safeHttpUrl,
  selectStatusMessage,
  summarizeSamples,
  syncUptimeClock,
} from "../../web/model";
import {
  backup,
  checkOverviewBudget,
  createDomHarness,
  emptyIncidents,
  forbidden,
  incident,
  incidentFields,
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

describe("Interactive dashboard", () => {
  it("keeps the saved theme in sync across tabs and detaches listeners with the page", () => {
    const ui = createDomHarness("overview");
    const toggle = document.createElement("button");
    toggle.className = "theme";
    toggle.hidden = true;
    document.body.prepend(toggle);
    const controller = new AbortController();
    const root = document.documentElement;
    root.dataset.theme = "light";
    try {
      bindTheme(document, controller.signal);
      expect(toggle.hidden).toBe(false);
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
      toggle.click();
      expect(root.dataset.theme).toBe("dark");
      expect(localStorage.getItem("vigilo-theme")).toBe("dark");
      localStorage.setItem("vigilo-theme", "light");
      window.dispatchEvent(new StorageEvent("storage", { key: "vigilo-theme" }));
      expect(root.dataset.theme).toBe("light");
      expect(toggle.title).toBe("Use dark theme");
      controller.abort();
      toggle.click();
      expect(root.dataset.theme).toBe("light");
    } finally {
      controller.abort();
      delete root.dataset.theme;
      localStorage.removeItem("vigilo-theme");
      ui.restoreGlobal();
    }
  });

  it("requires strictly increasing ASCII check IDs and agent names", () => {
    const status = { captured_at_ms: 10, server, checks: [], agents: [] };
    for (const [ids, valid] of [
      [[], true], [["-", "0", "_", "a", "aa", "z"], true], [["a", "a"], false], [["z", "a"], false],
    ] as const) {
      const checks = ids.map(id => ({ id, name: "DB", kind: "tcp", group: null, link: null, stale: false, latest: null }));
      const agents = ids.map(name => ({ name, online: false, last_contact_ms: null }));
      expect(isStatus({ ...status, checks })).toBe(valid);
      expect(isStatus({ ...status, agents })).toBe(valid);
    }
  });

  it("checks startup grace and heartbeat ages at millisecond boundaries", () => {
    const status = { captured_at_ms: 2000, server, checks: [], agents: [] };
    for (const [uptime_ms, startup_grace_ms] of [[60_000, 10_000], [10_000, 60_000], [10, 10], [0, 0]] as const) {
      for (const in_startup_grace of [true, false]) {
        const info = { started_at_ms: 0, uptime_ms, startup_grace_ms, in_startup_grace };
        expect(isStatus({ ...status, server: info })).toBe(
          uptime_ms === startup_grace_ms || in_startup_grace === (uptime_ms < startup_grace_ms),
        );
      }
    }
    // uptime uses the monotonic clock even when the wall clock moved backward.
    expect(isStatus({ ...status, server: { ...server, started_at_ms: 3000 } })).toBe(true);
    for (const [last_contact_ms, online, valid] of [
      [2001, true, false], [2001, false, true], [2000, true, true], [2000, false, true],
      [1999, true, true], [1999, false, false], [1001, false, false], [1000, false, true], [1000, true, true],
    ] as const) {
      expect(isStatus({ ...status, agents: [{ name: "host", last_contact_ms, online }] })).toBe(valid);
    }
  });


  it("rejects incompatible API payloads before rendering", () => {
    const sample = { ...sampleDefaults, source: "server", checked_at_ms: 1, duration_ms: 2, outcome: "up" };
    const history = (item: unknown) => historyFor("db")({ samples: [item], next_cursor: null });
    expect(history(sample)).toBe(true);
    expect(history({ ...sample, duration_ms: -1 })).toBe(false);
    expect(history({ ...sample, status_code: 1000 })).toBe(false);
    expect(history({ ...sample, checked_at_ms: 9e15 })).toBe(false);
    expect(history({ ...sample, reason: "timeout" })).toBe(false);
    expect(history({ ...sample, outcome: "down", reason: "unknown" })).toBe(false);
    const tcp = { id: "db", name: "DB", group: null, link: null, kind: "tcp", stale: true, latest: sample,
      ...policy, interval_ms: 1000, timeout_ms: 2, expected_status: null, follow_redirects: null };
    const status = { captured_at_ms: 10, server, checks: [tcp], agents: [] };
    expect(isDetail(tcp)).toBe(true);
    for (const invalid of [
      { failure_threshold: 1001 }, { recovery_threshold: 0 }, { reminder_interval_ms: 999 },
      { depends_on: ["db"] }, { depends_on: ["abc", "abc"] }, { depends_on: ["z", "a"] },
      { source: "host" }, { report_within_ms: 1000 }, { success_within_ms: 1000 },
    ]) expect(isDetail({ ...tcp, ...invalid })).toBe(false);
    expect(isDetail({ ...tcp, timeout_ms: -1 })).toBe(false);
    const maxDuration = 9_223_372_036_854;
    expect(isDetail({ ...tcp, interval_ms: maxDuration, timeout_ms: maxDuration })).toBe(true);
    expect(isDetail({ ...tcp, interval_ms: maxDuration + 1 })).toBe(false);
    expect(isDetail({ ...tcp, timeout_ms: maxDuration + 1 })).toBe(false);
    expect(history({ ...sample, duration_ms: maxDuration })).toBe(true);
    for (const expected_status of [[], [99], [600], [200, 200], [204, 200]]) {
      expect(isDetail({ ...tcp, kind: "http", expected_status, follow_redirects: false })).toBe(false);
    }
    expect(isStatus(status)).toBe(true);
    const { detail, tls_expires_at_ms, ...summary } = sample;
    const compact = { ...tcp, latest: summary };
    expect(isStatus({ ...status, checks: [compact] })).toBe(true);
    expect(isDetail(compact)).toBe(false);
    expect(history(summary)).toBe(false);
    for (const latest of [
      { ...summary, source: "host" }, { ...summary, source: "" },
      { ...summary, checked_at_ms: null }, { ...summary, duration_ms: -1 },
      { ...summary, reason: "timeout" }, { ...summary, outcome: "down" },
      { ...summary, outcome: "down", reason: "unknown" }, { ...summary, status_code: 1000 },
    ]) expect(isStatus({ ...status, checks: [{ ...tcp, latest }] })).toBe(false);
    // an HTTP code can be recorded even when it cannot be configured as a success.
    for (const [status_code, accepted, recorded] of [
      [99, false, false], [100, true, true], [599, true, true], [600, false, true],
      [999, false, true], [1000, false, false], [200.5, false, false],
    ] as const) {
      for (const [latest, valid] of [
        [{ ...sample, status_code }, accepted],
        [{ ...sample, status_code, outcome: "down", reason: "unexpected_response" }, recorded],
      ] as const) {
        expect(isStatus({ ...status, checks: [{ ...tcp, latest }] })).toBe(valid);
        expect(isDetail({ ...tcp, latest })).toBe(valid);
        expect(history(latest)).toBe(valid);
      }
    }
    // a retained HTTP sample can be latest after the probe changes to TCP.
    const http = { ...sample, status_code: 200, tls_expires_at_ms: 42 };
    expect(isDetail({ ...tcp, latest: http })).toBe(true);
    expect(history(http)).toBe(true);
    const result = { check: "db", source: "host", run_id: "1", observed_at_ms: 1, outcome: "success" };
    const job = { ...sample, source: "host", duration_ms: 0, result };
    const reported = { ...tcp, ...reportedPolicy, kind: "reported", timeout_ms: 0 };
    const maxId = "a".repeat(128);
    const tooLong = maxId + "a";
    const longest = { ...job, source: maxId, result: { ...result, check: maxId, source: maxId } };
    expect(isDetail({ ...reported, source: maxId, id: maxId, latest: longest })).toBe(true);
    expect(isDetail({ ...reported, id: tooLong, latest: null })).toBe(false);
    expect(isStatus({ ...status, checks: [{ ...reported, id: tooLong, latest: null }] })).toBe(false);
    expect(isDetail({ ...tcp, id: tooLong })).toBe(true);
    expect(isDetail({ ...tcp, timeout_ms: 0 })).toBe(false);
    expect(isDetail({ ...reported, latest: job, timeout_ms: 1 })).toBe(false);
    expect(isDetail({ ...reported, report_within_ms: null })).toBe(false);
    expect(isDetail({ ...reported, report_within_ms: 999 })).toBe(false);
    expect(isDetail({ ...reported, success_within_ms: 999 })).toBe(false);
    expect(isDetail({ ...reported, latest: { ...job, source: "server" } })).toBe(false);
    expect(isDetail({ ...tcp, latest: job })).toBe(false);
    for (const [check, latest] of [
      [reported, { ...job, source: tooLong }],
      [reported, { ...job, checked_at_ms: 0 }],
      [reported, { ...job, duration_ms: 500 }],
      [tcp, { ...sample, duration_ms: 0.5 }],
      [tcp, { ...sample, duration_ms: maxDuration + 1 }],
      [reported, { ...job, status_code: 503 }],
      [reported, { ...job, outcome: "down", reason: "tls" }],
      [tcp, { ...sample, outcome: "skipped" }],
      [tcp, { ...sample, outcome: "down", reason: "job_failed" }],
      [tcp, { ...sample, outcome: "down", reason: "missing_report" }],
      [tcp, { ...sample, outcome: "down", reason: "stale_success" }],
      [tcp, { ...sample, outcome: "down", reason: "timeout", status_code: 503 }],
      [tcp, { ...sample, outcome: "down", reason: "unexpected_response" }],
    ] as const) {
      expect(isStatus({ ...status, checks: [{ ...check, latest }] })).toBe(false);
      expect(isDetail({ ...check, latest })).toBe(false);
      expect(history(latest)).toBe(false);
    }
    for (const latest of [job, sample]) {
      expect(history({ ...latest, tls_expires_at_ms: 42 })).toBe(false);
    }
    const unseen = { name: "host", online: false, last_contact_ms: null };
    expect(isStatus({ ...status, agents: [{ ...unseen, name: "a".repeat(1013) }] })).toBe(true);
    expect(isStatus({ ...status, agents: [{ ...unseen, name: "a".repeat(1014) }] })).toBe(false);
    expect(isStatus({ ...status, agents: [{ ...unseen, online: true }] })).toBe(false);
    for (const id of ["", "Bad", "../api", "\ud800"]) {
      const check = { ...tcp, id };
      expect(isStatus({ ...status, checks: [check] })).toBe(false);
      expect(isDetail(check)).toBe(false);
      expect(isStatus({ ...status, agents: [{ name: id, last_contact_ms: null, online: false }] })).toBe(false);
    }
    for (const next_cursor of ["", "\ud800"]) {
      expect(historyFor("db")({ samples: [sample], next_cursor })).toBe(false);
    }
    for (const key of ["stale", "latest", "group", "link", "name"]) {
      const incomplete = { ...tcp };
      Reflect.deleteProperty(incomplete, key);
      expect(isDetail(incomplete), key).toBe(false);
      expect(isStatus({ ...status, checks: [incomplete] }), key).toBe(false);
    }
    expect(isDetail({ ...tcp, follow_redirects: true })).toBe(false);
    expect(isStatus({ ...status, agents: [{ name: "nuc", last_contact_ms: null, online: "true" }] })).toBe(false);
  });


  it("keeps selected text with its visible evidence owner through replacement", () => {
    const ui = createDomHarness("incidents");
    const selection = document.getSelection()!;
    const row = (id: number, hidden = false) =>
      `<article data-owner="incident:${id}" ${hidden ? "hidden" : ""}><p>Repeated message</p></article>`;
    try {
      for (const next of [row(2) + row(1), row(2), row(1, true) + row(2)]) {
        ui.main.innerHTML = row(1) + row(2);
        const range = document.createRange();
        const text = ui.main.querySelector("p")!.firstChild!;
        range.setStart(text, 9);
        range.setEnd(text, 16);
        selection.removeAllRanges();
        selection.addRange(range);
        const restore = rememberSelection(ui.main);
        selection.removeAllRanges();
        ui.main.innerHTML = next;
        restore?.();
        if (next.endsWith(row(1))) {
          expect(selection.toString()).toBe("message");
          expect(selection.anchorNode?.parentElement?.closest("article")?.dataset.owner).toBe("incident:1");
        } else expect(selection.isCollapsed).toBe(true);
      }
    } finally {
      selection.removeAllRanges();
      ui.restoreGlobal();
    }
  });

  it("requires a unique visible owner and the original field on both sides of a selection", () => {
    const ui = createDomHarness("checks");
    const selection = document.getSelection()!;
    const row = '<article data-owner="check:a"><a>Open target</a><a data-field="target">Open target</a></article>';
    try {
      for (const mode of ["same", "changed", "duplicate", "hidden", "reused"]) {
        ui.main.innerHTML = mode === "duplicate" ? row + row : row;
        const link = ui.main.querySelector("a")!;
        const range = document.createRange();
        range.selectNodeContents(link);
        selection.removeAllRanges();
        selection.addRange(range);
        const restore = rememberSelection(ui.main);
        if (mode === "reused") link.closest("article")!.dataset.owner = "check:b";
        else {
          ui.main.innerHTML = row;
          const current = ui.main.querySelector("a")!;
          if (mode === "changed") current.textContent = "New name";
          if (mode === "hidden") current.className = "sr-only";
        }
        restore?.();
        if (mode === "same") {
          expect(selection.toString()).toBe("Open target");
          expect(ui.main.querySelector("a")!.contains(selection.anchorNode)).toBe(true);
        } else expect(selection.isCollapsed).toBe(true);
      }
    } finally {
      selection.removeAllRanges();
      ui.restoreGlobal();
    }
  });

  it("keeps a nested field but does not rebind a range across different observations", () => {
    const ui = createDomHarness("checks");
    const selection = document.getSelection()!;
    const rows = '<article data-owner="check:a"><span data-field="name"><a>API</a></span></article>' +
      '<article data-owner="check:b" data-version="1">failure</article><article data-owner="check:c">last</article>';
    try {
      for (const across of [false, true]) {
        ui.main.innerHTML = rows;
        const range = document.createRange();
        range.selectNodeContents(ui.main.querySelector("a")!);
        if (across) range.setEnd(ui.main.lastElementChild!.firstChild!, 4);
        selection.removeAllRanges();
        selection.addRange(range);
        const restore = rememberSelection(ui.main);
        ui.main.innerHTML = rows.replace('version="1"', 'version="2"');
        restore?.();
        expect(selection.toString()).toBe(across ? "" : "API");
      }
    } finally {
      selection.removeAllRanges();
      ui.restoreGlobal();
    }
  });


  it("keeps a pending first poll in the connecting state until it succeeds", async () => {
    const ui = createDomHarness("overview");
    const first = Promise.withResolvers<Response>();
    const handle = initDashboard(document, async path => path === overviewPath ? jsonResponse(emptyIncidents) : path === readinessPath ? forbidden() : first.promise)!;
    try {
      // visibility runs the same status tick as the one-second timer
      ui.setVisibility("hidden");
      ui.setVisibility("visible");
      expect(ui.live.querySelector(".pill")?.textContent).toBe("Connecting");
      first.resolve(jsonResponse({ captured_at_ms: 1, server, checks: [], agents: [] }));
      await Bun.sleep(0);
      expect(ui.live.querySelector(".pill")?.textContent).toBe("Live");
      expect(ui.live.querySelector(".pill")?.title).toContain("Updated");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("restores pending overview filters and moves focus when the agents link disappears", async () => {
    const ui = createDomHarness("overview");
    const agents = [{ name: "host", last_contact_ms: 1, online: true }];
    const handle = initDashboard(document, async path => path === readinessPath ? forbidden() : jsonResponse(path === overviewPath
      ? { incidents: [], next_cursor: null }
      : { captured_at_ms: 10, server, checks: [], agents }))!;
    try {
      ui.triggerPopState("/?q=backup");
      expect(ui.main.querySelector("#check-search")).toBeNull();
      await Bun.sleep(0);
      const search = ui.main.querySelector<HTMLInputElement>("#check-search")!;
      expect(search.value).toBe("backup");
      const link = ui.main.querySelector<HTMLAnchorElement>('a[href="/agents"]')!;
      link.focus();
      agents.pop();
      await handle.refresh();
      expect(link.hidden).toBe(true);
      expect(document.activeElement).toBe(search);
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("moves a failure out of a collapsed group, keeps focus on recovery and distinguishes stale and pending checks", async () => {
    const ui = createDomHarness("overview");
    const up = { ...sampleDefaults, source: "server", checked_at_ms: 1000, duration_ms: 20, outcome: "up" };
    const healthy = Array.from({ length: 46 }, (_, i) => ({
      id: "probe-" + String(i).padStart(2, "0"), name: "Probe " + i, kind: "tcp", group: i % 2 ? "Hosts" : null,
      link: null, stale: false, latest: up,
    }));
    let checks: unknown[] = healthy;
    let incidents: unknown[] = [];
    const handle = initDashboard(document, async path => path === readinessPath ? forbidden() : jsonResponse(path === overviewPath
      ? { incidents, next_cursor: null }
      : { captured_at_ms: 3000, server, checks, agents: [] }))!;
    try {
      await handle.refresh();
      const groups = () => ui.main.querySelectorAll<HTMLDetailsElement>("details[data-config-group]");
      ui.triggerPopState("/?q=absent#main-content");
      expect(ui.main.querySelector<HTMLInputElement>("#check-search")!.value).toBe("absent");
      expect(groups()).toHaveLength(0);
      ui.triggerPopState("/");
      expect(Array.from(groups(), d => d.querySelector("summary")!.textContent)).toEqual(["Hosts 23 of 23 healthy", "Ungrouped 23 of 23 healthy"]);
      expect(ui.main.querySelector("details[open]")).toBeNull();
      groups()[0]!.open = true;
      groups()[0]!.querySelector("summary")!.focus();
      checks = [{ ...healthy[0], latest: { ...up, outcome: "down", reason: "timeout" } }, ...healthy.slice(1)];
      incidents = [{ ...incident, check_id: "probe-00", source: "server", check_name: "Probe 0", reason: "timeout" }];
      await handle.refresh();
      expect(groups()[0]!.querySelectorAll("tbody tr:not([hidden])")).toHaveLength(10);
      groups()[0]!.querySelector(".show-more")!.click();
      expect(groups()[0]!.querySelectorAll("tbody tr:not([hidden])")).toHaveLength(23);
      await handle.refresh();
      expect(groups()[0]!.querySelector(".show-more")?.textContent).toBe("Show less");
      expect(groups()[0]!.open).toBe(true);
      expect(groups()[1]!.open).toBe(false);
      expect(document.activeElement).toBe(groups()[0]!.querySelector("summary"));
      const failed = ui.main.querySelector('[data-group="attention"] a')!;
      expect(failed.getAttribute("href")).toBe("/checks?check=probe-00");
      const timeline = ui.main.querySelector("article a")!;
      expect(timeline.getAttribute("href")).toBe("/incidents?incident=4");
      expect(timeline.textContent).toContain("Probe 0");
      expect(ui.main.querySelector("article")!.textContent).toContain("Timed out");
      expect(ui.main.querySelector("article time")!.title).toBe(localTime(1000));
      expect(groups()[1]!.querySelector("summary")!.textContent).toContain("22 of 23 healthy");
      ui.triggerPopState("/?status=up");
      expect(ui.main.querySelector('[data-config-group="__ungrouped__"] .group-health')?.textContent).toBe("22 of 23 healthy");
      ui.triggerPopState("/");
      timeline.focus();
      await handle.refresh();
      expect(document.activeElement).toBe(ui.main.querySelector("article a"));
      ui.main.querySelector('[data-group="attention"] a')!.focus();
      checks = healthy;
      incidents = [];
      await handle.refresh();
      expect(ui.main.querySelector("article")).toBeNull();
      expect(ui.main.querySelector('[data-group="attention"]')).toBeNull();
      expect(document.activeElement).toBe(ui.main.querySelector('details[open] [data-check-id="probe-00"] a'));

      checks = [
        { ...healthy[3], id: "backup", name: "Backup", kind: "reported", stale: true, latest: null },
        { ...healthy[1], id: "job-1", kind: "reported", stale: true, latest: null },
        { ...healthy[2], id: "job-2", kind: "reported", stale: true, latest: { ...up, source: "host", duration_ms: 0 } },
        { ...healthy[0], latest: null },
      ];
      incidents = [incident, { ...incident, id: 3, check_id: "job-2", check_name: "Probe 2", reason: "stale_success" },
        { ...incident, id: 2, check_id: "removed", check_name: "removed" }];
      await handle.refresh();
      expect(ui.main.querySelectorAll("article")).toHaveLength(3);
      const count = ui.main.querySelector(".metrics a[href*=firing] strong")!;
      expect(count.textContent).toBe("3");
      const warning=ui.main.querySelector<HTMLAnchorElement>(".metrics a[href*=attention]")!;
      warning.focus();
      await handle.refresh();
      expect(document.activeElement).toBe(warning);
      expect(ui.main.textContent).toContain("Missing report");
      expect(ui.main.textContent).toContain("Success overdue");
      expect(ui.main.querySelectorAll('[data-group="attention"] tbody tr')).toHaveLength(3);
      expect(ui.main.querySelectorAll('[data-group="pending"] tbody tr')).toHaveLength(1);
      expect(ui.main.querySelector('[data-group="pending"] tbody tr:last-child')!.textContent).toContain("Startup grace");
      ui.main.querySelector("article a")!.focus();
      incidents = [];
      checks = [];
      await handle.refresh();
      expect(document.activeElement).toBe(ui.main.querySelector("#check-search"));
      expect(ui.main.textContent).toContain("No checks configured.");
      expect(ui.main.querySelector(".open-incidents")?.hidden).toBe(true);
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("moves focus to search when the focused group or selector disappears", async () => {
    const ui = createDomHarness("overview");
    const sample = { ...sampleDefaults, source: "server", checked_at_ms: 1000, duration_ms: 20 };
    const check: CheckInfo = {
      id: "db", name: "DB", kind: "tcp", group: "Hosts", link: null, stale: false, latest: { ...sample, outcome: "up" },
    };
    const status = { captured_at_ms: 3000, server, checks: [check], agents: [] };
    const handle = initDashboard(document, async path => path === readinessPath ? forbidden() : jsonResponse(path === overviewPath ? emptyIncidents : status))!;
    try {
      await handle.refresh();
      const search = ui.main.querySelector("#check-search")!;
      const select = ui.main.querySelector<HTMLSelectElement>("#check-group-filter")!;
      ui.main.querySelector("summary")!.focus();
      check.latest = { ...sample, outcome: "down", reason: "timeout" };
      await handle.refresh();
      expect(ui.main.querySelector("summary")).toBeNull();
      expect(document.activeElement).toBe(search);
      select.focus();
      check.group = null;
      await handle.refresh();
      expect(select.hidden).toBe(true);
      expect(document.activeElement).toBe(search);
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("validates firing evidence before learning a pending check's source", async () => {
    const ui = createDomHarness("overview");
    let checks: unknown[] = [backup];
    let incidents: unknown[] = [{ ...incident, source: "remote", reason: "unexpected_response", status_code: 503 }];
    const handle = initDashboard(document, async path => path === readinessPath ? forbidden() : jsonResponse(path === overviewPath
      ? { incidents, next_cursor: null }
      : { captured_at_ms: 3000, checks, agents: [], server }))!;
    try {
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector("article")).toBeNull();

      // the first success can arrive before the recovery threshold is reached.
      const up = { ...sampleDefaults, source: "host", duration_ms: 0, outcome: "up", checked_at_ms: 2000 };
      checks = [{ ...backup, stale: false, latest: up }, { ...backup, id: "pending", name: "Pending" }];
      incidents = [{ ...incident, reason: "job_failed", consecutive_successes: 1, consecutive_failures: 0, last_success_at_ms: 2000 }];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector("article")!.textContent).toContain("Job failed");
      expect(ui.main.querySelector('[data-check-id="backup"]')!.textContent).toContain("Up");

      checks = [{ ...backup, latest: { ...up, outcome: "down", reason: "local_unhealthy" } }];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector('[data-check-id="backup"]')!.textContent).toContain("Up");

      // removal changes the displayed name but cannot transfer an open incident.
      checks = [];
      for (const invalid of [
        { ...incident, check_name: "backup", reason: "local_unavailable" },
        { ...incident, check_name: "backup", source: "remote" },
        { ...incident, check_name: "pending", check_id: "pending", source: "server", reason: "timeout" },
      ]) {
        incidents = [invalid];
        await handle.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(ui.main.querySelector("article")!.textContent).toContain("Job failed");
      }
      incidents = [{ ...incident, check_name: "backup" }];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector("article")!.textContent).toContain("Missing report");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("remembers pending, observed and removed check owners across a gap in both lists", async () => {
    const ui = createDomHarness("overview");
    const up = { ...sampleDefaults, source: "host", checked_at_ms: 1000, duration_ms: 0, outcome: "up" };
    const other = { ...up, source: "other" };
    const known = { ...backup, id: "known", name: "Known", latest: up, stale: false };
    const removed = { ...incident, check_id: "removed", check_name: "removed" };
    let checks: unknown[] = [backup, known];
    let incidents: unknown[] = [removed];
    const handle = initDashboard(document, async path => path === readinessPath ? forbidden() : jsonResponse(path === overviewPath
      ? { incidents, next_cursor: incidents.length === 3 ? "older" : null }
      : { captured_at_ms: 3000, checks, agents: [], server }))!;
    try {
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      checks = [];
      incidents = [7, 6, 5].map(id => ({ ...incident, id, check_id: "job-" + id, check_name: "job-" + id }));
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.textContent).not.toContain("removed");
      const before = ui.main.textContent;
      for (const invalid of [
        { checks: [{ ...backup, kind: "tcp" }], incidents: [] },
        { checks: [], incidents: [{ ...removed, source: "other" }] },
        { checks: [{ ...backup, latest: other }, { ...known, latest: other }], incidents: [] },
      ]) {
        checks = invalid.checks;
        incidents = invalid.incidents;
        await handle.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(ui.main.textContent).toBe(before);
      }
      checks = [backup, { ...known, latest: null }];
      incidents = [removed];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector("article")!.textContent).toContain("removed");
      // the failed poll must not have bound the pending check to the other source.
      checks = [{ ...backup, latest: up }, known];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector('[data-check-id="backup"]')!.textContent).toContain("Up");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it("binds Overview selection and timestamp disclosure to the original incident", async () => {
    const ui = createDomHarness("overview");
    const checks = [backup, { ...backup, id: "other" }];
    let items = [incident];
    const live = initDashboard(document, async path => path === readinessPath ? forbidden() : jsonResponse(path === overviewPath
      ? { incidents: items, next_cursor: null }
      : { captured_at_ms: 3000, checks, agents: [], server }))!;
    const selection = document.getSelection()!;
    try {
      await live.refresh();
      const reason = () => ui.main.querySelector(".open-incidents article strong")!;
      const opened = () => ui.main.querySelector<HTMLElement>("#opened-4")!;
      opened().click();
      opened().focus();
      const range = document.createRange();
      range.selectNodeContents(reason());
      selection.removeAllRanges();
      selection.addRange(range);
      const text = selection.toString();
      expect(text).toBeTruthy();
      const other = { ...incident, check_id: "other" };
      for (const changed of [other, { ...incident, opened_at_ms: 1001 }]) {
        items = [changed];
        await live.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(selection.toString()).toBe(text);
        expect(opened().closest("details")?.open).toBe(true);
        expect(document.activeElement).toBe(opened());
      }
      items = [{ ...incident, consecutive_failures: 2 }];
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(selection.toString()).toBe(text);
      expect(opened().closest("details")?.open).toBe(true);
      items = [];
      await live.refresh();
      expect(ui.main.querySelector("#opened-4")).toBeNull();
      items = [other];
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(opened().closest("details")?.open).toBe(false);
      expect(selection.toString()).toBe("");
    } finally {
      selection.removeAllRanges();
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("keeps the last valid overview when either inventory or incident relationships are invalid", async () => {
    const ui = createDomHarness("overview");
    const status = { captured_at_ms: 3000, checks: [backup], agents: [], server };
    const [other, third, fourth] = ["Other", "Third", "Fourth"].map((name, index) => ({
      ...incident, id: 3 - index, check_id: name.toLowerCase(), check_name: name,
    }));
    const checks = [backup, ...[fourth, other, third].map(item => ({ ...backup, id: item.check_id, name: item.check_name }))];
    let page: unknown = { incidents: [incident], next_cursor: null };
    const handle = initDashboard(document, async path => path === readinessPath ? forbidden() : jsonResponse(path === overviewPath ? page : status))!;
    try {
      await handle.refresh();
      const lastGood = ui.main.textContent;
      const lastUpdate = ui.live.querySelector(".pill")?.title;
      const removed = { ...incident, check_id: "removed", check_name: "removed" };
      const probe = { ...removed, source: "server" };
      for (const invalid of [
        { incidents: [{ ...incident, reason: null }] },
        ...invalidDiagnostics.map(detail => ({ incidents: [{ ...incident, detail }] })),
        { incidents: [{ ...incident, reason: "tls" }] },
        { incidents: [{ ...incident, status_code: 503 }] },
        { incidents: [{ ...removed, reason: "future_code" }] },
        { incidents: [{ ...removed, source: "x".repeat(129) }] },
        { incidents: [{ ...removed, check_id: "x".repeat(129), check_name: "x".repeat(129) }] },
        { incidents: [{ ...probe, reason: "job_failed" }], checks: [{ ...backup, id: "removed", name: "removed", kind: "tcp" }] },
        { incidents: [{ ...probe, reason: "timeout", status_code: 503 }] },
        { incidents: [{ ...probe, reason: "unexpected_response" }] },
        { incidents: [{ ...incident, opened_at_ms: "bad" }] },
        { incidents: [{ ...incident, source: "" }] },
        { incidents: [{ ...incident, source: "server" }] },
        { incidents: [{ ...incident, source: "remote" }] },
        { incidents: [{ ...incident, state: "recovered" }] },
        { incidents: [{ ...incident, recovered_at_ms: 1000 }] },
        { incidents: [{ ...incident, check_id: "other" }] },
        { incidents: [incident, { ...incident, id: 1 }] },
        { incidents: [incident, { ...other, id: incident.id }] },
        { incidents: [other, incident] },
        { incidents: [incident, other, third, fourth] },
        { incidents: [incident, other], next_cursor: "older" },
        { incidents: [incident], checks: [...checks, backup] },
      ]) {
        status.checks = invalid.checks ?? checks;
        page = { incidents: invalid.incidents, next_cursor: invalid.next_cursor ?? null };
        await handle.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(ui.live.querySelector(".pill")?.title).toBe(lastUpdate);
        expect(ui.main.textContent).toBe(lastGood);
      }
      status.checks = checks;
      page = { incidents: [incident, other, third], next_cursor: "older" };
      await handle.refresh();
      expect(Array.from(ui.main.querySelectorAll("article a"), link => link.textContent)).toEqual([
        "#4 Backup", "#3 Other", "#2 Third",
      ]);
      expect(ui.main.textContent).toContain("Fourth");
      expect(ui.main.querySelector(".metrics a[href*=firing] strong")?.textContent).toBe("More than 3");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  for (const deniedPath of [overviewPath, statusPath, readinessPath]) {
    it("clears overview evidence on delayed denial from " + deniedPath, async () => {
      const url = "http://localhost/?group=group%3AStorage";
      const ui = createDomHarness("overview", url);
      const status = { captured_at_ms: 3000, checks: [{ ...backup, group: "Storage" }], agents: [], server };
      const ready: Readiness = {
        ready: true, captured_at_ms: 3000, storage: "writable", sampled_at_ms: 2900,
        active_probes: 1, overdue_probes: [], last_evaluation_at_ms: 2900, evaluation_overdue: false,
        overdue_reports: 0, dry_run: false,
        actions: { pending_notifications: 0, pending_automations: 0, last_attempt_at_ms: null, last_attempt_outcome: null },
      };
      let deny = false;
      let calls = 0;
      const denied = Promise.withResolvers<Response>();
      const handle = initDashboard(document, async path => {
        calls++;
        if (deny) return path === deniedPath ? denied.promise : new Response(null, { status: 503 });
        if (path === readinessPath) return jsonResponse(ready);
        return jsonResponse(path === overviewPath ? { incidents: [incident], next_cursor: null } : status);
      })!;
      try {
        await handle.refresh();
        expect(ui.main.querySelector("article")?.textContent).toContain("Backup");
        expect(ui.main.querySelector("[data-vigilo-monitor]")?.textContent).toContain("Ready");
        deny = true;
        const refresh = handle.refresh();
        await Bun.sleep(0);
        denied.resolve(new Response(null, { status: deniedPath === overviewPath ? 403 : 401 }));
        await refresh;
        await Bun.sleep(0);
        expect(ui.live.textContent).toContain("Sign in required");
        expect(ui.main.textContent).not.toContain("Backup");
        expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
        expect(window.location.href).toBe(url);
        const before = calls;
        await handle.refresh();
        expect(calls).toBe(before);
      } finally {
        handle.destroy();
        ui.restoreGlobal();
      }
    });
  }

  it("enforces refresh traffic and DOM budgets for 46 active probes", async () => {
    const now = 1797382800000;
    const checks: CheckInfo<Sample>[] = Array.from({ length: 46 }, (_, idx) => {
      const isTcp = idx % 8 === 0;
      const isDown = idx === 1 || idx === 8;
      const id = idx < 23 ? `probe-${String(idx + 1).padStart(2, "0")}-internal` : `producer-${String(idx - 22).padStart(2, "0")}-internal`;
      return {
        id,
        name: idx % 3 === 0 ? `Service ${idx + 1}` : id,
        kind: isTcp ? "tcp" : "http",
        group: idx < 23 ? "Web" : "Hosts",
        link: idx % 5 === 0 ? `https://service-${idx + 1}.internal/` : null,
        stale: false,
        latest: idx === 45 ? null : {
          source: "server",
          checked_at_ms: now - idx * 1000,
          duration_ms: 15 + idx,
          outcome: isDown ? "down" : "up",
          reason: idx === 1 ? "unexpected_response" : idx === 8 ? "timeout" : null,
          status_code: isTcp || idx === 8 ? null : (idx === 1 ? 503 : 200),
          tls_expires_at_ms: isTcp ? null : now + 60 * 86_400_000,
          result: null,
          detail: idx === 1 ? "expected 200, got 503" : idx === 8 ? "context deadline exceeded" : null,
        },
      };
    });
    const agents: AgentInfo[] = Array.from({ length: 6 }, (_, idx) => ({
      name: `host-${idx + 1}`,
      last_contact_ms: idx === 5 ? null : now - idx * 30_000,
      online: idx < 3,
    }));

    const serverInfo: ServerInfo = {
      started_at_ms: now - 60_000,
      uptime_ms: 60_000,
      startup_grace_ms: 10_000,
      in_startup_grace: false,
    };
    const statusSnapshot: StatusSnapshot = {
      captured_at_ms: now,
      server: serverInfo,
      checks,
      agents,
    };
    const firing = {
      incidents: checks.filter(check => check.latest?.outcome === "down").map((check, i) => ({
        ...incidentFields, id: 2 - i, state: "firing", check_id: check.id, check_name: check.name,
        source: "server", reason: check.latest!.reason, status_code: check.latest!.status_code,
        detail: check.latest!.detail, opened_at_ms: now - 60000, last_evidence_at_ms: check.latest!.checked_at_ms,
      })),
      next_cursor: null,
    };
    await checkOverviewBudget(JSON.stringify(statusSnapshot), JSON.stringify(firing));
  });

  it("handles grouping, search, filters, focus preservation, stale, backoff, and 401 halt", async () => {
    const now = 1797382800000;
    let checksPayload: CheckInfo[] = [
      { id: "api", name: "Public API", kind: "http", group: "Web", link: "https://api.example/", stale: false, latest: { ...sampleDefaults, source: "server", checked_at_ms: now, duration_ms: 12, outcome: "up", status_code: 200 } },
      { id: "db", name: "Primary DB", kind: "tcp", group: "Storage", link: null, stale: false, latest: { ...sampleDefaults, source: "server", checked_at_ms: now, duration_ms: 45, outcome: "down", reason: "connect", detail: "connection refused" } },
      { id: "queue", name: "queue", kind: "http", group: null, link: null, stale: false, latest: null },
    ];
    const agentsPayload: AgentInfo[] = [
      { name: "backup", last_contact_ms: null, online: false },
      { name: "nuc", last_contact_ms: now, online: true },
    ];
    let mode: "ok" | "fail" | "unauth" | "malformed" = "ok";

    const harness = createDomHarness("overview");
    try {
      const handle = initDashboard(document, async (input) => {
        if (input === overviewPath) return jsonResponse(emptyIncidents);
        if (input === readinessPath) return mode === "unauth" ? new Response("unauthorized", { status: 401 }) : forbidden();
        if (mode === "unauth") return new Response("unauthorized", { status: 401 });
        if (mode === "fail") return new Response("unavailable", { status: 503 });
        if (String(input) === statusPath) {
          return jsonResponse({
            captured_at_ms: now,
            server: { started_at_ms: now - 65_000, uptime_ms: 65_000, startup_grace_ms: 0, in_startup_grace: false },
            checks: mode === "malformed" ? [{ ...checksPayload[0], name: "Invalid", stale: undefined }] : checksPayload,
            agents: agentsPayload,
          });
        }
        return new Response("not found", { status: 404 });
      })!;

      await handle.refresh();
      const groups = Array.from(harness.main.querySelectorAll("section.group"));
      expect(groups.map((g) => g.getAttribute("data-group"))).toEqual(["attention", "pending", "up"]);
      expect(harness.main.querySelectorAll("dl").length).toBe(0);
      expect(harness.main.querySelector(".server-meta")?.textContent).toContain("Server uptime");
      expect(harness.main.querySelector('a[href="/agents"] strong')?.textContent).toBe("1 / 2");
      const dbRow = harness.main.querySelector('tr[data-check-id="db"]')!;
      expect(dbRow.children[0].textContent).toBe("Primary DB");
      expect(dbRow.children[1].textContent).toBe("Storage");
      expect(dbRow.children[2].textContent).toBe("TCP");
      expect(dbRow.children[3].textContent).toBe("Down");
      expect(dbRow.children[4].textContent).toBe("Connection failed");
      const apiRow = harness.main.querySelector('tr[data-check-id="api"]')!;
      expect(apiRow.children[0].textContent).toBe("Public API Open target");

      const lastUpdate = harness.live.querySelector(".pill")!.title;
      expect(lastUpdate).toStartWith("Updated ");
      expect(harness.main.querySelector(".server-meta span[title]")?.title).toBe("Started " + localTime(now - 65_000));
      const lastGood = harness.main.textContent;
      mode = "malformed";
      await handle.refresh();
      expect(harness.live.textContent).toContain("Disconnected");
      expect(harness.main.textContent).toBe(lastGood);
      expect(harness.live.querySelector(".pill")?.title).toBe(lastUpdate);
      mode = "ok";

      // keep the external target focused until it disappears on the next update
      const external = 'tr[data-check-id="api"] [data-check-ext] a';
      harness.main.querySelector(external)!.focus();
      await handle.refresh();
      expect(document.activeElement).toBe(harness.main.querySelector(external));

      checksPayload = [
        { id: "api", name: "Public API", kind: "http", group: "Web", link: null, stale: false, latest: { ...sampleDefaults, source: "server", checked_at_ms: now + 30_000, duration_ms: 5001, outcome: "down", reason: "timeout" } },
        { id: "db", name: "Primary DB", kind: "tcp", group: "Storage", link: null, stale: false, latest: { ...sampleDefaults, source: "server", checked_at_ms: now + 30_000, duration_ms: 45, outcome: "down", reason: "connect" } },
        { id: "queue", name: "queue", kind: "http", group: null, link: null, stale: false, latest: null },
      ];
      await handle.refresh();
      expect(document.activeElement?.textContent).toBe("Public API");
      expect(harness.main.querySelector('tr[data-check-id="api"] th')?.textContent).toBe("Public API");
      expect(harness.main.querySelectorAll('section[data-group="attention"] tr[data-check-id]').length).toBe(2);

      // Search matches ID, display name, and group.
      const search = harness.main.querySelector("#check-search")!;
      search.value = "storage";
      search.dispatchEvent(new Event("input"));
      expect(Array.from(harness.main.querySelectorAll("tr[data-check-id]")).map((r) => r.getAttribute("data-check-id"))).toEqual([
        "db",
      ]);
      search.focus();
      search.setSelectionRange(1, 4);
      await handle.refresh();
      expect(document.activeElement).toBe(search);
      expect([search.selectionStart, search.selectionEnd]).toEqual([1, 4]);
      search.value = "que";
      search.dispatchEvent(new Event("input"));
      expect(Array.from(harness.main.querySelectorAll("tr[data-check-id]")).map((r) => r.getAttribute("data-check-id"))).toEqual([
        "queue",
      ]);
      search.value = "";
      search.dispatchEvent(new Event("input"));

      const filterBtns = Array.from(harness.main.querySelectorAll(".filter-group button"));
      const healthyBtn = filterBtns.find((b) => b.textContent === "Healthy")!;
      healthyBtn.click();
      expect(healthyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(window.location.search).toBe("?status=up");
      expect(harness.main.querySelector(".result-count")?.textContent).toBe("0 of 3 checks");
      expect(harness.main.querySelector("p:not(.result-count)")?.textContent).toBe("No checks match the active filter.");
      const allBtn = filterBtns.find((b) => b.textContent === "All")!;
      allBtn.click();

      // Configured group selector & By group mode with focus preservation.
      const groupSelect = harness.main.querySelector("#check-group-filter")!;
      expect(groupSelect.hidden).toBe(false);
      expect(Array.from(groupSelect.querySelectorAll("option")).map((o) => o.getAttribute("value"))).toEqual([
        "all",
        "group:Storage",
        "group:Web",
        UNGROUPED_KEY,
      ]);

      const apiFocusLink = harness.main.querySelector('tr[data-check-id="api"] a')!;
      apiFocusLink.focus();
      const byGroupBtn = filterBtns.find((b) => b.textContent === "By group")!;
      byGroupBtn.click();
      expect(byGroupBtn.getAttribute("aria-pressed")).toBe("true");
      expect(document.activeElement?.textContent).toBe("Public API");
      const configSections = Array.from(harness.main.querySelectorAll("section[data-config-group]"));
      expect(configSections.map((s) => s.getAttribute("data-config-group"))).toEqual([
        "group:Storage",
        "group:Web",
        UNGROUPED_KEY,
      ]);
      expect(configSections[0].querySelector("h2")?.textContent).toBe("Storage");

      groupSelect.value = "group:Storage";
      groupSelect.dispatchEvent(new Event("change"));
      expect(Array.from(harness.main.querySelectorAll("tr[data-check-id]")).map((r) => r.getAttribute("data-check-id"))).toEqual([
        "db",
      ]);
      groupSelect.value = UNGROUPED_KEY;
      groupSelect.dispatchEvent(new Event("change"));
      expect(Array.from(harness.main.querySelectorAll("tr[data-check-id]")).map((r) => r.getAttribute("data-check-id"))).toEqual([
        "queue",
      ]);
      groupSelect.value = "all";
      groupSelect.dispatchEvent(new Event("change"));
      filterBtns.find((b) => b.textContent === "By status")!.click();

      // Pause & disconnected & 401 states.
      const pauseBtn = harness.live.querySelector("button")!;
      pauseBtn.click();
      expect(pauseBtn.getAttribute("aria-pressed")).toBe("true");
      expect(harness.live.querySelector(".pill")?.textContent).toBe("Paused");
      pauseBtn.click();
      expect(pauseBtn.getAttribute("aria-pressed")).toBe("false");

      mode = "fail";
      await handle.refresh();
      expect(harness.live.querySelector(".pill")?.textContent).toBe("Disconnected");
      expect(harness.banner.hidden).toBe(false);
      expect(harness.announce.textContent).toContain("Connection lost");

      await handle.refresh();
      expect(harness.banner.textContent).toContain("retry #2");
      pauseBtn.click();
      pauseBtn.click();
      await Bun.sleep(0);
      expect(harness.banner.textContent).toContain("retry #3");
      mode = "ok";
      await handle.refresh();
      mode = "fail";
      await handle.refresh();
      expect(harness.banner.textContent).toContain("retry #1");

      mode = "unauth";
      await handle.refresh();
      expect(harness.live.querySelector(".pill")?.textContent).toBe("Sign in required");
      expect(harness.banner.textContent).toContain("Reload to sign in");

      // authorization failures halt manual and automatic updates until reload.
      mode = "ok";
      harness.live.querySelectorAll("button")[1]!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(harness.live.querySelector(".pill")?.textContent).toBe("Sign in required");
      await handle.refresh();
      expect(harness.live.querySelector(".pill")?.textContent).toBe("Sign in required");

      // Visibility pause/resume.
      harness.setVisibility("hidden");
      harness.setVisibility("visible");
      handle.destroy();
    } finally {
      harness.restoreGlobal();
    }

    // Checks page drill-down, availability strip, latency chart, diagnostic callout, pushState/popstate, and pagination.
    const checksHarness = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=api");
    try {
      const apiDetail: CheckDetail = {
        id: "api",
        name: "Public API",
        kind: "http",
        group: "Web",
        link: null,
        ...policy, interval_ms: 15_000,
        timeout_ms: 5_000,
        expected_status: [200, 204],
        follow_redirects: false,
        stale: false,
        latest: {
          ...sampleDefaults, source: "server",
          checked_at_ms: now,
          duration_ms: 42,
          outcome: "down",
          reason: "unexpected_response",
          status_code: 503,
          tls_expires_at_ms: now + 5 * 86_400_000,
          detail: "expected 200, got 503",
        },
      };
      const dbDetail: CheckDetail = {
        id: "db",
        name: "Primary DB",
        kind: "tcp",
        group: "Storage",
        link: null,
        ...policy, interval_ms: 30_000,
        timeout_ms: 2_000,
        expected_status: null,
        follow_redirects: null,
        stale: false,
        latest: {
          ...sampleDefaults, source: "server",
          checked_at_ms: now,
          duration_ms: 9,
          outcome: "up",
        },
      };
      const apiHistoryPage1: HistoryPage = {
        samples: [
          {
            ...sampleDefaults, source: "server",
            checked_at_ms: now,
            duration_ms: 42,
            outcome: "down",
            reason: "unexpected_response",
            status_code: 503,
            tls_expires_at_ms: now + 5 * 86_400_000,
            detail: "expected 200, got 503",
          },
          {
            ...sampleDefaults, source: "server",
            checked_at_ms: now - 15_000,
            duration_ms: 19,
            outcome: "up",
            status_code: 200,
            tls_expires_at_ms: now + 5 * 86_400_000,
          },
        ],
        next_cursor: "page2",
      };
      const apiHistoryPage2: HistoryPage = {
        samples: [
          {
            ...sampleDefaults, source: "server",
            checked_at_ms: now - 30_000,
            duration_ms: 24,
            outcome: "up",
            status_code: 200,
            tls_expires_at_ms: now + 5 * 86_400_000,
          },
        ],
        next_cursor: null,
      };
      const dbHistoryPage: HistoryPage = {
        samples: [
          {
            ...sampleDefaults, source: "server",
            checked_at_ms: now,
            duration_ms: 9,
            outcome: "up",
          },
        ],
        next_cursor: null,
      };

      let denyPoll = false;
      let pendingPage = false;
      const settings = checksHarness.main.querySelector("[data-check-settings]")!;
      settings.setAttribute("data-check-settings", "api");
      settings.innerHTML = '<div class="table-scroll" data-focus="samples" tabindex="0"></div>';
      const scroller = () => checksHarness.main.querySelector<HTMLElement>('[data-focus="samples"]')!;
      scroller().scrollLeft = 25;
      const handle = initChecks(document, async (input, options) => {
        if (denyPoll) return new Response(null, { status: 403 });
        const reqUrl = new URL(String(input), "http://127.0.0.1");
        const path = reqUrl.pathname;
        if (String(input) === statusPath) {
          return jsonResponse({
            captured_at_ms: now,
            server: { started_at_ms: now - 65_000, uptime_ms: 65_000, startup_grace_ms: 0, in_startup_grace: false },
            // extra fields on a summary cannot establish a valid check detail
            checks: checksPayload.map(check => check.id === "db"
              ? { ...check, ...policy, interval_ms: 1000, timeout_ms: 200, follow_redirects: false, expected_status: [204] } : check),
            agents: agentsPayload,
          });
        }
        if (path === "/api/v1/checks/api") return jsonResponse(apiDetail);
        if (path === "/api/v1/checks/db") return jsonResponse(dbDetail);
        if (path === "/api/v1/checks/api/history") {
          const cursor = reqUrl.searchParams.get("cursor");
          if (!cursor) return jsonResponse(apiHistoryPage1);
          if (pendingPage) {
            return new Promise<Response>((_, reject) => {
              options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
          }
          return cursor === "retry" ? jsonResponse(apiHistoryPage2) : new Response(null, { status: 503 });
        }
        if (path === "/api/v1/checks/db/history") return jsonResponse(dbHistoryPage);
        return new Response("not found", { status: 404 });
      })!;

      await handle.refresh();
      expect(document.activeElement).not.toBe(scroller());
      expect(scroller().scrollLeft).toBe(25);
      scroller().focus();
      scroller().scrollLeft = 60;
      apiHistoryPage1.samples[1]!.checked_at_ms = now;
      await handle.refresh();
      expect(document.activeElement).toBe(scroller());
      expect(scroller().scrollLeft).toBe(60);
      expect(checksHarness.main.querySelector(".charts-grid .chart-summary")?.textContent).toBe("1 of 2 passed at one observation time · 1 failed");
      apiHistoryPage1.samples[1]!.checked_at_ms = now - 15_000;
      const olderSample = apiHistoryPage1.samples[1]!;
      const duration = olderSample.duration_ms;
      for (const [ms, tick] of [[5001, 10000], [9_223_372_036_854, 10_000_000_000_000]] as const) {
        olderSample.duration_ms = ms;
        await handle.refresh();
        const axis = checksHarness.main.querySelector(".chart-svg .chart-axis")!;
        expect(axis.textContent).toBe(tick + " ms");
        expect(Number(axis.getAttribute("x"))).toBeGreaterThan(8 * String(tick).length + 23);
        expect(checksHarness.main.querySelector(".chart-point")?.getAttribute("aria-label")).toContain(ms + " ms");
      }
      olderSample.duration_ms = duration;
      const currentSample = apiHistoryPage1.samples.shift()!;
      await handle.refresh();
      const latest = checksHarness.main.querySelector(".check-detail > .detail-grid")!;
      expect(latest.textContent).toContain("HTTP status503");
      expect(latest.textContent).toContain("Duration42 ms");
      const selection = document.getSelection()!;
      for (const selector of [".detail-badges .pill", ".check-detail > .detail-grid dd", ".detail-header h2"]) {
        const value = () => selector.endsWith("dd")
          ? [...checksHarness.main.querySelectorAll(selector)].find(el => el.textContent === "503")!
          : checksHarness.main.querySelector(selector)!;
        const range = document.createRange();
        range.selectNodeContents(value());
        selection.removeAllRanges();
        selection.addRange(range);
        const text = selection.toString();
        expect(text).toBeTruthy();
        apiDetail.latest!.checked_at_ms++;
        await handle.refresh();
        expect(checksHarness.live.textContent).toContain("Live");
        expect(value().textContent).toBe(text);
        expect(selection.toString()).toBe(selector.endsWith("h2") ? text : "");
      }
      selection.removeAllRanges();
      apiDetail.latest!.checked_at_ms = now;
      apiHistoryPage1.samples.unshift(currentSample);
      await handle.refresh();
      const detailSection = checksHarness.main.querySelector(".check-detail")!;
      expect(detailSection.querySelector("h2")?.textContent).toBe("Public API");
      expect(detailSection.querySelector(".detail-id")?.textContent).toBe("api");
      expect(detailSection.querySelector(".diag-callout")?.textContent).toContain("expected 200, got 503");
      expect(detailSection.querySelector(".detail-grid .pill")?.getAttribute("data-tone")).toBe(formatTlsExpiry(now + 5 * 86_400_000, Date.now()).tone);
      expect(detailSection.querySelector(".detail-grid")?.textContent).toContain("200, 204");
      expect(detailSection.querySelector(".detail-grid")?.textContent).toContain("15s");

      // SVG availability strip and latency chart with interactive readout & accessible fallback.
      const availSvg = detailSection.querySelector("svg.avail-svg")!;
      expect(availSvg.querySelector("title")?.textContent).toContain("50.0%");
      expect(availSvg.querySelector("desc")?.textContent).toContain("1 passing and 1 failing");
      const firstBar = availSvg.querySelectorAll("rect.avail-bar")[0];
      expect(firstBar.getAttribute("height")).not.toBe(firstBar.nextElementSibling!.getAttribute("height"));
      firstBar.dispatchEvent(new Event("focus"));
      expect(detailSection.querySelector(".chart-readout")?.textContent).toContain("Up");

      firstBar.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
      expect(document.activeElement).toBe(firstBar.nextElementSibling);
      const readout = detailSection.querySelector(".chart-readout")!;
      expect(readout.textContent).toContain(localTime(now));
      firstBar.dispatchEvent(new MouseEvent("click"));
      expect(readout.textContent).toContain(localTime(now - 15_000));
      expect(detailSection.querySelector(".check-detail > .detail-grid")?.textContent).toContain(localTime(now + 5 * 86_400_000));
      const latencySvg = detailSection.querySelector("svg.chart-svg")!;
      expect(latencySvg.textContent).toContain(axisTime(now));
      expect(latencySvg.querySelector("title")?.textContent).toContain("2 samples");
      expect(latencySvg.querySelectorAll('rect.chart-point[data-tone="ok"]')).toHaveLength(1);
      expect(latencySvg.querySelectorAll('rect.chart-point[data-tone="bad"]')).toHaveLength(1);
      expect(detailSection.querySelector("details.chart-alt")?.textContent).toContain("Unexpected response: 1");

      expect(detailSection.querySelector(".history-section h2")?.textContent).toBe("History");
      const historyWrap = checksHarness.main.querySelector("[data-vigilo-history]")!;
      const headers = Array.from(historyWrap.querySelectorAll("thead th")).map((th) => th.textContent);
      expect(headers).toEqual(["Time", "Result", "Reason", "HTTP status", "TLS expiry", "Duration", "Detail"]);
      const rowCells = Array.from(historyWrap.querySelectorAll("tbody td")).map((td) => td.textContent);
      expect(rowCells[1]).toBe("Down");
      expect(rowCells[2]).toBe("Unexpected response");
      expect(rowCells[3]).toBe("503");
      expect(rowCells[4]).toBe(localTime(now + 5 * 86_400_000));
      expect(rowCells[5]).toBe("42 ms");
      expect(rowCells[6]).toBe("expected 200, got 503");

      // Show older results via cursor & keep merged samples deduplicated across polls.
      const loadMoreBtn = detailSection.querySelector(".history-actions button")!;
      expect(loadMoreBtn.textContent).toBe("Show older results");
      loadMoreBtn.focus();
      loadMoreBtn.click();
      expect(document.activeElement?.getAttribute("aria-disabled")).toBe("true");
      await new Promise((r) => setTimeout(r, 0));
      expect(document.activeElement?.getAttribute("aria-disabled")).toBe("false");
      expect(checksHarness.main.querySelector(".history-actions [role=alert]")?.textContent).toContain("Could not load older results.");
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(2);
      // Identical anonymous probes can straddle the cursor. Keep both, even
      // after a poll overlaps the first page or shifts the duplicate off it.
      apiHistoryPage2.samples.unshift({ ...apiHistoryPage1.samples[1]! });
      apiHistoryPage1.next_cursor = "retry";
      await handle.refresh();
      checksHarness.main.querySelector(".history-actions button")!.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(4);
      expect(checksHarness.main.querySelector(".history-actions button")).toBeNull();
      expect(checksHarness.main.textContent).not.toContain("Could not load older results.");
      expect(document.activeElement).toBe(checksHarness.main.querySelector(".history-section"));

      await handle.refresh();
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(4);

      // History filter: Failures only.
      const histBtns = Array.from(checksHarness.main.querySelectorAll(".history-header button"));
      histBtns.find((b) => b.textContent.startsWith("Failures only"))!.click();
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(1);
      expect(window.location.search).toContain("history=failures");
      expect(checksHarness.main.querySelector('tr[data-check-id="db"] a')?.getAttribute("href")).toContain("history=failures");
      Array.from(checksHarness.main.querySelectorAll(".history-header button")).find((b) => b.textContent.startsWith("All"))!.click();
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(4);

      const breakdown = checksHarness.main.querySelector("details.chart-alt")!;
      breakdown.open = true;
      histBtns[0].focus();
      await handle.refresh();
      expect(checksHarness.main.querySelector("details.chart-alt")).toBe(breakdown);
      apiHistoryPage1.samples.pop();
      apiHistoryPage1.samples.unshift({ ...apiHistoryPage1.samples[0], checked_at_ms: now + 15000 });
      await handle.refresh();
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(5);
      expect(checksHarness.main.querySelector("details.chart-alt")?.open).toBe(true);
      expect(document.activeElement).toBe(checksHarness.main.querySelector(".history-header button"));
      expect(checksHarness.main.querySelectorAll('.chart-point[tabindex="0"]')).toHaveLength(1);

      // In-place check selection updates URL and loads db drill-down.
      const dbLink = checksHarness.main.querySelector('tr[data-check-id="db"] a')!;
      dbLink.click();
      expect(checksHarness.main.querySelector(".check-detail h2")?.textContent).toBe("Primary DB");
      expect(checksHarness.main.querySelector(".settings")).toBeNull();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      expect(history.length).toBe(checksHarness.initialHistoryLength + 1);
      expect(window.location.href).toBe("http://127.0.0.1:8080/checks?check=db");
      expect(checksHarness.main.querySelector(".check-detail h2")?.textContent).toBe("Primary DB");
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(1);

      expect(checksHarness.main.querySelector("details.chart-alt")).toBeNull();
      expect(checksHarness.main.querySelectorAll("rect.chart-point")).toHaveLength(1);

      // Browser back/popstate switches selection back to api.
      checksHarness.triggerPopState("/checks?check=api&q=public&by=group&history=failures");
      expect(checksHarness.main.querySelector("#check-search")!.value).toBe("public");
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      expect(checksHarness.main.querySelector(".check-detail h2")?.textContent).toBe("Public API");

      expect(checksHarness.main.querySelector(".history-header button[aria-pressed=true]")?.textContent).toBe("Failures only");
      expect(checksHarness.main.querySelectorAll("tr[data-check-id]")).toHaveLength(1);
      // Rolling history changes both latency indices and availability bucket boundaries.
      const success = { ...apiHistoryPage1.samples[0]!, outcome: "up" as const, reason: null, status_code: 200, detail: null };
      // Follow keyboard and pointer samples independently as two buckets merge and split.
      const slots = () => checksHarness.main.querySelectorAll<SVGElement>(".avail-bar");
      const slotReadout = () => checksHarness.main.querySelector(".avail-svg + .chart-readout")?.textContent;
      const resize = async (length: number) => {
        apiHistoryPage1.samples = Array.from({ length }, (_, i) => ({
          ...success, checked_at_ms: now - (100 - length + i) * 1000,
        }));
        await handle.refresh();
      };
      await resize(60);
      slots()[29].focus();
      const focused = slots()[29].getAttribute("aria-label");
      slots()[30].dispatchEvent(new MouseEvent("mouseenter"));
      const hovered = slots()[30].getAttribute("aria-label");
      expect(slotReadout()).toBe(hovered);
      await resize(62);
      expect(slotReadout()).toContain("2 of 2 up");
      await resize(63);
      expect(document.activeElement?.getAttribute("aria-label")).toBe(focused);
      expect(slotReadout()).toBe(hovered);
      apiHistoryPage1.samples = [success, success];
      await handle.refresh();
      slots()[1].focus();
      apiHistoryPage1.samples = [success];
      await handle.refresh();
      expect(document.activeElement).toBe(checksHarness.main.querySelector(".history-section"));
      expect(slotReadout()).not.toBe(slots()[0].getAttribute("aria-label"));

      apiHistoryPage1.samples = Array.from({ length: 100 }, (_, i) => ({
        ...(i === 49 ? currentSample : success), checked_at_ms: now - i * 1000,
      }));
      await handle.refresh();
      const roll = async (step: number) => {
        apiHistoryPage1.samples.pop();
        apiHistoryPage1.samples.unshift({ ...success, checked_at_ms: now + step * 1000 });
        await handle.refresh();
      };
      const failure = () => checksHarness.main.querySelector<SVGElement>('.chart-point[data-tone="bad"]')!;
      const filter = checksHarness.main.querySelector<HTMLButtonElement>(".history-header button")!;
      filter.focus();
      failure().dispatchEvent(new MouseEvent("click"));
      const latencyText = () => checksHarness.main.querySelector(".chart-svg + .chart-readout")?.textContent;
      const tapped = latencyText();
      expect(tapped).toBe(failure().getAttribute("aria-label"));
      await roll(0);
      expect(latencyText()).toBe(tapped);
      expect(document.activeElement).toBe(checksHarness.main.querySelector(".history-header button"));
      failure().focus();
      const inspected = document.activeElement?.getAttribute("aria-label");
      await roll(1);
      expect(document.activeElement).toBe(failure());
      expect(document.activeElement?.getAttribute("aria-label")).toBe(inspected);
      const slot = () => checksHarness.main.querySelector<SVGElement>('.avail-bar:not([data-tone="ok"])')!;
      slot().focus();
      await roll(2);
      expect(document.activeElement).toBe(slot());
      await roll(3);
      expect(document.activeElement).toBe(slot());
      apiHistoryPage1.samples = [success];
      await handle.refresh();
      expect(document.activeElement).toBe(checksHarness.main.querySelector(".history-section"));
      await roll(4);
      expect(document.activeElement).toBe(checksHarness.main.querySelector(".history-section"));
      checksHarness.main.querySelector(".history-header button")!.focus();
      const cursor = apiHistoryPage1.next_cursor;
      apiHistoryPage1.samples = [];
      apiHistoryPage1.next_cursor = null;
      await handle.refresh();
      expect(document.activeElement).toBe(checksHarness.main.querySelector("[data-vigilo-detail]"));
      apiHistoryPage1.next_cursor = cursor;

      apiHistoryPage1.samples = Array.from({ length: 10 }, (_, i) => ({ ...currentSample, checked_at_ms: now - i * 1000 }));
      apiHistoryPage2.samples = [{ ...currentSample, checked_at_ms: now - 20_000 }];
      apiHistoryPage2.next_cursor = "another";
      await handle.refresh();
      const olderButton = checksHarness.main.querySelector<HTMLButtonElement>(".history-actions button")!;
      olderButton.focus();
      olderButton.click();
      await Bun.sleep(0);
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr:not([hidden])")).toHaveLength(11);
      expect(document.activeElement).toBe(checksHarness.main.querySelector(".history-actions button"));
      pendingPage = true;
      checksHarness.main.querySelector(".history-actions button")!.click();
      expect(checksHarness.main.querySelector(".history-actions button")?.textContent).toBe("Loading…");
      denyPoll = true;
      await handle.refresh();
      expect(checksHarness.main.querySelector(".history-actions button")).toBeNull();
      expect(checksHarness.main.querySelector("[data-vigilo-detail]")).toBeNull();
      expect(checksHarness.main.textContent).not.toContain("Could not load older results.");
      handle.destroy();
    } finally {
      checksHarness.restoreGlobal();
    }

    // pure model boundary checks
    expect(safeHttpUrl("https://example.com/ok")).toBe("https://example.com/ok");
    expect(safeHttpUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080/");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("  ")).toBeNull();
    expect(configuredGroups(checksPayload).map((g) => g.key)).toEqual(["group:Storage", "group:Web", UNGROUPED_KEY]);
    expect(configuredGroups(checksPayload).map((g) => g.label)).toEqual([
      "Storage",
      "Web",
      "Ungrouped",
    ]);
    const reserved = ["all", "__ungrouped__", null].map((group) => ({ ...checksPayload[0], group }));
    expect(configuredGroups(reserved)).toHaveLength(3);
    for (const { key } of configuredGroups(reserved)) {
      expect(filterChecks(reserved, "", "all", key)).toHaveLength(1);
    }
    expect(formatDurationMs(500)).toBe("500 ms");
    expect(formatDurationMs(15_000)).toBe("15s");
    expect(formatDurationMs(1_500)).toBe("1.5s");
    expect(formatExpectedStatus(null)).toBe("2xx (default)");
    expect(formatExpectedStatus([405, 401])).toBe("401, 405");
    expect(formatTlsExpiry(now + 5 * 86_400_000, now).tone).toBe("warn");
    expect(formatTlsExpiry(now - 2 * 86_400_000, now)).toMatchObject({ tone: "bad", summary: "Expired 2d ago" });
    expect(formatTlsExpiry(now + 30 * 86_400_000, now).tone).toBe("ok");
    expect(niceScaleMax(0)).toBe(10);
    expect(niceScaleMax(42)).toBe(50);
    expect(niceScaleMax(210)).toBe(250);
    const merged = mergeHistorySamples(
      [{ source: "server", checked_at_ms: 2000, duration_ms: 10, outcome: "up" }],
      [
        { source: "server", checked_at_ms: 2000, duration_ms: 10, outcome: "up" },
        { source: "server", checked_at_ms: 1000, duration_ms: 20, outcome: "down", reason: "timeout" },
      ],
    );
    expect(merged.length).toBe(2);
    const probes = [merged[0], merged[0]];
    for (const pages of [[probes, merged], [merged, probes], [probes, probes, merged]]) {
      const all = mergeHistorySamples(...pages);
      expect(all.length).toBe(3);
      expect(summarizeSamples(all).availabilityPct).toBeCloseTo(200 / 3);
    }
    expect(summarizeSamples([])).toMatchObject({ total: 0, medianMs: null, availabilityPct: null });
    const tied = summarizeSamples([{ ...merged[0], duration_ms: 42 }, merged[0]]);
    expect(tied.latestMs).toBe(42);
    expect(tied.chronological.map((sample) => sample.duration_ms)).toEqual([10, 42]);
    const sampleStats = summarizeSamples(merged);
    expect(sampleStats.availabilityPct).toBe(50);
    expect(sampleStats.medianMs).toBe(15);
    expect(sampleStats.p95Ms).toBe(20);
    expect(sampleStats.reasonCounts).toEqual([{ reason: "timeout", label: "Timed out", count: 1 }]);
    expect(buildAvailabilitySlots(sampleStats.chronological, 60).map((s) => s.tone)).toEqual(["bad", "ok"]);
    expect(buildAvailabilitySlots(Array.from({ length: 120 }, (_, i) => ({
      source: "server",
      checked_at_ms: i * 1000,
      duration_ms: 10,
      outcome: i % 2 === 0 ? "up" : "down",
    })), 10).every((s) => s.tone === "warn")).toBe(true);
    const backdated = summarizeSamples([{ ...merged[0], checked_at_ms: 1500 }, ...merged]).chronological;
    const series = buildLatencySeries(backdated, 600, 170, { top: 14, right: 12, bottom: 26, left: 48 });
    expect(series.points.map((p) => p.x)).toEqual([48, 318, 588]);
    expect(series.linePath).toStartWith("M");
    expect(series.linePath.split(" L")).toHaveLength(2);
    const gap = buildLatencySeries([merged[0],merged[1],merged[0]],600,170,{top:14,right:12,bottom:26,left:48});
    expect(gap.linePath.match(/M/g)).toHaveLength(2);
    expect(gap.linePath).not.toContain("L");
    const singleSeries = buildLatencySeries([merged[0]], 600, 170, { top: 14, right: 12, bottom: 26, left: 48 });
    expect(singleSeries.points.length).toBe(1);
    expect(singleSeries.points[0].x).toBe(318);

    expect(formatUptime(3661_000)).toBe("1h1m1s");
    let clock = syncUptimeClock(undefined, { started_at_ms: 1000, uptime_ms: 10_000 }, 20_000);
    expect(currentUptimeMs(clock, "live", 23_400)).toBe(13_400);
    // Minor (<1.5s) poll latency drift stays monotonic rather than jumping backward.
    clock = syncUptimeClock(clock, { started_at_ms: 1000, uptime_ms: 14_800 }, 25_000);
    expect(currentUptimeMs(clock, "live", 25_000)).toBe(15_000);
    // Server restart resets clock cleanly.
    clock = syncUptimeClock(clock, { started_at_ms: 30_000, uptime_ms: 1_000 }, 31_000);
    expect(currentUptimeMs(clock, "live", 32_000)).toBe(2_000);
    // Freeze on disconnect/stale/pause stops ticking without jumping.
    const frozen = freezeUptimeClock(clock, 34_000);
    expect(currentUptimeMs(frozen, "disconnected", 40_000)).toBe(4_000);
    expect(currentUptimeMs(frozen, "stale", 40_000)).toBe(4_000);
    expect(currentUptimeMs(frozen, "paused", 40_000)).toBe(4_000);
    expect(currentUptimeMs(frozen, "unauthorized", 40_000)).toBe(4_000);
    expect(checkDisplayName({ id: "api", kind: "http" })).toBe("api");
    expect(checkDisplayName({ id: "api", name: "Public API", kind: "http" })).toBe("Public API");
    expect(checkOutcomeLabel({ id: "q", kind: "http", latest: null }, true)).toBe("Startup grace");
    expect(checkOutcomeLabel({ id: "q", kind: "reported", latest: null }, true)).toBe("Pending");
    expect(checkOutcomeLabel({ id: "q", kind: "http", latest: null }, false)).toBe("Pending");
    expect(checkOutcomeLabel({ id: "q", kind: "http", stale: true, latest: { ...sampleDefaults, source: "server", checked_at_ms: 0, duration_ms: 1, outcome: "up" } })).toBe("Up (Stale)");
    expect(checkOutcomeTone({ id: "q", kind: "http", stale: true, latest: { ...sampleDefaults, source: "server", checked_at_ms: 0, duration_ms: 1, outcome: "up" } })).toBe("warn");
    expect(kindLabel("http")).toBe("HTTP");
    expect(kindLabel("tcp")).toBe("TCP");
    expect(reasonLabel("unexpected_response")).toBe("Unexpected response");
    expect(reasonLabel("timeout")).toBe("Timed out");
    expect(reasonLabel(null)).toBe("");
    expect(nextBackoffMs(0)).toBe(POLL_INTERVAL_MS);
    expect(nextBackoffMs(1)).toBe(10_000);
    expect(nextBackoffMs(2)).toBe(20_000);
    expect(nextBackoffMs(3)).toBe(40_000);
    expect(nextBackoffMs(4)).toBe(MAX_BACKOFF_MS);
    expect(nextBackoffMs(5)).toBe(MAX_BACKOFF_MS);
    expect(deriveConnectionState({ paused: false, conn: "live", sinceMs: 1000, nowMs: 1000 + STALE_AFTER_MS + 1 })).toBe("stale");
    expect(selectStatusMessage("stale", 0).banner).toContain("fresh data");
    expect(filterAgents(agentsPayload, "nuc", "online").map((a) => a.name)).toEqual(["nuc"]);
    expect(filterChecks(checksPayload, "", "attention")).toHaveLength(2);
    expect(inventoryRows(checksPayload, "", "all", "all", "duration").map(c=>c.id)).toEqual(["api","db","queue"]);
  });
});
