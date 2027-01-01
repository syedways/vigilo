// @vitest-environment happy-dom
import { describe, expect, it, onTestFinished, setSystemTime } from "bun:test";
import { localTime } from "../../web/time";
import type { CheckDetail, CheckInfo, Sample } from "../../web/model";
import { configuredGroups, isDetail, isStatus } from "../../web/model";
import {
  chartWindow,
  clickAndWait,
  createDomHarness,
  emptyIncidents,
  forbidden,
  invalidDiagnostics,
  jsonResponse,
  nextFrame,
  nextTurn,
  overviewPath,
  policy,
  readinessPath,
  reportedPolicy,
  sampleDefaults,
  server,
  statusPath,
} from "./fixtures";

const probeSettings = { ...policy, interval_ms: 1_000, timeout_ms: 100, expected_status: null, follow_redirects: null };
const reportedSettings = { ...probeSettings, ...reportedPolicy, timeout_ms: 0 };

function tcp(id: string, name = id) {
  return { id, name, kind: "tcp", group: null, link: null, stale: false, latest: null } satisfies CheckInfo;
}

function timeout(checked_at_ms: number): Sample {
  return { ...sampleDefaults, source: "server", checked_at_ms, duration_ms: 2, outcome: "down", reason: "timeout" };
}

function status(checks: object[], captured_at_ms = 10, info = server) {
  return jsonResponse({ captured_at_ms, server: info, checks, agents: [] });
}

function saved(samples: unknown[], newest: number) {
  return samples.map((sample, i) => Object.assign({ id: newest - i }, sample));
}

function historyPage(samples: unknown[] = [], next_cursor: string | null = null, retained_since_ms = 0) {
  return jsonResponse({ samples: saved(samples, 1000), next_cursor, retained_since_ms });
}

function startHistory(ui: ReturnType<typeof createDomHarness>, read: (path: string) => Promise<Response>) {
  const check = tcp("a");
  return ui.startChecks(async path => {
    if (path === statusPath) return status([check]);
    if (path === "/api/v1/checks/a") return jsonResponse({ ...check, ...probeSettings });
    return read(path);
  });
}

describe("Checks dashboard", () => {
  it.each(["checks", "overview"] as const)("keeps expanded fields and keyboard focus across %s group changes", async page => {
    using ui = createDomHarness(page);
    const check: CheckInfo = { ...tcp("db", "Archive"), link: "https://example.com/db" };
    const other = tcp("replica", "Archive");
    const live = ui.startChecks(async path => {
      if (path === readinessPath) return forbidden();
      return path === overviewPath ? jsonResponse(emptyIncidents) : status([check, other]);
    });
    const toggle = () => ui.get<HTMLButtonElement>('[data-check-id="db"] .row-toggle');
    await live.refresh();
    expect(toggle().getAttribute("aria-label")).toBe("Details for Archive (db)");
    expect(ui.get('[data-check-id="db"] .check-id').textContent).toBe("db");
    expect(ui.get('[data-check-id="replica"] a').getAttribute("aria-label")).toBe("Archive (replica)");
    toggle().focus();
    toggle().click();
    expect(window.location.search).toBe("");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    const sampled = () => ui.get('[data-check-id="db"] [data-field="sample"]').textContent;
    expect(sampled()).toBe("No results yet");
    check.latest = timeout(8);
    await live.refresh();
    expect(sampled()).toBe("Latest check · " + localTime(8));
    expect(document.activeElement).toBe(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(ui.get('[data-check-id="replica"] .row-toggle').getAttribute("aria-expanded")).toBe("false");
    expect(ui.get('[data-check-id="db"] td[data-label="Type"]').textContent).toBe("TCP");
    expect(ui.get('[data-check-id="db"] [data-check-ext] a').getAttribute("href")).toBe(check.link);
    toggle().click();
    check.latest = timeout(9);
    await live.refresh();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("preserves a selection in the server target link when a check has the same name", async () => {
    using ui = createDomHarness("checks");
    ui.get(".table-scroll").innerHTML =
      '<table><tbody><tr data-owner="check:a"><th><a>Open target</a> <a data-field="target" data-check-ext>Open target</a></th></tr></tbody></table>';
    const selection = ui.selectText(ui.get("[data-check-ext]"), 5, 11);
    const live = ui.startChecks(async () => status([{ ...tcp("a", "Open target"), link: "https://example.com" }]));
    await live.refresh();
    expect(selection.toString()).toBe("target");
    expect(ui.get("[data-check-ext] a").contains(selection.anchorNode)).toBe(true);
  });

  it("moves focus to main if the last server-rendered check disappears during hydration", async () => {
    using ui = createDomHarness("checks");
    ui.main.tabIndex = -1;
    ui.get(".table-scroll").innerHTML =
      '<table><tbody><tr data-owner="check:api" data-check-id="api"><th><a href="/checks?check=api">API</a></th></tr></tbody></table>';
    ui.get("th a").focus();
    const live = ui.startChecks(async () => status([]));
    await live.refresh();
    expect(ui.get("#check-search").closest("[hidden]")).not.toBeNull();
    expect(document.activeElement).toBe(ui.main);
  });

  it("keeps a pressed check link through recovery until native activation", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks");
    const check = tcp("a", "First");
    let latest = timeout(1);
    const live = ui.startChecks(async path => {
      if (path === statusPath) return status([{ ...check, latest }]);
      if (path === "/api/v1/checks/a") return jsonResponse({ ...check, ...probeSettings, latest });
      return historyPage([latest]);
    });
    await live.refresh();
    const link = ui.get<HTMLAnchorElement>('tr[data-check-id="a"] th a');
    const press = { isPrimary: true, pointerId: 8, bubbles: true };
    link.dispatchEvent(new PointerEvent("pointerdown", press));
    latest = { ...timeout(2), outcome: "up", reason: null };
    const poll = live.refresh();
    await nextTurn();
    expect(link.isConnected).toBe(true);
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 9 }));
    await nextTurn();
    expect(link.isConnected).toBe(true);
    link.dispatchEvent(new PointerEvent("pointerup", press));
    await Promise.resolve();
    expect(link.isConnected).toBe(true);
    link.click();
    await poll;
    await nextTurn();
    expect(location.search).toBe("?check=a");
    expect(ui.get(".check-detail h2").textContent).toBe("First");
    expect(ui.get(".detail-badges").textContent).toContain("Up");
    expect(link.isConnected).toBe(false);
    ui.triggerPopState("/checks");
    await nextTurn();
    expect(document.activeElement).toBe(ui.get('[data-group="up"] tr[data-check-id="a"] a'));
  });

  it.each(["pointercancel", "blur", "outside", "denied", "hidden"])("settles a held refresh on %s", async event => {
    using ui = createDomHarness("checks");
    let latest = timeout(1);
    let denied = false;
    const live = ui.startChecks(async () => denied ? forbidden() : status([{ ...tcp("a"), latest }]));
    await live.refresh();
    const link = ui.get('tr[data-check-id="a"] th a');
    link.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
    latest = { ...timeout(2), outcome: "up", reason: null };
    const poll = live.refresh();
    await nextTurn();
    expect(link.isConnected).toBe(true);
    if (event === "denied") {
      denied = true;
      await live.refresh();
      expect(ui.live.textContent).toContain("Sign in required");
    } else if (event === "hidden") ui.setVisibility("hidden");
    else if (event === "blur") window.dispatchEvent(new Event("blur"));
    else if (event === "outside") window.dispatchEvent(new PointerEvent("pointermove", { buttons: 0 }));
    else window.dispatchEvent(new PointerEvent("pointercancel"));
    await poll;
    expect(link.isConnected).toBe(event !== "denied");
    if (event !== "hidden" && event !== "denied")
      expect(ui.get('[data-group="up"] tr[data-check-id="a"] a')).toBe(link);
    expect(!!ui.main.querySelector('[data-group="up"]')).toBe(event !== "hidden" && event !== "denied");
  });

  it("distinguishes literal group names from filter choices even after filtering", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?by=group");
    const live = ui.startChecks(async () => status([
      { ...tcp("a"), group: "All groups" }, { ...tcp("b"), group: "Ungrouped" }, tcp("c"),
    ]));
    await live.refresh();
    const select = ui.get<HTMLSelectElement>("#check-group-filter");
    expect(Array.from(select.options, option => option.textContent)).toEqual([
      "All groups", "Group “All groups”", "Group “Ungrouped”", "Ungrouped",
    ]);
    for (const [value, title, id] of [
      ["group:Ungrouped", "Group “Ungrouped”", "b"], ["__ungrouped__", "Ungrouped", "c"],
    ] as const) {
      select.value = value;
      select.dispatchEvent(new Event("change"));
      expect(ui.get("[data-config-group] h2").textContent).toBe(title);
      expect(Array.from(ui.main.querySelectorAll("tbody th a"), link => link.textContent)).toEqual([id]);
    }
  });

  it("keeps selected evidence as another check adds and removes the group column", async () => {
    using ui = createDomHarness("checks");
    const latest = { ...timeout(1), reason: "unexpected_response", status_code: 503 };
    const check = { ...tcp("a"), kind: "http", latest };
    const other: CheckInfo = tcp("b");
    const live = ui.startChecks(async () => status([check, other]));
    await live.refresh();
    const selection = document.getSelection()!;
    const link = ui.get('[data-check-id="a"] a');
    const code = ui.get('[data-check-id="a"] [data-field="status"]');
    link.focus();
    selection.selectAllChildren(code);
    for (const [group, columns] of [["Hosts", 7], [null, 6]] as const) {
      const row = ui.get('[data-check-id="a"]');
      const before = row.children.length;
      const pointer = (type: string, pointerId: number) =>
        link.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId }));
      pointer("pointerdown", 1);
      pointer("pointerdown", 2);
      other.group = group;
      void live.refresh();
      await nextTurn();
      expect(row.children).toHaveLength(before);
      pointer("pointercancel", 2);
      await nextFrame();
      expect(row.children).toHaveLength(before);
      pointer("pointerup", 1);
      expect(row.children).toHaveLength(before);
      await nextFrame();
      expect(row.children).toHaveLength(columns);
      expect(document.activeElement).toBe(link);
      expect(ui.get('[data-check-id="a"] a')).toBe(link);
      expect(selection.toString()).toBe("503");
      expect(code.isConnected && code.contains(selection.anchorNode)).toBe(true);
    }
  });

  it.each([
    ["Hosts", "group:Hosts"], [null, "__ungrouped__"],
  ] as const)("lets the user clear a saved filter when only %s remains", async (group, key) => {
    using ui = createDomHarness("checks", "http://localhost/checks?group=" + encodeURIComponent(key));
    const live = ui.startChecks(async () => status([{ ...tcp("db"), group }]));
    await live.refresh();
    const select = ui.get<HTMLSelectElement>("#check-group-filter");
    expect(select.hidden).toBe(false);
    expect(select.value).toBe(key);
    select.focus();
    select.value = "all";
    select.dispatchEvent(new Event("change"));
    expect(window.location.search).toBe("");
    expect(select.hidden).toBe(true);
    expect(document.activeElement).toBe(ui.get("#check-search"));
    expect(ui.get("tbody th a").textContent).toBe("db");
    if (group) expect(ui.get("tbody tr").textContent).toContain("Hosts");
  });

  it("keeps settings and the failure breakdown open as new results arrive", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const samples = [timeout(8)];
    const live = startHistory(ui, async () => historyPage(saved(samples, samples.length)));
    await live.refresh();
    const settings = () => ui.get<HTMLDetailsElement>(".settings");
    const breakdown = () => ui.get<HTMLDetailsElement>(".chart-alt");
    expect(settings().open).toBe(false);
    expect(ui.main.querySelector('[data-vigilo-history] [data-label="Detail"]')).toBeNull();
    expect(ui.get('[href="#check-history"]').textContent).toBe("History");
    expect(ui.get("#check-history").getAttribute("tabindex")).toBe("-1");
    settings().open = true;
    breakdown().open = true;
    ui.get("#settings").focus();
    samples.unshift({ ...timeout(9), detail: "read timed out" });
    await live.refresh();
    expect(ui.get('[data-vigilo-history] td[data-label="Detail"]').textContent).toBe("read timed out");
    expect(ui.get(".chart-summary").textContent).toContain("0 of 2 passed");
    expect(settings().open).toBe(true);
    expect(breakdown().open).toBe(true);
    expect(document.activeElement).toBe(ui.get("#settings"));
  });

  it("uses the configured certificate lead time for the TLS badge", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=web");
    const now = 1_700_000_000_000;
    const day = 86_400_000;
    onTestFinished(() => setSystemTime());
    setSystemTime(now);
    const latest = {
      ...sampleDefaults, source: "server", outcome: "up", checked_at_ms: now, duration_ms: 2,
      status_code: 200, tls_expires_at_ms: now + 20 * day,
    };
    let rowId = 1;
    const check = { ...tcp("web"), kind: "http", latest };
    const alert = { name: "expiry", certificate_within_ms: 30 * day };
    const live = ui.startChecks(async path => {
      if (path === statusPath) return status([check], now);
      if (path.endsWith("/web")) return jsonResponse({
        ...check, ...probeSettings, follow_redirects: false, alert_policy: alert,
      });
      return historyPage([{ ...latest, id: rowId }]);
    });
    for (const [remaining, lead, tone] of [
      [20 * day, 30 * day, "warn"], [10 * day, 7 * day, "ok"], [7 * day, 7 * day, "warn"],
      [7 * day + 1, 7 * day, "ok"], [0, 7 * day, "bad"],
    ] as const) {
      rowId++;
      latest.tls_expires_at_ms = now + remaining;
      alert.certificate_within_ms = lead;
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.get(".detail-grid .pill").dataset.tone).toBe(tone);
    }
  });

  it("preserves elapsed coverage independently of the sample filter and rejects broken refreshes", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=db");
    const check = tcp("db");
    const availability = structuredClone(policy.availability);
    let windows: unknown = availability.windows;
    const live = ui.startChecks(async input => {
      if (input === statusPath) return status([check]);
      if (input === "/api/v1/checks/db") return jsonResponse({
        ...check, ...probeSettings, availability: { ...availability, windows },
      });
      return historyPage([timeout(5)]);
    });
    await live.refresh();
    const first = () => ui.get("[data-availability] strong");
    const settings = ui.get("#settings");
    settings.focus();
    expect(first().textContent).toBe("No coverage");
    windows = availability.windows.map(({ days }) => ({
      days, up_ms: 26000, down_ms: 0, unknown_ms: days * 86_400_000 - 26000, uptime_percent: 100,
    }));
    await live.refresh();
    expect(first().textContent).toBe("100.0% uptime · 26s covered");
    windows = availability.windows.map(({ days }) => ({
      days, up_ms: 9999, down_ms: 1, unknown_ms: days * 86_400_000 - 10000, uptime_percent: 99.99,
    }));
    await live.refresh();
    expect(first().textContent).toBe(">99.9% uptime · 10s covered");
    expect(ui.get("#settings")).toBe(settings);
    expect(document.activeElement).toBe(settings);
    expect(ui.get("svg.avail-svg title").textContent).toContain("0.0% (0 of 1 passed)");
    ui.get('button[data-focus="failures"]').click();
    expect(first().textContent).toBe(">99.9% uptime · 10s covered");
    const reading = first();
    document.getSelection()!.selectAllChildren(reading);
    availability.captured_at_ms++;
    await live.refresh();
    expect(document.getSelection()?.toString()).toBe(">99.9% uptime · 10s covered");
    expect(first()).toBe(reading);
    expect(ui.get("#settings")).toBe(settings);
    windows = [];
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(first().textContent).toBe(">99.9% uptime · 10s covered");
  });

  it.each(["agent", "tcp"])("keeps %s samples bound to their original target across refreshes", async initial => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=contact");
    const agents = ["host", "other"].map(name => ({ name, offline_after_ms: 90_000, last_contact_ms: null, online: false }));
    const latest = { ...timeout(7), duration_ms: 0 };
    let kind = initial;
    let agent = "host";
    const live = ui.startChecks(async path => {
      const check = { ...tcp("contact"), kind, latest };
      if (path === statusPath) return jsonResponse({ server, captured_at_ms: 10, checks: [check], agents });
      if (path.endsWith("/contact")) return jsonResponse(kind === "tcp" ? { ...check, ...probeSettings } : {
        ...check, ...probeSettings, availability: null, timeout_ms: 0, alert_policy: { name: "heartbeat", agent, silent_after_ms: 2000 },
      });
      return historyPage([latest]);
    });
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    const panel = ui.get(".check-detail");
    const duration = initial === "agent" ? "—" : "0 ms";
    const history = ui.main.querySelector('[data-vigilo-history] tbody [data-field="duration"]');
    if (initial === "agent") expect(history).toBeNull();
    else expect(history?.textContent).toBe(duration);
    const summary = ui.get(".avail-bar").getAttribute("aria-label");
    expect(summary).toContain("Timed out");
    if (initial === "agent") {
      expect(summary).not.toContain("0 ms");
      expect(ui.main.querySelector("#latency")).toBeNull();
      const settings = ui.get(".settings");
      expect(settings.textContent).toContain("heartbeat");
      expect(settings.textContent).toContain("host");
      expect(settings.textContent).not.toContain("Timeout");
      for (agent of ["unknown", "other"]) {
        await live.refresh();
        expect(ui.live.textContent).toContain("Disconnected");
        expect(ui.get(".check-detail")).toBe(panel);
        expect(settings.textContent).not.toContain(agent);
      }
      agent = "host";
    } else expect(summary).toContain("0 ms");
    kind = initial === "agent" ? "tcp" : "agent";
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.get(".check-detail")).toBe(panel);
    kind = initial;
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    ui.triggerPopState("/checks");
    await nextTurn();
    expect(ui.get('[data-check-id="contact"] [data-field="duration"]').textContent).toBe(duration);
  });

  it("shows current contact age with overdue and unknown heartbeat evaluations", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=contact");
    const check = { ...tcp("contact"), kind: "agent" };
    let last: number | null = null;
    let captured_at_ms = 10100;
    const live = ui.startChecks(async path => {
      if (path === statusPath) return jsonResponse({
        server, captured_at_ms, checks: [check], agents: [{ name: "host", offline_after_ms: 90_000, last_contact_ms: last, online: last !== null }],
      });
      if (path.endsWith("/contact")) return jsonResponse({
        ...check, ...probeSettings, availability: null, timeout_ms: 0, alert_policy: { name: "heartbeat", agent: "host", silent_after_ms: 2000 },
      });
      return historyPage(last === null ? [] : [
        { ...timeout(9000), duration_ms: 0 }, { ...timeout(1000), duration_ms: 0, reason: "error" },
      ]);
    });
    await live.refresh();
    expect(ui.get("[data-policy-trend]").textContent).toContain("Never seen");
    last = 10000;
    await live.refresh();
    const trend = ui.get("[data-policy-trend]");
    expect(trend.querySelector("a")?.getAttribute("href")).toBe("/reporting/agents?q=host");
    for (const text of ["100 ms", "Overdue", "After gap", "Unknown"]) expect(trend.textContent).toContain(text);
    const link = ui.get('[data-focus="policy-link"]');
    link.focus();
    captured_at_ms = 11100;
    await live.refresh();
    expect(ui.get('[data-field="Last contact"]').textContent).toContain("1s ago");
    expect(ui.get('[data-focus="policy-link"]')).toBe(link);
    expect(document.activeElement).toBe(link);
    link.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    last = 10750;
    void live.refresh();
    await nextTurn();
    expect(ui.get('[data-focus="policy-link"]')).toBe(link);
    link.dispatchEvent(new Event("pointerup", { bubbles: true }));
    expect(link.isConnected).toBe(true);
    await new Promise(window.requestAnimationFrame.bind(window));
    expect(ui.get('[data-field="Last contact"]').textContent).toContain("350 ms ago");
    expect(document.activeElement).toBe(ui.get('[data-focus="policy-link"]'));
  });

  it("keeps the header and server link in place through a press during hydration", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=api");
    const check = { ...tcp("api"), kind: "http" };
    const settings = ui.get("[data-check-settings]");
    settings.dataset.checkSettings = check.id;
    settings.innerHTML = '<a data-focus="policy-link" href="/incidents?check=api">View incidents</a>';
    const link = ui.get("a", settings);
    const live = ui.startChecks(async path => {
      if (path === statusPath) return status([check]);
      if (path.endsWith("/api")) return jsonResponse({
        ...check, ...probeSettings, follow_redirects: false, alert_policy: { name: "renew", certificate_within_ms: 5000 },
      });
      return historyPage();
    });
    link.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    void live.refresh();
    await nextTurn();
    expect(link.isConnected).toBe(true);
    expect(ui.get(".pill", ui.live).textContent).toBe("Connecting");
    expect(ui.get(".pill", ui.live).hasAttribute("title")).toBe(false);
    link.dispatchEvent(new Event("pointerup", { bubbles: true }));
    expect(link.isConnected).toBe(true);
    await new Promise(window.requestAnimationFrame.bind(window));
    expect(link.isConnected).toBe(false);
    expect(ui.get(".pill", ui.live).textContent).toBe("Live");
    expect(ui.get(".pill", ui.live).title).toContain("Updated ");
    expect(ui.get('[data-focus="policy-link"]').getAttribute("href")).toBe(link.getAttribute("href"));
  });

  it("shows verified lead at each check with gaps and unknown readings", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=api&history=failures");
    const samples = [10000, 4000, 3000, 2000, 1000, 500].map((checked_at_ms, i) => ({
      ...sampleDefaults, source: "server", checked_at_ms, duration_ms: 1, outcome: "up", status_code: 200,
      tls_expires_at_ms: i ? null : checked_at_ms + 86_401_000,
    }));
    const check = { ...tcp("api"), kind: "http", latest: samples[0] };
    const settings = ui.get("[data-check-settings]");
    settings.dataset.checkSettings = "api";
    settings.innerHTML = '<dl><div data-owner="trend:api:1000"><dd>1d 1s · After gap</dd></div></dl>';
    const gap = () => ui.get('[data-owner="trend:api:1000"] dd').firstChild!;
    const selected = document.getSelection()!;
    selected.setBaseAndExtent(gap(), "1d 1s · ".length, gap(), "1d 1s · After gap".length);
    const live = ui.startChecks(async path => {
      if (path === statusPath) return status([check], 10000);
      if (path.endsWith("/api")) return jsonResponse({
        ...check, ...probeSettings, follow_redirects: false, alert_policy: { name: "renew", certificate_within_ms: 5000 },
      });
      return historyPage(saved(samples, 1000 + samples.length - 6));
    });
    await live.refresh();
    const trend = ui.get("[data-policy-trend]");
    expect(trend.querySelectorAll("time")).toHaveLength(5);
    expect(trend.textContent).toContain("1d 1s · After gap");
    expect(selected.toString()).toBe("After gap");
    expect(selected.anchorNode).toBe(gap());
    expect(trend.textContent).toContain("Unknown");
    expect(trend.querySelector("a")?.getAttribute("href")).toBe("/incidents?check=api");
    selected.selectAllChildren(trend.querySelectorAll("dd").item(1));
    samples.unshift({ ...samples[0]!, checked_at_ms: 11000 });
    await live.refresh();
    expect(selected.toString()).toBe("Unknown");
    expect(selected.anchorNode).toBe(ui.get("[data-policy-trend]").querySelectorAll("dd").item(2));
  });

  const host = {
    epoch: "ab".repeat(16), cpu_busy_ticks: 2, cpu_total_ticks: 10,
    memory_total_bytes: 200, memory_available_bytes: 130, load_1_milli: 1250, load_5_milli: 0, load_15_milli: 5,
  };
  const disk = { total_bytes: 50, available_bytes: 25, read_only: false, total_inodes: 20, available_inodes: 2 };
  it.each([
    ["load_1_milli", "1.25 tasks", "host", host, "load_1m"],
    ["load_5_milli", "0 tasks", "host", host, "load_5m"],
    ["load_15_milli", "0.005 tasks", "host", host, "load_15m"],
    ["memory_total_bytes", "200 B", "host", host, "memory_total_bytes"],
    ["memory_pressure_milli_percent", "1.75%", "host", { ...host, memory_pressure_milli_percent: 1750 }, "memory_pressure"],
    ["memory_pressure_milli_percent", "Unknown", "host", host, "memory_pressure"],
    ["available_inodes", "2 inodes", "filesystem", disk, "available_inodes"],
    ["read_only", "0 (writable)", "filesystem", disk, "read_only"],
    ["temperature_millicelsius", "-5.5 °C", "temperature", { temperature_millicelsius: -5500 }, "temperature"],
  ] as const)("shows %s as %s and links to that series", async (measurement, label, collector, evidence, metric) => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=gauge");
    const result = { source: "host", check: "gauge", run_id: "one", observed_at_ms: 100, outcome: "healthy", reason: "measured",
      collector, evidence };
    const sample = { ...sampleDefaults, source: "host", checked_at_ms: 100, duration_ms: 0, outcome: "up", result, detail: "measured" };
    const check = { ...tcp("gauge"), kind: "reported", latest: sample };
    const alert_policy = { name: "limit", collector, measurement, above: 1, clear_at: 0, sustain_ms: 1000 };
    const live = ui.startChecks(async path => {
      if (path === statusPath) return status([check], 101);
      if (path.endsWith("/gauge")) return jsonResponse({ ...check, ...reportedSettings, alert_policy });
      return historyPage([sample]);
    });
    await live.refresh();
    const trend = ui.get("[data-policy-trend]");
    expect(trend.querySelector("dd")?.textContent).toBe(label);
    expect(trend.querySelector("a")?.getAttribute("href")).toBe("/resources?resource=gauge&metric=" + metric);
  });

  it("uses the server's success deadline even with a newer reported success", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=backup");
    const result = { source: "host", check: "backup", run_id: "late", outcome: "success", observed_at_ms: 5000 };
    const sample = { ...sampleDefaults, source: "host", checked_at_ms: 5000, duration_ms: 0, outcome: "up", result };
    const skipped = { ...sample, outcome: "skipped", checked_at_ms: 6000, detail: "run skip",
      result: { ...result, outcome: "skipped", run_id: "skip", observed_at_ms: 6000 } };
    const check = { ...tcp("backup"), kind: "reported", stale: true, latest: skipped };
    const job_timing = { captured_at_ms: 11000, last_success_at_ms: 1000, success_due_at_ms: 4000, report_due_at_ms: 186000 };
    const live = ui.startChecks(async path => {
      if (path === statusPath) return status([check], job_timing.captured_at_ms);
      if (path.endsWith("/backup")) return jsonResponse({
        ...check, ...reportedSettings, success_within_ms: 3000, alert_policy: { name: "daily", success_within_ms: 3000 }, job_timing,
      });
      return historyPage([skipped, sample]);
    });
    await live.refresh();
    const panel = ui.get("[data-policy-trend]");
    expect(panel.querySelector('[data-field="Last success"]')?.textContent).toContain("10s");
    expect(panel.querySelector('[data-field="Success due"]')?.textContent).toContain("7s overdue");
    expect(panel.querySelector('[data-field="Report due"] [data-policy-clock]')?.textContent).toBe("");
    expect(ui.get(".check-detail").textContent).not.toContain("Report or success overdue");
    expect(ui.get(".detail-badges").textContent).toContain("Reported");
    const outcomes = ui.get<HTMLDetailsElement>("[data-policy-trend] details");
    expect(outcomes.open).toBe(false);
    expect(outcomes.textContent).toContain("Reported success");
    outcomes.open = true;
    const link = ui.get('[data-focus="policy-link"]');
    expect(link.getAttribute("href")).toBe("/reporting/sources?source=host");
    const chart = ui.get(".charts-grid");
    link.focus();
    for (const [now, late] of [[185999, ""], [186000, "Overdue"], [3786000, "1h overdue"]] as const) {
      job_timing.captured_at_ms = now;
      await live.refresh();
      expect(ui.get('[data-field="Report due"] [data-policy-clock]').textContent).toBe(late);
      expect(ui.get('[data-focus="policy-link"]')).toBe(link);
      expect(document.activeElement).toBe(link);
      expect(ui.get(".charts-grid")).toBe(chart);
      expect(outcomes.open).toBe(true);
    }
    job_timing.last_success_at_ms = 6000;
    job_timing.success_due_at_ms = 9000;
    await live.refresh();
    expect(ui.get("[data-policy-trend]")).toBe(panel);
    expect(ui.live.textContent).toContain("Disconnected");
  });

  it.each(["all", "failures"])("keeps %s group and history disclosures independent", async filter => {
    const list = "/checks?by=group&history=" + filter;
    using ui = createDomHarness("checks", "http://localhost" + list);
    const checks = Array.from({ length: 11 }, (_, i) => ({
      ...tcp(i ? "probe-" + (i + 10) : "group", "Probe " + i), group: filter,
    }));
    const samples = checks.map((_, i) => timeout(20 - i));
    const live = ui.startChecks(async input => {
      if (input === statusPath) return status(checks, 21);
      if (input === "/api/v1/checks/group") return jsonResponse({ ...checks[0], ...probeSettings });
      return historyPage(samples);
    });
    await live.refresh();
    const group = ui.get(".show-more");
    group.click();
    await clickAndWait(ui.get('[data-check-id="group"] a'));
    expect(group.isConnected).toBe(false);
    expect(ui.get(".history-section .show-more").getAttribute("aria-expanded")).toBe("false");
    ui.triggerPopState(list);
    await nextTurn();
    expect(ui.get(".show-more").getAttribute("aria-expanded")).toBe("true");
  });

  it.each(["collapse", "filter", "selection"])("respects a later %s choice while older results load", async choice => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    using style = {
      element: document.createElement("style"),
      [Symbol.dispose]() { this.element.remove(); },
    };
    style.element.textContent = await Bun.file("web/styles.css").text();
    document.head.append(style.element);
    const check = tcp("a", "First");
    const second = tcp("b", "Second");
    const samples = Array.from({ length: 12 }, (_, i) => timeout(20 - i));
    let failed = false;
    const older = Promise.withResolvers<void>();
    const live = ui.startChecks(async input => {
      if (input === statusPath) return status([check, second], 21);
      if (input === "/api/v1/checks/a" || input === "/api/v1/checks/b") return jsonResponse({
        ...(input.endsWith("/b") ? second : check), ...probeSettings,
      });
      if (input.includes("cursor=")) {
        await older.promise;
        if (failed) return jsonResponse({}, 503);
        return historyPage(saved(samples.slice(11), 989), "even-older");
      }
      return historyPage(samples.slice(0, 11), "older");
    });
    await live.refresh();
    const toggle = () => ui.get<HTMLButtonElement>("[data-vigilo-history] .show-more");
    const display = () => window.getComputedStyle(ui.get(".history-actions")).display;
    expect(display()).toBe("none");
    toggle().click();
    const load = ui.get<HTMLButtonElement>(".history-actions button");
    load.focus();
    load.click();
    expect(toggle().textContent).toBe("Show less");
    if (choice === "selection") {
      ui.triggerPopState("/checks?check=b");
      older.resolve();
      await nextTurn();
      expect(ui.main.querySelector(".check-detail h2")?.textContent).toBe("Second");
      expect(ui.main.textContent).not.toContain("Could not load older results.");
      expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(11);
      return;
    }
    if (choice === "collapse") toggle().click();
    else ui.triggerPopState("/checks?check=a&history=failures");
    expect(toggle().textContent).toBe("Show more (1 needs attention)");
    older.resolve();
    await nextTurn();
    expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(12);
    expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr:not([hidden])")).toHaveLength(10);
    expect(toggle().textContent).toBe("Show more (2 need attention)");
    if (choice === "filter") ui.triggerPopState("/checks?check=a");
    else toggle().click();
    expect(toggle().textContent).toBe("Show less");
    failed = true;
    ui.get<HTMLButtonElement>(".history-actions button").click();
    if (choice === "filter") ui.triggerPopState("/checks?check=a&history=failures");
    else toggle().click();
    expect(display()).not.toBe("none");
    await nextTurn();
    expect(toggle().textContent).toBe("Show more (2 need attention)");
    expect(display()).not.toBe("none");
    expect(ui.main.querySelector(".history-actions [role=alert]")?.textContent).toContain("Could not load older results.");
    expect(ui.main.querySelector(".history-actions button")?.textContent).toBe("Retry");
  });

  it("retains check links while refreshing the group, name and external target", async () => {
    using ui = createDomHarness("checks");
    const check = { ...tcp("probe"), group: "Edge", link: "https://one.example/" };
    const live = ui.startChecks(async () => status([check]));
    await live.refresh();
    const primary = ui.get('[data-check-id="probe"] th > a');
    const target = ui.get("[data-check-ext] a");
    target.focus();
    check.group = "Hosts";
    await live.refresh();
    expect(ui.get('[data-check-id="probe"] td').textContent).toBe("Hosts");
    expect(ui.get("[data-check-ext] a")).toBe(target);
    expect(document.activeElement).toBe(target);

    primary.focus();
    check.link = "https://two.example/";
    await live.refresh();
    expect(ui.get("[data-check-ext] a").getAttribute("href")).toBe(check.link);
    expect(ui.get('[data-check-id="probe"] th > a')).toBe(primary);
    expect(document.activeElement).toBe(primary);
    check.name = "Renamed";
    await live.refresh();
    expect(primary.textContent).toBe("Renamed");
    expect(document.activeElement).toBe(primary);
  });

  it("distinguishes repeated names even when a filter hides the other check", async () => {
    using ui = createDomHarness("checks");
    const first = tcp("edge-a", "Edge");
    const second = tcp("edge-b", "Backup");
    const third = tcp("edge-c", "Edge (edge-b)");
    const fourth = tcp("edge-d", "Edge \t (edge-a)");
    const live = ui.startChecks(async () => status([first, second, third, fourth]));
    await live.refresh();
    const link = ui.get('[data-check-id="edge-a"] th > a');
    link.focus();
    expect(link.textContent).toBe("Edge");
    second.name = first.name;
    await live.refresh();
    expect(link.getAttribute("aria-label")).toBe("Edge (edge-a)");
    expect(ui.get('[data-check-id="edge-b"] th > a').getAttribute("aria-label")).toBe("Edge (edge-b)");
    expect(ui.get('[data-check-id="edge-c"] th > a').getAttribute("aria-label")).toBe("Edge (edge-b) (edge-c)");
    expect(ui.get('[data-check-id="edge-d"] th > a').getAttribute("aria-label")).toBe("Edge \t (edge-a) (edge-d)");
    expect(document.activeElement).toBe(link);
    ui.triggerPopState("/checks?q=edge-a");
    expect(ui.main.querySelector('[data-check-id="edge-b"]')).toBeNull();
    expect(link.getAttribute("aria-label")).toBe("Edge (edge-a)");
    second.name = "Backup";
    await live.refresh();
    expect(ui.get('[data-check-id="edge-a"] th > a')).toBe(link);
    expect(link.textContent).toBe("Edge");
    expect(document.activeElement).toBe(link);
  });

  it("keeps the middle row connected while duration sorting reverses its neighbours", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?sort=duration");
    const probes = ["a", "b", "c"].map((id, i) => ({ ...tcp(id), latest: { ...timeout(5), duration_ms: 3 - i } }));
    const live = ui.startChecks(async () => status(probes));
    await live.refresh();
    const ids = () => Array.from(ui.main.querySelectorAll("[data-check-id]"), row => row.getAttribute("data-check-id"));
    expect(ids()).toEqual(["a", "b", "c"]);
    const middle = ui.get('[data-check-id="b"]');
    const link = ui.get("a", middle);
    link.focus();
    // reattaching even the original node would interrupt the native click.
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver(records => changes.push(...records));
    observer.observe(middle.parentElement!, { childList: true });
    probes[0]!.latest = { ...timeout(6), duration_ms: 1 };
    probes[2]!.latest = { ...timeout(6), duration_ms: 3 };
    await live.refresh();
    changes.push(...observer.takeRecords());
    observer.disconnect();
    expect(ids()).toEqual(["c", "b", "a"]);
    expect(changes.some(change => Array.from(change.removedNodes).includes(middle))).toBe(false);
    expect(document.activeElement).toBe(link);
  });

  it("keeps a moved check visible past the inventory limit and preserves the group's scroll position", async () => {
    using ui = createDomHarness("checks");
    const failures = Array.from({ length: 12 }, (_, i) => ({
      ...tcp("probe-" + (i + 10)), link: i === 0 ? "https://example.org/" : null, latest: timeout(5),
    }));
    const pending: CheckInfo = tcp("probe-22");
    const live = ui.startChecks(async () => status([...failures, pending]));
    await live.refresh();
    const scroll = () => ui.get('[data-group="attention"] .table-scroll');
    const toggle = () => ui.get<HTMLButtonElement>('[data-group="attention"] .show-more');
    const first = ui.get('[data-check-id="probe-10"] a');
    const target = ui.get('[data-check-id="probe-10"] [data-check-ext] a');
    const duration = () => ui.get('[data-check-id="probe-10"] [data-field="duration"]');
    scroll().scrollLeft = 47;
    const more = toggle();
    expect(more.textContent).toBe("Show more (2 need attention)");
    ui.triggerPopState("/checks?sort=name");
    // a native click must still land on the same link if a poll finishes
    // between pointerdown and pointerup, including a modified click.
    for (const [index, link] of [first, target].entries()) {
      link.focus();
      failures[0]!.latest = { ...timeout(6 + index), duration_ms: 3 + index };
      await live.refresh();
      expect(document.activeElement).toBe(link);
      expect(ui.get('[data-check-id="probe-10"] a')).toBe(first);
      expect(ui.get('[data-check-id="probe-10"] [data-check-ext] a')).toBe(target);
      expect(first.getAttribute("href")).toBe("/checks?sort=name&check=probe-10");
      expect(target.getAttribute("href")).toBe("https://example.org/");
      expect(duration().textContent).toBe((3 + index) + " ms");
      expect(duration().dataset.version).toBe("server:" + (6 + index));
    }
    failures[11]!.latest = { ...timeout(6), duration_ms: 4 };
    await live.refresh();
    expect(toggle()).toBe(more);
    more.click();
    const updated = ui.get('[data-check-id="probe-21"]');
    expect(updated.hidden).toBe(false);
    expect(updated.textContent).toContain("4 ms");
    more.click();
    expect(updated.hidden).toBe(true);

    const moved = () => ui.get('[data-check-id="probe-22"]');
    const table = scroll();
    ui.get("a", moved()).focus();
    pending.latest = timeout(7);
    await live.refresh();
    expect(moved().hidden).toBe(false);
    expect(document.activeElement).toBe(moved().querySelector("a"));
    expect(scroll()).toBe(table);
    expect(scroll().scrollLeft).toBe(47);
    expect(ui.get('[data-check-id="probe-10"] a')).toBe(first);
    expect(toggle().textContent).toBe("Show less");
    toggle().click();
    expect(document.activeElement).toBe(toggle());
    expect(moved().hidden).toBe(true);
    expect(toggle().textContent).toBe("Show more (3 need attention)");

    const removed = failures.splice(0, 3);
    await live.refresh();
    expect(ui.main.querySelector(".show-more")).toBeNull();
    expect(moved().hidden).toBe(false);
    expect(document.activeElement).toBe(ui.get("#check-search"));
    failures.unshift(...removed);
    await live.refresh();
    expect(toggle().textContent).toBe("Show more (3 need attention)");
    expect(moved().hidden).toBe(true);
    toggle().click();
    expect(moved().hidden).toBe(false);
  });

  it("discards the previous check on Back while the newly selected check loads", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=b&q=b");
    const checks = [tcp("a"), tcp("b")];
    let previous: AbortSignal | null | undefined;
    const previousPanel = ui.get("[data-check-settings]");
    ui.get(".table-scroll").remove();
    previousPanel.dataset.checkSettings = "b";
    previousPanel.innerHTML = '<div class="table-scroll" data-focus="samples" tabindex="0"></div>';
    const old = ui.get(".table-scroll", previousPanel);
    old.focus();
    old.scrollLeft = 120;
    ui.startChecks(async (input, options) => {
      if (input === statusPath) return status(checks);
      if (input === "/api/v1/checks/b") previous = options.signal;
      const check = checks.find(item => input === "/api/v1/checks/" + item.id);
      return check ? jsonResponse({ ...check, ...probeSettings }) : historyPage([timeout(5)]);
    });
    ui.triggerPopState("/checks?check=a&q=a&history=failures");
    expect(previous?.aborted).toBe(true);
    expect(previousPanel.isConnected).toBe(false);
    expect(ui.main.textContent).toContain("Loading checks");
    await nextTurn();
    expect(ui.main.querySelector(".check-detail h2")?.textContent).toBe("a");
    expect(ui.main.querySelector('[data-focus="samples"]')?.scrollLeft).toBe(0);
    expect(ui.main.querySelector("#check-search, tr[data-check-id]")).toBeNull();
    expect(ui.get(".history-header button[aria-pressed=true]").textContent).toBe("Failures only");
    ui.triggerPopState("/checks?q=a");
    await nextTurn();
    expect(ui.main.querySelector<HTMLInputElement>("#check-search")?.value).toBe("a");
    expect(ui.main.querySelectorAll("tr[data-check-id]")).toHaveLength(1);
  });

  it("shows the inventory until an explicit selection and preserves the URL on Back", async () => {
    using ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?group=group%3AWeb");
    ui.get(".table-scroll").innerHTML = '<table><tbody><tr data-check-id="a" data-owner="check:a"><th><a href="?check=a">First</a> <a data-check-ext href="https://example.com">Open target</a></th></tr></tbody></table>';
    const first = { ...tcp("a", "First"), group: "Web", link: "https://example.com" };
    const last = { ...first, id: "z", name: "Last" };
    const checks = [last, first];
    let info = server;
    const requests: string[] = [];
    const live = ui.startChecks(async input => {
      if (input === statusPath) return status(checks, 10, info);
      requests.push(input);
      return input === "/api/v1/checks/a" ? jsonResponse({ ...first, ...probeSettings }) : historyPage();
    });
    await live.refresh();
    expect(requests).toEqual([]);
    expect(ui.live.textContent).toContain("Disconnected");
    const external = ui.get<HTMLAnchorElement>("[data-check-ext]");
    ui.triggerPopState("/checks?group=group%3AWeb#main-content");
    expect(external.isConnected).toBe(true);
    expect(window.location.search).toBe("?group=group%3AWeb");
    external.focus();
    const selection = ui.selectText(ui.get('[data-check-id="a"] a'), 1, 4);
    checks.reverse();
    await live.refresh();
    expect(document.activeElement).toBe(ui.main.querySelector("[data-check-ext] a"));
    expect(selection.toString()).toBe("irs");
    expect(ui.get('[data-check-id="a"] a').contains(selection.anchorNode)).toBe(true);
    selection.removeAllRanges();
    expect(ui.get('[data-check-id="a"] .row-toggle').getAttribute("aria-expanded")).toBe("true");
    const search = ui.main.querySelector("#check-search");
    ui.triggerPopState("/checks?group=group%3AWeb#check-search");
    expect(ui.main.querySelector("#check-search")).toBe(search);
    expect(ui.live.textContent).toContain("Live");
    expect(ui.main.querySelector(".check-detail")).toBeNull();
    expect(requests).toEqual([]);
    const currentLink = ui.get<HTMLAnchorElement>("tr[data-check-id] a");
    const sort = ui.get<HTMLSelectElement>('[aria-label^="Sort checks"]');
    sort.value = "name";
    sort.dispatchEvent(new Event("change"));
    last.name = "Updated";
    await live.refresh();
    expect(ui.main.querySelector("tr[data-check-id] a")).toBe(currentLink);
    expect(ui.main.textContent).toContain("Updated");
    await clickAndWait(currentLink);
    const panel = ui.get(".check-detail");
    expect(panel.querySelector("h2")?.textContent).toBe("First");
    expect(window.location.href).toBe(currentLink.href);
    expect(currentLink.isConnected).toBe(false);
    expect(ui.main.querySelector("#check-search, [data-vigilo-groups], a[href='#check-search']")).toBeNull();
    expect(ui.get('[data-focus="target"]').getAttribute("href")).toBe(first.link);
    expect(window.location.search).toBe("?group=group%3AWeb&sort=name&check=a");
    expect(document.activeElement).toBe(ui.main.querySelector("[data-vigilo-detail]"));
    const before = [requests.length, history.length];
    currentLink.click();
    expect([requests.length, history.length]).toEqual(before);
    info = { ...server, in_startup_grace: false };
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.querySelector(".check-detail")).toBe(panel);
    info = server;
    ui.triggerPopState("/checks?group=group%3AWeb&sort=name");
    await nextTurn();
    expect(ui.main.querySelector(".check-detail")).toBeNull();
    expect(ui.get<HTMLSelectElement>('[aria-label^="Sort checks"]').value).toBe("name");
    expect(document.activeElement).toBe(ui.get('[data-check-id="a"] a'));
    expect(ui.get('[data-check-id="a"] .row-toggle').getAttribute("aria-expanded")).toBe("true");
  });

  it("offers retry after a paused navigation is interrupted", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks");
    const check = tcp("a");
    const held = Promise.withResolvers<Response>();
    const live = ui.startChecks(async path => {
      if (path === statusPath) return status([check]);
      if (path === "/api/v1/checks/a") return jsonResponse({ ...check, ...probeSettings });
      return held.promise;
    });
    await live.refresh();
    ui.get("button", ui.live).click();
    ui.triggerPopState("/checks?check=a");
    ui.setVisibility("hidden");
    ui.setVisibility("visible");
    held.resolve(historyPage([timeout(5)]));
    await nextTurn();
    expect(ui.live.textContent).toContain("Paused");
    expect(ui.get("[data-vigilo-detail]").textContent).toContain("Select Refresh to retry");
    await live.refresh();
    expect(ui.main.textContent).not.toContain("Select Refresh to retry");
    expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(1);
  });

  it.each([
    ["cached", "complete"], ["in flight", "complete"],
    ["cached", "overlapping"], ["in flight", "overlapping"],
  ])("reconciles %s older probes when the fresh page is %s", async (order, fresh) => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const older = Promise.withResolvers<Response>();
    const repeat = timeout(1);
    const head = { ...timeout(3), id: 3 };
    let samples = [head, { ...timeout(2), id: 2 }];
    const live = startHistory(ui, async path => {
      if (path.includes("cursor=")) return older.promise;
      return samples.length ? historyPage(samples, "more") : historyPage([], null, 6);
    });
    const rows = () => Array.from(ui.main.querySelectorAll<HTMLElement>("[data-vigilo-history] tbody tr"), row => row.dataset.owner);
    const finish = async () => {
      older.resolve(historyPage([{ ...repeat, id: 1 }]));
      await nextTurn();
    };
    await live.refresh();
    ui.get(".history-actions button").click();
    if (order === "cached") {
      await finish();
      expect(rows()).toHaveLength(3);
    }
    samples = fresh === "complete" ? [] : [{ ...repeat, id: 4 }, head];
    await live.refresh();
    if (order === "in flight") await finish();
    if (fresh === "complete") {
      expect(rows()).toHaveLength(0);
      expect(ui.get(".check-detail").textContent).toContain("No results in the loaded history");
      return;
    }
    const owners = [4, 3, 2, 1].map(id => "sample:a:" + id);
    expect(rows()).toEqual(owners);
    await live.refresh();
    expect(rows()).toEqual(owners);
    samples = [{ ...timeout(9), id: 4 }, head];
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(rows()).toEqual(owners);
  });

  it.each(["cached", "in flight", "two polls"])("restarts paging when a poll no longer overlaps %s history", async order => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const check = tcp("a");
    // keep each page larger than the collapsed table without rendering a full API page.
    const batch = (start: number) => Array.from({ length: 12 }, (_, i) => ({
      // one new reading is indistinguishable from the old head except for its ID.
      ...timeout(start - i === 28 ? 15 : start - i), id: start - i,
    }));
    const older = Promise.withResolvers<Response>();
    let page: AbortSignal | null | undefined;
    let start = 15;
    const live = ui.startChecks(async (path, options) => {
      if (path === statusPath) return status([check], 29);
      if (path === "/api/v1/checks/a") return jsonResponse({ ...check, ...probeSettings });
      if (path.endsWith("cursor=old")) {
        page = options.signal;
        return older.promise;
      }
      if (path.endsWith("cursor=new")) return historyPage(batch(16), "more");
      return historyPage(batch(start), start === 15 ? "old" : start === 28 ? "new" : "middle");
    });
    await live.refresh();
    const rows = () => ui.main.querySelectorAll("[data-vigilo-history] tbody tr");
    ui.get(".history-actions button").click();
    if (order === "cached") {
      older.resolve(historyPage(saved([timeout(3)], 3)));
      await nextTurn();
      expect(rows()).toHaveLength(13);
    }
    if (order === "two polls") {
      // an overlapping refresh can still use the page being loaded.
      start = 21;
      await live.refresh();
      expect(page?.aborted).toBe(false);
    }
    // the new head (28–17) overlaps the middle poll (21–10) but skips 16 above the original head.
    start = 28;
    await live.refresh();
    if (order !== "cached") expect(page?.aborted).toBe(true);
    expect(rows()).toHaveLength(12);
    await clickAndWait(ui.get(".history-actions button"));
    expect(rows()).toHaveLength(24);
    if (order !== "cached") {
      older.resolve(forbidden());
      await nextTurn();
      expect(ui.live.textContent).toContain("Live");
      expect(rows()).toHaveLength(24);
    }
  });

  it("discards an old cursor when the retention window widens in flight", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const older = Promise.withResolvers<Response>();
    let corrected = false;
    const live = startHistory(ui, async path => {
      if (path.endsWith("cursor=old")) return older.promise;
      if (path.endsWith("cursor=new")) return historyPage(saved([timeout(1), timeout(4)], 3), "more", 1);
      // in insertion order: 5, 2, 1, 4, 3. after rollback the old cursor skips two visible rows.
      return corrected ? historyPage(saved([timeout(5), timeout(2)], 5), "new", 1)
        : historyPage([{ ...timeout(5), id: 5 }, { ...timeout(4), id: 2 }], "old", 3);
    });
    await live.refresh();
    ui.get(".history-actions button").click();
    corrected = true;
    await live.refresh();
    const rows = () => ui.main.querySelectorAll("[data-vigilo-history] tbody tr");
    expect(rows()).toHaveLength(2);
    await clickAndWait(ui.get(".history-actions button"));
    expect(rows()).toHaveLength(4);
    older.reject(new Error("late failure from the old cursor"));
    await nextTurn();
    expect(ui.main.querySelector(".history-actions [role=alert]")).toBeNull();
    expect(rows()).toHaveLength(4);
  });

  it("restarts from the latest cursor after expiry shrinks a full panel", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a&history=failures");
    const samples = Array.from({ length: 500 }, (_, i) => ({
      ...sampleDefaults, source: "server", outcome: "up", duration_ms: 2, checked_at_ms: 510 - i, id: 500 - i,
    }));
    // A delayed observation in a potentially truncated page expires before its neighbors.
    samples[350]!.checked_at_ms = 1;
    let cutoff = 0;
    const live = startHistory(ui, async path => {
      const cursor = new URL(path, window.location.href).searchParams.get("cursor");
      if (cutoff && cursor && cursor !== "new") throw new Error("Expired cursor");
      const offset = cursor === "new" ? 100 : Number(cursor);
      const next = cutoff && !cursor ? "new" : String(offset + 100);
      return historyPage(samples.slice(offset, offset + 100), offset === 400 ? null : next, cutoff);
    });
    const more = () => clickAndWait(ui.get(".history-actions button"));
    await live.refresh();
    // keep the plot small while loading the full panel, then inspect all samples.
    chartWindow(15);
    for (let i = 0; i < 4; i++) await more();
    chartWindow(0);
    await live.refresh();
    expect(ui.get("#latency").textContent).toBe("Latency for 500 samples");
    cutoff = 2;
    await live.refresh();
    expect(ui.get("#latency").textContent).toBe("Latency for 100 samples");
    await more();
    expect(ui.get("#latency").textContent).toBe("Latency for 200 samples");
  });

  it.each(["first", "older"])("honors the cutoff if the %s page arrives last", async last => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const older = Promise.withResolvers<Response>();
    const first = Promise.withResolvers<Response>();
    let overlap = false;
    let cutoff = 1;
    const live = startHistory(ui, async path => {
      if (path.includes("cursor=")) return older.promise;
      if (overlap) return first.promise;
      return historyPage(cutoff === 1 ? [timeout(8), timeout(2)] : [timeout(8)], "older", cutoff);
    });
    await live.refresh();
    ui.get(".history-actions button").click();
    overlap = true;
    const refresh = live.refresh();
    if (last === "older") {
      first.resolve(historyPage([timeout(8)], "older", 4));
      await refresh;
      older.resolve(historyPage(saved([timeout(6), timeout(4), timeout(1)], 998), null, 1));
      await nextTurn();
    } else {
      // a late observation at 2 was already expired by the time the older page ran.
      older.resolve(historyPage(saved([timeout(6), timeout(4)], 998), null, 4));
      await nextTurn();
      first.resolve(historyPage([timeout(8), timeout(2)], "older", 1));
      await refresh;
    }
    const rows = () => ui.main.querySelectorAll("[data-vigilo-history] tbody tr");
    expect(rows()).toHaveLength(3);
    overlap = false;
    cutoff = 5;
    await live.refresh();
    expect(rows()).toHaveLength(2);
  });

  it("never uses a malformed check selection as an API path", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=..&q=api");
    const paths = new Set<string>();
    const live = ui.startChecks(async path => {
      paths.add(path);
      return status([tcp("api")]);
    });
    await live.refresh();
    expect([...paths]).toEqual([statusPath]);
    expect(location.search).toBe("?q=api");
    expect(ui.get<HTMLInputElement>("#check-search").value).toBe("api");
    expect(ui.main.querySelector(".check-detail")).toBeNull();
  });

  it("drops the selection and pending page only when the inventory and both reads confirm removal", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a&sort=name&history=failures#main-content");
    const a = tcp("a", "First");
    const b = tcp("b", "Second");
    let checks = [a];
    let detail = 200;
    let historyStatus = 200;
    let reads = 0;
    const older = Promise.withResolvers<Response>();
    let page: AbortSignal | null | undefined;
    const live = ui.startChecks(async (path, options) => {
      if (path === statusPath) return status(checks);
      reads++;
      if (path === "/api/v1/checks/a") return jsonResponse({ ...a, ...probeSettings }, detail);
      if (path.includes("cursor=")) {
        page = options.signal;
        return older.promise;
      }
      return historyStatus === 200 ? historyPage([timeout(5)], "older") : jsonResponse({}, historyStatus);
    });
    await live.refresh();
    ui.get(".history-actions button").click();
    const panel = ui.get(".check-detail");
    ui.get("[data-vigilo-detail]").focus();
    for ([checks, detail, historyStatus] of [
      [[a], 404, 404], [[b, b], 404, 404], [[b], 404, 503], [[b], 200, 404], [[b], 404, 200], [[b], 200, 200],
    ] satisfies [typeof checks, number, number][]) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBe(panel);
      expect(window.location.search).toContain("check=a");
      expect(page?.aborted).toBe(false);
    }
    detail = 404;
    historyStatus = 404;
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(page?.aborted).toBe(true);
    expect(window.location.href).toBe("http://localhost/checks?sort=name&history=failures#main-content");
    expect(history.length).toBe(ui.initialHistoryLength);
    expect(document.activeElement).toBe(ui.get("#check-search"));
    expect(ui.main.querySelector(".check-detail")).toBeNull();
    expect(ui.main.textContent).not.toContain("First");
    expect(ui.get('[data-check-id="b"]').textContent).toContain("Second");
    const before = reads;
    older.resolve(forbidden());
    await nextTurn();
    await live.refresh();
    expect(reads).toBe(before);
    expect(ui.live.textContent).toContain("Live");
  });

  it("ignores superseded removal and stops when the current selection is forbidden", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const b = tcp("b");
    const missing = Promise.withResolvers<Response>();
    let denied = false;
    const live = ui.startChecks(async path => {
      if (path === statusPath) return status(denied ? [] : [b]);
      if (path === "/api/v1/checks/a") return missing.promise;
      if (path === "/api/v1/checks/b") return denied ? forbidden() : jsonResponse({ ...b, ...probeSettings });
      return denied || path.includes("/a/") ? jsonResponse({}, 404) : historyPage();
    });
    ui.triggerPopState("/checks?check=b");
    await nextTurn();
    missing.resolve(jsonResponse({}, 404));
    await nextTurn();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get(".check-detail h2").textContent).toBe("b");
    expect(window.location.search).toBe("?check=b");
    denied = true;
    await live.refresh();
    expect(ui.live.textContent).toContain("Sign in required");
    expect(ui.main.childNodes).toHaveLength(0);
  });

  it("validates labels and links in both summaries and details", () => {
    const id = "a".repeat(129);
    const probe = { ...tcp(id), ...probeSettings, timeout_ms: 2 };
    const boundary = { name: "é".repeat(64), group: "😀".repeat(16), link: "https://example.com/" + "%C3%A9".repeat(400) };
    for (const [fields, valid] of [
      [{}, true], [boundary, true], [{ name: "" }, false],
      [{ link: "https://example.com/ok" }, true], [{ link: "http://127.0.0.1:8080/" }, true],
      [{ link: "  " }, false],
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
    using ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=web");
    const latest = { source: "server", checked_at_ms: 2, duration_ms: 1, outcome: "down", reason: "connect", status_code: null };
    const web = { ...tcp("web", "Website"), latest };
    const runner = { ...web, id: "runner", name: "Runner", kind: "reported", latest: null };
    const dns = { ...web, id: "dns", name: "DNS" };
    const guest = { runner: "runner", source: "host", expected: "expected-running", name: "App.1",
      services: ["web"], state: "running", observed_at_ms: 1 };
    let patch = {};
    let checks = [dns, runner, web];
    const live = ui.startChecks(async input => {
      if (input === statusPath) return status(checks);
      if (input === "/api/v1/checks/web") return jsonResponse({
        ...web, ...probeSettings, guest: { ...guest, ...patch },
        latest: { ...latest, tls_expires_at_ms: null, result: null, detail: "refused" },
      });
      return historyPage(Array.from({ length: 16 }, () => timeout(1)));
    });
    const serverPanel = ui.get("[data-check-settings]");
    serverPanel.innerHTML = '<a href="?check=web" data-focus="guest:web">Website</a>';
    serverPanel.querySelector("a")!.focus();
    const panel = () => ui.get(".guest-details");
    const link = () => ui.get<HTMLAnchorElement>("a", panel());
    await live.refresh();
    expect(document.activeElement).toBe(panel().querySelectorAll("a").item(1));
    expect(panel().textContent).toContain("Guest App.1 on host");
    expect(panel().textContent).toContain("runner running");
    expect(panel().textContent).toContain("Website Down");
    dns.name = web.name;
    patch = { services: ["dns", "web"] };
    await live.refresh();
    expect(ui.get('[data-check="dns"]', panel()).textContent).toBe("Website (dns)");
    expect(ui.get('[data-check="web"]', panel()).textContent).toBe("Website (web)");
    const selected = document.getSelection()!;
    selected.selectAllChildren(ui.get('[data-check="dns"] + span', panel()));
    expect(selected.toString()).toBe("Down");
    patch = { services: ["dns", "web"], observed_at_ms: 2 };
    await live.refresh();
    expect(selected.toString()).toBe("Down");
    expect(panel().querySelector('[data-check="dns"] + span')!.contains(selected.anchorNode)).toBe(true);
    dns.name = "DNS";
    patch = {};
    await live.refresh();
    expect(panel().querySelector('[data-check="dns"]')).toBeNull();
    expect(panel().textContent).toContain("Website Down");
    expect(selected.toString()).toBe("");
    expect(link().getAttribute("href")).toBe("/checks?check=runner");
    ui.triggerPopState("/checks?check=web&q=web+site&history=failures");
    const chart = ui.get<HTMLSelectElement>('[data-focus="window"]');
    chart.value = "15";
    chart.dispatchEvent(new Event("change"));
    expect(link().getAttribute("href")).toBe("/checks?check=runner&q=web+site&history=failures");
    expect(panel().querySelectorAll("a")[1]?.getAttribute("href")).toBe("/checks?check=web&q=web+site&history=failures");
    link().focus();
    patch = { state: "missing" };
    await live.refresh();
    expect(panel().textContent).toContain("missing host evidence");
    expect(document.activeElement).toBe(link());
    const current = panel();
    // a remembered runner cannot satisfy a guest relationship after removal.
    checks = [dns, web];
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(panel()).toBe(current);
    checks = [dns, runner, web];
    for (patch of [
      { runner: "absent" }, { runner: "web" }, { source: "other" }, { name: "../guest" }, { services: ["unknown", "web"] },
      { services: [] }, { services: ["web", "web"] }, { services: ["runner", "web"] }, { expected: "stopped-by-design" },
      { state: "pending" }, { state: "unknown" }, { observed_at_ms: null },
    ]) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(panel()).toBe(current);
    }
  });

  it("keeps the group and focused detail when a refresh has malformed metadata or evidence", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=db&group=group%3AHosts");
    const latest = { source: "server", checked_at_ms: 1, duration_ms: 2, outcome: "down", reason: "timeout", status_code: null };
    const probe = { ...tcp("db", "DB"), group: "Hosts", latest };
    let metadata = {};
    const http = { ...probe, ...probeSettings, kind: "http", follow_redirects: false, latest: null };
    expect(isDetail(http)).toBe(true);
    let detail: string | typeof http = "";
    const live = ui.startChecks(async input => {
      const check = { ...probe, ...metadata };
      if (input === statusPath) return status([check, tcp("web")]);
      if (input === "/api/v1/checks/db") return jsonResponse(detail === http ? http : {
        ...check, latest: { ...latest, tls_expires_at_ms: null, result: null, detail },
        ...probeSettings,
      });
      return historyPage();
    });
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.querySelector(".check-detail")).toBeNull();
    detail = "é".repeat(128);
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    const panel = ui.get(".check-detail");
    expect(panel.textContent).toContain(detail);
    const link = ui.get('[data-focus="incidents"]');
    link.focus();
    for ([metadata, detail] of [
      [{}, http],
      [{ group: "" }, "timeout"], [{ group: "g".repeat(65) }, "timeout"], [{ link: "" }, "timeout"],
      ...invalidDiagnostics.map(message => [{}, message] as const),
    ] as const) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBe(panel);
      expect(document.activeElement).toBe(link);
      expect(ui.get(".detail-badges").textContent).toContain("Hosts");
      expect(location.search).toContain("group=group%3AHosts");
    }
    metadata = { group: null };
    detail = "probe timed out";
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get(".detail-badges").textContent).not.toContain("Hosts");
    expect(document.activeElement).toBe(ui.get('[data-focus="incidents"]'));
    ui.triggerPopState("/checks?group=group%3AHosts");
    await nextTurn();
    expect(ui.get("#check-group-filter").hidden).toBe(true);
    expect(location.search).toBe("");
  });

  it("searches for retained incident checks without fetching removed detail", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?q=backup");
    const check = tcp("backup", "Backup");
    const other = tcp("other", "Other");
    const requests: string[] = [];
    let checks = [check, other];
    const live = ui.startChecks(async path => {
      requests.push(path);
      return status(checks);
    });
    for (checks of [[check, other], [other], []]) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector<HTMLInputElement>("#check-search")?.value).toBe("backup");
      expect(ui.main.querySelectorAll("tr[data-check-id]")).toHaveLength(Number(checks.includes(check)));
      expect(ui.main.querySelector(".check-detail")).toBeNull();
    }
    expect([...new Set(requests)]).toEqual([statusPath]);
  });

  it.each(["reported", "tcp"])("scopes empty history to the loaded page for %s checks", async kind => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=db");
    const reported = kind === "reported";
    const latest = { ...sampleDefaults, source: reported ? "host" : "server", checked_at_ms: 2,
      duration_ms: reported ? 0 : 12, outcome: "up",
      result: reported ? { check: "db", source: "host", run_id: "a", observed_at_ms: 2, outcome: "success" } : null };
    const check = { id: "db", name: "Database", kind, group: null, link: null, stale: false, latest };
    let samples: unknown[] = [];
    const live = ui.startChecks(async input => {
      if (input === statusPath) return status([check]);
      if (input === "/api/v1/checks/db") return jsonResponse({
        ...check, ...(reported ? reportedSettings : probeSettings),
      });
      return historyPage(samples);
    });
    for (samples of [[], [latest], []]) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      const panel = ui.get(".check-detail");
      expect(panel.textContent).toContain("Latest check");
      expect(panel.textContent).not.toContain("No observations yet");
      expect(panel.textContent.includes("No results in the loaded history.")).toBe(!samples.length);
    }
  });

  it("distinguishes an overdue success from a missing report and omits probe timing", async () => {
    using ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=backup");
    const now = Date.now();
    const result = { source: "storage", check: "backup", observed_at_ms: now, run_id: "1", outcome: "failure" } as const;
    const latest: Sample = { ...sampleDefaults, result, detail: "run 1", source: "storage", checked_at_ms: now, duration_ms: 0, outcome: "down", reason: "job_failed" };
    let check: CheckDetail = {
      ...reportedSettings, id: "backup", name: "backup", group: null, link: null, kind: "reported",
      source: "storage", interval_ms: 60_000, stale: true, latest,
    };
    const probe = { ...tcp("db"), latest: timeout(now) };
    let history: Sample[] = [latest];
    let mismatch: Record<string, unknown> = {};
    const live = ui.startChecks(async (input) => {
      const path = new URL(input, window.location.href).pathname;
      if (input === statusPath) return status([check, probe], now, { ...server, started_at_ms: now, uptime_ms: 0 });
      if (path === "/api/v1/checks/backup") return jsonResponse({ ...check, ...mismatch });
      if (path === "/api/v1/checks/backup/history") return historyPage(history.map(s => ({ ...s, id: s.checked_at_ms })));
      return new Response(null, { status: 404 });
    });
    await live.refresh();
    const panel = ui.get(".check-detail");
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
    expect(panel.querySelector('[data-focus="source"]')?.getAttribute("href")).toBe("/reporting/sources?source=storage");
    expect([...panel.querySelectorAll("thead th")].map(cell => cell.textContent)).toEqual(["Time", "Result", "Reason", "Run ID", "Evidence", "Detail"]);
    expect(panel.querySelector(".detail-grid")?.textContent).not.toContain("Duration");
    expect(panel.querySelector("tbody")?.textContent).not.toContain("0 ms");

    for (mismatch of [
      { source: "other" }, { depends_on: ["unknown"] }, { name: "other" }, { group: "other" }, { link: "https://other.example/" },
      { latest: { ...latest, source: "other" } }, { latest: { ...latest, duration_ms: 500 } },
    ]) {
      await live.refresh();
      expect(ui.main.querySelector(".check-detail")).toBe(panel);
      expect(ui.live.textContent).toContain("Disconnected");
    }
    mismatch = {};
    check = { ...check, latest: null, stale: false };
    history = [{ ...latest, checked_at_ms: now - 1, outcome: "up", reason: null, detail: null,
      result: { ...result, observed_at_ms: now - 1, run_id: "previous", outcome: "success", duration_ms: 62_345 } }];
    await live.refresh();
    const pending = ui.get(".check-detail");
    expect(pending.querySelector(".detail-badges")?.textContent).toContain("Pending");
    expect(pending.querySelector(".check-detail > .detail-grid")?.textContent).not.toContain("Latest check");
    expect(pending.querySelector("tbody")?.textContent).toContain("Up");
    expect(pending.querySelector("tbody")?.textContent).toContain("1m2.345s");

    const skipped: Sample = { ...latest, outcome: "skipped", reason: null, detail: "run 2", checked_at_ms: now + 1,
      result: { ...result, outcome: "skipped", run_id: "2", observed_at_ms: now + 1, duration_ms: 0 } };
    check = { ...check, latest: skipped };
    history = [skipped, ...history];
    await live.refresh();
    const updated = ui.get(".check-detail");
    expect(updated.querySelector(".detail-badges")?.textContent).toContain("Skipped");
    expect(updated.querySelector(".diag-callout")).toBeNull();
    expect(updated.querySelector("tbody")?.textContent).toContain("Skipped");
    expect(updated.querySelector("tbody")?.textContent).toContain("0 ms");
    expect(updated.querySelector("svg.avail-svg")?.textContent).toContain("100.0% (1 of 1 passed)");
    const failures = ui.get<HTMLButtonElement>('.history-header [data-focus="failures"]', updated);
    failures.click();
    expect(failures.getAttribute("aria-pressed")).toBe("true");
    expect(updated.querySelector("[data-vigilo-history]")?.textContent).toContain("No failed samples");
    updated.querySelector<HTMLButtonElement>(".history-header button")!.click();
    history = [skipped];
    await live.refresh();
    expect(ui.main.querySelector(".charts-grid")).toBeNull();
    expect(ui.main.querySelector("[data-vigilo-history] tbody")?.textContent).toContain("Skipped");
    ui.triggerPopState("/checks");
    await nextTurn();
    const row = ui.get('tr[data-check-id="backup"]');
    ui.get(".row-toggle", row).click();
    expect(ui.get('[data-label="Source"]', row).textContent).toBe("storage");
    expect(row.textContent).not.toContain("0 ms");
  });

  it("binds history to the selected source before fallback, refresh and pagination", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=db");
    const result = { check: "db", source: "storage", run_id: "2", observed_at_ms: 2, outcome: "success" };
    const sample = { ...sampleDefaults, source: "storage", result, checked_at_ms: 2, duration_ms: 0, outcome: "up" };
    const other = { ...sample, source: "remote", outcome: "down", reason: "job_failed", detail: "run 2",
      result: { ...result, source: "remote", outcome: "failure" } };
    const probe = { ...sample, source: "server", result: null };
    let detail: CheckDetail = { ...tcp("db", "DB"), ...probeSettings };
    let latest: unknown = null;
    let configured = true;
    let samples: unknown[] = [other];
    let older: unknown[] = [other];
    const live = ui.startChecks(async input => {
      if (input === statusPath) return status(configured ? [{ ...detail, latest }] : []);
      if (input === "/api/v1/checks/db") return jsonResponse(detail);
      return input.includes("cursor=") ? historyPage(saved(older, 900)) : historyPage(samples, "next");
    });
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.textContent).not.toContain("Job failed");
    detail = {
      ...detail, ...reportedSettings, kind: "reported", source: "storage", report_within_ms: null, success_within_ms: 60_900,
    };
    samples = [sample];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    const panel = ui.get(".check-detail");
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
      Array.from({ length: 101 }, () => sample),
      [{ ...sample, duration_ms: 500 }],
      ...invalidDiagnostics.map(detail => [{ ...sample, outcome: "skipped", result: { ...result, outcome: "skipped" }, detail }]),
    ];
    for (const page of badPages) {
      samples = page;
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBe(panel);
    }
    samples = [];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    const emptyPanel = ui.get(".check-detail");
    for (latest of [other, { ...sample, outcome: "down", reason: "local_unhealthy" }, { ...sample, status_code: 503 }, { ...sample, outcome: "down", reason: "tls" }]) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBe(emptyPanel);
    }
    latest = null;
    samples = [sample];
    await live.refresh();
    const loadMore = () => ui.get(".history-actions button");
    for (const page of badPages) {
      older = page;
      await clickAndWait(loadMore());
      expect(ui.main.querySelectorAll("[data-vigilo-history] tr")).toHaveLength(2);
      expect(loadMore().getAttribute("aria-disabled")).toBe("false");
      expect(loadMore().textContent).toBe("Retry");
      expect(ui.main.querySelector(".history-actions [role=alert]")?.textContent).toContain("Could not load older results.");
    }
    older = [{ ...sample, checked_at_ms: 1, result: { ...result, observed_at_ms: 1, run_id: "1" } }];
    await clickAndWait(loadMore());
    expect(ui.main.querySelectorAll("[data-vigilo-history] tr")).toHaveLength(3);
    expect(ui.main.querySelector(".history-actions [role=alert]")).toBeNull();
    // a stale detail read cannot replace the selected check after inventory removal.
    configured = false;
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.querySelectorAll("[data-vigilo-history] tr")).toHaveLength(3);
    configured = true;
    samples = [other];
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.querySelectorAll("[data-vigilo-history] tr")).toHaveLength(3);
    expect(ui.main.textContent).not.toContain("Job failed");
  });

  it("binds collector or job evidence only after a complete valid check and history refresh", async () => {
    using ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=volume");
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
    const live = ui.startChecks(async input => {
      if (input === statusPath) return status([{ ...check, latest: summary }]);
      if (input === "/api/v1/checks/volume") return jsonResponse({
        ...check, ...reportedSettings, latest, report_within_ms: report, success_within_ms: 60_000,
      });
      return input.includes("cursor=") ? historyPage(saved(older, 900)) : historyPage(saved(samples, samples[0] === mount ? 900 : 1000), "next");
    });
    const rejected = async () => {
      const panel = ui.get(".check-detail");
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBe(panel);
    };
    await live.refresh();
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
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    const more = () => ui.get<HTMLButtonElement>(".history-actions button");
    // a deadline leaves the collector unknown until the first valid result, even on an older page.
    for (older of [[job, file], [file, mount], [mount, missing], conflictingTimes, ...malformed.map(row => [row])]) {
      await clickAndWait(more());
      expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(1);
    }
    report = null;
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    older = [mount];
    await clickAndWait(more());
    expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(1);
    samples = [mount];
    await rejected();
    samples = [deadline];
    report = reportedPolicy.report_within_ms;
    await live.refresh();
    await clickAndWait(more());
    expect(ui.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(2);
    for (latest of [job, file]) await rejected();
    latest = null;
    for (samples of [[job], [file]]) await rejected();
    samples = [];
    summary = { ...deadline, reason: "job_failed" };
    await rejected();
    summary = { ...deadline, reason: "local_unavailable" };
    latest = mount;
    samples = [mount];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.main.querySelector(".check-detail")?.textContent).toContain("mount · mounted");
  });

  it("validates retries across concurrent history pages and polls before replacing or merging rows", async () => {
    using ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=log");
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
    let samples: unknown[] = [];
    let refresh: Promise<Response> | undefined;
    let page = Promise.withResolvers<Response>();
    const cursors: string[] = [];
    const live = ui.startChecks(async input => {
      if (input === statusPath) {
        const started_at_ms = latest.checked_at_ms;
        return status([{ ...check, latest }], started_at_ms + server.uptime_ms, { ...server, started_at_ms });
      }
      if (input === "/api/v1/checks/log") return jsonResponse({ ...check, latest, ...reportedSettings });
      const cursor = new URL(input, window.location.href).searchParams.get("cursor");
      if (!cursor) return refresh ?? historyPage(saved(samples, latest.checked_at_ms + 1000), "next");
      cursors.push(cursor);
      return page.promise;
    });
    const rows = () => ui.main.querySelectorAll("[data-vigilo-history] tbody tr").length;
    const more = () => ui.get<HTMLButtonElement>(".history-actions button").click();
    for (const conflict of [file("a", 3), file("a", 4, 2)]) {
      samples = [first, conflict];
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(rows()).toBe(0);
    }
    samples = [first, retry, file("b", 4)];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(rows()).toBe(2);

    // the poll finishes first. the requested page must agree with both snapshots.
    for (const [snapshot, conflict] of [
      [file("a", afterRetention), file("a", 4, 2)],
      [file("c", afterRetention + 1), file("c", afterRetention + 1, 2)],
    ] as const) {
      page = Promise.withResolvers<Response>();
      more();
      latest = snapshot;
      samples = [latest];
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      page.resolve(historyPage([conflict]));
      await nextTurn();
      expect(ui.get(".history-actions [role=alert]").textContent).toContain("Could not load older results.");
      expect(rows()).toBe(1);
    }

    // the page finishes first. a bad poll cannot overwrite the paged panel or advance its cursor.
    page = Promise.withResolvers<Response>();
    more();
    const pending = Promise.withResolvers<Response>();
    refresh = pending.promise;
    const poll = live.refresh();
    page.resolve(historyPage([first], "older"));
    await nextTurn();
    expect(rows()).toBe(2);
    const panel = ui.get(".check-detail");
    pending.resolve(historyPage([file("a", 4, 2)]));
    await poll;
    expect(ui.live.textContent).toContain("Disconnected");
    expect(ui.main.querySelector(".check-detail")).toBe(panel);
    refresh = undefined;
    samples = [latest, retry];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(rows()).toBe(2);
    page = Promise.withResolvers<Response>();
    more();
    page.resolve(historyPage(saved([retry, file("d", 3)], 998)));
    await nextTurn();
    expect(rows()).toBe(3);
    expect(cursors).toEqual(["next", "next", "next", "older"]);
  });

  it.each(["checks", "overview"] as const)("keeps selected names with visible checks across %s status changes", async page => {
    using ui = createDomHarness(page, "http://localhost/" + (page === "checks" ? page : ""));
    const up: Sample = { ...sampleDefaults, source: "server", checked_at_ms: 1000, duration_ms: 20, outcome: "up" };
    const down: Sample = { ...up, outcome: "down", reason: "timeout" };
    const check: CheckInfo<Sample> = { ...tcp("a", "Shared name"), group: "Edge", latest: down };
    const other = { ...check, id: "b", latest: up };
    const live = ui.startChecks(async path => {
      if (path === readinessPath) return forbidden();
      if (path === overviewPath) return jsonResponse(emptyIncidents);
      return status([check, other], 3_000);
    });
    const selection = document.getSelection()!;
    await live.refresh();
    const group = ui.main.querySelector("details");
    if (group) group.open = true;
    const link = () => ui.get('[data-check-id="a"] a');
    selection.selectAllChildren(link());
    for (const latest of [up, down]) {
      check.latest = latest;
      await live.refresh();
      expect(selection.toString()).toBe("Shared name");
      expect(link().getAttribute("aria-label")).toBe("Shared name (a)");
      expect(link().closest("th")?.querySelector(".check-id:not(.check-extra)")?.textContent).toBe("a");
      expect(link().contains(selection.anchorNode)).toBe(true);
    }
    for (const index of [0, 1, 2, 3]) {
      const cell = () => ui.main.querySelectorAll('[data-check-id="a"] td')[index]!;
      const target = cell().firstElementChild ?? cell();
      selection.selectAllChildren(target);
      const text = selection.toString();
      expect(text).toBeTruthy();
      down.checked_at_ms++;
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(selection.toString()).toBe(index < 2 ? text : "");
    }
    selection.selectAllChildren(link());
    if (group) group.open = false;
    else check.name = "Changed";
    check.latest = up;
    await live.refresh();
    expect(selection.toString()).toBe("");
  });

  it.each([
    ["sources", "source=host&status=missing&q=host+name", "/reporting/sources?q=host+name&source=host&status=missing", "Back to source reports"],
    ["resources", "scope=host&resource=box&window=1h", "/resources?resource=box&scope=host&window=1h", "Back to resources"],
  ])("restores %s filters and drops the scope on removal", async (from, params, destination, label) => {
    using ui = createDomHarness("checks", `http://localhost/checks?check=backup&from=${from}&${params}&ignored=1`);
    ui.root.insertAdjacentHTML(
      "afterbegin",
      `<div class="page-title" data-page="Checks"><div class="crumb" hidden><a></a></div><h1>Checks</h1></div>`,
    );
    ui.root.insertAdjacentHTML("beforeend", `<div class="list-return" hidden><a></a></div>`);
    const check: CheckInfo<Sample> = { ...tcp("backup", "Backup"), kind: "reported" };
    const other: CheckInfo<Sample> = tcp("web", "Web");
    let present = true;
    const live = ui.startChecks(async path => {
      if (path === statusPath) return status(present ? [check, other] : [other], 2000);
      if (path.endsWith("/backup")) return present ? jsonResponse({ ...check, ...reportedSettings }) : new Response(null, { status: 404 });
      return present ? historyPage([]) : new Response(null, { status: 404 });
    });
    await live.refresh();
    const links = [...document.querySelectorAll<HTMLAnchorElement>(".crumb a, .list-return a")];
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.textContent).toBe(label);
      expect(link.getAttribute("href")).toBe(destination);
    }
    present = false;
    await live.refresh();
    expect(window.location.search).toBe("");
    expect(ui.get('[data-check-id="web"] a').getAttribute("href")).toBe("/checks?check=web");
  });
});
