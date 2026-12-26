// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { initChecks } from "../../web/checks";
import { initDashboard } from "../../web/dashboard";
import { localTime } from "../../web/time";
import {
  createDomHarness, emptyIncidents, forbidden, jsonResponse, overviewPath, policy, readinessPath, reportedPolicy,
  sampleDefaults, server, statusPath,
} from "./fixtures";

const pass = { ...sampleDefaults, source: "server", outcome: "up", status_code: 200, checked_at_ms: 100_000, duration_ms: 42 };
const fail = { ...pass, outcome: "down", status_code: 503, reason: "unexpected_response", duration_ms: 850 };
const check = { id: "api", name: "Public <API>", kind: "http", group: "Web", link: null, stale: false, latest: pass };
const detail = { ...check, ...policy, interval_ms: 1000, timeout_ms: 1000, expected_status: null, follow_redirects: false };
const api = "/api/v1/checks/api";
const windowControl = '[aria-label="Inventory result window"]';
const result = (samples: unknown[]) => jsonResponse({ samples, next_cursor: null });
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function choose(selector: string, size: number) {
  const select = document.querySelector<HTMLSelectElement>(selector)!;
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
  it("derives counts, bounds, successful durations and keyboard readouts from one loaded history", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks?q=api&check=api");
    shell();
    const samples = Array.from({ length: 90 }, (_, index) => ({
      ...(index >= 18 && index < 21 ? fail : pass), checked_at_ms: pass.checked_at_ms - index * 1000,
    }));
    const paths: string[] = [];
    const live = initChecks(document, async path => {
      paths.push(String(path));
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks: [check], agents: [] });
      if (path === api) return jsonResponse(detail);
      return result(samples);
    })!;
    try {
      await live.refresh();
      expect(document.querySelector("h1")?.textContent).toBe("Public <API>");
      expect(document.querySelector("h1 api")).toBeNull();
      expect(document.querySelector(".crumb a")?.getAttribute("href")).toBe("/checks?q=api");
      expect(ui.main.querySelector('[data-focus="incidents"]')?.getAttribute("href")).toBe("/incidents?check=api");
      paths.length = 0;
      const figures = () => ui.main.querySelectorAll("figure");
      const bars = () => ui.main.querySelectorAll<SVGElement>(".avail-bar");
      const settings = () => ui.main.querySelector<HTMLDetailsElement>(".settings")!;
      settings().open = false;
      for (const [count, ok, rate] of [[15, 15, "100.0%"], [30, 27, "90.0%"], [60, 57, "95.0%"], [90, 87, "96.7%"]] as const) {
        choose('[data-focus="window"]', count);
        expect(document.activeElement?.getAttribute("data-focus")).toBe("window");
        expect(bars()).toHaveLength(count);
        expect(figures()[0].querySelector(".numbers strong")?.textContent).toBe(rate);
        expect(figures()[0].querySelector(".chart-summary")?.textContent).toContain(`${ok} of ${count} passed`);
        expect(figures()[0].querySelector(".bounds time")?.getAttribute("title")).toBe(localTime(samples[count - 1].checked_at_ms));
        expect(figures()[1].querySelector(".chart-summary")?.textContent).toContain("median 42 ms · p95 42 ms");
        expect(figures()[1].querySelectorAll('[data-tone=bad]')).toHaveLength(count - ok);
        expect(settings().open).toBe(false);
      }
      choose('[data-focus="window"]', 30);
      const key = (el: Element, key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key }));
      const first = bars()[0];
      first.focus();
      key(first, "End");
      expect(document.activeElement).toBe(bars()[29]);
      key(bars()[29], "Home");
      expect(document.activeElement).toBe(first);
      bars()[9].focus();
      key(bars()[9], "ArrowRight");
      expect(document.activeElement).toBe(bars()[10]);
      expect(ui.main.querySelector(".chart-readout")?.textContent).toContain("HTTP 503");
      expect(ui.main.querySelector(".chart-readout")?.textContent).toContain(localTime(samples[19].checked_at_ms));
      choose(windowControl, 30);
      await settle();
      expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("90%");
      expect(paths).toEqual([]);
      const search = ui.main.querySelector<HTMLInputElement>("#check-search")!;
      search.value = "Web";
      search.dispatchEvent(new Event("input"));
      expect(document.querySelector(".crumb a")?.getAttribute("href")).toBe("/checks?q=Web");
      await live.refresh();
      expect(settings().open).toBe(false);
      expect(bars()).toHaveLength(30);
      expect(paths).toEqual([statusPath, api, api + "/history?limit=100"]);
      choose('[data-focus="window"]', 0);
      expect(bars()).toHaveLength(60);
      expect(figures()[0].textContent).toContain("60 bars group 90 results");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("preserves selected server diagnostics when TCP history drops the HTTP columns", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks?check=api");
    const latest = { ...fail, status_code: null, reason: "connect", detail: "connection refused" };
    const probe = { ...check, kind: "tcp", latest };
    const initial = ui.main.querySelector<HTMLElement>("[data-check-settings]")!;
    initial.dataset.checkSettings = "api";
    initial.innerHTML = `<table><tbody><tr data-owner="sample:api:server:100000:">
      <td></td><td>Down</td><td>Connection failed</td><td>—</td><td>—</td>
      <td data-field="duration">850 ms</td><td data-field="detail">connection refused</td>
    </tr></tbody></table>`;
    const text = initial.querySelector('[data-field="detail"]')!.firstChild!;
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(text, 0, text, 10);
    const live = initChecks(document, async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, agents: [], checks: [probe] });
      if (path === api) return jsonResponse({ ...probe, ...policy, interval_ms: 1000, timeout_ms: 1000,
        expected_status: null, follow_redirects: null });
      return result([latest]);
    })!;
    try {
      await live.refresh();
      expect(ui.live.dataset.state).toBe("live");
      expect(selection.toString()).toBe("connection");
      expect(selection.anchorNode?.parentElement?.dataset.label).toBe("Detail");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("refreshes retained reports even when the latest observation is unchanged or absent", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks");
    const latest = job("storage", 3, false);
    const earlier = job("storage", 1, false);
    const failed = { ...earlier, outcome: "down", reason: "job_failed", detail: "run r1",
      result: { ...earlier.result, outcome: "failure", exit_status: 1 } };
    let current = true;
    let delayed = false;
    const live = initChecks(document, async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 4, server, agents: [],
        checks: [{ ...check, kind: "reported", id: "archive", latest: current ? latest : null }] });
      return result(delayed ? [failed, latest] : [latest]);
    })!;
    try {
      await live.refresh();
      choose(windowControl, 15);
      await settle();
      expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("100%");
      delayed = true;
      await live.refresh();
      await settle();
      expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("50%");
      current = false;
      choose(windowControl, 0);
      await live.refresh();
      choose(windowControl, 30);
      await settle();
      expect(ui.main.querySelector(".recent svg")?.getAttribute("aria-label")).toBe("1 of 2 passed");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("retains the observed collector identity across window changes", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks");
    const latest = job("storage", 3, false);
    const archive = { ...check, kind: "reported", id: "archive", latest };
    let collector = "file";
    const live = initChecks(document, async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 4, server, agents: [], checks: [archive] });
      return result([{ ...latest, detail: collector + " · run r3", result: { ...latest.result, outcome: "healthy", collector,
        reason: collector === "file" ? "present" : "mounted",
        evidence: collector === "file" ? { stage: "file", modified_at_ms: 2 } : { stage: "mount" } } }]);
    })!;
    try {
      await live.refresh();
      choose(windowControl, 15);
      await settle();
      expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("100%");
      collector = "mount";
      choose(windowControl, 30);
      await settle();
      expect(ui.main.querySelector(".recent")?.textContent).toBe("History unavailable");
      expect(ui.live.dataset.state).toBe("live");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("keeps slow visible reads moving across status polls and cancels obsolete windows", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks");
    const checks = ["a", "b", "c", "d"].map(id => ({ ...check, id, latest: fail }));
    const loads: { path: string; signal: AbortSignal; resolve: (value: Response) => void }[] = [];
    const live = initChecks(document, async (path, options) => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks, agents: [] });
      if (String(path).endsWith("limit=30")) return result([pass]);
      const { promise, resolve } = Promise.withResolvers<Response>();
      loads.push({ path: String(path), signal: options!.signal!, resolve });
      return promise;
    })!;
    try {
      await live.refresh();
      choose(windowControl, 15);
      expect(loads).toHaveLength(3);
      for (const row of checks) row.latest = { ...fail, checked_at_ms: 100_100 };
      await live.refresh();
      expect(loads).toHaveLength(3);
      expect(loads[0].signal.aborted).toBe(false);
      loads[0].resolve(result([fail, pass]));
      await settle();
      expect(loads[3].path).toBe("/api/v1/checks/d/history?limit=15");
      expect(ui.main.querySelector('[data-check-id="a"] .pass-rate')?.textContent).toBe("50%");
      choose(windowControl, 30);
      expect(loads.slice(1).every(r => r.signal.aborted)).toBe(true);
      for (const row of loads.slice(1)) row.resolve(forbidden());
      await settle();
      expect(ui.main.querySelectorAll(".pass-rate")).toHaveLength(4);
      expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("100%");
      expect(ui.live.dataset.state).toBe("live");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("reads only visible history windows and retries unavailable rows independently", async () => {
    const ui = createDomHarness("overview");
    const checks = Array.from({ length: 12 }, (_, i) => ({
      ...check, id: "api-" + (10 + i), latest: i ? pass : fail,
    }));
    const calls: string[] = [];
    let available = false;
    let pending = 0;
    let peak = 0;
    const live = initDashboard(document, async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks, agents: [] });
      if (path === readinessPath) return forbidden();
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      calls.push(String(path));
      if (!available) return jsonResponse({}, 503);
      peak = Math.max(peak, ++pending);
      await Promise.resolve();
      pending--;
      return result([fail, pass]);
    })!;
    try {
      await live.refresh();
      expect(calls).toEqual([]);
      choose(windowControl, 15);
      await settle();
      expect(calls).toEqual(["/api/v1/checks/api-10/history?limit=15"]);
      expect(ui.main.querySelector(".recent")?.textContent).toBe("History unavailable");
      expect(ui.main.querySelector(".outcome")?.textContent).toContain("Down");
      expect(ui.live.dataset.state).toBe("live");
      available = true;
      await live.refresh();
      await settle();
      expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("50%");
      const group = ui.main.querySelector<HTMLDetailsElement>(".group details")!;
      group.open = true;
      group.dispatchEvent(new Event("toggle"));
      await settle();
      expect(calls.length).toBe(12);
      expect(peak).toBe(3);
      expect(calls).not.toContain("/api/v1/checks/api-21/history?limit=15");
      group.querySelector<HTMLButtonElement>(".show-more")!.click();
      await settle();
      expect(calls.at(-1)).toBe("/api/v1/checks/api-21/history?limit=15");
      calls.length = 0;
      await live.refresh();
      await settle();
      // Even when the latest probe hasn't changed, retention can shorten a window.
      expect(new Set(calls).size).toBe(12);
      expect(calls).toHaveLength(12);
      expect(peak).toBe(3);
      choose(windowControl, 0);
      expect(ui.main.querySelector(".recent")).toBeNull();
      expect(ui.main.querySelector('[data-label="HTTP"]')?.textContent).toBe("503");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("ignores a late history after Pause and clears private content when an optional view loses access", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks?q=api&check=api");
    shell();
    const other = { ...check, id: "api-b" };
    let deny = false;
    const waiting = Promise.withResolvers<Response>();
    let signal: AbortSignal | null | undefined;
    const live = initChecks(document, async (path, options) => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 101_000, server, checks: [check, other], agents: [] });
      if (path === api) return jsonResponse(detail);
      if (path === api + "/history?limit=100") return result([pass]);
      signal = options?.signal;
      return deny ? forbidden() : waiting.promise;
    })!;
    try {
      await live.refresh();
      choose(windowControl, 60);
      const pause = ui.live.querySelector("button")!;
      pause.click();
      expect(signal?.aborted).toBe(true);
      waiting.resolve(result([fail]));
      await settle();
      expect(ui.live.dataset.state).toBe("paused");
      expect(ui.main.querySelector('[data-check-id="api-b"] .pass-rate')).toBeNull();
      deny = true;
      pause.click();
      await settle();
      expect(ui.live.dataset.state).toBe("unauthorized");
      expect(ui.main.textContent).toBe("");
      expect(document.querySelector("h1")?.textContent).toBe("Checks");
      expect(document.querySelector(".crumb a")?.hasAttribute("href")).toBe(false);
      expect(document.title).not.toContain(check.name);
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("excludes skips inside the receipt window and lets an operator leave an all-skipped window", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks?check=archive");
    const samples = Array.from({ length: 15 }, (_, index) => job("storage", 30 - index, true));
    // A later observation can have arrived before the skipped runs.
    samples.push(job("storage", 40, false));
    const archive = { ...check, kind: "reported", id: "archive", latest: samples[0] };
    const live = initChecks(document, async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 50, server, checks: [archive], agents: [] });
      if (path === "/api/v1/checks/archive") return jsonResponse({
        ...archive, ...reportedPolicy, source: "storage", interval_ms: 60_000, timeout_ms: 0,
        follow_redirects: null, expected_status: null,
      });
      return result(samples);
    })!;
    try {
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
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("rejects a mismatched report source and excludes skipped runs without inventing probe measurements", async () => {
    const ui = createDomHarness("checks", "http://localhost/checks");
    const latest = job("storage", 2, true);
    const checks = [{ ...check, kind: "reported", id: "archive", latest }];
    let previous = job("wrong", 1, false);
    const live = initChecks(document, async path => {
      if (path === statusPath) return jsonResponse({ captured_at_ms: 3, server, checks, agents: [] });
      return result([latest, previous, previous]);
    })!;
    try {
      await live.refresh();
      choose(windowControl, 30);
      await settle();
      expect(ui.main.querySelector(".recent")?.textContent).toBe("History unavailable");
      expect(ui.live.dataset.state).toBe("live");
      previous = job("storage", 1, false);
      await live.refresh();
      await settle();
      expect(ui.main.querySelector(".recent svg")?.getAttribute("aria-label")).toBe("1 of 1 passed · 1 skipped");
      expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("100%");
      expect(ui.main.querySelector(".spark")).toBeNull();
      expect(ui.main.querySelector('[data-field="duration"]')?.textContent).toBe("—");
      previous = job("storage", 1, true);
      choose(windowControl, 60);
      await settle();
      expect(ui.main.querySelector(".recent")?.textContent).toBe("No pass rate · 2 skipped");
      expect(ui.main.querySelector(".pass-rate")?.textContent).toBe("—");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });
});
