// @vitest-environment happy-dom
import { describe, expect, it, onTestFinished, setSystemTime } from "bun:test";
import type { CheckDetail, HistoryPage, Sample } from "../../web/model";
import { axisTime, localTime, shortTime } from "../../web/time";
import { clickAndWait, createDomHarness, forbidden, get, jsonResponse, nextTurn, policy, sampleDefaults, statusPath } from "./fixtures";
import { api, db, inventory, now, queue } from "./inventory";

const expires = now + 5 * 86_400_000;
const failure = {
  ...sampleDefaults, source: "server", checked_at_ms: now, duration_ms: 42, outcome: "down",
  reason: "unexpected_response", status_code: 503, tls_expires_at_ms: expires, detail: "expected 200, got 503",
} satisfies Sample;
const failureSample = { ...failure, id: 200 };
const success = {
  ...failureSample, id: 201, checked_at_ms: now + 15_000, outcome: "up", reason: null, status_code: 200, detail: null,
} as const;
const dbDetail = {
  ...db, ...policy, interval_ms: 30_000, timeout_ms: 2_000, expected_status: null, follow_redirects: null,
  latest: { ...sampleDefaults, source: "server", checked_at_ms: now, duration_ms: 9, outcome: "up" },
} satisfies CheckDetail;
const filters = "&q=public&by=group&history=failures";
const checksPage = (query = "") => createDomHarness("checks", "http://127.0.0.1:8080/checks?check=api" + query);

function chartLabel(point: Element) {
  const label = point.getAttribute("aria-label");
  if (!label) throw new Error("Missing chart label");
  return label;
}

const retryCursor = "retry+&%#=";

function startHistory(ui: ReturnType<typeof checksPage>) {
  const detail = {
    ...api, ...policy, interval_ms: 15_000, timeout_ms: 5_000, expected_status: [200, 204],
    follow_redirects: false, latest: { ...failure },
  } satisfies CheckDetail;
  const previous = { ...success, id: 150, checked_at_ms: now - 15_000, duration_ms: 19 };
  const recent: HistoryPage = { samples: [failureSample, previous], next_cursor: "page2", retained_since_ms: 0 };
  const older: HistoryPage = {
    retained_since_ms: 0,
    samples: [{ ...success, id: 100, checked_at_ms: now - 30_000, duration_ms: 24 }], next_cursor: null,
  };
  // extra fields on a summary cannot establish a valid check detail.
  const summary = { ...db, ...policy, interval_ms: 1000, timeout_ms: 200, follow_redirects: false, expected_status: [204] };
  const status = { ...inventory, checks: [api, summary, queue] };
  const historyPath = "/api/v1/checks/api/history?limit=100";
  const requests: { denied: boolean; pending?: AbortSignal } = { denied: false };
  const { refresh } = ui.start(async (input, { signal }) => {
    if (requests.denied) return forbidden();
    if (input === statusPath) return jsonResponse(status);
    if (input === "/api/v1/checks/api") return jsonResponse(detail);
    if (input === "/api/v1/checks/db") return jsonResponse(dbDetail);
    if (input === "/api/v1/checks/db/history?limit=100") {
      return jsonResponse({ samples: [{ ...dbDetail.latest, id: 1 }], next_cursor: null, retained_since_ms: 0 });
    }
    if (input === historyPath) return jsonResponse(recent);
    if (input === historyPath + "&cursor=page2") return new Response(null, { status: 503 });
    if (input === historyPath + "&cursor=retry%2B%26%25%23%3D") return jsonResponse(older);
    if (input === historyPath + "&cursor=another" && signal) {
      requests.pending = signal;
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
    return new Response(null, { status: 404 });
  });
  return { refresh, detail, previous, recent, older, requests };
}

describe("Check history", () => {
  it("reveals the exact offset for both observations in a repeated local hour", async () => {
    using ui = checksPage();
    const { refresh, recent } = startHistory(ui);
    const times = ["2026-11-01T06:30:00Z", "2026-11-01T05:30:00Z"].map(s => Date.parse(s));
    recent.samples = times.map((checked_at_ms, i) => ({ ...success, id: 2 - i, checked_at_ms }));
    await refresh();
    const rows = [...ui.main.querySelectorAll("[data-vigilo-history] tbody tr")];
    expect(rows).toHaveLength(2);
    for (const [i, row] of rows.entries()) {
      const stamp = get("time", row);
      const toggle = get(".row-toggle", row);
      expect(stamp.textContent).toBe(shortTime(times[i]!));
      toggle.click();
      expect(stamp.textContent).toBe(localTime(times[i]!));
      toggle.click();
      expect(stamp.textContent).toBe(shortTime(times[i]!));
    }
    expect(localTime(times[0]!)).not.toBe(localTime(times[1]!));
  });

  it("restores an expanded sample after newer results arrive and distinguishes duplicate timestamps by receipt", async () => {
    using ui = checksPage();
    const { refresh, recent } = startHistory(ui);
    await refresh();
    const toggles = () => [...ui.main.querySelectorAll<HTMLButtonElement>("[data-vigilo-history] .row-toggle")];
    const states = () => toggles().map(button => button.getAttribute("aria-expanded"));
    toggles()[0]!.click();
    toggles()[0]!.focus();
    expect(states()).toEqual(["true", "false"]);
    recent.samples.unshift(success);
    await refresh();
    expect(states()).toEqual(["false", "true", "false"]);
    expect(toggles()[1]!.closest("tr")?.querySelector("time")?.textContent).toBe(localTime(now));
    expect(document.activeElement).toBe(toggles()[1]!);
    recent.samples.unshift({ ...failureSample, id: 202 });
    await refresh();
    expect(states()).toEqual(["false", "false", "true", "false"]);
    expect(document.activeElement).toBe(toggles()[2]!);
  });

  it.each(["focus", "details", "selection"])("keeps %s visible past row ten until Show less", async mode => {
    using ui = checksPage();
    const { refresh, recent } = startHistory(ui);
    recent.samples = Array.from({ length: 10 }, (_, i) => ({ ...failureSample, id: 200 - i, checked_at_ms: now - i * 1000 }));
    await refresh();
    const last = () => ui.get("[data-vigilo-history] tbody tr:last-child");
    const toggle = () => get(".row-toggle", last());
    if (mode === "focus") toggle().focus();
    if (mode === "details") toggle().click();
    if (mode === "selection") ui.selectText(get('[data-field="detail"]', last()), 0, 8);
    recent.samples.unshift(success);
    await refresh();
    expect(last().hidden).toBe(false);
    if (mode === "focus") expect(document.activeElement).toBe(toggle());
    if (mode === "details") expect(toggle().getAttribute("aria-expanded")).toBe("true");
    if (mode === "selection") expect(document.getSelection()?.toString()).toBe("expected");
    ui.get("[data-vigilo-history] .show-more").click();
    recent.samples.unshift({ ...success, id: 202, checked_at_ms: now + 30_000 });
    await refresh();
    expect(last().hidden).toBe(true);
  });

  it("preserves scroll and focus through hydration and leaves room for large latency labels", async () => {
    using ui = checksPage();
    const settings = ui.get("[data-check-settings]");
    settings.dataset.checkSettings = "api";
    settings.innerHTML = '<div class="table-scroll" data-focus="samples" tabindex="0"></div>';
    const scroller = () => ui.get('[data-focus="samples"]');
    scroller().scrollLeft = 25;
    const { refresh, previous } = startHistory(ui);
    await refresh();
    expect(document.activeElement).not.toBe(scroller());
    expect(scroller().scrollLeft).toBe(25);
    scroller().focus();
    scroller().scrollLeft = 60;
    previous.checked_at_ms = now;
    previous.id++;
    await refresh();
    expect(document.activeElement).toBe(scroller());
    expect(scroller().scrollLeft).toBe(60);
    expect(ui.get(".charts-grid .chart-summary").textContent).toBe("1 of 2 passed at one observation time · 1 failed");
    previous.checked_at_ms = now - 15_000;
    for (const [ms, tick] of [[5001, 10000], [9_223_372_036_854, 10_000_000_000_000]] as const) {
      previous.duration_ms = ms;
      previous.id++;
      await refresh();
      const axis = ui.get(".chart-svg .chart-axis");
      expect(axis.textContent).toBe(tick + " ms");
      expect(Number(axis.getAttribute("x"))).toBeGreaterThan(8 * String(tick).length + 23);
      expect(ui.get(".chart-point").getAttribute("aria-label")).toContain(ms + " ms");
    }
  });

  it("cancels an older page if a complete refresh supersedes its cursor", async () => {
    using ui = checksPage();
    const { recent, refresh, requests } = startHistory(ui);
    recent.next_cursor = "another";
    await refresh();
    ui.get(".history-actions button").click();
    expect(requests.pending?.aborted).toBe(false);
    recent.next_cursor = null;
    recent.samples = [success];
    await refresh();
    expect(requests.pending?.aborted).toBe(true);
    expect(ui.main.querySelector(".history-actions button")).toBeNull();
    expect(ui.get(".chart-summary").textContent).toContain("1 of 1 passed");
  });

  it("shows the HTTP status once in a history row and keeps redirect diagnostics", async () => {
    using ui = checksPage();
    const { refresh, recent } = startHistory(ui);
    recent.samples = [
      { ...failureSample, detail: "unexpected HTTP status 503" },
      { ...failureSample, id: 199, checked_at_ms: now - 15_000, status_code: 302, detail: "unexpected redirect (HTTP 302)" },
    ];
    await refresh();
    const rows = ui.main.querySelectorAll("[data-vigilo-history] tbody tr");
    const cells = rows.item(0).querySelectorAll("td");
    expect(cells.item(3).textContent).toBe("503");
    expect(cells.item(6).textContent).toBe("—");
    expect(rows.item(1).textContent).toContain("unexpected redirect (HTTP 302)");
  });

  it("keeps the latest detail outside the history page and binds selection to its observation", async () => {
    using ui = checksPage();
    const { refresh, detail, recent, previous } = startHistory(ui);
    await refresh();
    recent.samples = [previous];
    await refresh();
    expect(ui.get("svg.avail-svg desc").textContent).toContain("1 passing and 0 failing");
    const latest = ui.get(".check-detail > .detail-grid");
    expect(latest.textContent).toContain("HTTP status503");
    expect(latest.textContent).toContain("Duration42 ms");
    const selection = document.getSelection()!;
    const statusCode = () => [...ui.main.querySelectorAll(".check-detail > .detail-grid dd")]
      .find(el => el.textContent === "503")!;
    for (const [value, stable] of [
      [() => ui.get(".detail-badges .pill"), false],
      [statusCode, false],
      [() => ui.get(".detail-header h2"), true],
    ] as const) {
      selection.selectAllChildren(value());
      const text = selection.toString();
      expect(text).toBeTruthy();
      detail.latest.checked_at_ms++;
      await refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(value().textContent).toBe(text);
      expect(selection.toString()).toBe(stable ? text : "");
    }
    selection.removeAllRanges();
    detail.latest.checked_at_ms = now;
    recent.samples = [failureSample, previous];
    await refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get(".check-detail h2").textContent).toBe("Public API");
    expect(ui.get("svg.avail-svg title").textContent).toContain("50.0%");
    expect(ui.get("svg.avail-svg desc").textContent).toContain("1 passing and 1 failing");
  });

  it("reports settings and failures in accessible charts, readouts and history rows", async () => {
    onTestFinished(() => setSystemTime());
    setSystemTime(now);
    using ui = checksPage();
    const { refresh } = startHistory(ui);
    await refresh();
    const detailSection = ui.get(".check-detail");
    expect(detailSection.querySelector("h2")?.textContent).toBe("Public API");
    expect(detailSection.querySelector(".detail-id")?.textContent).toBe("api");
    expect(detailSection.querySelector(".diag-callout")?.textContent).toContain("expected 200, got 503");
    const expiry = get(".detail-grid .pill", detailSection);
    expect(expiry.getAttribute("data-tone")).toBe("warn");
    expect(expiry.textContent).toBe("5d remaining");
    expect(detailSection.querySelector(".detail-grid")?.textContent).toContain("200, 204");
    expect(detailSection.querySelector(".detail-grid")?.textContent).toContain("15s");

    const availSvg = get<SVGSVGElement>("svg.avail-svg", detailSection);
    expect(availSvg.querySelector("title")?.textContent).toContain("50.0%");
    expect(availSvg.querySelector("desc")?.textContent).toContain("1 passing and 1 failing");
    const firstBar = get<SVGRectElement>("rect.avail-bar", availSvg);
    const secondBar = get<SVGRectElement>("rect.avail-bar + rect.avail-bar", availSvg);
    expect(firstBar.getAttribute("height")).not.toBe(secondBar.getAttribute("height"));
    firstBar.dispatchEvent(new Event("focus"));
    expect(detailSection.querySelector(".chart-readout")?.textContent).toContain("Up");

    firstBar.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    expect(document.activeElement).toBe(secondBar);
    const readout = get(".chart-readout", detailSection);
    expect(readout.textContent).toContain(localTime(now));
    firstBar.dispatchEvent(new MouseEvent("click"));
    // Scrolling a tapped bar into view can put a different bar under a stationary mouse.
    secondBar.dispatchEvent(new MouseEvent("mouseenter"));
    expect(readout.textContent).toContain(localTime(now - 15_000));
    expect(readout.textContent).toBe(chartLabel(firstBar));
    expect(detailSection.querySelector(".check-detail > .detail-grid")?.textContent).toContain(shortTime(expires));
    const latencySvg = get<SVGSVGElement>("svg.chart-svg", detailSection);
    expect(latencySvg.textContent).toContain(axisTime(now));
    expect(latencySvg.querySelector("desc")?.textContent).toContain("Successful probes · median 19 ms · p95 19 ms");
    expect(latencySvg.querySelector(".chart-axis")?.textContent).toBe("50 ms");
    expect(latencySvg.querySelector("title")?.textContent).toContain("2 samples");
    expect(latencySvg.querySelectorAll('rect.chart-point[data-tone="ok"]')).toHaveLength(1);
    expect(latencySvg.querySelectorAll('rect.chart-point[data-tone="bad"]')).toHaveLength(1);
    expect(detailSection.querySelector("details.chart-alt")?.textContent).toContain("Unexpected response: 1");

    expect(detailSection.querySelector(".history-section h2")?.textContent).toBe("History");
    const historyWrap = ui.get("[data-vigilo-history]");
    const cells = (selector: string) => Array.from(historyWrap.querySelectorAll(selector), cell => cell.textContent);
    expect(cells("thead th")).toEqual(["Time", "Result", "Reason", "HTTP status", "TLS expiry", "Duration", "Detail"]);
    expect(cells("tbody tr:first-child td").slice(1)).toEqual([
      "Down", "Unexpected response", "503", shortTime(expires), "42 ms", "expected 200, got 503",
    ]);
  });

  it("retries older results, keeps duplicates across the cursor and resets paged history on navigation", async () => {
    using ui = checksPage();
    const { refresh, recent, previous, older } = startHistory(ui);
    const rows = () => ui.main.querySelectorAll("[data-vigilo-history] tbody tr");
    await refresh();
    const loadMoreBtn = ui.get(".history-actions button");
    expect(loadMoreBtn.textContent).toBe("Show older results");
    loadMoreBtn.focus();
    loadMoreBtn.click();
    expect(document.activeElement?.getAttribute("aria-disabled")).toBe("true");
    await nextTurn();
    expect(document.activeElement?.getAttribute("aria-disabled")).toBe("false");
    expect(ui.get(".history-actions [role=alert]").textContent).toContain("Could not load older results.");
    expect(rows()).toHaveLength(2);
    // identical probes can straddle the cursor and shift off the first page during a poll.
    older.samples.unshift({ ...previous, id: 149 });
    recent.next_cursor = retryCursor;
    await refresh();
    await clickAndWait(ui.get(".history-actions button"));
    expect(rows()).toHaveLength(4);
    expect(ui.main.querySelector(".history-actions button")).toBeNull();
    expect(ui.main.textContent).not.toContain("Could not load older results.");
    expect(document.activeElement).toBe(ui.main.querySelector(".history-section"));

    await refresh();
    expect(rows()).toHaveLength(4);

    const historyFilter = (label: string) => Array.from(ui.main.querySelectorAll<HTMLButtonElement>(".history-header button"))
      .find(button => button.textContent.startsWith(label))!;
    historyFilter("Failures only").click();
    expect(rows()).toHaveLength(1);
    expect(window.location.search).toContain("history=failures");
    expect(ui.get('tr[data-check-id="db"] a').getAttribute("href")).toContain("history=failures");
    historyFilter("All").click();
    expect(rows()).toHaveLength(4);
    const breakdown = ui.get<HTMLDetailsElement>("details.chart-alt");
    breakdown.open = true;
    ui.get(".history-header button").focus();
    await refresh();
    expect(ui.main.querySelector("details.chart-alt")).toBe(breakdown);
    recent.samples = [{ ...failureSample, id: 201, checked_at_ms: now + 15_000 }, failureSample];
    await refresh();
    expect(rows()).toHaveLength(5);
    expect(ui.get<HTMLDetailsElement>("details.chart-alt").open).toBe(true);
    expect(document.activeElement).toBe(ui.main.querySelector(".history-header button"));
    expect(ui.main.querySelectorAll('.chart-point[tabindex="0"]')).toHaveLength(1);

    ui.get('tr[data-check-id="db"] a').click();
    expect(ui.get(".check-detail h2").textContent).toBe("Primary DB");
    expect(ui.main.querySelector(".settings")).toBeNull();
    await nextTurn();
    expect(history.length).toBe(ui.initialHistoryLength + 1);
    expect(window.location.href).toBe("http://127.0.0.1:8080/checks?check=db");
    expect(ui.get(".check-detail h2").textContent).toBe("Primary DB");
    expect(rows()).toHaveLength(1);

    expect(ui.main.querySelector("details.chart-alt")).toBeNull();
    expect(ui.main.querySelectorAll("rect.chart-point")).toHaveLength(1);

    ui.triggerPopState("/checks?check=api" + filters);
    expect(ui.get<HTMLInputElement>("#check-search").value).toBe("public");
    await nextTurn();
    expect(ui.get(".check-detail h2").textContent).toBe("Public API");

    expect(ui.get(".history-header button[aria-pressed=true]").textContent).toBe("Failures only");
    expect(ui.main.querySelectorAll("tr[data-check-id]")).toHaveLength(1);
  });

  it("tracks keyboard and pointer samples independently as buckets merge and split", async () => {
    using ui = checksPage(filters);
    const { refresh, recent } = startHistory(ui);
    const slot = (index: number) => ui.main.querySelectorAll<SVGElement>(".avail-bar").item(index);
    const slotReadout = () => ui.get(".avail-svg + .chart-readout").textContent;
    const resize = async (length: number) => {
      recent.samples = Array.from({ length }, (_, i) => ({
        ...success, id: length - i, checked_at_ms: now - (100 - length + i) * 1000,
      }));
      await refresh();
    };
    await resize(60);
    slot(29).focus();
    const focused = chartLabel(slot(29));
    slot(30).dispatchEvent(new Event("pointermove"));
    const hovered = chartLabel(slot(30));
    expect(slotReadout()).toBe(hovered);
    await resize(62);
    expect(slotReadout()).toContain("2 of 2 up");
    await resize(63);
    expect(document.activeElement?.getAttribute("aria-label")).toBe(focused);
    expect(slotReadout()).toBe(hovered);
    // the two readings are identical, even their times. keep the actual focused row.
    recent.samples = [{ ...success, id: 202 }, success];
    await refresh();
    slot(1).focus();
    recent.samples.unshift({ ...success, id: 203 });
    await refresh();
    expect(document.activeElement).toBe(slot(1));
    recent.samples = [success];
    await refresh();
    expect(document.activeElement).toBe(ui.main.querySelector(".history-section"));
    expect(slotReadout()).not.toBe(chartLabel(slot(0)));
  });

  it("follows an inspected failure across polls and falls back when its sample disappears", async () => {
    using ui = checksPage(filters);
    const { refresh, recent } = startHistory(ui);
    recent.samples = Array.from({ length: 100 }, (_, i) => ({
      ...(i === 49 ? failureSample : success), id: 100 - i, checked_at_ms: now - i * 1000,
    }));
    await refresh();
    const roll = async (step: number) => {
      recent.samples.pop();
      recent.samples.unshift({ ...success, id: 100 + step, checked_at_ms: now + step * 1000 });
      await refresh();
    };
    const failure = () => ui.get<SVGElement>('.chart-point[data-tone="bad"]');
    ui.get(".history-header button").focus();
    failure().dispatchEvent(new MouseEvent("click"));
    const latencyText = () => ui.get(".chart-svg + .chart-readout").textContent;
    const tapped = latencyText();
    expect(tapped).toBe(chartLabel(failure()));
    await roll(0);
    expect(latencyText()).toBe(tapped);
    expect(document.activeElement).toBe(ui.main.querySelector(".history-header button"));
    failure().focus();
    const inspected = document.activeElement?.getAttribute("aria-label");
    await roll(1);
    expect(document.activeElement).toBe(failure());
    expect(document.activeElement?.getAttribute("aria-label")).toBe(inspected);
    const slot = () => ui.get<SVGElement>('.avail-bar:not([data-tone="ok"])');
    slot().focus();
    await roll(2);
    expect(document.activeElement).toBe(slot());
    await roll(3);
    expect(document.activeElement).toBe(slot());
    recent.samples = [success];
    await refresh();
    expect(document.activeElement).toBe(ui.main.querySelector(".history-section"));
    await roll(4);
    expect(document.activeElement).toBe(ui.main.querySelector(".history-section"));
    ui.get(".history-header button").focus();
    recent.samples = [];
    recent.next_cursor = null;
    await refresh();
    expect(document.activeElement).toBe(ui.main.querySelector("[data-vigilo-detail]"));
  });

  it("keeps the next page focused, then cancels its request when access is lost", async () => {
    using ui = checksPage(filters);
    const { refresh, recent, older, requests } = startHistory(ui);
    recent.next_cursor = retryCursor;
    recent.samples = Array.from({ length: 10 }, (_, i) => ({ ...failureSample, id: 200 - i, checked_at_ms: now - i * 1000 }));
    older.samples = [{ ...failureSample, id: 190, checked_at_ms: now - 20_000, duration_ms: 187 }];
    older.next_cursor = "another";
    await refresh();
    const olderButton = ui.get<HTMLButtonElement>(".history-actions button");
    olderButton.focus();
    await clickAndWait(olderButton);
    expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr:not([hidden])")).toHaveLength(11);
    const durations = ui.get("figure:has(svg.chart-svg)");
    expect(get(".chart-summary", durations).textContent).toBe("No successful probes");
    expect(durations.querySelectorAll('rect.chart-point[data-tone="bad"]')).toHaveLength(11);
    expect(get(".chart-axis", durations).textContent).toBe("200 ms");
    expect(document.activeElement).toBe(ui.main.querySelector(".history-actions button"));
    ui.get(".history-actions button").click();
    expect(ui.get(".history-actions button").textContent).toBe("Loading…");
    expect(requests.pending?.aborted).toBe(false);
    requests.denied = true;
    await refresh();
    expect(requests.pending?.aborted).toBe(true);
    expect(ui.main.querySelector(".history-actions button")).toBeNull();
    expect(ui.main.querySelector("[data-vigilo-detail]")).toBeNull();
    expect(ui.main.textContent).not.toContain("Could not load older results.");
  });
});
