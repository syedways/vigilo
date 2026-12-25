// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { initSources, isSources } from "../../web/sources";
import { dateFormats, localTime, relativeTime } from "../../web/time";
import { createDomHarness, jsonResponse } from "./fixtures";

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

it("keeps relative times directional at unit boundaries",()=>{
  expect(relativeTime(0,7200000)).toBe("2 hours ago");
  expect(relativeTime(900000,0)).toBe("in 15 minutes");
  expect(relativeTime(1,1001)).toBe("1 second ago");
  expect(relativeTime(99,99)).toBe("now");
});
