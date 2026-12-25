// @vitest-environment happy-dom
import { describe, expect, it, setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";
import { gzipSync } from "node:zlib";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { checkServer, fixturePrefix, request, writeConfig } from "./fixtures";
import { spec, validate } from "./openapi";

import { rememberSelection } from "../web/selection";
import { isIncident } from "../web/incident";
import { initChecks } from "../web/checks";
import { initSources, isSources } from "../web/sources";
import { initAgents } from "../web/agents";
import { initIncidents } from "../web/incidents";
import { axisTime, dateFormats, localTime, relativeTime } from "../web/time";
import { initDashboard } from "../web/dashboard";
import { isReadiness, type Readiness } from "../web/readiness";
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
} from "../web/model";

it("formats local midnight and distinguishes the repeated hour by offset", () => {
  const ny = dateFormats("en-US", "America/New_York");
  const tokyo = dateFormats("en-GB", "Asia/Tokyo");
  const midnight = Date.parse("2026-11-01T04:00:00Z");
  expect(ny.axis(midnight - 1000)).toContain("10/31");
  expect(ny.axis(midnight)).toContain("11/1");
  expect(tokyo.full(midnight)).toContain("13:00:00 GMT+9");
  expect(ny.full(midnight + 5_400_000)).toContain("1:30:00 AM GMT-4");
  expect(ny.full(midnight + 9_000_000)).toContain("1:30:00 AM GMT-5");
  expect(dateFormats("en", "invalid").full(midnight)).toBe("2026-11-01T04:00:00.000Z UTC");
});

const policy = {
  guest: null,
  source: "server", report_within_ms: null, success_within_ms: null,
  failure_threshold: 3, recovery_threshold: 2, reminder_interval_ms: null, depends_on: [] as string[],
};
const reportedPolicy = { ...policy, source: "host", report_within_ms: 180000 };

describe("Live Sources", () => {
  const latest = { source: "nas", check: "backup", run_id: "run-1", outcome: "failure", stage: "copy", exit_status: 23, observed_at_ms: 1000 };
  const backup = { id: "backup", collector: null, latest, last_success_at_ms: 900,
    report_due_at_ms: 2000, success_due_at_ms: 3000, missing: true, stale: true };
  const nas = { id: "nas", last_report_at_ms: 1500, checks: [backup] };
  const unused = { id: "unused", last_report_at_ms: null, checks: [] };

  it("validates the entire ordered snapshot, including contact, ownership, evidence and independent deadlines", () => {
    const valid = (change: object) => isSources({ sources: [{ ...nas, checks: [{ ...backup, ...change }] }] });
    expect(valid({})).toBe(true);
    expect(valid({ latest: null, last_success_at_ms: null })).toBe(true);
    expect(valid({ report_due_at_ms: null, missing: false })).toBe(true);
    const delayed = { source: "nas", check: "backup", run_id: "file-1", observed_at_ms: 1000,
      collector: "file", outcome: "healthy", reason: "present",
      evidence: { stage: "file", modified_at_ms: 800 } };
    expect(valid({ latest: delayed, collector: "file", report_due_at_ms: 4000, missing: false })).toBe(true);
    for (const change of [
      { id: "a" }, { latest: null }, { collector: "file" }, { extra: true },
      { missing: null }, { report_due_at_ms: null }, { success_due_at_ms: null },
      { report_due_at_ms: 1000 }, { success_due_at_ms: 900 }, { last_success_at_ms: 1000 },
      { last_success_at_ms: 1001 }, { success_due_at_ms: 1e16 }, { missing: false },
      { report_due_at_ms: null, success_due_at_ms: null, missing: false, stale: false },
      { latest: delayed, collector: "file", report_due_at_ms: null, missing: false },
      { latest: { ...delayed, reason: "missing" }, collector: "file" },
      ...[{ source: "other" }, { observed_at_ms: 1501 }, { run_id: "" }, { outcome: "healthy" },
        { exit_status: 256 }, { stage: "X" }, { evidence: {} }].map(patch => ({ latest: { ...latest, ...patch } })),
    ]) expect(valid(change), JSON.stringify(change)).toBe(false);
    for (const sources of [
      [unused, nas], [nas, nas], [{ ...nas, last_report_at_ms: null }], [{ ...unused, last_report_at_ms: 1 }],
      [{ ...unused, id: "server" }], [{ ...nas, checks: [backup, backup] }],
      [nas, { ...unused, checks: [{ ...backup, latest: null, last_success_at_ms: null }] }],
    ]) expect(isSources({ sources })).toBe(false);
  });

  it("brings a new failure or deadline breach into the source summary", async () => {
    const ui = createDomHarness("sources");
    ui.main.innerHTML = "<div data-vigilo-sources></div>";
    const quiet = Array.from({ length: 10 }, (_, i) => ({
      ...backup, id: "a" + i, latest: null, last_success_at_ms: null, missing: false, stale: false,
      report_due_at_ms: 5000, success_due_at_ms: null,
    }));
    let last: object = { ...quiet[0], id: "backup" };
    const live = initSources(document, async () => jsonResponse({ sources: [{ ...nas, checks: [...quiet, last] }] }))!;
    try {
      await live.refresh();
      const row = () => ui.main.querySelector<HTMLElement>('[data-check-id="backup"]')!;
      expect(row().hidden).toBe(true);
      for (const change of [
        { latest }, { missing: true, report_due_at_ms: 2000 }, { stale: true, success_due_at_ms: 3000 },
      ]) {
        last = { ...quiet[0], id: "backup", ...change };
        await live.refresh();
        expect(row().hidden).toBe(false);
      }
      last = { ...backup, latest: { ...latest, outcome: "success", stage: undefined, exit_status: undefined }, last_success_at_ms: 1000 };
      await live.refresh();
      expect(row().querySelector("td")?.textContent).toBe("success");
      expect(row().querySelector("th")?.textContent).toContain("Missing report");
      expect(row().querySelector("th")?.textContent).toContain("Success overdue");
      expect(row().querySelectorAll("td:nth-last-child(-n+2) time")).toHaveLength(2);
      const stamp=row().querySelector<HTMLDetailsElement>("td:last-child details")!;
      stamp.open = true;
      const summary = stamp.querySelector("summary")!;
      summary.focus();
      await live.refresh();
      expect(document.activeElement).toBe(summary);
      expect(row().querySelector("td:last-child details[open]")).toBe(stamp);
      expect(stamp.querySelector("small")?.textContent).toBe(localTime(3000));
      const heading = ui.main.querySelector("section h2")!;
      const range = document.createRange();
      range.selectNodeContents(heading);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      await live.refresh();
      expect(selection.toString()).toBe("nas");
      selection.removeAllRanges();
      const delivery = ui.main.querySelector<HTMLElement>("section > div .stamp summary")!;
      delivery.focus();
      await live.refresh();
      expect(document.activeElement).toBe(delivery);
      summary.focus();
      last = { ...quiet[0], id: "backup" };
      await live.refresh();
      expect(row().hidden).toBe(true);
      expect(document.activeElement).toBe(ui.main.querySelector(".show-more"));
      last = backup;
      await live.refresh();
      row().querySelector("summary")!.focus();
      last = { ...backup, latest: null, last_success_at_ms: null };
      await live.refresh();
      expect(document.activeElement).toBe(row().querySelector("a"));
      delivery.focus();
      ui.triggerPopState("/sources?q=absent#main-content");
      expect(document.activeElement?.id).toBe("source-search");
      expect(ui.main.querySelector<HTMLInputElement>("#source-search")!.value).toBe("absent");
      expect(row()).toBeNull();
      ui.triggerPopState("/sources");
      expect(row().hidden).toBe(false);
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("separates source run evidence from stable check metadata", async () => {
    const ui = createDomHarness("sources");
    ui.main.innerHTML = "<div data-vigilo-sources></div>";
    const current = { ...latest };
    const live = initSources(document, async () => jsonResponse({ sources: [{ ...nas, checks: [{ ...backup, latest: current }] }] }))!;
    const selection = document.getSelection()!;
    try {
      await live.refresh();
      for (const selector of ["a", "td:nth-child(4)"]) {
        const field = ui.main.querySelector(selector)!;
        const range = document.createRange();
        range.selectNodeContents(field);
        selection.removeAllRanges();
        selection.addRange(range);
        expect(selection.toString()).toBe(selector === "a" ? "backup" : "copy exit 23");
        current.run_id += "a";
        await live.refresh();
        expect(selection.toString()).toBe(selector === "a" ? "backup" : "");
      }
    } finally {
      selection.removeAllRanges();
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("filters overdue checks independently of the outcome and restores focus if a row disappears", async () => {
    const ui = createDomHarness("sources");
    ui.main.innerHTML = "<div data-vigilo-sources></div>";
    const skipped = { ...backup, id: "skip", latest: { ...latest, check: "skip", outcome: "skipped" },
      missing: false, report_due_at_ms: 4000 };
    const waiting = { ...backup, id: "wait", latest: null, last_success_at_ms: null, stale: false, success_due_at_ms: null };
    const checks = [backup, skipped, waiting];
    const handle = initSources(document, async () => jsonResponse({ sources: [{ ...nas, checks }] }))!;
    try {
      await Bun.sleep(0);
      const name = ui.main.querySelector('[data-check-id="backup"] th')!;
      expect(name.textContent).toContain("Missing report");
      expect(name.textContent).toContain("Success overdue");
      expect(ui.main.querySelector('[data-check-id="backup"] td')?.textContent).toBe("failure");
      for (const [label, ids] of [
        ["Failures", ["backup"]], ["Missing reports", ["backup", "wait"]],
        ["Overdue successes", ["backup", "skip"]], ["All", ["backup", "skip", "wait"]],
      ] as const) {
        [...ui.main.querySelectorAll("button")].find(button => button.textContent === label)!.click();
        expect([...ui.main.querySelectorAll("a")].map(link => link.textContent)).toEqual(ids);
      }
      ui.main.querySelector("a")!.focus();
      checks.shift();
      await handle.refresh();
      expect(document.activeElement?.id).toBe("source-search");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

  it.each([401, 403])("keeps SSR and live filters through failed refreshes, then clears access on %i", async denied => {
    const ui = createDomHarness("sources");
    const iso = "2026-11-01T05:30:00.123Z";
    ui.main.innerHTML = `<div data-vigilo-sources><time datetime="${iso}">${iso} UTC</time>private</div>`;
    let response = jsonResponse({}, 503);
    let polls = 0;
    const handle = initSources(document, async () => { polls++; return response; })!;
    const click = (name: string) => [...document.querySelectorAll("button")].find(b => b.textContent === name)!.click();
    try {
      await Bun.sleep(0);
      expect(ui.main.querySelector("time")!.textContent).toBe(localTime(Date.parse(iso)));
      expect(ui.main.querySelector("time")!.getAttribute("datetime")).toBe(iso);
      expect(ui.live.textContent).toContain("Disconnected");
      if (denied === 401) {
        response = jsonResponse({ sources: [] });
        await handle.refresh();
        expect(ui.main.textContent).toContain("No sources configured.");
        response = jsonResponse({ sources: [nas, unused] });
        await handle.refresh();
        expect(ui.main.querySelectorAll("section[data-source]:not(:has(table))")).toHaveLength(1);
        const emptySource = ui.main.querySelector('[data-source="unused"]')!;
        expect(emptySource.textContent).toContain("No expected checks.");
        expect(emptySource.textContent).not.toContain("Last delivery");
        const search = ui.main.querySelector("input")!;
        search.value = "BaCK";
        search.dispatchEvent(new Event("input"));
        expect(ui.main.textContent).not.toContain("unused");
        for (const name of ["Missing reports", "Overdue successes", "Failures"]) {
          click(name);
          expect(ui.main.textContent).toContain("copy exit 23");
        }
        const link = ui.main.querySelector("a")!;
        link.focus();
        response = jsonResponse({ sources: [unused, nas] });
        await handle.refresh();
        expect(document.activeElement).toBe(link);
        expect(ui.live.textContent).toContain("Disconnected");
        response = jsonResponse({ sources: [nas, unused] });
        await handle.refresh();
        expect(ui.live.textContent).toContain("Live");
        expect(document.activeElement?.textContent).toBe("backup");
        expect(search.value).toBe("BaCK");
        expect(ui.main.querySelector('[aria-pressed=true]')?.textContent).toBe("Failures");
        click("Pause");
        response = jsonResponse({ sources: [unused] });
        click("Refresh");
        await Bun.sleep(0);
        expect(ui.main.textContent).toContain("No sources match");
        expect(ui.live.textContent).toContain("Resume");
        response = jsonResponse({ sources: [nas] });
        click("Resume");
        await Bun.sleep(0);
        expect(ui.main.textContent).toContain("copy exit 23");
      }
      response = jsonResponse({}, denied);
      await handle.refresh();
      expect(ui.live.textContent).toContain("Sign in required");
      const count = polls;
      ui.setVisibility("hidden");
      ui.setVisibility("visible");
      await handle.refresh();
      expect(polls).toBe(count);
      expect(ui.main.textContent).toBe("");
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createDomHarness(initialPage: "overview" | "checks" | "agents" | "incidents" | "sources", href = "http://127.0.0.1:8080/") {
  window.happyDOM.setURL(href);
  document.body.innerHTML = `
    <div data-vigilo-live></div><div data-vigilo-announce></div><div data-vigilo-banner hidden></div>
    <main data-vigilo-page="${initialPage}">
      ${initialPage === "overview"
        ? '<div data-vigilo-overview></div><footer data-vigilo-server-meta><dl><dt>Uptime</dt><dd>0s</dd></dl></footer>'
        : initialPage === "incidents"
        ? '<form><input name="check"><select name="state"><option value=""></option><option>recovered</option><option>firing</option></select></form><div data-vigilo-incidents></div>'
        : '<div class="table-scroll"></div>'}
      ${initialPage === "checks" ? "<section data-check-settings><h2>History for </h2><p>No results yet.</p></section>" : ""}
    </main>`;
  return {
    root: document.body,
    main: document.querySelector("main")!,
    live: document.querySelector<HTMLElement>("[data-vigilo-live]")!,
    announce: document.querySelector<HTMLElement>("[data-vigilo-announce]")!,
    banner: document.querySelector<HTMLElement>("[data-vigilo-banner]")!,
    initialHistoryLength: history.length,
    setVisibility(value: DocumentVisibilityState) {
      Object.defineProperty(document, "visibilityState", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    },
    triggerPopState(nextHref: string) {
      history.replaceState(null, "", nextHref);
      window.dispatchEvent(new PopStateEvent("popstate"));
    },
    restoreGlobal() {
      Reflect.deleteProperty(document, "visibilityState");
      document.body.replaceChildren();
    },
  };
}

it("keeps relative times directional at unit boundaries",()=>{
  expect(relativeTime(0,7200000)).toBe("2 hours ago");
  expect(relativeTime(900000,0)).toBe("in 15 minutes");
  expect(relativeTime(1,1001)).toBe("1 second ago");
  expect(relativeTime(99,99)).toBe("now");
});

describe("Interactive dashboard", () => {
  const statusPath = "/api/v1/status?view=summary";
  const sampleDefaults = { result: null, reason: null, detail: null, status_code: null, tls_expires_at_ms: null };
  const server = { started_at_ms: 0, uptime_ms: 10, startup_grace_ms: 100, in_startup_grace: true };
  const invalidDiagnostics = ["", "x".repeat(257), "é".repeat(128) + "x", "\ud800", "\0"];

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

  it("prioritizes newly offline agents and flags additional exceptions", async () => {
    const ui = createDomHarness("agents");
    const agents: AgentInfo[] = Array.from({ length: 11 }, (_, i) => ({ name: "host-" + (10 + i), last_contact_ms: 1, online: true }));
    const live = initAgents(document, async () => jsonResponse({ captured_at_ms: 2001, checks: [], agents, server }))!;
    try {
      await live.refresh();
      const last = () => ui.main.querySelector<HTMLElement>('[data-agent-name="host-20"]')!;
      expect(last().hidden).toBe(true);
      const stamp = ui.main.querySelector<HTMLElement>('[data-agent-name="host-19"] summary')!;
      stamp.focus();
      await live.refresh();
      expect(document.activeElement).toBe(stamp);
      agents[9].online = false;
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector("[data-agent-name]")?.getAttribute("data-agent-name")).toBe("host-19");
      expect(document.activeElement).toBe(stamp);
      agents[9].online = true;
      agents[10] = { name: "host-20", online: false, last_contact_ms: null };
      await live.refresh();
      expect(stamp.closest("tr")!.hidden).toBe(true);
      expect(document.activeElement).toBe(ui.main.querySelector(".show-more"));
      const first = ui.main.querySelector<HTMLElement>('[data-agent-name="host-10"]')!;
      first.querySelector("summary")!.focus();
      agents[0] = { name: "host-10", online: false, last_contact_ms: null };
      await live.refresh();
      expect(last().hidden).toBe(false);
      expect(document.activeElement).toBe(first);
      for (const agent of agents) Object.assign(agent, { online: false, last_contact_ms: null });
      await live.refresh();
      expect(ui.main.querySelector(".show-more")?.textContent).toContain("attention");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("restores shared agent filters and searches beyond the first ten rows", async () => {
    const ui = createDomHarness("agents", "http://127.0.0.1:8080/agents?q=host&status=online");
    const agents = Array.from({ length: 12 }, (_, i) => ({
      name: "host-" + (10 + i), last_contact_ms: i ? 1 : null, online: i > 0,
    }));
    const live = initAgents(document, async () => jsonResponse({ captured_at_ms: 3, checks: [], agents, server }))!;
    try {
      await live.refresh();
      const search = ui.main.querySelector<HTMLInputElement>("#agent-search")!;
      expect(search.value).toBe("host");
      expect(ui.main.querySelector("[aria-pressed=true]")?.textContent).toBe("Online");
      expect(ui.main.querySelectorAll("tbody tr:not([hidden])")).toHaveLength(10);
      expect(ui.main.querySelector('[data-agent-name="host-10"]')).toBeNull();
      const more = ui.main.querySelector<HTMLButtonElement>(".show-more")!;
      more.focus();
      more.click();
      await live.refresh();
      expect(document.activeElement?.textContent).toBe("Show less");
      expect(ui.main.querySelectorAll("tbody tr:not([hidden])")).toHaveLength(11);
      search.focus();
      search.value = "host-21";
      search.dispatchEvent(new Event("input"));
      expect(ui.main.querySelector("tbody th")?.textContent).toBe("host-21");
      expect(ui.main.querySelector(".show-more")).toBeNull();
      expect(window.location.search).toBe("?q=host-21&status=online");
      ui.triggerPopState("/agents");
      expect(ui.main.querySelectorAll("tbody tr")).toHaveLength(12);
      ui.triggerPopState("/agents?q=host-21&status=online#main-content");
      expect(ui.main.querySelector<HTMLInputElement>("#agent-search")!.value).toBe("host-21");
      expect(ui.main.querySelector("[aria-pressed=true]")?.textContent).toBe("Online");
      expect(ui.main.querySelectorAll("tbody tr")).toHaveLength(1);
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("preserves agent filters and focus, rejects invalid refreshes and stops on lost access", async () => {
    const ui = createDomHarness("agents");
    const online = { name: "storage", last_contact_ms: 1, online: true };
    let agents = [{ name: "backup", last_contact_ms: null, online: false }, online];
    let denied = false;
    let calls = 0;
    const handle = initAgents(document, async (path, options) => {
      expect(path).toBe(statusPath);
      expect(options?.credentials).toBe("same-origin");
      calls++;
      return denied ? new Response(null, { status: 403 }) : jsonResponse({ captured_at_ms: 3, checks: [], agents, server });
    })!;
    try {
      await handle.refresh();
      expect(ui.main.querySelectorAll("tbody tr")).toHaveLength(2);
      const row = () => ui.main.querySelector<HTMLElement>('[data-agent-name="storage"]')!;
      const search = ui.main.querySelector<HTMLInputElement>("#agent-search")!;
      search.value = "sto";
      search.dispatchEvent(new Event("input"));
      expect(ui.main.querySelectorAll("tbody tr")).toHaveLength(1);
      row().focus();
      await handle.refresh();
      expect(document.activeElement).toBe(row());
      expect(search.value).toBe("sto");
      expect(window.location.search).toBe("?q=sto");
      agents = [online, online];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(document.activeElement).toBe(row());
      agents = [];
      await handle.refresh();
      expect(document.activeElement).toBe(search);
      agents = [online];
      await handle.refresh();
      expect(row()).not.toBeNull();
      denied = true;
      await handle.refresh();
      expect(ui.main.textContent).not.toContain("storage");
      const stopped = calls;
      await handle.refresh();
      expect(calls).toBe(stopped);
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

  const zeroCounts = Object.fromEntries(spec.components.schemas.IncidentActionSummary.required.map(key => [key, 0]));
  const evidenceFields = { source: "host", reason: null, status_code: null, detail: null, suppressed_by: null, silenced_by: null, consecutive_failures: 1, consecutive_successes: 0 };
  const incidentFields = { ...evidenceFields, check_id: "backup", recovered_at_ms: null, last_success_at_ms: null, next_reminder_at_ms: null };
  const action = { check_id: "backup", suppression_reason: null, completed_at_ms: null };
  const result = { duration_ms: null, status_code: null, error_code: null, detail: null };
  const notification = { ...action, event_kind: "open", destination: "alerts", destination_kind: "ntfy", last_status_code: null, last_error: null, next_attempt_at_ms: null };
  const automation = { id: 1, ...action, ...result, kind: "http_get", attempted_at_ms: null };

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

  const overviewPath = "/api/v1/incidents?state=firing&limit=3";
  const readinessPath = "/api/v1/readiness";
  const forbidden = () => new Response("forbidden", { status: 403 });
  const emptyIncidents = { incidents: [], next_cursor: null };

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

  const incident = {
    ...incidentFields, id: 4, check_name: "Backup", state: "firing", reason: "missing_report",
    opened_at_ms: 1000, last_evidence_at_ms: 2000,
  };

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

  const backup = { id: "backup", name: "Backup", kind: "reported", group: null, link: null, stale: true, latest: null };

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

  it.each(["jobs", "mixed"])("budgets a live refresh for 23 probes, 23 reported checks (%s) and six agents", async workload => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const dbPath = join(fixture.path, "state.db");
    const now = Date.now();
    const hosts = Array.from({ length: 6 }, (_, index) => `host-${index + 1}`);
    const tokens = Object.fromEntries(hosts.map((host, i) => [host, {
      agent: (20 + i).toString().repeat(32),
      source: (10 + i).toString().repeat(32),
    }]));
    const agents: Record<string, { token_file: string }> = {};
    const sources: Record<string, { token_file: string }> = {};
    for (const host of hosts) {
      const token_file = join(fixture.path, host);
      await Bun.write(token_file, tokens[host].source);
      sources[host] = { token_file };
      const agentFile = join(fixture.path, host + "-agent");
      await Bun.write(agentFile, tokens[host].agent);
      agents[host] = { token_file: agentFile };
    }

    const checks: Record<string, object> = {};
    const reports = Array.from({ length: 23 }, (_, i) => {
      const number = String(i + 1).padStart(2, "0");
      const probe = `probe-${number}-internal`;
      checks[probe] = {
        ...(i < 20 ? { url: `https://service-${number}.internal/` } : { address: "127.0.0.1:1" }),
        group: "Web", name: i % 3 === 0 ? `Service ${number}` : probe,
        ...(i % 5 === 0 ? { link: `https://service-${number}.internal/` } : {}),
        interval: "30s",
      };
      const source = hosts[i % hosts.length];
      const check = `producer-${number}-internal`;
      const common = { source, check, run_id: crypto.randomUUID(), observed_at_ms: now - i * 1000 };
      const expected = { group: "Hosts", kind: "reported", source, interval: "2m", report_within: "5m", failure_threshold: 1 };
      if (workload === "jobs" || i >= 12) {
        checks[check] = expected;
        return { ...common, stage: "copy", outcome: i < 2 ? "failure" : "success", exit_status: i < 2 ? 23 : 0 };
      }
      const collector = ["mount", "systemd", "file"][i % 3];
      checks[check] = { ...expected, collector };
      const local = { ...common, collector, outcome: "healthy" };
      if (i === 0) return { ...local, outcome: "unavailable", reason: "timeout", evidence: null };
      if (collector === "mount") return { ...local, reason: "mounted", evidence: { stage: "mount" } };
      if (collector === "file") return { ...local, reason: "present", evidence: { stage: "file", modified_at_ms: now - 30_000 } };
      return {
        ...local, outcome: i === 1 ? "unhealthy" : "healthy", reason: i === 1 ? "failed" : "active",
        evidence: { load_state: "loaded", active_state: i === 1 ? "failed" : "active", result: i === 1 ? "resources" : "success" },
      };
    });
    const config = await writeConfig(fixture.path, {
      auth: "none", startup_grace: "1h", storage: { path: dbPath }, checks, agents, sources,
    });
    await checkServer(config, "SIGTERM", async address => {
      window.happyDOM.setURL(address);
      // startup grace pauses probes, but the server can still hold the write lock.
      using db = new Database(dbPath, { create: false });
      db.run("PRAGMA busy_timeout=2000");
      const insert = db.prepare(`INSERT INTO check_results
        (check_name, source, checked_at_ms, duration_ms, outcome, status_code, tls_expires_at_ms)
        VALUES (?, 'server', ?, ?, 'up', ?, ?)`);
      const probes = Object.keys(checks).filter(id => id.startsWith("probe-"));
      expect(probes).toHaveLength(23);
      db.transaction(() => {
        for (const [i, id] of probes.entries()) {
          insert.run(id, now - i * 1000, 15 + i, i < 20 ? 200 : null, i < 20 ? now + 60 * 86_400_000 : null);
        }
      }).immediate();
      for (const host of hosts) {
        const heartbeat = await request(address, "/api/v1/report/heartbeat", {
          method: "POST", headers: { authorization: "Bearer " + tokens[host].agent },
          body: JSON.stringify({ name: host }),
        });
        expect(heartbeat.status, heartbeat.body).toBe(204);
        const res = await request(address, "/api/v1/report/results", {
          method: "POST", headers: { authorization: "Bearer " + tokens[host].source },
          body: JSON.stringify(reports.filter(report => report.source === host)),
        });
        expect(res.status, res.body).toBe(204);
      }
      const full = JSON.parse((await request(address, "/api/v1/status")).body);
      validate(spec.components.schemas.StatusSnapshot, full);
      expect(full.checks.filter(check => check.latest.result)).toHaveLength(23);
      const status = await request(address, statusPath);
      const summary = JSON.parse(status.body);
      validate(spec.components.schemas.StatusSummary, summary);
      expect(summary.agents).toEqual(full.agents);
      expect(summary.agents.filter(agent => agent.online)).toHaveLength(6);
      expect(summary.checks).toEqual(full.checks.map(({ latest: { detail, result, tls_expires_at_ms, ...latest }, ...check }) => ({ ...check, latest })));
      const firing = await request(address, overviewPath);
      expect(JSON.parse(firing.body).incidents.map(item => item.reason)).toEqual(
        workload === "jobs" ? ["job_failed", "job_failed"] : ["local_unhealthy", "local_unavailable"],
      );
      await checkOverviewBudget(status.body, firing.body);

      const ui = createDomHarness("sources", address);
      const snapshot = await request(address, "/api/v1/sources");
      const bytes = Buffer.byteLength(snapshot.body);
      const compressed = gzipSync(snapshot.body, { level: 9 }).length;
      expect(bytes).toBeLessThanOrEqual(16 * 1024);
      expect(compressed).toBeLessThanOrEqual(2 * 1024);
      const page = await request(address, "/sources");
      ui.main.innerHTML = /<main[^>]*>([\s\S]*)<\/main>/.exec(page.body)![1];
      const cells = () => [...ui.main.querySelectorAll("tbody tr")].map(row =>
        [...row.querySelectorAll("th, td")].map(cell => cell.querySelector("time")?.getAttribute("datetime") ?? cell.textContent));
      const ssr = cells();
      const tables = () => [...ui.main.querySelectorAll(".table-scroll")];
      const initial = tables();
      for (const table of initial) {
        expect(table.getAttribute("tabindex")).toBe("0");
        expect(table.getAttribute("data-focus")).toBe("source:" + table.closest("section")!.dataset.source);
      }
      initial[1].querySelector("a")!.focus();
      const focused = document.activeElement!.textContent;
      initial[0].scrollLeft = 120;
      initial[1].scrollLeft = 240;
      const requests: unknown[] = [];
      const handle = initSources(document, async (path, options) => {
        requests.push([path, options?.credentials]);
        return new Response(snapshot.body);
      })!;
      try {
        await Bun.sleep(0);
        expect(requests).toEqual([["/api/v1/sources", "same-origin"]]);
        expect(ui.live.textContent).toContain("Live");
        expect(cells()).toEqual(ssr);
        expect(document.activeElement?.textContent).toBe(focused);
        expect(tables().map(table => table.scrollLeft)).toEqual([120, 240, 0, 0, 0, 0]);
        const scroll = tables()[1] as HTMLElement;
        expect(scroll.tabIndex).toBe(0);
        scroll.focus();
        await handle.refresh();
        expect(document.activeElement).toBe(tables()[1]);
        expect(tables()[1].scrollLeft).toBe(240);
        expect(ssr).toHaveLength(reports.length);
        for (const report of reports) {
          const link = ui.main.querySelector(`a[href="/checks?check=${report.check}"]`)!;
          expect(link.closest("tr")!.textContent).toContain(report.run_id);
          expect(link.closest("section")!.querySelector("h2")!.textContent).toBe(report.source);
        }
        const search = ui.main.querySelector("input")!;
        search.value = "HOST-1";
        search.dispatchEvent(new Event("input"));
        expect(cells()).toHaveLength(4);
        search.value = "";
        search.dispatchEvent(new Event("input"));
        ui.main.querySelectorAll("button")[1]!.click();
        expect(cells().map(row => row[1])).toEqual(workload === "jobs" ? ["failure", "failure"] : ["unavailable", "unhealthy"]);
      } finally {
        handle.destroy();
        ui.restoreGlobal();
      }
    });
  });

  async function checkOverviewBudget(statusJson: string, firingJson: string) {
    const readinessJson = JSON.stringify({
      ready: true,
      captured_at_ms: 1797382800000,
      storage: "writable",
      sampled_at_ms: 1797382799000,
      active_probes: 23,
      overdue_probes: [],
      last_evaluation_at_ms: 1797382799500,
      evaluation_overdue: false,
      overdue_reports: 0,
      dry_run: false,
      actions: {
        pending_notifications: 0,
        pending_automations: 0,
        last_attempt_at_ms: 1797382700000,
        last_attempt_outcome: "sent",
      },
    } satisfies Readiness);
    const payloads = [statusJson, firingJson, readinessJson];
    const pollBytes = payloads.reduce((total, body) => total + Buffer.byteLength(body), 0);
    const pollGzipBytes = payloads.reduce((total, body) => total + gzipSync(body, { level: 9 }).length, 0);
    expect(pollBytes).toBeLessThanOrEqual(16 * 1024);
    expect(POLL_INTERVAL_MS).toBe(5_000);
    const pollsPerMin = 60_000 / POLL_INTERVAL_MS;
    expect(pollBytes * pollsPerMin).toBeLessThanOrEqual(192 * 1024);
    expect(pollGzipBytes * pollsPerMin).toBeLessThanOrEqual(20 * 1024);

    const harness = createDomHarness("overview");
    const paths: string[] = [];
    const handle = initDashboard(document, async (input) => {
      const path = String(input);
      paths.push(path);
      if (path === overviewPath) return new Response(firingJson);
      if (path === statusPath) return new Response(statusJson);
      if (path === readinessPath) return new Response(readinessJson);
      return new Response("not found", { status: 404 });
    })!;
    try {
      paths.length = 0;
      await handle.refresh();
      expect(paths.sort()).toEqual([overviewPath, readinessPath, statusPath]);
      const elementCount = harness.root.querySelectorAll("*").length;
      expect(elementCount).toBeLessThanOrEqual(1000);
      expect(harness.main.querySelectorAll("tr[data-check-id]").length).toBe(46);
      expect(harness.main.querySelector("[data-vigilo-monitor]")?.textContent).toContain("Ready");

      const byGroupBtn = Array.from(harness.main.querySelectorAll(".filter-group button")).find((b) => b.textContent === "By group")!;
      byGroupBtn.click();
      expect(harness.root.querySelectorAll("*").length).toBeLessThanOrEqual(1000);
      expect(harness.main.querySelectorAll("section[data-config-group]").length).toBe(2);
      expect(harness.main.querySelectorAll("tr[data-check-id]").length).toBe(46);
    } finally {
      handle.destroy();
      harness.restoreGlobal();
    }
  }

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
    ui.main.insertAdjacentHTML(
      "afterbegin",
      `<section data-vigilo-monitor><details open><summary id="monitor-summary">Monitor Not ready</summary></details></section>`,
    );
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
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }

    // Initial 403 while SSR monitor holds focus before overview mounts falls back to main.
    const ui2 = createDomHarness("overview");
    ui2.main.setAttribute("tabindex", "-1");
    ui2.main.insertAdjacentHTML(
      "afterbegin",
      `<section data-vigilo-monitor><details><summary id="monitor-summary">Monitor Ready</summary></details></section>`,
    );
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

  it("matches SSR and live monitor diagnostics with admin auth and omits them when auth is none", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const password = crypto.randomUUID();
    const passwordFile = join(fixture.path, "admin.password");
    await Bun.write(passwordFile, `${password}\n`);
    const adminConfig = await writeConfig(fixture.path, {
      storage: { path: join(fixture.path, "admin.db") },
      admin: { username: "admin", password_file: passwordFile },
      actions: { dry_run: true },
      checks: { probe: { url: "http://127.0.0.1:0/down", interval: "1h" } },
    });
    const adminHeaders = { authorization: `Basic ${btoa(`admin:${password}`)}` };
    await checkServer(adminConfig, "SIGTERM", async address => {
      window.happyDOM.setURL(address);
      const page = await request(address, "/", { headers: adminHeaders });
      expect(page.status).toBe(200);
      expect(page.body).toContain("data-vigilo-monitor");
      expect(page.body).toContain("Dry run");

      const readinessRes = await request(address, readinessPath, { headers: adminHeaders });
      expect(readinessRes.status).toBe(200);
      const readinessBody: unknown = JSON.parse(readinessRes.body);
      validate(spec.components.schemas.Readiness, readinessBody);
      expect(isReadiness(readinessBody)).toBe(true);

      const ui = createDomHarness("overview", address);
      ui.main.innerHTML = /<main[^>]*>([\s\S]*)<\/main>/.exec(page.body)![1];
      const ssrSummary = ui.main.querySelector("#monitor-summary")?.textContent;
      const handle = initDashboard(document, async path => {
        const res = await request(address, String(path), { headers: adminHeaders });
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      })!;
      try {
        await handle.refresh();
        expect(ui.live.textContent).toContain("Live");
        expect(ui.main.querySelector("#monitor-summary")?.textContent).toBe(ssrSummary);
        expect(ui.main.querySelector('[data-field="action-mode"]')?.textContent).toBe("Dry run");
        expect(ui.main.querySelector('[data-field="active-probes"]')?.textContent).toBe("1");
      } finally {
        handle.destroy();
        ui.restoreGlobal();
      }
    });

    const openConfig = await writeConfig(fixture.path, {
      auth: "none",
      storage: { path: join(fixture.path, "open.db") },
      checks: { probe: { url: "http://127.0.0.1:0/down", interval: "1h" } },
    });
    await checkServer(openConfig, "SIGTERM", async address => {
      window.happyDOM.setURL(address);
      const page = await request(address, "/");
      expect(page.status).toBe(200);
      expect(page.body).not.toContain("data-vigilo-monitor");
      expect((await request(address, readinessPath)).status).toBe(403);

      const ui = createDomHarness("overview", address);
      const handle = initDashboard(document, async path => {
        const res = await request(address, String(path));
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      })!;
      try {
        await handle.refresh();
        expect(ui.live.textContent).toContain("Live");
        expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
        expect(ui.main.querySelector('[data-check-id="probe"]')).not.toBeNull();
      } finally {
        handle.destroy();
        ui.restoreGlobal();
      }
    });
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
      expect(checksHarness.main.querySelector(".charts-grid .chart-summary")?.textContent).toBe("1 of 2 passed at one observation time");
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
