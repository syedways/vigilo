// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import type { CheckDetail, CheckInfo, Sample } from "../../web/model";
import { localTime } from "../../web/time";
import {
  clickAndWait, createDomHarness, emptyIncidents, forbidden, get, jsonResponse, nextTurn, overviewPath, policy, readinessPath, reportedPolicy,
  sampleDefaults, server, statusPath,
} from "./fixtures";

const pass = { ...sampleDefaults, source: "server", outcome: "up", status_code: 200, checked_at_ms: 100_000, duration_ms: 42 } satisfies Sample;
const fail = { ...pass, outcome: "down", status_code: 503, reason: "unexpected_response", duration_ms: 850 } satisfies Sample;
const check = { id: "api", name: "Public <API>", kind: "http", group: "Web", link: null, stale: false, latest: pass } satisfies CheckInfo<Sample>;
const detail = { ...check, ...policy, interval_ms: 1000, timeout_ms: 1000, expected_status: null, follow_redirects: false } satisfies CheckDetail;
const api = "/api/v1/checks/api";
const windowControl = '[aria-label="Inventory result window"]';
const result = (samples: unknown[]) => jsonResponse({ samples, next_cursor: null });

function choose(selector: string, size: number) {
  const select = get<HTMLSelectElement>(selector);
  select.focus();
  select.value = String(size);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function job(source: string, time: number, skip: boolean) {
  return {
    ...sampleDefaults, duration_ms: 0, checked_at_ms: time, source, outcome: skip ? "skipped" : "up", detail: skip ? "run r" + time : null,
    result: { check: "archive", source, run_id: "r" + time, observed_at_ms: time, outcome: skip ? "skipped" : "success" },
  };
}

function shell() {
  document.body.insertAdjacentHTML("afterbegin", `
    <button class="theme" hidden></button>
    <div class="page-title" data-page="Checks">
      <div class="crumb" hidden><a>Checks</a></div><h1>Checks</h1><p></p>
    </div>`);
}

describe("Dashboard result windows", () => {
  it.each([true, false])("keeps keyboard focus when the selected check disappears (empty inventory %s)", async empty => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=api");
    ui.main.tabIndex = -1;
    shell();
    let removed = false;
    const live = ui.start(async path => {
      const checks = !removed ? [check] : empty ? [] : [{ ...check, id: "other" }];
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks, agents: [] });
      if (removed) return jsonResponse({}, 404);
      return path === api ? jsonResponse(detail) : result([pass]);
    });
    await live.refresh();
    const back = get(".crumb a");
    back.focus();
    expect(document.activeElement).toBe(back);
    removed = true;
    await live.refresh();
    expect(get(".crumb").hidden).toBe(true);
    expect(document.activeElement).toBe(ui.main);
  });

  it("derives counts, bounds, successful durations and keyboard readouts from one loaded history", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?q=api&check=api");
    shell();
    const samples = Array.from({ length: 90 }, (_, index) => ({
      ...(index >= 18 && index < 21 ? fail : pass), checked_at_ms: pass.checked_at_ms - index * 1000,
    }));
    const paths: string[] = [];
    const live = ui.start(async path => {
      paths.push(path);
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks: [check], agents: [] });
      if (path === api) return jsonResponse(detail);
      return result(samples);
    });
    await live.refresh();
    expect(document.querySelector("h1")?.textContent).toBe("Public <API>");
    expect(document.querySelector("h1 api")).toBeNull();
    expect(document.querySelector(".crumb a")?.getAttribute("href")).toBe("/checks?q=api");
    expect(ui.main.querySelector('[data-focus="incidents"]')?.getAttribute("href")).toBe("/incidents?check=api");
    paths.length = 0;
    const figures = () => ui.main.querySelectorAll("figure");
    const bars = () => ui.main.querySelectorAll<SVGElement>(".avail-bar");
    const settings = () => ui.get<HTMLDetailsElement>(".settings");
    settings().open = false;
    for (const [count, ok, rate] of [[15, 15, "100.0%"], [30, 27, "90.0%"], [60, 57, "95.0%"], [90, 87, "96.7%"]] as const) {
      choose('[data-focus="window"]', count);
      expect(document.activeElement?.getAttribute("data-focus")).toBe("window");
      expect(bars()).toHaveLength(count);
      expect(figures()[0]!.querySelector(".numbers strong")?.textContent).toBe(rate);
      expect(figures()[0]!.querySelector(".chart-summary")?.textContent).toContain(`${ok} of ${count} passed`);
      expect(figures()[0]!.querySelector(".bounds time")?.getAttribute("title")).toBe(localTime(samples[count - 1]!.checked_at_ms));
      expect(figures()[1]!.querySelector(".chart-summary")?.textContent).toContain("median 42 ms · p95 42 ms");
      expect(figures()[1]!.querySelectorAll('[data-tone=bad]')).toHaveLength(count - ok);
      expect(settings().open).toBe(false);
    }
    choose('[data-focus="window"]', 30);
    const key = (el: Element, key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key }));
    const first = bars()[0]!;
    first.focus();
    key(first, "End");
    expect(document.activeElement).toBe(bars()[29]!);
    key(bars()[29]!, "Home");
    expect(document.activeElement).toBe(first);
    bars()[9]!.focus();
    key(bars()[9]!, "ArrowRight");
    expect(document.activeElement).toBe(bars()[10]!);
    expect(ui.main.querySelector(".chart-readout")?.textContent).toContain("HTTP 503");
    expect(ui.main.querySelector(".chart-readout")?.textContent).toContain(localTime(samples[19]!.checked_at_ms));
    choose(windowControl, 30);
    await nextTurn();
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("90%");
    expect(paths).toEqual([]);
    const search = ui.get<HTMLInputElement>("#check-search");
    search.value = "Web";
    search.dispatchEvent(new Event("input"));
    expect(document.querySelector(".crumb a")?.getAttribute("href")).toBe("/checks?q=Web");
    await live.refresh();
    expect(settings().open).toBe(false);
    expect(bars()).toHaveLength(30);
    expect(paths).toEqual([statusPath, api, api + "/history?limit=100"]);
    choose('[data-focus="window"]', 0);
    expect(bars()).toHaveLength(60);
    expect(figures()[0]!.textContent).toContain("60 bars group 90 results");
  });

  it.each([false, true])("preserves selected server times only on a unique history row (duplicate %s)", async duplicate => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=api");
    const initial = ui.get("[data-check-settings]");
    initial.dataset.checkSettings = check.id;
    const row = `<tr data-owner="sample:api:server:100000:"><td><time datetime="${new Date(pass.checked_at_ms).toISOString()}"></time></td></tr>`;
    initial.innerHTML = `<table><tbody>${row}${duplicate ? row : ""}</tbody></table>`;
    const history = Promise.withResolvers<Response>();
    const live = ui.start(async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks: [check], agents: [] });
      return path === api ? jsonResponse(detail) : history.promise;
    });
    const selection = document.getSelection()!;
    const text = get("time", initial).firstChild!;
    const full = localTime(pass.checked_at_ms);
    selection.setBaseAndExtent(text, 2, text, full.length - 1);
    history.resolve(result([pass]));
    await live.refresh();
    const sample = ui.get('[data-owner="sample:api:server:100000:"]');
    expect(selection.toString()).toBe(duplicate ? "" : full.slice(2, -1));
    expect(get(".row-toggle", sample).getAttribute("aria-expanded")).toBe(String(!duplicate));
    if (!duplicate) expect(selection.anchorNode).toBe(get("time", sample).firstChild);
  });

  it("preserves selected server diagnostics when TCP history drops the HTTP columns", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=api");
    const latest = { ...fail, status_code: null, reason: "connect", detail: "connection refused" };
    const probe = { ...check, kind: "tcp", latest };
    const initial = ui.get<HTMLElement>("[data-check-settings]");
    initial.dataset.checkSettings = "api";
    initial.innerHTML = `<table><tbody><tr data-owner="sample:api:server:100000:">
      <td></td><td>Down</td><td>Connection failed</td><td>—</td><td>—</td>
      <td data-field="duration">850 ms</td><td data-field="detail">connection refused</td>
    </tr></tbody></table>`;
    const text = get('[data-field="detail"]', initial).firstChild!;
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(text, 0, text, 10);
    const live = ui.start(async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, agents: [], checks: [probe] });
      if (path === api) return jsonResponse({ ...probe, ...policy, interval_ms: 1000, timeout_ms: 1000,
        expected_status: null, follow_redirects: null });
      return result([latest]);
    });
    await live.refresh();
    expect(ui.live.dataset.state).toBe("live");
    expect(selection.toString()).toBe("connection");
    expect(selection.anchorNode?.parentElement?.dataset.label).toBe("Detail");
  });

  it("refreshes retained reports even when the latest observation is unchanged or absent", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks");
    const latest = job("storage", 3, false);
    const earlier = job("storage", 1, false);
    const failed = { ...earlier, outcome: "down", reason: "job_failed", detail: "run r1",
      result: { ...earlier.result, outcome: "failure", exit_status: 1 } };
    let current = true;
    let delayed = false;
    const live = ui.start(async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 4, server, agents: [],
        checks: [{ ...check, kind: "reported", id: "archive", latest: current ? latest : null }] });
      return result(delayed ? [failed, latest] : [latest]);
    });
    await live.refresh();
    choose(windowControl, 15);
    await nextTurn();
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("100%");
    delayed = true;
    await live.refresh();
    await nextTurn();
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("50%");
    current = false;
    choose(windowControl, 0);
    await live.refresh();
    choose(windowControl, 30);
    await nextTurn();
    expect(ui.main.querySelector(".recent svg")?.getAttribute("aria-label")).toBe("1 of 2 passed");
  });

  it("retains the observed collector identity across window changes", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks");
    const latest = job("storage", 3, false);
    const archive = { ...check, kind: "reported", id: "archive", latest };
    let collector = "file";
    const live = ui.start(async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 4, server, agents: [], checks: [archive] });
      return result([{ ...latest, detail: collector + " · run r3", result: { ...latest.result, outcome: "healthy", collector,
        reason: collector === "file" ? "present" : "mounted",
        evidence: collector === "file" ? { stage: "file", modified_at_ms: 2 } : { stage: "mount" } } }]);
    });
    await live.refresh();
    choose(windowControl, 15);
    await nextTurn();
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("100%");
    collector = "mount";
    choose(windowControl, 30);
    await nextTurn();
    expect(ui.main.querySelector(".recent")?.textContent).toBe("History unavailable");
    expect(ui.live.dataset.state).toBe("live");
  });

  it("drops expired samples from selected windows after retention removes an older page", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=api");
    let retained = Array.from({ length: 100 }, (_, i) => i ? { ...fail, checked_at_ms: 100_000 - i } : pass);
    const live = ui.start(async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks: [check], agents: [] });
      if (path === api) return jsonResponse(detail);
      if (path.endsWith("&cursor=older")) return result([{ ...fail, checked_at_ms: 90_000 }]);
      return jsonResponse({ samples: retained, next_cursor: retained.length === 100 ? "older" : null });
    });
    await live.refresh();
    await clickAndWait(ui.get(".history-actions button"));
    expect(ui.get(".chart-summary").textContent).toContain("1 of 101 passed");
    choose('[data-focus="window"]', 90);
    choose(windowControl, 90);
    expect(ui.get(".pass-rate").textContent).toBe("1.1%");
    retained = [pass];
    await live.refresh();
    expect(ui.get(".pass-rate").textContent).toBe("100%");
    expect(ui.get(".chart-summary").textContent).toContain("1 of 1 passed");
  });

  it("keeps slow visible reads moving across status polls and cancels obsolete windows", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks");
    const checks = ["a", "b", "c", "d"].map(id => ({ ...check, id, latest: fail }));
    const loads: { path: string; signal: AbortSignal; resolve: (value: Response) => void }[] = [];
    const live = ui.start(async (path, options) => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks, agents: [] });
      if (path.endsWith("limit=30")) return result([pass]);
      const { promise, resolve } = Promise.withResolvers<Response>();
      loads.push({ path, signal: options.signal!, resolve });
      return promise;
    });
    await live.refresh();
    choose(windowControl, 15);
    expect(loads).toHaveLength(3);
    for (const row of checks) row.latest = { ...fail, checked_at_ms: 100_100 };
    await live.refresh();
    expect(loads).toHaveLength(3);
    expect(loads[0]!.signal.aborted).toBe(false);
    loads[0]!.resolve(result([fail, pass]));
    await nextTurn();
    expect(loads[3]!.path).toBe("/api/v1/checks/d/history?limit=15");
    const rate = () => ui.get('[data-check-id="a"] .pass-rate').textContent;
    expect(rate()).toContain("Previous");
    expect(ui.get('[data-check-id="a"] .recent svg').getAttribute("aria-label")).toBe("Previous · 1 of 2 passed");
    // The queued fourth row gets a turn before the delayed first row is rechecked.
    loads[3]!.resolve(result([fail]));
    await nextTurn();
    expect(loads[4]!.path).toBe(loads[0]!.path);
    loads[4]!.resolve(result([checks[0]!.latest, fail, pass]));
    await nextTurn();
    expect(rate()).toBe("33.3%");
    await live.refresh();
    expect(rate()).toContain("Previous");
    choose(windowControl, 30);
    const pending = [loads[1]!, loads[2]!, loads[5]!];
    expect(pending.every(r => r.signal.aborted)).toBe(true);
    for (const row of pending) row.resolve(forbidden());
    await nextTurn();
    expect(ui.main.querySelectorAll(".pass-rate")).toHaveLength(4);
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("100%");
    expect(ui.live.dataset.state).toBe("live");
  });

  it("reads only visible history windows and retries unavailable rows independently", async () => {
    using ui = createDomHarness("overview");
    const checks = Array.from({ length: 12 }, (_, i) => ({
      ...check, id: "api-" + (10 + i), latest: i ? pass : fail,
    }));
    const calls: string[] = [];
    let available = false;
    let pending = 0;
    let peak = 0;
    const live = ui.start(async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks, agents: [] });
      if (path === readinessPath) return forbidden();
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      calls.push(path);
      if (!available) return jsonResponse({}, 503);
      peak = Math.max(peak, ++pending);
      await Promise.resolve();
      pending--;
      return result([fail, pass]);
    });
    await live.refresh();
    expect(calls).toEqual([]);
    choose(windowControl, 15);
    await nextTurn();
    expect(calls).toEqual(["/api/v1/checks/api-10/history?limit=15"]);
    expect(ui.main.querySelector(".recent")?.textContent).toBe("History unavailable");
    expect(ui.main.querySelector(".outcome")?.textContent).toContain("Down");
    expect(ui.live.dataset.state).toBe("live");
    available = true;
    await live.refresh();
    await nextTurn();
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("50%");
    const group = ui.get<HTMLDetailsElement>(".group details");
    group.open = true;
    group.dispatchEvent(new Event("toggle"));
    await nextTurn();
    expect(calls.length).toBe(12);
    expect(peak).toBe(3);
    expect(calls).not.toContain("/api/v1/checks/api-21/history?limit=15");
    get<HTMLButtonElement>(".show-more", group).click();
    await nextTurn();
    expect(calls.at(-1)).toBe("/api/v1/checks/api-21/history?limit=15");
    calls.length = 0;
    await live.refresh();
    await nextTurn();
    // Even when the latest probe hasn't changed, retention can shorten a window.
    expect(new Set(calls).size).toBe(12);
    expect(calls).toHaveLength(12);
    expect(peak).toBe(3);
    choose(windowControl, 0);
    expect(ui.main.querySelector(".recent")).toBeNull();
    expect(ui.main.querySelector('td[data-label="HTTP status"]')?.textContent).toBe("503");
  });

  it("ignores a late history after Pause and clears private content when an optional view loses access", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?q=api&check=api");
    shell();
    const other = { ...check, id: "api-b" };
    let deny = false;
    const waiting = Promise.withResolvers<Response>();
    let signal: AbortSignal | null | undefined;
    const live = ui.start(async (path, options) => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks: [check, other], agents: [] });
      if (path === api) return jsonResponse(detail);
      if (path === api + "/history?limit=100") return result([pass]);
      signal = options.signal;
      return deny ? forbidden() : waiting.promise;
    });
    await live.refresh();
    choose(windowControl, 60);
    const pause = get("button", ui.live);
    pause.click();
    expect(signal?.aborted).toBe(true);
    waiting.resolve(result([fail]));
    await nextTurn();
    expect(ui.live.dataset.state).toBe("paused");
    expect(ui.main.querySelector('[data-check-id="api-b"] .pass-rate')).toBeNull();
    deny = true;
    pause.click();
    await nextTurn();
    expect(ui.live.dataset.state).toBe("unauthorized");
    expect(ui.main.textContent).toBe("");
    expect(document.querySelector("h1")?.textContent).toBe("Checks");
    expect(document.querySelector(".crumb a")?.hasAttribute("href")).toBe(false);
    expect(document.title).not.toContain(check.name);
  });

  it("excludes skips inside the receipt window and lets an operator leave an all-skipped window", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=archive");
    const samples = Array.from({ length: 15 }, (_, index) => job("storage", 30 - index, true));
    // A later observation can have arrived before the skipped runs.
    samples.push(job("storage", 40, false));
    const archive = { ...check, kind: "reported", id: "archive", latest: samples[0]! };
    const live = ui.start(async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 50, server, checks: [archive], agents: [] });
      if (path === "/api/v1/checks/archive") return jsonResponse({
        ...archive, ...reportedPolicy, source: "storage", interval_ms: 60_000, timeout_ms: 0,
        follow_redirects: null, expected_status: null,
      });
      return result(samples);
    });
    await live.refresh();
    choose('[data-focus="window"]', 15);
    choose(windowControl, 15);
    expect(ui.main.querySelector(".avail-svg")).toBeNull();
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("—");
    expect(ui.main.querySelector(".results")?.textContent).toContain("No pass rate in this window.");
    expect(ui.main.querySelector(".skipped")?.textContent).toStartWith("15 skipped");
    choose('[data-focus="window"]', 0);
    expect(ui.main.querySelectorAll(".avail-bar")).toHaveLength(1);
    expect(ui.main.querySelector(".chart-summary")?.textContent).toContain("1 of 1 passed");
    expect(ui.main.querySelector(".chart-svg")).toBeNull();
  });

  it("rejects a mismatched report source and excludes skipped runs without inventing probe measurements", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks");
    const latest = job("storage", 2, true);
    const checks = [{ ...check, kind: "reported", id: "archive", latest }];
    let previous = job("wrong", 1, false);
    const live = ui.start(async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 3, server, checks, agents: [] });
      return result([latest, previous, previous]);
    });
    await live.refresh();
    choose(windowControl, 30);
    await nextTurn();
    expect(ui.main.querySelector(".recent")?.textContent).toBe("History unavailable");
    expect(ui.live.dataset.state).toBe("live");
    previous = job("storage", 1, false);
    await live.refresh();
    await nextTurn();
    expect(ui.main.querySelector(".recent svg")?.getAttribute("aria-label")).toBe("1 of 1 passed · 1 skipped");
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("100%");
    expect(ui.main.querySelector(".spark")).toBeNull();
    expect(ui.main.querySelector('[data-field="duration"]')).toBeNull();
    expect(ui.main.querySelector('td[data-label="Source"]')?.textContent).toBe("storage");
    previous = job("storage", 1, true);
    choose(windowControl, 60);
    await nextTurn();
    expect(ui.main.querySelector(".recent")?.textContent).toBe("No pass rate · 2 skipped");
    expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("—");
  });
});
