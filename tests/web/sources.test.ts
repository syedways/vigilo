// @vitest-environment happy-dom
import { describe, expect, it, onTestFinished, setSystemTime, spyOn } from "bun:test";
import { rememberReports } from "../../web/renderer";
import { relativeLabel, reportTime } from "../../web/tables";
import { isSources } from "../../web/source";
import { dateFormats, localTime, relativeTime, shortTime } from "../../web/time";
import { createDomHarness, jsonResponse, nextTurn } from "./fixtures";

it("formats local midnight and distinguishes the repeated hour by offset", () => {
  const ny = dateFormats("en-US", "America/New_York");
  const tokyo = dateFormats("en-GB", "Asia/Tokyo");
  const midnight = Date.parse("2026-11-01T04:00:00Z");
  expect(ny.axis(midnight - 1000)).toBe("Oct 31 · 23:59:59");
  expect(ny.axis(midnight)).toBe("Nov 1 · 00:00:00");
  expect(tokyo.dated(midnight)).toBe("1 Nov 2026 · 13:00:00");
  const now = Date.now();
  expect(shortTime(now)).toBe(dateFormats().axis(now));
  expect(shortTime(0)).toBe(dateFormats().dated(0));
  expect(tokyo.full(midnight)).toContain("13:00:00 GMT+9");
  expect(dateFormats("en-US", "UTC").full(midnight)).toContain("04:00:00 UTC");
  expect(ny.full(midnight + 5_400_000)).toContain("01:30:00 GMT-4");
  expect(ny.full(midnight + 9_000_000)).toContain("01:30:00 GMT-5");
  expect(ny.zone).toBe("America/New_York");
  expect(tokyo.zone).toBe("Asia/Tokyo");
  expect(dateFormats("en", "Etc/UTC").zone).toBe("UTC");
  expect(dateFormats("en", "invalid").zone).toBe("UTC");
  expect(dateFormats("en", "invalid").full(midnight)).toBe("2026-11-01 04:00:00 UTC");
});

describe("Live Sources", () => {
  const latest = { source: "nas", check: "backup", run_id: "run-1", outcome: "failure", stage: "copy", exit_status: 23, observed_at_ms: 1000 };
  const backup = { id: "backup", collector: null, latest, received_at_ms: 1500, last_success_at_ms: 900, processed_at_ms: 1500,
    report_due_at_ms: 2000, success_due_at_ms: 3000, missing: true, stale: true };
  const nas = { id: "nas", last_report_at_ms: 1500, checks: [backup] };
  const unused = { id: "unused", last_report_at_ms: null, checks: [] };
  const quiet = {
    ...backup, latest: null, received_at_ms: null, last_success_at_ms: null, missing: false, stale: false,
    report_due_at_ms: 5000, success_due_at_ms: null,
  };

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
      { received_at_ms: null }, { received_at_ms: 1499 }, { processed_at_ms: 1499 },
      { missing: null }, { report_due_at_ms: null }, { success_due_at_ms: null },
      { report_due_at_ms: 1000 }, { success_due_at_ms: 900 }, { last_success_at_ms: 1000 },
      { last_success_at_ms: 1001 }, { success_due_at_ms: 1e16 }, { missing: false },
      { report_due_at_ms: null, success_due_at_ms: null, missing: false, stale: false },
      { latest: delayed, collector: "file", report_due_at_ms: null, missing: false },
      { latest: { ...delayed, reason: "missing" }, collector: "file" },
      ...[{ source: "other" }, { observed_at_ms: 1501 }, { run_id: "" }, { outcome: "healthy" },
        { exit_status: 256 }, { stage: "X" }, { evidence: {} }].map(patch => ({ latest: { ...latest, ...patch } })),
    ]) expect(valid(change), JSON.stringify(change)).toBe(false);
    const other = { ...quiet, id: "upload", received_at_ms: 1500 };
    const pair = (received_at_ms: number) => isSources({
      sources: [{ ...nas, checks: [{ ...backup, received_at_ms }, other] }],
    });
    expect(pair(1000)).toBe(true);
    expect(pair(999)).toBe(false);
    expect(isSources({ sources: [nas], extra: true })).toBe(false);
    for (const sources of [
      [{ ...nas, extra: true }], [unused, nas], [nas, nas], [{ ...nas, last_report_at_ms: null }], [{ ...unused, last_report_at_ms: 1 }],
      [{ ...unused, id: "server" }], [{ ...nas, checks: [backup, backup] }],
      [nas, { ...unused, checks: [{ ...backup, latest: null, last_success_at_ms: null }] }],
    ]) expect(isSources({ sources })).toBe(false);
  });

  it("checks conflicting deadlines across sources against one server clock", () => {
    const check = {
      ...quiet, id: "copy",
      report_due_at_ms: backup.success_due_at_ms, success_due_at_ms: null,
    };
    const remote = { ...unused, checks: [check] };
    expect(isSources({ sources: [remote] })).toBe(true);
    expect(isSources({ sources: [nas, remote] })).toBe(false);
    // only the check which committed the deadline before a rollback is overdue.
    const advanced = { ...nas, checks: [{ ...backup, processed_at_ms: 3000 }] };
    expect(isSources({ sources: [advanced, remote] })).toBe(true);
    expect(isSources({ sources: [advanced, { ...remote, checks: [{ ...check, processed_at_ms: 3000 }] }] })).toBe(false);
  });

  it("retains the server-rendered source through a conflicting first response", async () => {
    using ui = createDomHarness("sources");
    const host = ui.get("[data-vigilo-sources]");
    host.innerHTML = `<section data-source="nas"><table><tbody>
      <tr data-check-id="backup"><th>backup</th><td>server evidence</td></tr>
    </tbody></table></section>`;
    let sources: object[] = [{ ...unused, checks: [quiet] }];
    const live = ui.start(async () => jsonResponse({ sources }));
    await nextTurn();
    expect(ui.live.dataset.state).toBe("disconnected");
    expect(host.textContent).toContain("server evidence");

    sources = [nas];
    await live.refresh();
    expect(ui.live.dataset.state).toBe("live");
    expect(host.textContent).toContain("copy exit 23");
    expect(ui.get('a[data-focus="report:backup"]').getAttribute("href")).toBe("/checks/backup?from=sources");
  });

  it("retains check ownership across removals and rejects a whole conflicting refresh", async () => {
    using ui = createDomHarness("sources");
    let sources: object[] = [nas];
    const live = ui.start(async () => jsonResponse({ sources }));
    await live.refresh();
    const previous = ui.get('[data-check-id="backup"]');
    const archive = { ...quiet, id: "archive" };

    // The first row must not bind archive to a source if a later row changes owner.
    sources = [{ ...unused, checks: [archive, quiet] }];
    expect(isSources({ sources })).toBe(true);
    await live.refresh();
    expect(ui.live.dataset.state).toBe("disconnected");
    expect(ui.get('[data-check-id="backup"]')).toBe(previous);
    expect(ui.main.textContent).toContain("copy exit 23");

    sources = [unused];
    await live.refresh();
    expect(ui.live.dataset.state).toBe("live");
    expect(previous.isConnected).toBe(false);
    sources = [{ ...nas, last_report_at_ms: null, checks: [{ ...quiet, collector: "file" }] }];
    expect(isSources({ sources })).toBe(true);
    await live.refresh();
    expect(ui.live.dataset.state).toBe("disconnected");
    expect(ui.main.textContent).toContain("No expected checks");

    sources = [{ ...nas, checks: [archive, backup] }];
    await live.refresh();
    expect(ui.live.dataset.state).toBe("live");
    expect(ui.get('[data-source="nas"] [data-check-id="archive"]').textContent).toContain("archive");
    expect(ui.main.textContent).toContain("copy exit 23");
  });

  it("does not bind a check from a cancelled refresh while a press holds the view", async () => {
    using ui = createDomHarness("sources");
    let sources: object[] = [unused];
    const live = ui.start(async () => jsonResponse({ sources }));
    await live.refresh();
    window.dispatchEvent(new PointerEvent("pointerdown"));
    sources = [{ ...unused, checks: [quiet] }];
    const held = live.refresh();
    await nextTurn();
    ui.setVisibility("hidden");
    await held;
    expect(ui.main.textContent).toContain("No expected checks");

    sources = [nas];
    ui.setVisibility("visible");
    await nextTurn();
    expect(ui.live.dataset.state).toBe("live");
    expect(ui.main.textContent).toContain("copy exit 23");
  });

  it("opens exact source and check links even when other matches have higher priority", async () => {
    using ui = createDomHarness("sources");
    const others = Array.from({ length: 12 }, (_, i) => ({
      id: "nas-" + (i + 10), last_report_at_ms: null,
      checks: [{ ...quiet, id: "backup-" + (i + 10), missing: true, report_due_at_ms: 2000 }],
    }));
    const live = ui.start(async () => jsonResponse({
      sources: [{ ...nas, last_report_at_ms: null, checks: [quiet] }, ...others],
    }));
    await live.refresh();
    expect(ui.get("summary h2").textContent).toBe("nas-10");
    for (const query of ["NAS", "backup"]) {
      ui.triggerPopState("/reporting/sources?q=" + query);
      expect(ui.get("summary h2").textContent).toBe("nas");
      expect(ui.main.querySelectorAll("details[open]")).toHaveLength(1);
      expect(ui.get("details[open] a").textContent).toBe("backup");
      expect(ui.get(".toolbar > button").hidden).toBe(false);
    }
    ui.triggerPopState("/reporting/sources?q=nas&status=missing");
    expect(ui.main.querySelector('[data-source="nas"]')).toBeNull();
    ui.triggerPopState("/reporting/sources?source=nas");
    expect(ui.main.querySelectorAll("section")).toHaveLength(1);
    expect(ui.get("summary h2").textContent).toBe("nas");
    expect(ui.get(".toolbar").textContent).toContain("Source nas");
    const link = ui.get("details a");
    const query = ui.get<HTMLInputElement>("#source-search");
    query.value = "backup ";
    query.dispatchEvent(new Event("input"));
    expect(ui.get("details a")).toBe(link);
    expect(link.getAttribute("href")).toBe("/checks/backup?from=sources&q=backup+&source=nas");
    ui.triggerPopState("/reporting/sources?source=nas-10&status=missing");
    expect(ui.get("details a").getAttribute("href")).toBe("/checks/backup-10?from=sources&source=nas-10&status=missing");
    ui.triggerPopState("/reporting/sources?source=na");
    expect(ui.main.textContent).toContain("No sources match");
    ui.get<HTMLButtonElement>(".toolbar > button").click();
    expect(location.search).toBe("");
    expect(ui.main.querySelectorAll("section")).toHaveLength(13);
  });

  it("releases a selected countdown when the same deadline becomes overdue", async () => {
    onTestFinished(() => setSystemTime());
    setSystemTime(2000);
    using ui = createDomHarness("sources");
    const job = { ...backup, report_due_at_ms: 92_000, success_due_at_ms: null, missing: false, stale: false };
    const live = ui.start(async () => jsonResponse({ sources: [{ ...nas, checks: [job] }] }));
    await live.refresh();
    const due = () => ui.get('td[data-label="Report due"] time');
    const selection = ui.selectText(due(), 0, 5);
    expect(selection.toString()).toBe("in 1m");
    setSystemTime(182_000);
    job.missing = true;
    await live.refresh();
    expect(due().textContent).toBe("1m overdue");
    expect(selection.toString()).toBe("");
  });

  it("brings a new failure or deadline breach into the source summary", async () => {
    using ui = createDomHarness("sources");
    const others = Array.from({ length: 10 }, (_, i) => ({ ...quiet, id: "a" + i }));
    const delayed = { ...quiet, received_at_ms: 1500 };
    let last: object = delayed;
    const live = ui.start(async () => jsonResponse({ sources: [{ ...nas, checks: [...others, last] }] }));
    await live.refresh();
    const row = () => ui.get('[data-check-id="backup"]');
    expect(row().hidden).toBe(true);
    for (const [change, evidence] of [
      [{ latest }, "Failure"],
      [{ missing: true, report_due_at_ms: 2000 }, "Missing report"],
      [{ stale: true, success_due_at_ms: 3000 }, "Success overdue"],
    ] as const) {
      last = { ...delayed, ...change };
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(row().hidden).toBe(false);
      expect(row().textContent).toContain(evidence);
    }
    last = { ...backup, latest: { ...latest, outcome: "success", stage: undefined, exit_status: undefined }, last_success_at_ms: 1000 };
    await live.refresh();
    expect(row().querySelector("td")?.textContent).toBe("Success");
    expect(row().querySelector("th")?.textContent).toContain("Missing report");
    expect(row().querySelector("th")?.textContent).toContain("Success overdue");
    expect(row().querySelectorAll("td[data-label$=' due'] time")).toHaveLength(2);
    expect(ui.get('[data-label="Success due"] time', row()).title).toBe(localTime(3000));
    const link = ui.get("a", row());
    link.focus();
    await live.refresh();
    expect(document.activeElement).toBe(link);
    const selection = document.getSelection()!;
    selection.selectAllChildren(ui.get("section h2"));
    await live.refresh();
    expect(selection.toString()).toBe("nas");
    selection.removeAllRanges();
    expect(ui.get('[data-owner="delivery:nas"] time').title).toBe(localTime(1500));
    link.focus();
    last = delayed;
    await live.refresh();
    expect(row().hidden).toBe(false);
    expect(document.activeElement).toBe(link);
    expect(ui.get(".show-more").textContent).toBe("Show less");
    ui.get(".show-more").click();
    expect(row().hidden).toBe(true);
    last = backup;
    await live.refresh();
    ui.get(".row-toggle", row()).focus();
    last = { ...backup, latest: null, last_success_at_ms: null };
    await live.refresh();
    expect(document.activeElement).toBe(row().querySelector(".row-toggle"));
    ui.get("a", row()).focus();
    ui.triggerPopState("/reporting/sources?q=absent#main-content");
    expect(document.activeElement?.id).toBe("source-search");
    expect(ui.get<HTMLInputElement>("#source-search").value).toBe("absent");
    expect(ui.main.querySelector('[data-check-id="backup"]')).toBeNull();
    ui.triggerPopState("/reporting/sources");
    expect(row().hidden).toBe(false);
  });

  it.each(["selected", "expanded"])("keeps the %s check visible when it recovers below the cutoff", async mode => {
    using ui = createDomHarness("sources");
    const others = Array.from({ length: 10 }, (_, i) => ({ ...quiet, id: "a" + i }));
    let last: object = backup;
    const live = ui.start(async () => jsonResponse({ sources: [{ ...nas, checks: [...others, last] }] }));
    await live.refresh();
    const row = ui.get('[data-check-id="backup"]');
    const toggle = ui.get(".row-toggle", row);
    if (mode === "expanded") toggle.click();
    else document.getSelection()!.selectAllChildren(ui.get("a", row));
    last = { ...quiet, received_at_ms: 1500 };
    await live.refresh();
    expect(row.hidden).toBe(false);
    if (mode === "expanded") expect(toggle.getAttribute("aria-expanded")).toBe("true");
    else expect(document.getSelection()!.toString()).toBe("backup");
    const more = ui.get(".show-more");
    more.click();
    await live.refresh();
    expect(row.hidden).toBe(true);
  });

  it("labels each table with its source even when the ID matches a toolbar control", async () => {
    using ui = createDomHarness("sources");
    const live = ui.start(async () => jsonResponse({ sources: [{ id: "search", checks: [quiet], last_report_at_ms: null }] }));
    await live.refresh();
    const label = ui.get("table").getAttribute("aria-labelledby")!;
    expect(document.getElementById(label)).toBe(ui.get("summary h2"));
    expect(ui.main.querySelectorAll("#source-search")).toHaveLength(1);
  });

  it("preserves the server disclosure opened while filtered reports load", async () => {
    using ui = createDomHarness("sources", "http://localhost/reporting/sources?q=app");
    const sources = Array.from({ length: 5 }, (_, i) => ({
      id: "app-" + i, last_report_at_ms: null, checks: [{ ...quiet, id: "job-" + i }],
    }));
    ui.get("[data-vigilo-sources]").innerHTML = `<section data-source="app-2"><details open>
      <summary>app-2</summary><a href="/checks/job-2" data-focus="report:job-2">job-2</a>
      </details></section>`;
    ui.get("details a").focus();
    const live = ui.start(async () => jsonResponse({ sources }));
    await live.refresh();
    expect(ui.get("details[open] a").textContent).toBe("job-2");
    expect(document.activeElement).toBe(ui.get("details[open] a"));
  });

  it("keeps report times expanded when the source is collapsed before the first live update", async () => {
    using ui = createDomHarness("sources");
    const others = Array.from({ length: 10 }, (_, i) => ({ ...quiet, id: "a" + i }));
    const source = { id: "nas", last_report_at_ms: null, checks: [...others, quiet] };
    ui.get("[data-vigilo-sources]").innerHTML = `<section data-source="nas"><details>
      <summary data-focus="group:nas">nas</summary>
      <table><tbody><tr data-check-id="backup" data-owner="check:backup"><td>
        <details open><summary data-focus="fields:backup">Times</summary></details>
      </td></tr></tbody></table>
    </details></section>`;
    const live = ui.start(async () => jsonResponse({ sources: [source] }));
    await live.refresh();
    const group = ui.get<HTMLDetailsElement>('[data-source="nas"] details');
    expect(group.open).toBe(false);
    group.open = true;
    group.dispatchEvent(new Event("toggle"));
    const row = ui.get('[data-check-id="backup"]', group);
    expect(row.hidden).toBe(false);
    expect(ui.get(".row-toggle", row).getAttribute("aria-expanded")).toBe("true");
  });

  it("orders source summaries by urgency and preserves open investigations through polling", async () => {
    using ui = createDomHarness("sources");
    const others = Array.from({ length: 32 }, (_, i) => ({
      id: "app-" + (10 + i), last_report_at_ms: null, checks: [{ ...quiet, id: "job-" + i }],
    }));
    const late = { ...quiet, id: "copy", missing: true, report_due_at_ms: 2000 };
    const archive = { id: "archive", last_report_at_ms: null, checks: [late] };
    let sources = [...others, archive, nas, unused];
    const live = ui.start(async () => jsonResponse({ sources }));
    await live.refresh();
    const names = () => [...ui.main.querySelectorAll("section h2")].map(item => item.textContent);
    expect(names().slice(0, 3)).toEqual(["nas", "archive", "app-10"]);
    expect(ui.main.querySelectorAll("details[open]")).toHaveLength(0);
    const group = ui.get<HTMLDetailsElement>('[data-source="nas"] details');
    const labels = group.querySelectorAll("summary .warnings > span");
    expect([...labels].map(item => item.textContent)).toEqual(["1 failed", "1 missing", "1 success overdue"]);
    expect(group.querySelector("tbody")).toBeNull();
    group.open = true;
    group.dispatchEvent(new Event("toggle"));
    const link = ui.get('[data-check-id="backup"] a');
    link.focus();
    sources = [...others, archive, nas];
    await live.refresh();
    expect(group.open).toBe(true);
    expect(group.querySelector("summary .warnings > span")).toBe(labels.item(0));
    expect(document.activeElement).toBe(link);
    group.open = false;
    ui.get("summary", group).focus();
    await live.refresh();
    expect(group.open).toBe(false);
    ui.triggerPopState("/reporting/sources?status=missing");
    expect(names()).toEqual(["nas", "archive"]);
    expect(ui.main.querySelectorAll("details[open]")).toHaveLength(2);
    ui.triggerPopState("/reporting/sources?q=job-31");
    expect(names()).toEqual(["app-41"]);
    expect(ui.get("details").hasAttribute("open")).toBe(true);
    ui.triggerPopState("/reporting/sources");
    expect(ui.main.querySelectorAll("details[open]")).toHaveLength(0);
  });

  it("separates source run evidence from stable check metadata", async () => {
    using ui = createDomHarness("sources");
    const current = { ...latest, duration_ms: 62_345 };
    const live = ui.start(async () => jsonResponse({ sources: [{ ...nas, checks: [{ ...backup, latest: current }] }] }));
    const selection = document.getSelection()!;
    await live.refresh();
    for (const selector of ["a", '[data-field="Evidence"]']) {
      selection.selectAllChildren(ui.get(selector));
      expect(selection.toString()).toBe(selector === "a" ? "backup" : "copy exit 23 duration 1m2.345s");
      current.run_id += "a";
      await live.refresh();
      expect(selection.toString()).toBe(selector === "a" ? "backup" : "");
    }
  });

  it("puts failing collectors first and still filters each check by name", async () => {
    using ui = createDomHarness("sources");
    const collector = (id: string, outcome: "unhealthy" | "unavailable") => ({
      ...quiet, id, received_at_ms: 1500, collector: "script",
      latest: { source: "nas", check: id, run_id: id, observed_at_ms: 1000, collector: "script",
        outcome, reason: outcome === "unhealthy" ? "failed" : "timeout", evidence: null },
    });
    const checks = [
      { ...quiet, missing: true, report_due_at_ms: 2000 },
      collector("copy", "unhealthy"), collector("verify", "unavailable"),
    ];
    const live = ui.start(async () => jsonResponse({ sources: [{ ...nas, checks }] }));
    await live.refresh();
    const names = () => [...ui.main.querySelectorAll("a")].map(link => link.textContent);
    expect(names()).toEqual(["copy", "verify", "backup"]);
    ui.triggerPopState("/reporting/sources?status=failures");
    expect(names()).toEqual(["copy", "verify"]);
    ui.triggerPopState("/reporting/sources?status=failures&q=ver");
    expect(names()).toEqual(["verify"]);
    expect(ui.get("summary .warnings").textContent).toContain("All checks · 2 failed");
  });

  it("filters overdue checks independently of the outcome and restores focus if a row disappears", async () => {
    using ui = createDomHarness("sources");
    const skipped = { ...backup, id: "skip", latest: { ...latest, check: "skip", outcome: "skipped" },
      missing: false, report_due_at_ms: 4000 };
    const waiting = { ...quiet, id: "wait", missing: true, report_due_at_ms: 2000 };
    const checks = [backup, skipped, waiting];
    const live = ui.start(async () => jsonResponse({ sources: [{ ...nas, checks }] }));
    await nextTurn();
    const waitingRow = ui.get('[data-check-id="wait"]');
    const received = ui.get('[data-label="Received"]', waitingRow);
    expect(ui.get(".report-dash", received).textContent).toBe("—");
    expect(ui.get(".report-none", received).textContent).toBe("No reports received");
    expect(ui.get('[data-label="Last success"]', waitingRow).textContent).toBe("—");
    expect(ui.get('[data-label="Success due"]', waitingRow).textContent).toBe("Not set");
    const name = ui.get('[data-check-id="backup"] th');
    expect(name.textContent).toContain("Missing report");
    expect(name.textContent).toContain("Success overdue");
    expect(ui.main.querySelector('[data-check-id="backup"] td')?.textContent).toBe("Failure");
    for (const [label, ids] of [
      ["Failed 1", ["backup"]], ["Missing 2", ["backup", "wait"]],
      ["Overdue 2", ["backup", "skip"]], ["All 3", ["backup", "skip", "wait"]],
    ] as const) {
      [...ui.main.querySelectorAll("button")].find(button => button.textContent === label)!.click();
      expect([...ui.main.querySelectorAll("a")].map(link => link.textContent)).toEqual([...ids]);
    }
    ui.get("a").focus();
    checks.shift();
    await live.refresh();
    expect(document.activeElement?.id).toBe("source-search");
  });

  it.each([401, 403])("keeps SSR and live filters through failed refreshes, then clears access on %i", async denied => {
    using ui = createDomHarness("sources");
    ui.main.insertAdjacentHTML("beforebegin", '<header class="page-title" data-page="Reporting"><div class="crumb"><a></a></div><h1>Reporting</h1><p role="status">2 sources</p></header>');
    const totals = () => ui.get(".page-title [role=status]").textContent;
    const iso = "2026-11-01T05:30:00.123Z";
    ui.main.innerHTML = `<div data-vigilo-sources><time datetime="${iso}">${iso} UTC</time>private</div>`;
    let response = jsonResponse({}, 503);
    let polls = 0;
    const live = ui.start(async () => { polls++; return response; });
    const click = (name: string) => [...document.querySelectorAll("button")].find(b => b.textContent === name)!.click();
    await nextTurn();
    expect(ui.get("time").textContent).toBe(reportTime(Date.parse(iso)));
    expect(ui.get("time").title).toBe(localTime(Date.parse(iso)));
    expect(ui.get("time").getAttribute("datetime")).toBe(iso);
    expect(ui.live.textContent).toContain("Disconnected");
    if (denied === 401) {
      response = jsonResponse({ sources: [] });
      await live.refresh();
      expect(ui.main.textContent).toContain("No sources configured.");
      const register = ui.get("a", ui.main);
      register.focus();
      await live.refresh();
      expect(document.activeElement).toBe(register);
      response = jsonResponse({ sources: [nas, unused] });
      await live.refresh();
      expect(ui.main.querySelectorAll("section[data-source]:not(:has(table))")).toHaveLength(1);
      expect(totals()).toBe("2 sources · 1 expected check");
      const emptySource = ui.get('[data-source="unused"]');
      expect(emptySource.textContent).toContain("No expected checks");
      expect(emptySource.textContent).not.toContain("Last report");
      await live.refresh();
      expect(ui.get('[data-source="unused"]')).toBe(emptySource);
      const search = ui.get<HTMLInputElement>("input");
      search.value = "BaCK";
      search.dispatchEvent(new Event("input"));
      expect(ui.main.textContent).not.toContain("unused");
      expect(totals()).toBe("1 of 2 sources · 1 expected check");
      click("Failed 1");
      const link = ui.get("a", ui.main);
      link.focus();
      response = jsonResponse({ sources: [unused, nas] });
      await live.refresh();
      expect(document.activeElement).toBe(link);
      expect(ui.live.textContent).toContain("Disconnected");
      response = jsonResponse({ sources: [nas, unused] });
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(document.activeElement?.textContent).toBe("backup");
      expect(search.value).toBe("BaCK");
      expect(ui.main.querySelector('[aria-pressed=true]')?.textContent).toBe("Failed 1");
      click("Pause");
      response = jsonResponse({ sources: [unused] });
      click("Refresh");
      await nextTurn();
      expect(ui.main.textContent).toContain("No sources match");
      expect(ui.live.textContent).toContain("Resume");
      response = jsonResponse({ sources: [nas] });
      click("Resume");
      await nextTurn();
      expect(ui.main.textContent).toContain("copy exit 23");
    }
    response = jsonResponse({}, denied);
    await live.refresh();
    expect(ui.live.textContent).toContain("Sign in required");
    expect(totals()).toBe("");
    const count = polls;
    ui.setVisibility("hidden");
    ui.setVisibility("visible");
    await live.refresh();
    expect(polls).toBe(count);
    expect(ui.main.textContent).toBe("");
  });
});

it("keeps report deadlines distinct from event ages and waits for server confirmation", () => {
  const stamp = document.createElement("time");
  const hour = 3_600_000;
  expect(relativeLabel(hour, 2 * hour, stamp)).toBe("1h ago");
  stamp.dataset.due = "";
  expect(relativeLabel(hour, hour - 60_000, stamp)).toBe("in 1m");
  expect(relativeLabel(hour, hour - 1000, stamp)).toBe("in 1s");
  expect(relativeLabel(hour, hour - 500, stamp)).toBe("Due now");
  expect(relativeLabel(hour, hour, stamp)).toBe("Due now");
  expect(relativeLabel(hour, 2 * hour, stamp)).toBe("Due now");
  stamp.dataset.overdue = "";
  expect(relativeLabel(hour, hour, stamp)).toBe("Overdue");
  expect(relativeLabel(hour, hour - 1, stamp)).toBe("Overdue");
  expect(relativeLabel(hour, 2 * hour, stamp)).toBe("1h overdue");
});

it("tracks scroll position when a selection anchors directly on a summary element", () => {
  using ui = createDomHarness("sources");
  const host = ui.get("[data-vigilo-sources]");
  host.innerHTML = '<section data-source="nas"><details><summary data-focus="group:nas"><h2>nas</h2></summary></details></section>';
  const summary = ui.get("summary", host);
  let top = 120;
  summary.getBoundingClientRect = () => ({ top, bottom: top + 30, height: 30, left: 0, right: 100, width: 100, x: 0, y: top, toJSON() {} });
  const scrolled: [number, number][] = [];
  const scroll = spyOn(window, "scrollBy").mockImplementation(((x: number, y: number) => {
    scrolled.push([x, y]);
  }) as typeof window.scrollBy);
  onTestFinished(() => scroll.mockRestore());
  document.getSelection()!.selectAllChildren(summary);
  const view = rememberReports(host, "#source-search");
  top = 1200;
  view.restore();
  expect(scrolled).toEqual([[0, 1080]]);
});

it("keeps relative times directional at unit boundaries", () => {
  expect(relativeTime(0, 7_200_000)).toBe("2 hours ago");
  expect(relativeTime(900_000, 0)).toBe("in 15 minutes");
  expect(relativeTime(1, 1_001)).toBe("1 second ago");
  expect(relativeTime(99, 99)).toBe("now");
  expect(relativeTime(0, 18_000, true)).toBe("18s");
  expect(relativeTime(0, 3_601_000, true)).toBe("1h");
});
