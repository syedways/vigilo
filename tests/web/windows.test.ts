// @vitest-environment happy-dom
import { describe, expect, it, spyOn } from "bun:test";
import type { CheckDetail, CheckInfo, Sample } from "../../web/model";
import { localTime } from "../../web/time";
import * as shell from "../../web/shell";
import {
  chartWindow, chooseWindow as choose, clickAndWait, createDomHarness, emptyIncidents, forbidden, get, jsonResponse, nextFrame, nextTurn,
  overviewPath, readinessPath, policy, reportedPolicy, sampleDefaults, server, statusPath,
} from "./fixtures";

const pass = { ...sampleDefaults, source: "server", outcome: "up", status_code: 200, checked_at_ms: 100_000, duration_ms: 42 } satisfies Sample;
const fail = { ...pass, outcome: "down", status_code: 503, reason: "unexpected_response", duration_ms: 850 } satisfies Sample;
const check = { id: "api", name: "Public <API>", kind: "http", group: "Web", link: null, stale: false, latest: pass } satisfies CheckInfo<Sample>;
const detail = { ...check, ...policy, interval_ms: 1000, timeout_ms: 1000, expected_status: null, follow_redirects: false } satisfies CheckDetail;
const api = "/api/v1/checks/api";
const result = (samples: unknown[], next_cursor: string | null = null) =>
  jsonResponse({ samples: samples.map((sample, i) => Object.assign({ id: 1000 - i }, sample)), next_cursor, retained_since_ms: 0 });

async function inventoryWindow(size: number, expected: string) {
  choose(size);
  await nextTurn();
  const row = get("tr[data-check-id]");
  expect((row.querySelector(".pass-rate") ?? get(".recent", row)).textContent).toBe(expected);
}

function job(source: string, time: number, skip: boolean) {
  return {
    ...sampleDefaults, duration_ms: 0, checked_at_ms: time, source, outcome: skip ? "skipped" : "up", detail: skip ? "run r" + time : null,
    result: { check: "archive", source, run_id: "r" + time, observed_at_ms: time, outcome: skip ? "skipped" : "success" },
  } satisfies Sample;
}

const reportedCheck = (latest: Sample | null) => ({ ...check, kind: "reported", id: "archive", latest } satisfies CheckInfo<Sample>);

type ServerSelection = { rows: string; selector: string; start: number; end: number };
type PageOptions = { selected?: CheckDetail; query?: string; initial?: ServerSelection; page?: "overview" | "checks"; readiness?: () => Response };

async function inventoryPage(
  checks: readonly CheckInfo[],
  history: (path: string, signal: AbortSignal) => Response | Promise<Response>,
  { selected, query, initial, page = "checks", readiness }: PageOptions = {},
) {
  const url = new URL(page === "checks" ? "http://localhost/checks" : "http://localhost/");
  if (query) url.searchParams.set("q", query);
  if (selected) url.searchParams.set("check", selected.id);
  const ui = createDomHarness(page, url.href);
  ui.main.tabIndex = -1;
  if (page === "overview") {
    if (!readiness) ui.get("[data-vigilo-monitor]").remove();
  } else ui.root.insertAdjacentHTML("afterbegin", `
    <div class="page-title" data-page="Checks"><div class="crumb" hidden><a>Checks</a></div><h1>Checks</h1></div>`);
  if (initial && selected) {
    const panel = ui.get("[data-check-settings]");
    panel.dataset.checkSettings = selected.id;
    panel.innerHTML = `<table><tbody>${initial.rows}</tbody></table>`;
  }
  const paths: string[] = [];
  const live = ui.start(async (path, { signal }) => {
    paths.push(path);
    if (path === readinessPath && readiness) return readiness();
    if (path === overviewPath) return jsonResponse(emptyIncidents);
    if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks, agents: [] });
    if (selected && !checks.some(check => check.id === selected.id)) return jsonResponse({}, 404);
    if (selected && path === "/api/v1/checks/" + selected.id) return jsonResponse(selected);
    return history(path, signal!);
  });
  // Times are localized synchronously, before the first network response.
  if (initial) ui.selectText(ui.get(initial.selector), initial.start, initial.end);
  await live.refresh();
  // Subsequent refreshes can start independent row requests.
  return Object.assign(ui, { paths, refresh: () => live.refresh().then(nextTurn) });
}

describe("Dashboard result windows", () => {
  it.each([true, false])("keeps keyboard focus when the selected check disappears (empty inventory %s)", async empty => {
    const checks = [check];
    using ui = await inventoryPage(checks, () => result([pass]), { selected: detail });
    const back = get(".crumb a");
    back.focus();
    expect(document.activeElement).toBe(back);
    checks.pop();
    if (!empty) checks.push({ ...check, id: "other" });
    await ui.refresh();
    expect(get(".crumb").hidden).toBe(true);
    expect(document.activeElement).toBe(ui.main);
  });

  it("can load Checks in a tab whose shared runtime still expects a subtitle before the detail", async () => {
    using title = spyOn(shell, "pageTitle");
    const checks = [check];
    using ui = await inventoryPage(checks, () => result([pass]), { selected: detail });
    expect(title).toHaveBeenLastCalledWith(document, "", { title: check.name, back: "/checks" });
    checks.pop();
    await ui.refresh();
    expect(title).toHaveBeenLastCalledWith(document, "", undefined);
  });

  it("derives counts, bounds, successful durations and keyboard readouts from one loaded history", async () => {
    const samples = Array.from({ length: 90 }, (_, index) => ({
      ...(index >= 18 && index < 21 ? fail : pass), checked_at_ms: pass.checked_at_ms - index * 1000,
    }));
    using ui = await inventoryPage([check], () => result(samples), { selected: detail, query: "api" });
    expect(ui.get("h1").textContent).toBe("Public <API>");
    expect(document.querySelector("h1 api")).toBeNull();
    expect(ui.get(".detail-badges .detail-id").textContent).toBe("api");
    expect(ui.get(".crumb a").getAttribute("href")).toBe("/checks?q=api");
    expect(ui.get('[data-focus="incidents"]').getAttribute("href")).toBe("/incidents?check=api");
    ui.paths.length = 0;
    const bars = () => ui.main.querySelectorAll<SVGElement>(".avail-bar");
    const settings = () => ui.get<HTMLDetailsElement>(".settings");
    settings().open = false;
    for (const [count, ok, rate] of [[15, 15, "100.0%"], [30, 27, "90.0%"], [60, 57, "95.0%"], [90, 87, "96.7%"]] as const) {
      chartWindow(count);
      expect(document.activeElement?.getAttribute("data-focus")).toBe("window");
      expect(bars()).toHaveLength(count);
      const [availability, latency] = ui.main.querySelectorAll("figure");
      expect(get(".numbers strong", availability).textContent).toBe(rate);
      expect(get(".chart-summary", availability).textContent).toContain(`${ok} of ${count} passed`);
      expect(get(".bounds time", availability).title).toBe(localTime(samples[count - 1]!.checked_at_ms));
      expect(get(".chart-summary", latency).textContent).toContain("median 42 ms · p95 42 ms");
      expect(latency!.querySelectorAll("[data-tone=bad]")).toHaveLength(count - ok);
      expect(settings().open).toBe(false);
    }
    chartWindow(30);
    for (const [from, key, to] of [[0, "End", 29], [29, "Home", 0], [9, "ArrowRight", 10]] as const) {
      const bar = bars()[from]!;
      bar.focus();
      bar.dispatchEvent(new KeyboardEvent("keydown", { key }));
      expect(document.activeElement, key).toBe(bars()[to]!);
    }
    expect(ui.get(".chart-readout").textContent).toContain("HTTP 503");
    expect(ui.get(".chart-readout").textContent).toContain(localTime(samples[19]!.checked_at_ms));
    expect(ui.get(".chart-summary").textContent).toContain("27 of 30 passed");
    expect(ui.paths).toEqual([]);
    expect(ui.main.querySelector("#check-search, [aria-label='Inventory result window']")).toBeNull();
    ui.get('.history-header [data-focus="failures"]').click();
    expect(location.search).toContain("history=failures");
    expect(ui.get(".crumb a").getAttribute("href")).toBe("/checks?q=api");
    await ui.refresh();
    expect(settings().open).toBe(false);
    expect(bars()).toHaveLength(30);
    expect(ui.paths).toEqual([statusPath, api, api + "/history?limit=100"]);
    chartWindow(0);
    expect(bars()).toHaveLength(60);
    expect(ui.get("figure").textContent).toContain("60 bars group 90 results");
  });

  const full = localTime(pass.checked_at_ms);
  const time = `<tr data-owner="sample:api:1000"><td><time datetime="${new Date(pass.checked_at_ms).toISOString()}"></time></td></tr>`;
  const latest = { ...fail, status_code: null, reason: "connect", detail: "connection refused" } satisfies Sample;
  const tcp = { ...detail, kind: "tcp", latest, follow_redirects: null } satisfies CheckDetail;
  const diagnostic = `<tr data-owner="sample:api:1000">
    <td></td><td>Down</td><td>Connection failed</td><td>—</td><td>—</td>
    <td data-field="duration">850 ms</td><td data-field="detail">connection refused</td>
  </tr>`;
  const stamp = { rows: time, selector: "[data-check-settings] time", start: 2, end: full.length - 1 };
  it.each([
    ["time", detail, stamp, full.slice(2, -1), "time"],
    ["duplicate time", detail, { ...stamp, rows: time + time }, "", "time"],
    ["TCP detail after dropping HTTP columns", tcp, { rows: diagnostic, selector: '[data-field="detail"]', start: 0, end: 10 },
      "connection", '[data-label="Detail"]'],
  ] as const)("restores only unambiguous server selections (%s)", async (_, selected, initial, expected, target) => {
    using ui = await inventoryPage([selected], () => result([selected.latest]), { selected, initial });
    expect(ui.live.dataset.state).toBe("live");
    const sample = ui.get('[data-owner="sample:api:1000"]');
    const selection = document.getSelection()!;
    expect(selection.toString()).toBe(expected);
    if (target === "time") expect(get(".row-toggle", sample).getAttribute("aria-expanded")).toBe(String(!!expected));
    if (expected) expect(selection.anchorNode).toBe(get(target, sample).firstChild);
  });

  it("refreshes retained reports even when the latest observation is unchanged or absent", async () => {
    const latest = job("storage", 3, false);
    const earlier = job("storage", 1, false);
    const failed = { ...earlier, outcome: "down", reason: "job_failed", detail: "run r1",
      result: { ...earlier.result, outcome: "failure", exit_status: 1 } };
    const archive = reportedCheck(latest);
    const samples: unknown[] = [latest];
    using ui = await inventoryPage([archive], () => result(samples));
    await inventoryWindow(15, "100%");
    samples.unshift(failed);
    await ui.refresh();
    expect(ui.get(".pass-rate").textContent).toBe("50%");
    archive.latest = null;
    choose(0);
    await ui.refresh();
    await inventoryWindow(30, "50%");
    expect(ui.get(".recent svg").getAttribute("aria-label")).toBe("1 of 2 passed");
  });

  it("rejects an oversized result window and retries at the requested limit", async () => {
    const samples = Array.from({ length: 16 }, () => pass);
    using ui = await inventoryPage([check], () => result(samples));
    await inventoryWindow(15, "History unavailable");
    samples.pop();
    await ui.refresh();
    expect(ui.get(".recent svg").getAttribute("aria-label")).toBe("15 of 15 passed");
  });

  it("retains the observed collector identity across window changes", async () => {
    const latest = job("storage", 3, false);
    let collector = "file";
    using ui = await inventoryPage([reportedCheck(latest)], () => result([{
      ...latest, detail: collector + " · run r3", result: { ...latest.result, outcome: "healthy", collector,
        reason: collector === "file" ? "present" : "mounted",
        evidence: collector === "file" ? { stage: "file", modified_at_ms: 2 } : { stage: "mount" } },
    }]));
    await inventoryWindow(15, "100%");
    collector = "mount";
    await inventoryWindow(30, "History unavailable");
    expect(ui.live.dataset.state).toBe("live");
  });

  it("drops expired samples from selected windows after retention removes an older page", async () => {
    let retained = Array.from({ length: 15 }, (_, i) => i ? { ...fail, checked_at_ms: 100_000 - i } : pass);
    using ui = await inventoryPage([check], path => path.endsWith("&cursor=older")
      ? result([{ ...fail, id: 985, checked_at_ms: 90_000 }])
      : result(retained, retained.length === 15 ? "older" : null), { selected: detail });
    await clickAndWait(ui.get(".history-actions button"));
    expect(ui.get(".chart-summary").textContent).toContain("1 of 16 passed");
    chartWindow(15);
    expect(ui.get(".chart-summary").textContent).toContain("1 of 15 passed");
    retained = [pass];
    await ui.refresh();
    expect(ui.get(".chart-summary").textContent).toContain("1 of 1 passed");
  });

  it("keeps slow visible reads moving across status polls and cancels obsolete windows", async () => {
    const checks = ["a", "b", "c", "d"].map(id => ({ ...check, id, latest: fail }));
    const loads: { path: string; signal: AbortSignal; resolve: (value: Response) => void }[] = [];
    using ui = await inventoryPage(checks, (path, signal) => {
      if (path.endsWith("limit=30")) return result([pass]);
      const { promise, resolve } = Promise.withResolvers<Response>();
      loads.push({ path, signal, resolve });
      return promise;
    });
    choose(15);
    expect(loads).toHaveLength(3);
    for (const row of checks) row.latest = { ...fail, checked_at_ms: 100_100 };
    await ui.refresh();
    expect(loads).toHaveLength(3);
    expect(loads[0]!.signal.aborted).toBe(false);
    loads[0]!.resolve(result([fail, pass]));
    await nextTurn();
    expect(loads[3]!.path).toBe("/api/v1/checks/d/history?limit=15");
    await nextFrame();
    const rate = () => ui.get('[data-check-id="a"] .pass-rate').textContent;
    expect(rate()).toContain("Previous");
    expect(ui.get('[data-check-id="a"] .recent svg').getAttribute("aria-label")).toBe("Previous · 1 of 2 passed");
    // The queued fourth row gets a turn before the delayed first row is rechecked.
    loads[3]!.resolve(result([fail]));
    await nextTurn();
    expect(loads[4]!.path).toBe(loads[0]!.path);
    loads[4]!.resolve(result([checks[0]!.latest, fail, pass, { ...pass, checked_at_ms: 99_999 }]));
    await nextTurn();
    await nextFrame();
    expect(rate()).toBe("50%");
    expect(ui.main.querySelector(".spark")).not.toBeNull();
    await ui.refresh();
    expect(rate()).toContain("Previous");
    expect(ui.main.querySelector(".spark")).toBeNull();
    choose(30);
    for (const index of [1, 2, 5]) {
      expect(loads[index]!.signal.aborted, loads[index]!.path).toBe(true);
      loads[index]!.resolve(forbidden());
    }
    await nextTurn();
    expect(ui.main.querySelectorAll(".pass-rate")).toHaveLength(4);
    expect(ui.get(".pass-rate").textContent).toBe("100%");
    expect(ui.live.dataset.state).toBe("live");
  });

  it("reads only visible history windows and retries unavailable rows independently", async () => {
    const checks = Array.from({ length: 12 }, (_, i) => ({ ...check, id: "api-" + (10 + i), latest: i ? pass : fail }));
    const calls: string[] = [];
    let pending = 0;
    let peak = 0;
    using ui = await inventoryPage(checks, async path => {
      calls.push(path);
      if (calls.length === 1) return jsonResponse({}, 503);
      peak = Math.max(peak, ++pending);
      await Promise.resolve();
      pending--;
      return result([fail, pass]);
    }, { page: "overview" });
    expect(calls).toEqual([]);
    await inventoryWindow(15, "History unavailable");
    expect(calls).toEqual(["/api/v1/checks/api-10/history?limit=15"]);
    expect(ui.get(".outcome").textContent).toContain("Down");
    expect(ui.live.dataset.state).toBe("live");
    await ui.refresh();
    expect(ui.get(".pass-rate").textContent).toBe("50%");
    const group = ui.get<HTMLDetailsElement>(".group details");
    group.open = true;
    group.dispatchEvent(new Event("toggle"));
    await nextTurn();
    expect(calls.length).toBe(12);
    expect(peak).toBe(3);
    expect(calls).not.toContain("/api/v1/checks/api-21/history?limit=15");
    await clickAndWait(get(".show-more", group));
    expect(calls.at(-1)).toBe("/api/v1/checks/api-21/history?limit=15");
    // Even when the latest probe hasn't changed, retention can shorten a window.
    const prior = calls.length;
    await ui.refresh();
    expect(new Set(calls.slice(prior)).size).toBe(12);
    expect(calls).toHaveLength(prior + 12);
    expect(peak).toBe(3);
    choose(0);
    expect(ui.main.querySelector(".recent")).toBeNull();
    expect(ui.get('td[data-label="HTTP status"]').textContent).toBe("503");
  });

  it.each(["release", "pause", "denied", "window"])("protects a queued trend frame through %s", async end => {
    const slow = Promise.withResolvers<Response>();
    const rows = ["a", "b", "slow"].map(id => ({ ...check, id }));
    using ui = await inventoryPage(rows, path => path.includes("/slow/") ? slow.promise : result([pass]));
    const queued = Promise.withResolvers<FrameRequestCallback>();
    using frame = spyOn(window, "requestAnimationFrame").mockImplementationOnce(callback => {
      queued.resolve(callback);
      return 42;
    });
    choose(15);
    const paint = await queued.promise;
    await nextTurn();
    expect(frame).toHaveBeenCalledTimes(1);
    expect(ui.main.querySelector(".pass-rate")).toBeNull();
    const link = ui.get("tr[data-check-id] a");
    const duration = () => ui.get('[data-check-id="a"] [data-field="duration"]');
    const before = duration();
    const selection = ui.selectText(before, 0, 2);
    link.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    paint(0);
    await nextTurn();
    expect(ui.main.querySelector(".pass-rate")).toBeNull();
    if (end === "denied") {
      slow.resolve(forbidden());
      await nextTurn();
      expect(ui.main.textContent).toBe("");
    } else if (end === "pause") get("button", ui.live).click();
    else if (end === "window") choose(0);
    window.dispatchEvent(new Event("blur"));
    await nextTurn();
    expect(Array.from(ui.main.querySelectorAll(".pass-rate"), cell => cell.textContent))
      .toEqual(end === "release" ? ["100%", "100%"] : []);
    if (end === "release") {
      expect(duration()).not.toBe(before);
      expect(selection.toString()).toBe("42");
      expect(selection.anchorNode).toBe(duration().firstChild);
    }
    slow.resolve(result([fail]));
    await nextTurn();
  });

  it.each(["release", "hidden", "denied"])("holds trend updates during a press until %s", async end => {
    const pending = Promise.withResolvers<Response>();
    using ui = await inventoryPage([check], () => pending.promise);
    choose(15);
    const link = ui.get("tr[data-check-id] a");
    link.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    pending.resolve(end === "denied" ? forbidden() : result([pass]));
    await nextTurn();
    if (end === "denied") {
      expect(ui.main.textContent).toBe("");
      return;
    }
    expect(ui.get(".recent").textContent).toBe("Awaiting history");
    if (end === "hidden") ui.setVisibility("hidden");
    window.dispatchEvent(new Event("blur"));
    await nextTurn();
    expect(link.isConnected).toBe(true);
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe(end === "hidden" ? undefined : "100%");
  });

  it("paints a held refresh without restarting history after Pause", async () => {
    const checks = [check];
    using ui = await inventoryPage(checks, () => result([pass]));
    await inventoryWindow(15, "100%");
    const pause = get("button", ui.live);
    pause.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    checks[0] = { ...check, name: "Updated" };
    const held = ui.refresh();
    await nextTurn();
    pause.click();
    window.dispatchEvent(new Event("blur"));
    await held;
    const reads = () => ui.paths.filter(path => path.endsWith("/history?limit=15")).length;
    expect(ui.live.dataset.state).toBe("paused");
    expect(ui.get("tr[data-check-id] a").textContent).toBe("Updated");
    expect(reads()).toBe(1);
    await ui.refresh();
    expect(reads()).toBe(2);
    await clickAndWait(pause);
    expect(reads()).toBe(3);
  });

  it("keeps visible history current when only monitor diagnostics fail", async () => {
    using ui = await inventoryPage([{ ...check, latest: fail }], () => result([fail, pass]), {
      page: "overview", readiness: () => jsonResponse({}, 503),
    });
    expect(ui.live.dataset.state).toBe("partial");
    expect(ui.banner.textContent).toContain("Monitor diagnostics");
    await inventoryWindow(15, "50%");
    await ui.refresh();
    expect(ui.get(".pass-rate").textContent).toBe("50%");
  });

  it("shows contact results without plotting sentinel durations", async () => {
    const contact = { ...pass, duration_ms: 0, status_code: null };
    using ui = await inventoryPage([{ ...check, kind: "agent", latest: contact }],
      () => result([contact, { ...contact, checked_at_ms: 99_000 }]));
    await inventoryWindow(15, "100%");
    const duration = ui.get('[data-label="Duration"][data-field]');
    expect(duration.textContent).toBe("—");
    expect(duration.querySelector("svg")).toBeNull();
  });

  it("marks an older pass rate as previous before the returning list refreshes", async () => {
    const failure = { ...fail, checked_at_ms: 100_100 };
    const checks: CheckInfo[] = [check];
    using ui = await inventoryPage(checks, path => {
      if (path === api) return jsonResponse({ ...detail, latest: failure });
      if (path.endsWith("limit=100")) return result([{ ...failure, id: 1001 }, { ...pass, id: 1000 }]);
      return result(checks[0] === check ? [pass] : [{ ...failure, id: 1001 }, { ...pass, id: 1000 }]);
    });
    await inventoryWindow(15, "100%");
    checks[0] = { ...check, latest: failure };
    await clickAndWait(get('[data-check-id="api"] a'));
    expect(ui.get(".check-detail").textContent).toContain("503");
    ui.triggerPopState("/checks");
    expect(ui.get(".pass-rate").textContent).toBe("Previous 100%");
    await nextTurn();
    expect(ui.get(".pass-rate").textContent).toBe("50%");
  });

  it("stops inventory history reads on detail and restores the selected window on return", async () => {
    const waiting = Promise.withResolvers<Response>();
    let request: AbortSignal | undefined;
    using ui = await inventoryPage([check], (path, signal) => {
      if (path === api + "/history?limit=100") return result([pass]);
      if (request) return result([fail]);
      request = signal;
      return waiting.promise;
    }, { selected: detail, query: "api" });
    ui.triggerPopState("/checks?q=api");
    await nextTurn();
    choose(15);
    expect(request?.aborted).toBe(false);
    await clickAndWait(get('[data-check-id="api"] a'));
    expect(request?.aborted).toBe(true);
    waiting.resolve(forbidden());
    await ui.refresh();
    expect(ui.live.dataset.state).toBe("live");
    expect(ui.get("h1").textContent).toBe(check.name);
    expect(ui.paths.filter(path => path.endsWith("limit=15"))).toHaveLength(1);
    ui.triggerPopState("/checks?q=api");
    await nextTurn();
    expect(ui.get(".pass-rate").textContent).toBe("0%");
    expect(document.activeElement).toBe(ui.get('[data-check-id="api"] a'));
  });

  it("ignores a late history after Pause and clears private content when an optional view loses access", async () => {
    const waiting = Promise.withResolvers<Response>();
    let signal: AbortSignal | undefined;
    using ui = await inventoryPage([check], (path, request) => {
      if (path === api + "/history?limit=100") return result([pass]);
      if (signal) return forbidden();
      signal = request;
      return waiting.promise;
    }, { selected: detail, query: "api" });
    ui.triggerPopState("/checks?q=api");
    await nextTurn();
    expect(document.title).not.toContain(check.name);
    choose(60);
    const pause = get("button", ui.live);
    pause.click();
    expect(signal?.aborted).toBe(true);
    waiting.resolve(result([fail]));
    await nextTurn();
    expect(ui.live.dataset.state).toBe("paused");
    expect(ui.main.querySelector('[data-check-id="api"] .pass-rate')).toBeNull();
    await clickAndWait(pause);
    expect(ui.live.dataset.state).toBe("unauthorized");
    expect(ui.main.textContent).toBe("");
    expect(ui.get("h1").textContent).toBe("Checks");
    expect(ui.get(".crumb a").hasAttribute("href")).toBe(false);
    expect(document.title).not.toContain(check.name);
  });

  it("excludes skips inside the receipt window and lets an operator leave an all-skipped window", async () => {
    const samples = Array.from({ length: 15 }, (_, index) => job("storage", 30 - index, true));
    // A later observation can have arrived before the skipped runs.
    samples.push(job("storage", 40, false));
    const archive = reportedCheck(samples[0]!);
    const selected = { ...archive, ...reportedPolicy, source: "storage", interval_ms: 60_000, timeout_ms: 0,
      follow_redirects: null, expected_status: null };
    using ui = await inventoryPage([archive], () => result(samples), { selected });
    chartWindow(15);
    expect(ui.main.querySelector(".avail-svg")).toBeNull();
    expect(ui.get(".results").textContent).toContain("No pass rate in this window.");
    expect(ui.get(".skipped").textContent).toStartWith("15 skipped");
    chartWindow(0);
    expect(ui.main.querySelectorAll(".avail-bar")).toHaveLength(1);
    expect(ui.get(".chart-summary").textContent).toContain("1 of 1 passed");
    expect(ui.main.querySelector(".chart-svg")).toBeNull();
  });

  it("rejects a mismatched report source and excludes skipped runs without inventing probe measurements", async () => {
    const latest = job("storage", 2, true);
    const repeated = (previous: Sample) => result([latest, previous]);
    let history: Response | Promise<Response> = repeated(job("wrong", 1, false));
    using ui = await inventoryPage([reportedCheck(latest)], () => history);
    await inventoryWindow(30, "History unavailable");
    expect(ui.live.dataset.state).toBe("live");
    history = repeated(job("storage", 1, false));
    await ui.refresh();
    expect(ui.get(".recent svg").getAttribute("aria-label")).toBe("1 of 1 passed · 1 skipped");
    expect(ui.get(".pass-rate").textContent).toBe("100%");
    expect(ui.main.querySelector(".spark")).toBeNull();
    expect(ui.main.querySelector('[data-field="duration"]')).toBeNull();
    expect(ui.get('td[data-label="Source"]').textContent).toBe("storage");
    history = repeated(job("storage", 1, true));
    await inventoryWindow(60, "—");
    expect(ui.get(".recent").textContent).toBe("No pass rate · 2 skipped");
    const pending = Promise.withResolvers<Response>();
    history = pending.promise;
    await ui.refresh();
    expect(ui.get(".recent").textContent).toBe("Previous · No pass rate · 2 skipped");
    pending.resolve(result([]));
    await nextTurn();
    expect(ui.get(".recent").textContent).toBe("No retained results");
  });
});
