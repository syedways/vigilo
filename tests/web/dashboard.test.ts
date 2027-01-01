// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, jest, mock, onTestFinished, setSystemTime, spyOn } from "bun:test";
import { STALE_AFTER_MS } from "../../web/connection";
import { type AgentInfo, type CheckInfo, type Sample, type StatusSnapshot } from "../../web/model";
import { bindTheme } from "../../web/shell";
import { localTime, localTimeZone, shortTime } from "../../web/time";
import {
  backup, checkOverviewBudget, clickAndWait, createDomHarness, emptyIncidents, forbidden, get, incident, incidentFields,
  invalidDiagnostics, jsonResponse, nextFrame, nextTurn, overviewPath, readinessPath, ready, sampleDefaults, server, statusPath,
} from "./fixtures";
import { api, db, inventory, now, queue } from "./inventory";

// malformed responses are intentional in the validation tests.
type Overview = {
  checks: readonly unknown[];
  incidents?: readonly unknown[];
  older?: readonly unknown[];
  next_cursor?: string | null;
  agents?: AgentInfo[];
  captured_at_ms?: number;
  server?: StatusSnapshot["server"];
};

function overview(read: () => Overview) {
  return async (path: string) => {
    if (path === readinessPath) return forbidden();
    const { incidents = [], next_cursor = null, older = [], ...status } = read();
    if (path === "/api/v1/incidents?state=firing&limit=100&cursor=older") return jsonResponse({ incidents: older, next_cursor: null });
    if (path === overviewPath) return jsonResponse({ incidents, next_cursor });
    if (path === statusPath) return jsonResponse({ captured_at_ms: 3000, agents: [], server, ...status });
    return new Response(null, { status: 404 });
  };
}

describe("Live timers", () => {
  const read = overview(() => ({ checks: [backup], incidents: [incident] }));

  beforeEach(() => { jest.useFakeTimers({ now: incident.opened_at_ms }); });
  afterEach(() => { jest.useRealTimers(); });

  it("waits for visibility, cancels an in-flight poll on hide and stops on teardown", async () => {
    using ui = createDomHarness("overview");
    ui.setVisibility("hidden");
    const polls: AbortSignal[] = [];
    const live = ui.start(async (path, options) => {
      if (path === statusPath) polls.push(options.signal!);
      return read(path);
    });
    await live.refresh();
    expect(jest.getTimerCount()).toBe(0);
    expect(polls).toHaveLength(0);

    ui.setVisibility("visible");
    await jest.advanceTimersByTimeAsync(4_999);
    expect(polls).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(polls).toHaveLength(2);
    ui.setVisibility("hidden");
    expect(polls[1]?.aborted).toBe(true);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(polls).toHaveLength(2);
    expect(jest.getTimerCount()).toBe(0);

    ui.setVisibility("visible");
    expect(polls).toHaveLength(3);
    live.destroy();
    expect(polls[2]?.aborted).toBe(true);
    ui.setVisibility("hidden");
    ui.setVisibility("visible");
    await jest.advanceTimersByTimeAsync(5_000);
    expect(polls).toHaveLength(3);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("cancels retries while hidden and restores five-second polling after recovery", async () => {
    using ui = createDomHarness("overview");
    const start = Date.now();
    const polls: number[] = [];
    ui.start(async path => {
      if (path === statusPath) {
        polls.push(Date.now() - start);
        if (polls.length <= 2) return new Response(null, { status: 503 });
      }
      return read(path);
    });

    await jest.advanceTimersByTimeAsync(10_000);
    expect(polls).toEqual([0, 10_000]);
    ui.setVisibility("hidden");
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(polls).toHaveLength(2);

    ui.setVisibility("visible");
    await jest.advanceTimersByTimeAsync(5_000);
    expect(polls).toEqual([0, 10_000, 40_000, 45_000]);
  });

  it("ages the inventory independently of monitor retries and announces pause and resume", async () => {
    using ui = createDomHarness("overview");
    let healthy = false;
    let polls = 0;
    ui.start(async path => {
      if (path === statusPath) polls++;
      if (path === readinessPath) return healthy ? jsonResponse(ready) : jsonResponse({}, 503);
      return read(path);
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(ui.live.dataset.state).toBe("partial");
    expect(get(".pill", ui.live).title).toBe("Updated " + localTime(incident.opened_at_ms));
    expect(ui.banner.textContent).not.toContain("Last updated");
    // The third partial update arrives after 10s and 20s retries. The next is due 40s later.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(polls).toBe(3);
    expect(ui.live.dataset.state).toBe("partial");
    await jest.advanceTimersByTimeAsync(1_000);
    expect(ui.live.dataset.state).toBe("stale");
    expect(ui.banner.textContent).toContain("Waiting for fresh data");
    expect(ui.banner.textContent).toContain("Monitor diagnostics");
    const pause = get("button", ui.live);
    pause.click();
    expect(ui.announce.textContent).toContain("Live updates paused.");
    expect(ui.banner.textContent).toContain("Monitor diagnostics");
    pause.click();
    expect(ui.announce.textContent).toContain("Live updates resumed.");
    await jest.advanceTimersByTimeAsync(0);
    expect(ui.live.dataset.state).toBe("partial");
    expect(get(".pill", ui.live).title).toBe("Updated " + localTime(Date.now()));
    expect(ui.banner.textContent).not.toContain("Last updated");
    healthy = true;
    await jest.advanceTimersByTimeAsync(60_000);
    expect(polls).toBe(5);
    expect(ui.live.dataset.state).toBe("live");
    expect(ui.banner.hidden).toBe(true);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(polls).toBe(6);
  });

  it("keeps one retry timer when delayed diagnostics fail again during a press", async () => {
    using ui = createDomHarness("overview");
    const pending = Promise.withResolvers<Response>();
    const polls: number[] = [];
    const start = Date.now();
    let probes = 0;
    ui.start(async path => {
      if (path === statusPath) polls.push(Date.now() - start);
      if (path === readinessPath) {
        probes++;
        if (probes === 1) return jsonResponse({}, 503);
        if (probes === 2) return pending.promise;
        return jsonResponse(ready);
      }
      return read(path);
    });
    await jest.advanceTimersByTimeAsync(11_000);
    expect(polls).toEqual([0, 10_000]);
    ui.get("#check-search").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    pending.resolve(jsonResponse({}, 503));
    await jest.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event("blur"));
    await jest.advanceTimersByTimeAsync(20_000);
    expect(polls).toEqual([0, 10_000, 31_000]);
    expect(ui.live.dataset.state).toBe("live");
    await jest.advanceTimersByTimeAsync(5_000);
    expect(polls.at(-1)).toBe(36_000);
  });

  it("keeps the Checks snapshot age while paging through open incidents", async () => {
    using ui = createDomHarness("checks");
    const items = Array.from({ length: 101 }, (_, i) => ({
      ...incident, id: 101 - i, check_id: "job" + i, check_name: "job" + i,
    }));
    let slow = true;
    const live = ui.start(async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 3000, agents: [], server, checks: [] });
      if (slow) await new Promise(resolve => setTimeout(resolve, 16_000));
      if (path.endsWith("&cursor=older")) return jsonResponse({ incidents: items.slice(100), next_cursor: null });
      return jsonResponse({ incidents: items.slice(0, 100), next_cursor: "older" });
    });
    await jest.advanceTimersByTimeAsync(32_000);
    expect(ui.live.dataset.state).toBe("stale");
    slow = false;
    await live.refresh();
    expect(ui.live.dataset.state).toBe("live");
  });

  it("retries hung reads and ignores late replies after recovering without input", async () => {
    using ui = createDomHarness("overview");
    const headers = Promise.withResolvers<Response>();
    const body = Promise.withResolvers<unknown>();
    const polls: AbortSignal[] = [];
    ui.start(async (path, options) => {
      if (path !== statusPath) return read(path);
      polls.push(options.signal!);
      if (polls.length === 2) return headers.promise;
      if (polls.length === 3) {
        const response = new Response();
        response.json = () => body.promise;
        return response;
      }
      return read(path);
    });

    await jest.advanceTimersByTimeAsync(31_000);
    expect(ui.live.dataset.state).toBe("stale");
    const evidence = ui.get(".open-incidents article time");
    await jest.advanceTimersByTimeAsync(4_000);
    expect(ui.live.dataset.state).toBe("disconnected");
    expect(ui.banner.textContent).toBe(
      `Connection lost (retry #1). Showing last known state. Last updated 35 seconds ago (${shortTime(incident.opened_at_ms)}).`,
    );
    expect(ui.announce.textContent).toBe("Connection lost (retry #1). Showing last known state.");
    expect(ui.get(".open-incidents article time")).toBe(evidence);
    expect(polls[1]?.aborted).toBe(true);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(polls).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(polls[2]?.aborted).toBe(true);
    expect(ui.banner.textContent).toContain("retry #2");
    await jest.advanceTimersByTimeAsync(19_999);
    expect(polls).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(ui.live.dataset.state).toBe("live");

    headers.resolve(forbidden());
    body.resolve({ captured_at_ms: 3000, checks: [], agents: [], server });
    await jest.advanceTimersByTimeAsync(0);
    expect(ui.live.dataset.state).toBe("live");
    expect(ui.get("[data-check-id=backup]").textContent).toContain("Backup");
    await jest.advanceTimersByTimeAsync(5_000);
    expect(polls).toHaveLength(5);
  });

  it.each([401, 403])("clears evidence and stops polling on a %i retry even with a hung sibling", async status => {
    using ui = createDomHarness("overview");
    const stalled = Promise.withResolvers<Response>();
    let polls = 0;
    const fetch = mock(async (path: string) => {
      if (path === statusPath && ++polls > 1) return stalled.promise;
      if (path === overviewPath && polls === 3) return new Response(null, { status });
      return read(path);
    });
    ui.start(fetch);
    await jest.advanceTimersByTimeAsync(44_999);
    expect(ui.main.textContent).toContain("Backup");
    await jest.advanceTimersByTimeAsync(1);
    expect(ui.live.dataset.state).toBe("unauthorized");
    expect(ui.main.textContent).toBe("");
    expect(get(".pill", ui.live).textContent).toBe("Sign in required");
    expect(jest.getTimerCount()).toBe(0);
    fetch.mockClear();
    ui.setVisibility("hidden");
    ui.setVisibility("visible");
    jest.advanceTimersByTime(5_000);
    expect(jest.getTimerCount()).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("catches up timestamps and shows stale data before the first returning poll finishes", async () => {
    using ui = createDomHarness("overview");
    ui.start(read);
    await jest.advanceTimersByTimeAsync(1_000);
    const opened = ui.get(".open-incidents article time");
    const link = ui.get(".open-incidents article a");
    link.focus();
    expect(ui.tz.textContent).toBe("Times in " + localTimeZone);
    expect(opened.textContent).toBe("1s ago");
    expect(get(".pill", ui.live).title).toBe("Updated " + localTime(incident.opened_at_ms));
    ui.setVisibility("hidden");
    jest.advanceTimersByTime(59_000);
    expect(opened.textContent).toBe("1s ago");

    ui.setVisibility("visible");
    expect(opened.textContent).toBe("1m ago");
    expect(get(".pill", ui.live).textContent).toBe("Stale");
    expect(ui.banner.textContent).toBe(
      `Waiting for fresh data. Last updated 1 minute ago (${shortTime(incident.opened_at_ms)}).`,
    );
    const announced = ui.announce.firstChild;
    expect(ui.announce.textContent).toBe("Waiting for fresh data.");
    expect(ui.get(".server-meta").textContent).toContain("Server uptime 30s");
    expect(document.activeElement).toBe(link);
    const bannerNode = ui.banner.firstChild;
    jest.advanceTimersByTime(1_000);
    expect(ui.banner.firstChild).toBe(bannerNode);
    expect(ui.announce.firstChild).toBe(announced);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(get(".pill", ui.live).textContent).toBe("Live");
    expect(ui.banner.hidden).toBe(true);
    expect(document.activeElement).toBe(link);
  });

  it("keeps visible timestamps ticking while paused without restarting polls", async () => {
    using ui = createDomHarness("overview");
    const fetch = mock(read);
    ui.start(fetch);
    await jest.advanceTimersByTimeAsync(0);
    const pause = get("button", ui.live);
    pause.click();
    fetch.mockClear();
    ui.setVisibility("hidden");
    jest.advanceTimersByTime(10_000);
    expect(jest.getTimerCount()).toBe(0);
    ui.setVisibility("visible");
    ui.setVisibility("visible");
    expect(jest.getTimerCount()).toBe(1);
    expect(ui.get(".open-incidents article time").textContent).toBe("10s ago");
    jest.advanceTimersByTime(5_000);
    expect(ui.get(".open-incidents article time").textContent).toBe("15s ago");
    expect(get(".pill", ui.live).textContent).toBe("Paused");
    expect(fetch).not.toHaveBeenCalled();
    pause.click();
    expect(fetch).toHaveBeenCalled();
  });
});

describe("Overview", () => {
  it.each([
    ['[data-check-id="api"] a', "check"],
    ['[aria-label="Inventory result window"]', "check"],
    ['.metrics a[href="/checks?status=up"]', "check"],
    ['.metrics a[href="/incidents?state=firing"]', "check"],
    ["article a", "incident"],
    ["article button", "incident"],
    ["#monitor-summary", "monitor"],
  ])("moves focus from %s to main when its %s disappears and search is hidden", async (selector, kind) => {
    using ui = createDomHarness("overview");
    ui.main.tabIndex = -1;
    const checks = kind === "check" ? [api] : [];
    const incidents = kind === "incident" ? [
      { ...incident, check_name: "backup" },
      { ...incident, id: 3, check_id: "archive", check_name: "archive" },
    ] : [];
    let monitor = kind === "monitor";
    const read = overview(() => ({ checks, incidents }));
    const live = ui.start(async path => monitor && path === readinessPath ? jsonResponse(ready) : read(path));
    await live.refresh();
    if (kind !== "check") expect(ui.get("#check-search").closest("[hidden]")).not.toBeNull();
    if (selector.includes("Inventory result window")) ui.get('[aria-controls="check-view"]').click();
    const control = ui.get(selector);
    control.focus();
    expect(document.activeElement).toBe(control);
    checks.pop();
    incidents.shift();
    monitor = false;
    await live.refresh();
    expect(ui.get("#check-search").closest("[hidden]")).not.toBeNull();
    if (kind === "incident") expect(ui.get("article a").textContent).toContain("archive");
    expect(document.activeElement).toBe(ui.main);
  });

  it.each(["storage", "pageshow"])("restores the saved theme on %s and detaches listeners with the page", event => {
    using ui = createDomHarness("overview");
    ui.root.insertAdjacentHTML("afterbegin", '<button class="theme" hidden></button>');
    const toggle = ui.get(".theme");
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
      window.dispatchEvent(event === "storage" ? new StorageEvent(event, { key: "vigilo-theme" })
        : new window.PageTransitionEvent(event, { persisted: true }));
      expect(root.dataset.theme).toBe("light");
      expect(toggle.title).toBe("Use dark theme");
      controller.abort();
      toggle.click();
      expect(root.dataset.theme).toBe("light");
    } finally {
      controller.abort();
      delete root.dataset.theme;
      localStorage.removeItem("vigilo-theme");
    }
  });

  it("expires the last refresh even when the wall clock goes backwards", async () => {
    using ui = createDomHarness("overview");
    const timer = spyOn(performance, "now").mockReturnValue(1000);
    onTestFinished(() => {
      timer.mockRestore();
      setSystemTime();
    });
    setSystemTime(now);
    const live = ui.start(overview(() => ({ checks: [] })));
    await live.refresh();
    ui.setVisibility("hidden");
    timer.mockReturnValue(32_000);
    setSystemTime(now - 3_600_000);
    ui.setVisibility("visible");
    expect(get(".pill", ui.live).textContent).toBe("Stale");
    expect(ui.banner.textContent).toBe(`Waiting for fresh data. Last updated 31 seconds ago (${shortTime(now)}).`);
    await nextTurn();
    expect(get(".pill", ui.live).textContent).toBe("Live");
    expect(ui.banner.hidden).toBe(true);
    expect(get(".pill", ui.live).title).toBe("Updated " + localTime(now - 3_600_000));
  });

  it("shows only gaps in resource coverage, keeps them on errors and restores focus on recovery", async () => {
    using ui = createDomHarness("overview");
    const measured = { total: 3, current: 2, highest_load_1m: 0, least_free_percent: 17.4, largest_cgroup_bytes: null };
    let resources: unknown = measured;
    const checks = ["disk", "host", "service"].map(id => ({
      ...backup, id, name: id, stale: false,
      latest: { source: "node", checked_at_ms: now, duration_ms: 0, outcome: "up", reason: null, status_code: null },
    }));
    const handle = ui.start(overview(() => ({ ...inventory, checks, resources })));
    await nextTurn();
    const link = get('a[href="/resources"]');
    expect(link.hidden).toBe(false);
    expect(link.textContent).toContain("1 / 3");
    expect(link.querySelector("strong")?.dataset.tone).toBe("warn");
    expect(link.textContent).toContain("Without fresh readings");
    expect(link.textContent).not.toContain("17.4%");
    for (resources of [{ ...measured, total: 4 }, { ...measured, current: 4 }, { ...measured, least_free_percent: 101 }, { ...measured, current: 0 }]) {
      await handle.refresh();
      expect(link.textContent).toContain("1 / 3");
      expect(ui.banner.hidden).toBe(false);
    }
    link.focus();
    resources = { ...measured, current: 3, largest_cgroup_bytes: 1048576 };
    await handle.refresh();
    expect(link.hidden).toBe(true);
    expect(document.activeElement?.id).toBe("check-search");
    resources = { ...measured, current: 0, highest_load_1m: null, least_free_percent: null };
    await handle.refresh();
    expect(link.hidden).toBe(false);
    expect(link.textContent).toContain("3 / 3");
    link.focus();
    resources = undefined;
    await handle.refresh();
    expect(link.hidden).toBe(true);
    expect(document.activeElement?.id).toBe("check-search");
  });

  it("keeps a pending first poll in the connecting state until it succeeds", async () => {
    using ui = createDomHarness("overview");
    const first = Promise.withResolvers<Response>();
    ui.start(async path => {
      if (path === readinessPath) return forbidden();
      return path === overviewPath ? jsonResponse(emptyIncidents) : first.promise;
    });
    // visibility runs the same status tick as the one-second timer
    ui.setVisibility("hidden");
    ui.setVisibility("visible");
    expect(get(".pill", ui.live).textContent).toBe("Connecting");
    first.resolve(jsonResponse({ captured_at_ms: 1, server, checks: [], agents: [] }));
    await nextTurn();
    expect(get(".pill", ui.live).textContent).toBe("Live");
    expect(get(".pill", ui.live).title).toContain("Updated");
  });

  it("warns about a stalled refresh while a link is pressed", async () => {
    using ui = createDomHarness("overview");
    onTestFinished(() => setSystemTime());
    setSystemTime(now);
    const read = overview(() => ({ checks: [backup] }));
    const stalled = Promise.withResolvers<Response>();
    let hold = false;
    const live = ui.start(path => hold && path === statusPath ? stalled.promise : read(path));
    await live.refresh();
    const link = ui.get(".metrics a");
    link.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    hold = true;
    const pending = live.refresh();
    setSystemTime(now + STALE_AFTER_MS + 1);
    // visibility runs the same status tick as the one-second timer.
    ui.setVisibility("visible");
    expect(get(".pill", ui.live).textContent).toBe("Stale");
    expect(ui.banner.textContent).toBe(`Waiting for fresh data. Last updated 30 seconds ago (${shortTime(now)}).`);
    link.dispatchEvent(new Event("pointerup", { bubbles: true }));
    stalled.resolve(await read(statusPath));
    await pending;
  });

  it("ages a held snapshot and restores focus to the pending filter when the agents link disappears", async () => {
    using ui = createDomHarness("overview");
    onTestFinished(() => setSystemTime());
    setSystemTime(now);
    const agents = [{ name: "host", offline_after_ms: 90_000, last_contact_ms: 1, online: true }];
    const live = ui.start(overview(() => ({ checks: [], agents, captured_at_ms: 10 })));
    ui.triggerPopState("/?q=backup");
    expect(ui.main.querySelector("#check-search")).toBeNull();
    await nextTurn();
    const search = ui.get<HTMLInputElement>("#check-search");
    expect(search.value).toBe("backup");
    const link = ui.get<HTMLAnchorElement>('a[href="/reporting/agents"]');
    expect(link.querySelector("strong")?.textContent).toBe("1 / 1");
    expect(link.textContent).not.toContain("All connected");
    link.focus();
    const pill = get(".pill", ui.live);
    const original = pill.title;
    link.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    agents.pop();
    for (const elapsed of [5000, STALE_AFTER_MS + 1]) {
      setSystemTime(now + elapsed);
      void live.refresh();
      await nextTurn();
      expect(link.hidden).toBe(false);
      expect(pill.title).toBe(original);
    }
    expect(pill.textContent).toBe("Stale");
    link.dispatchEvent(new Event("pointerup", { bubbles: true }));
    await nextFrame();
    expect(link.hidden).toBe(true);
    expect(pill.textContent).toBe("Live");
    expect(pill.title).toBe("Updated " + localTime(now + STALE_AFTER_MS + 1));
    expect(document.activeElement).toBe(search);
  });

  it("moves a failure out of a collapsed group, keeps focus on recovery and distinguishes stale and pending checks", async () => {
    using ui = createDomHarness("overview");
    const up = { ...sampleDefaults, source: "server", checked_at_ms: 1000, duration_ms: 20, outcome: "up" } satisfies Sample;
    const probe = (i: number): CheckInfo<Sample> => ({
      id: "probe-" + String(i).padStart(2, "0"), name: "Probe " + i, kind: "tcp", group: i % 2 ? "Hosts" : null,
      link: null, stale: false, latest: up,
    });
    const healthy = Array.from({ length: 46 }, (_, i) => probe(i));
    let checks = healthy;
    let incidents: (typeof incident)[] = [];
    const live = ui.start(overview(() => ({ checks, incidents })));
    await live.refresh();
    expect(ui.get(".metrics").textContent).not.toContain("All checks healthy");
    const groups = () => ui.main.querySelectorAll<HTMLDetailsElement>("details[data-config-group]");
    const hosts = () => ui.get<HTMLDetailsElement>('details[data-config-group="group:Hosts"]');
    const ungrouped = () => ui.get<HTMLDetailsElement>('details[data-config-group="__ungrouped__"]');
    ui.triggerPopState("/?q=absent#main-content");
    expect(ui.get<HTMLInputElement>("#check-search").value).toBe("absent");
    expect(groups()).toHaveLength(0);
    ui.triggerPopState("/");
    expect(Array.from(groups(), group => get("summary", group).textContent)).toEqual([
      "Hosts 23 of 23 healthy", "Ungrouped 23 of 23 healthy",
    ]);
    expect(ui.main.querySelector("details[open]")).toBeNull();
    const all = ui.get<HTMLButtonElement>('[data-group="up"] button[data-focus="all-groups"]');
    expect(all.textContent).toBe("Expand all");
    all.focus();
    all.click();
    expect(Array.from(groups(), group => group.open)).toEqual([true, true]);
    expect(hosts().querySelectorAll("tbody tr:not([hidden])")).toHaveLength(10);
    expect(all.textContent).toBe("Collapse all");
    await live.refresh();
    expect(document.activeElement).toBe(all);
    all.click();
    expect(Array.from(groups(), group => group.open)).toEqual([false, false]);
    hosts().open = true;
    hosts().dispatchEvent(new Event("toggle"));
    expect(all.textContent).toBe("Expand all");
    get("summary", hosts()).focus();
    checks = [{ ...probe(0), latest: { ...up, outcome: "down", reason: "timeout" } }, ...healthy.slice(1)];
    incidents = [{ ...incident, check_id: "probe-00", source: "server", check_name: "Probe 0", reason: "timeout" }];
    await live.refresh();
    expect(hosts().querySelectorAll("tbody tr:not([hidden])")).toHaveLength(10);
    get(".show-more", hosts()).click();
    expect(hosts().querySelectorAll("tbody tr:not([hidden])")).toHaveLength(23);
    await live.refresh();
    expect(hosts().querySelector(".show-more")?.textContent).toBe("Show less");
    expect(hosts().open).toBe(true);
    expect(ungrouped().open).toBe(false);
    expect(document.activeElement).toBe(hosts().querySelector("summary"));
    expect(ui.get(".metrics a[href*=attention]").textContent).toBe("1 failed");
    const failed = ui.get('[data-group="attention"] a');
    expect(failed.getAttribute("href")).toBe("/checks/probe-00");
    const timeline = ui.get("article a");
    expect(timeline.getAttribute("href")).toBe("/incidents/4");
    expect(timeline.textContent).toContain("Probe 0");
    expect(ui.get("article").textContent).toContain("Timed out");
    expect(ui.get("article time").title).toBe(localTime(1000));
    expect(get("summary", ungrouped()).textContent).toContain("22 of 23 healthy");
    ui.triggerPopState("/?status=up");
    expect(ui.get('[data-config-group="__ungrouped__"] .group-health').textContent).toBe("22 of 23 healthy");
    ui.triggerPopState("/?group=group%3AHosts");
    expect(groups()).toHaveLength(1);
    expect(all.hidden).toBe(true);
    ui.triggerPopState("/");
    expect(all.hidden).toBe(false);
    timeline.focus();
    await live.refresh();
    expect(document.activeElement).toBe(ui.main.querySelector("article a"));
    ui.get('[data-group="attention"] a').focus();
    checks = healthy;
    incidents = [];
    await live.refresh();
    expect(ui.main.querySelector("article")).toBeNull();
    expect(ui.main.querySelector('[data-group="attention"]')).toBeNull();
    expect(document.activeElement).toBe(ui.main.querySelector('details[open] [data-check-id="probe-00"] a'));

    checks = [
      { ...probe(3), id: "backup", name: "Backup", kind: "reported", stale: true, latest: null },
      { ...probe(1), id: "job-1", kind: "reported", stale: true, latest: null },
      { ...probe(2), id: "job-2", kind: "reported", stale: true, latest: { ...up, source: "host", duration_ms: 0 } },
      { ...probe(3), id: "job-3", kind: "reported", stale: true,
        latest: { ...up, source: "host", duration_ms: 0, outcome: "skipped" } },
      { ...probe(0), latest: null },
      { ...probe(1), stale: true, latest: { ...up, outcome: "down", reason: "timeout" } },
    ];
    incidents = [incident, { ...incident, id: 3, check_id: "job-2", check_name: "Probe 2", reason: "stale_success" },
      { ...incident, id: 2, check_id: "removed", check_name: "removed" }];
    await live.refresh();
    expect(ui.main.querySelectorAll("article")).toHaveLength(3);
    const open = ui.get(".metrics a[href*=firing]");
    expect(open.querySelector("strong")?.textContent).toBe("3");
    expect(open.textContent.match(/open incidents/gi)).toHaveLength(1);
    expect(ui.get(".metrics a[href*=pending]").textContent).toBe("1 pending");
    const warning = ui.get<HTMLAnchorElement>(".metrics a[href*=attention]");
    warning.focus();
    await live.refresh();
    expect(document.activeElement).toBe(warning);
    expect(ui.main.textContent).toContain("Missing report");
    expect(ui.main.textContent).toContain("Success overdue");
    expect(warning.textContent).toBe("5 need attention");
    expect(ui.get(".metrics a[href*=pending]").textContent).toBe("1 pending");
    expect(ui.main.querySelectorAll('[data-group="attention"] tbody tr')).toHaveLength(5);
    expect(ui.main.querySelectorAll('[data-group="pending"] tbody tr')).toHaveLength(1);
    expect(ui.get('[data-group="pending"] tbody tr:last-child').textContent).toContain("Startup grace");
    ui.get("article a").focus();
    incidents = [];
    checks = [];
    await live.refresh();
    expect(document.activeElement).toBe(ui.main.querySelector("#check-search"));
    expect(ui.main.textContent).toContain("No checks configured.");
    expect(ui.get(".empty a").getAttribute("href")).toEndWith("/start/first-website/");
    expect(ui.get(".open-incidents").hidden).toBe(true);
  });

  it("moves focus to search when the focused group or selector disappears", async () => {
    using ui = createDomHarness("overview");
    const sample = { ...sampleDefaults, source: "server", checked_at_ms: 1000, duration_ms: 20 };
    const check: CheckInfo = {
      id: "db", name: "DB", kind: "tcp", group: "Hosts", link: null, stale: false, latest: { ...sample, outcome: "up" },
    };
    const other = { ...check, id: "web", name: "Web", group: null, latest: null };
    const live = ui.start(overview(() => ({ checks: [check, other] })));
    await live.refresh();
    const search = ui.get<HTMLInputElement>("#check-search");
    const select = ui.get<HTMLSelectElement>("#check-group-filter");
    get(".group summary", ui.main).focus();
    check.latest = { ...sample, outcome: "down", reason: "timeout" };
    await live.refresh();
    expect(ui.main.querySelector(".group summary")).toBeNull();
    expect(document.activeElement).toBe(search);
    expect(select.hidden).toBe(false);
    ui.get('[aria-controls="check-view"]').click();
    select.focus();
    check.group = null;
    await live.refresh();
    expect(select.hidden).toBe(true);
    expect(document.activeElement).toBe(search);
    expect(Array.from(ui.main.querySelectorAll("thead th"), cell => cell.textContent)).not.toContain("Group");

    check.group = "Hosts";
    await live.refresh();
    select.value = "group:Hosts";
    select.dispatchEvent(new Event("change"));
    search.value = "db";
    search.dispatchEvent(new Event("input"));
    const clear = ui.get<HTMLButtonElement>(".result-tools button");
    expect(clear.hidden).toBe(false);
    clear.focus();
    check.group = null;
    await live.refresh();
    expect(clear.hidden).toBe(false);
    expect(document.activeElement).toBe(clear);
    expect(window.location.search).toBe("?q=db");
    clear.click();
    expect(window.location.search).toBe("");
    expect(document.activeElement).toBe(ui.get("#check-search"));
  });

  it("rejects probe incidents for current and removed agent contacts until recovery", async () => {
    using ui = createDomHarness("overview");
    const contact = { ...queue, id: "heartbeat", name: "heartbeat", kind: "agent" };
    const firing = { ...incident, check_id: contact.id, check_name: contact.name, source: "server", reason: "timeout" };
    let checks = [contact];
    const live = ui.start(overview(() => ({ checks, incidents: [firing] })));
    await live.refresh();
    const article = ui.get("article");
    const row = ui.get('[data-check-id="heartbeat"]');
    expect(article.textContent).toContain("Timed out");
    for (checks of [[contact], []]) {
      for (const reason of ["certificate_expiring", "connect"]) {
        firing.reason = reason;
        await live.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(ui.get("article")).toBe(article);
        expect(ui.get('[data-check-id="heartbeat"]')).toBe(row);
      }
    }
    firing.reason = "error";
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.main.querySelector('[data-check-id="heartbeat"]')).toBeNull();
  });

  it("keeps a removed probe distinct from agent contacts when the check reappears", async () => {
    using ui = createDomHarness("overview");
    const probe = { ...queue, id: "edge", name: "edge", kind: "agent" };
    const firing = { ...incident, check_id: probe.id, check_name: probe.name, source: "server", reason: "connect" };
    let checks: unknown[] = [];
    const live = ui.start(overview(() => ({ checks, incidents: [firing] })));
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    firing.reason = "timeout";
    checks = [probe];
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.querySelector('[data-check-id="edge"]')).toBeNull();
    for (probe.kind of ["http", "tcp"]) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
    }
  });

  it("validates firing evidence before learning a pending check's source", async () => {
    using ui = createDomHarness("overview");
    let checks: unknown[] = [backup];
    let incidents: unknown[] = [{ ...incident, source: "remote", reason: "unexpected_response", status_code: 503 }];
    const live = ui.start(overview(() => ({ checks, incidents })));
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.querySelector("article")).toBeNull();

    // the first success can arrive before the recovery threshold is reached.
    const up = { ...sampleDefaults, source: "host", duration_ms: 0, outcome: "up", checked_at_ms: 2000 };
    checks = [{ ...backup, stale: false, latest: up }, { ...backup, id: "pending", name: "Pending" }];
    incidents = [{ ...incident, reason: "job_failed", consecutive_successes: 1, consecutive_failures: 0, last_success_at_ms: 2000 }];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get("article").textContent).toContain("Job failed");
    expect(ui.get("article").textContent).toContain("Still open · 1 consecutive success");
    expect(ui.get('[data-check-id="backup"]').textContent).toContain("Up");

    checks = [{ ...backup, latest: { ...up, outcome: "down", reason: "local_unhealthy" } }];
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.get('[data-check-id="backup"]').textContent).toContain("Up");

    // removal changes the displayed name but cannot transfer an open incident.
    checks = [];
    for (const invalid of [
      { ...incident, check_name: "backup", reason: "local_unavailable" },
      { ...incident, check_name: "backup", source: "remote" },
      { ...incident, id: 5, check_name: "pending", check_id: "pending", source: "server", reason: "timeout" },
    ]) {
      incidents = [invalid];
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.get("article").textContent).toContain("Job failed");
    }
    incidents = [{ ...incident, check_name: "backup" }];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get("article").textContent).toContain("Missing report");
  });

  it("remembers pending, observed and removed check owners across a gap in both lists", async () => {
    using ui = createDomHarness("overview");
    const up = { ...sampleDefaults, source: "host", checked_at_ms: 1000, duration_ms: 0, outcome: "up" };
    const other = { ...up, source: "other" };
    const known = { ...backup, id: "known", name: "Known", latest: up, stale: false };
    const removed = { ...incident, check_id: "removed", check_name: "removed" };
    let checks: unknown[] = [backup, known];
    let incidents: unknown[] = [removed];
    const live = ui.start(overview(() => ({ checks, incidents, next_cursor: incidents.length === 3 ? "older" : null })));
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    checks = [];
    incidents = [7, 6, 5].map(id => ({ ...incident, id, check_id: "job-" + id, check_name: "job-" + id }));
    await live.refresh();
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
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.textContent).toBe(before);
    }
    checks = [backup, { ...known, latest: null }];
    incidents = [removed];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get("article").textContent).toContain("removed");
    // the failed poll must not have bound the pending check to the other source.
    checks = [{ ...backup, latest: up }, known];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get('[data-check-id="backup"]').textContent).toContain("Up");
  });

  it("updates the server start time when Vigilo restarts", async () => {
    using ui = createDomHarness("overview");
    let started_at_ms = 0;
    const live = ui.start(overview(() => ({ checks: [], server: { ...server, started_at_ms } })));
    await live.refresh();
    const stamp = () => ui.get(".server-meta time");
    expect(stamp().textContent).toBe(shortTime(started_at_ms));
    expect(stamp().title).toBe(localTime(started_at_ms));
    started_at_ms = 2000;
    await live.refresh();
    expect(stamp().textContent).toBe(shortTime(started_at_ms));
    expect(stamp().title).toBe(localTime(started_at_ms));
  });

  it("binds Overview selection and row details to the original incident", async () => {
    using ui = createDomHarness("overview");
    const checks = [backup, { ...backup, id: "other" }];
    let items = [incident];
    const live = ui.start(overview(() => ({ checks, incidents: items })));
    const selection = document.getSelection()!;
    await live.refresh();
    const toggle = () => ui.get(".open-incidents article .row-toggle");
    toggle().click();
    toggle().focus();
    selection.selectAllChildren(ui.get(".open-incidents article strong"));
    const text = selection.toString();
    expect(text).toBeTruthy();
    const other = { ...incident, check_id: "other" };
    for (const changed of [other, { ...incident, opened_at_ms: 1001 }]) {
      items = [changed];
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(selection.toString()).toBe(text);
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(toggle());
    }
    items = [{ ...incident, consecutive_failures: 2 }];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(selection.toString()).toBe(text);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    items = [];
    await live.refresh();
    expect(ui.main.querySelector(".open-incidents article")).toBeNull();
    items = [other];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(selection.toString()).toBe("");
  });

  it("keeps the last valid overview when either inventory or incident relationships are invalid", async () => {
    using ui = createDomHarness("overview");
    const named = (id: number, name: string) => ({ ...incident, id, check_id: name.toLowerCase(), check_name: name });
    const other = named(3, "Other");
    const third = named(2, "Third");
    const fourth = named(1, "Fourth");
    const checks = [backup, ...[fourth, other, third].map(item => ({ ...backup, id: item.check_id, name: item.check_name }))];
    let page: Overview = { checks: [backup], incidents: [incident] };
    const live = ui.start(overview(() => page));
    await live.refresh();
    const lastGood = ui.main.textContent;
    const lastUpdate = get(".pill", ui.live).title;
    const removed = { ...incident, check_id: "removed", check_name: "removed" };
    const probe = { ...removed, source: "server" };
    const invalidPages = [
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
    ];
    for (const invalid of invalidPages) {
      page = { checks, ...invalid };
      await live.refresh();
      expect(ui.live.textContent, JSON.stringify(invalid)).toContain("Disconnected");
      expect(get(".pill", ui.live).title).toBe(lastUpdate);
      expect(ui.main.textContent).toBe(lastGood);
    }
    page = { checks, incidents: [incident, other, third], next_cursor: "older", older: [fourth] };
    await live.refresh();
    expect(Array.from(ui.main.querySelectorAll("article a"), link => link.textContent)).toEqual([
      "#4 Backup", "#3 Other", "#2 Third",
    ]);
    expect(ui.main.textContent).toContain("Fourth");
    expect(ui.main.querySelectorAll('a[href="/incidents?state=firing"]')).toHaveLength(1);
    expect(ui.get(".metrics a[href*=firing] strong").textContent).toBe("4");
    const row = ui.get('[data-check-id="fourth"]');
    const toggle = ui.get<HTMLButtonElement>(".row-toggle", row);
    toggle.click();
    const open = () => ui.get('[data-focus="open:fourth"]', row);
    expect(open().textContent).toBe("Open #1");
    open().focus();
    await live.refresh();
    expect(document.activeElement).toBe(open());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it.each([overviewPath, statusPath, readinessPath])("clears overview evidence on delayed denial from %s", async deniedPath => {
    const url = "http://localhost/?group=group%3AStorage";
    using ui = createDomHarness("overview", url);
    const status = { captured_at_ms: 3000, checks: [{ ...backup, group: "Storage" }], agents: [], server };
    const readiness = { ...ready, captured_at_ms: 3000, sampled_at_ms: 2900, active_probes: 1, last_evaluation_at_ms: 2900 };
    let deny = false;
    let calls = 0;
    const denied = Promise.withResolvers<Response>();
    const live = ui.start(async path => {
      calls++;
      if (deny) return path === deniedPath ? denied.promise : new Response(null, { status: 503 });
      if (path === readinessPath) return jsonResponse(readiness);
      return jsonResponse(path === overviewPath ? { incidents: [incident], next_cursor: null } : status);
    });
    await live.refresh();
    expect(ui.get("article").textContent).toContain("Backup");
    expect(ui.get("[data-vigilo-monitor]").textContent).toContain("Ready");
    deny = true;
    const refresh = live.refresh();
    await nextTurn();
    denied.resolve(new Response(null, { status: deniedPath === overviewPath ? 403 : 401 }));
    await refresh;
    await nextTurn();
    expect(ui.live.textContent).toContain("Sign in required");
    expect(ui.main.textContent).not.toContain("Backup");
    expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
    expect(window.location.href).toBe(url);
    const before = calls;
    await live.refresh();
    expect(calls).toBe(before);
  });

  it("enforces refresh traffic and DOM budgets for 46 active probes", async () => {
    function sampleFor(i: number, tcp: boolean): Sample | null {
      if (i === 45) return null;
      const sample = {
        ...sampleDefaults, source: "server", checked_at_ms: now - i * 1000, duration_ms: 15 + i,
        status_code: tcp ? null : 200, tls_expires_at_ms: tcp ? null : now + 60 * 86_400_000,
      };
      if (i === 1) return {
        ...sample, outcome: "down", reason: "unexpected_response", status_code: 503, detail: "expected 200, got 503",
      };
      if (i === 8) return { ...sample, outcome: "down", reason: "timeout", detail: "context deadline exceeded" };
      return { ...sample, outcome: "up" };
    }
    const checks: CheckInfo<Sample>[] = Array.from({ length: 46 }, (_, i) => {
      const tcp = i % 8 === 0;
      const id = i < 23
        ? `probe-${String(i + 1).padStart(2, "0")}-internal`
        : `producer-${String(i - 22).padStart(2, "0")}-internal`;
      return {
        id, name: i % 3 === 0 ? `Service ${i + 1}` : id,
        kind: tcp ? "tcp" : "http", group: i < 23 ? "Web" : "Hosts",
        link: i % 5 === 0 ? `https://service-${i + 1}.internal/` : null, stale: false,
        latest: sampleFor(i, tcp),
      };
    });
    const agents: AgentInfo[] = Array.from({ length: 6 }, (_, idx) => ({
      name: `host-${idx + 1}`,
      offline_after_ms: 90_000, last_contact_ms: idx === 5 ? null : now - idx * 30_000,
      online: idx < 3,
    }));
    const snapshot = {
      captured_at_ms: now, checks, agents,
      server: { started_at_ms: now - 60_000, uptime_ms: 60_000, startup_grace_ms: 10_000, in_startup_grace: false },
    } satisfies StatusSnapshot;
    const failures = checks.flatMap(({ id, name, latest }) => latest?.outcome === "down" ? [{
      ...incidentFields, state: "firing", check_id: id, check_name: name, source: "server",
      reason: latest.reason, status_code: latest.status_code, detail: latest.detail,
      opened_at_ms: now - 60_000, last_evidence_at_ms: latest.checked_at_ms,
    }] : []);
    const incidents = failures.map((failure, i) => ({ ...failure, id: failures.length - i }));
    await checkOverviewBudget(JSON.stringify(snapshot), JSON.stringify({ incidents, next_cursor: null }));
  });

  it("keeps the last valid summary and moves focus when a probe loses its external target", async () => {
    using ui = createDomHarness("overview");
    const healthyApi = {
      ...api, link: "https://api.example/",
      latest: { ...sampleDefaults, source: "server", checked_at_ms: now, duration_ms: 12, outcome: "up", status_code: 200 },
    } satisfies CheckInfo<Sample>;
    const initial = [
      healthyApi, { ...db, latest: { ...db.latest, checked_at_ms: now, detail: "connection refused" } }, queue,
    ];
    let checks: readonly unknown[] = initial;
    const live = ui.start(overview(() => ({ ...inventory, checks })));
    await live.refresh();
    const groups = ui.main.querySelectorAll<HTMLElement>("section.group");
    expect(Array.from(groups, group => group.dataset.group)).toEqual(["attention", "pending", "up"]);
    expect(ui.main.querySelectorAll("dl")).toHaveLength(0);
    expect(ui.get(".server-meta").textContent).toContain("Server uptime");
    expect(ui.get('a[href="/reporting/agents"] strong').textContent).toBe("1 / 2");
    expect(ui.get('a[href="/reporting/agents"] span:last-child').textContent).toBe("1 never seen");
    const cells = (id: string) => Array.from(ui.get(`tr[data-check-id="${id}"]`).children, cell => cell.querySelector(":scope > a")?.textContent ?? cell.textContent);
    expect(cells("db").slice(0, 5)).toEqual(["Primary DB", "Storage", "TCP", "Down", "Connection failed"]);
    expect(cells("api")).toEqual(["Public API", "HTTP", "Up", "—", "200", "12 ms"]);

    const lastUpdate = get(".pill", ui.live).title;
    expect(lastUpdate).toStartWith("Updated ");
    expect(ui.get(".server-meta time").title).toBe(localTime(now - 65_000));
    const lastGood = ui.main.textContent;
    checks = [{ ...healthyApi, name: "Invalid", stale: undefined }];
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.textContent).toBe(lastGood);
    expect(get(".pill", ui.live).title).toBe(lastUpdate);

    checks = initial;
    const external = 'tr[data-check-id="api"] [data-check-ext] a';
    ui.get(external).focus();
    await live.refresh();
    expect(document.activeElement).toBe(ui.get(external));
    checks = inventory.checks;
    await live.refresh();
    expect(document.activeElement?.textContent).toBe("Public API");
    expect(ui.get('tr[data-check-id="api"] th a').textContent).toBe("Public API");
    expect(ui.get('tr[data-check-id="api"] .check-id').textContent).toBe("api");
    expect(ui.main.querySelectorAll('section[data-group="attention"] tr[data-check-id]')).toHaveLength(2);
  });

  it("carries only inventory filters into Checks and clears a search without resetting presentation", async () => {
    using ui = createDomHarness("overview", "http://localhost/?by=group&sort=name&status=attention&group=group:Storage&q=db&history=failures&other=bad");
    const live = ui.start(overview(() => inventory));
    await live.refresh();
    const target = new URL(ui.get<HTMLAnchorElement>('tr[data-check-id="db"] a').href);
    expect(target.pathname).toBe("/checks/db");
    expect(Object.fromEntries(target.searchParams)).toEqual({
      by: "group", sort: "name", status: "attention", group: "group:Storage", q: "db",
    });
    const search = ui.get<HTMLInputElement>("#check-search");
    search.value = "absent";
    search.dispatchEvent(new Event("input"));
    expect(ui.main.querySelector("tr[data-check-id]")).toBeNull();
    const clear = ui.get<HTMLButtonElement>(".result-tools button");
    expect(clear.textContent).toBe("Clear filters");
    clear.click();
    expect(window.location.search).toBe("?by=group&sort=name&history=failures&other=bad");
    expect(document.activeElement).toBe(ui.get("#check-search"));
    expect(ui.main.querySelectorAll("tr[data-check-id]")).toHaveLength(inventory.checks.length);
    expect(ui.get<HTMLButtonElement>(".result-tools button").hidden).toBe(true);
  });

  it("filters checks by search, health and group while preserving focus and URL state", async () => {
    using ui = createDomHarness("overview");
    const live = ui.start(overview(() => inventory));
    await live.refresh();
    const search = ui.get<HTMLInputElement>("#check-search");
    const rows = () => Array.from(ui.main.querySelectorAll<HTMLElement>("tr[data-check-id]"), row => row.dataset.checkId);
    const query = (value: string) => {
      search.value = value;
      search.dispatchEvent(new Event("input"));
    };
    query("storage");
    expect(rows()).toEqual(["db"]);
    expect(ui.get('.result-tools [role="status"]').textContent).toBe("1 of 3 checks");
    expect(ui.get<HTMLButtonElement>(".result-tools button").hidden).toBe(false);
    const view = ui.get('[aria-controls="check-view"]');
    expect(ui.get("#check-view").hidden).toBe(true);
    view.click();
    expect(view.getAttribute("aria-expanded")).toBe("true");
    expect(ui.get("#check-view").hidden).toBe(false);
    search.focus();
    search.setSelectionRange(1, 4);
    await live.refresh();
    expect(document.activeElement).toBe(search);
    expect([search.selectionStart, search.selectionEnd]).toEqual([1, 4]);
    query("que");
    expect(rows()).toEqual(["queue"]);
    expect(ui.get('tr[data-check-id="queue"] a').textContent).toBe("queue");
    query("");

    const buttons = Array.from(ui.main.querySelectorAll<HTMLButtonElement>(".filter-group button"));
    const button = (key: string) => buttons.find(b => b.dataset.focus === key)!;
    expect(["all", "attention", "pending", "up"].map(key => button(key).textContent))
      .toEqual(["All 3", "Attention 2", "Pending 1", "Healthy 0"]);
    button("up").click();
    expect(button("up").getAttribute("aria-pressed")).toBe("true");
    expect(window.location.search).toBe("?status=up");
    expect(ui.get('[data-vigilo-groups] [role="status"]').textContent).toBe("No checks match the active filter.");
    button("all").click();

    const select = ui.get<HTMLSelectElement>("#check-group-filter");
    expect(select.hidden).toBe(false);
    const keys = ["group:Storage", "group:Web", "__ungrouped__"];
    expect(Array.from(select.options, option => option.value)).toEqual(["all", ...keys]);
    expect(Array.from(select.options, option => option.textContent)).toEqual(["All groups", "Storage", "Web", "Ungrouped"]);
    ui.get('tr[data-check-id="api"] a').focus();
    button("group").click();
    expect(button("group").getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement?.textContent).toBe("Public API");
    const groups = ui.main.querySelectorAll<HTMLElement>("section[data-config-group]");
    expect(Array.from(groups, group => group.dataset.configGroup)).toEqual(keys);
    const storage = groups[0]!;
    const labelledBy = get("table", storage).getAttribute("aria-labelledby");
    expect(document.getElementById(labelledBy!)?.textContent).toBe("Storage");
    expect(Array.from(storage.querySelectorAll("thead th"), th => th.textContent)).toEqual([
      "Check", "Type", "Status", "Reason", "Duration",
    ]);
    expect(Array.from(storage.querySelectorAll("tbody td"), td => td.textContent)).toEqual([
      "TCP", "Down", "Connection failed", "45 ms",
    ]);
    const selectGroup = (group: string) => {
      select.value = group;
      select.dispatchEvent(new Event("change"));
      return rows();
    };
    expect(selectGroup("group:Storage")).toEqual(["db"]);
    expect(selectGroup("__ungrouped__")).toEqual(["queue"]);
    expect(selectGroup("all")).toEqual(["db", "api", "queue"]);
    expect(window.location.search).toBe("?by=group");
    button("status").click();
    expect(button("status").getAttribute("aria-pressed")).toBe("true");
    expect(window.location.search).toBe("");
  });

  it("pauses and retries failed polls, resets backoff on success and stops after a 401", async () => {
    using ui = createDomHarness("overview");
    let status = 200;
    let requests = 0;
    const live = ui.start(async path => {
      requests++;
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      if (status === 401) return new Response("unauthorized", { status });
      if (path === readinessPath) return forbidden();
      if (status === 503) return new Response("unavailable", { status });
      if (path === statusPath) return jsonResponse(inventory);
      return new Response(null, { status: 404 });
    });
    await live.refresh();
    const pause = get("button", ui.live);
    const state = () => get(".pill", ui.live).textContent;
    expect(ui.announce.textContent).toBe("");
    pause.click();
    expect(pause.getAttribute("aria-pressed")).toBe("true");
    expect(state()).toBe("Paused");
    expect(ui.announce.textContent).toBe("Live updates paused.");
    const message = ui.announce.firstChild;
    ui.setVisibility("visible");
    expect(ui.announce.firstChild).toBe(message);
    pause.click();
    expect(pause.getAttribute("aria-pressed")).toBe("false");

    status = 503;
    await live.refresh();
    expect(state()).toBe("Disconnected");
    expect(ui.banner.hidden).toBe(false);
    expect(ui.announce.textContent).toContain("Connection lost");
    await live.refresh();
    expect(ui.banner.textContent).toContain("retry #2");
    pause.click();
    await clickAndWait(pause);
    expect(ui.banner.textContent).toContain("retry #3");
    status = 200;
    await live.refresh();
    status = 503;
    await live.refresh();
    expect(ui.banner.textContent).toContain("retry #1");

    status = 401;
    await live.refresh();
    expect(state()).toBe("Sign in required");
    expect(ui.banner.textContent).toContain("Reload to sign in");
    expect(ui.live.querySelectorAll("button:disabled")).toHaveLength(2);
    status = 200;
    const before = requests;
    pause.click();
    await clickAndWait(pause);
    expect(ui.announce.textContent).toBe("Reload to sign in.");
    await clickAndWait(get("button + button", ui.live));
    expect(state()).toBe("Sign in required");
    await live.refresh();
    expect(state()).toBe("Sign in required");
    ui.setVisibility("hidden");
    ui.setVisibility("visible");
    expect(requests).toBe(before);
  });
});
