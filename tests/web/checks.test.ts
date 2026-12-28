// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import type { CheckDetail, CheckInfo, Sample } from "../../web/model";
import { configuredGroups, historyFor, isDetail, isStatus } from "../../web/model";
import { refreshSelection } from "../../web/checks";
import {
  clickAndWait,
  createDomHarness,
  emptyIncidents,
  forbidden,
  invalidDiagnostics,
  jsonResponse,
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

describe("Checks dashboard", () => {
  it("keeps a pressed check link through recovery until native activation", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks");
    const check = tcp("a", "First");
    let latest = timeout(1);
    const live = ui.start(async path => {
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
    expect(ui.get('[data-group="up"] tr[data-check-id="a"] a').getAttribute("aria-current")).toBe("true");
  });

  it.each(["pointercancel", "blur", "outside", "denied", "hidden"])("settles a held refresh on %s", async event => {
    using ui = createDomHarness("checks");
    let latest = timeout(1);
    let denied = false;
    const live = ui.start(async () => denied ? forbidden() : status([{ ...tcp("a"), latest }]));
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
    expect(link.isConnected).toBe(event === "hidden");
    expect(!!ui.main.querySelector('[data-group="up"]')).toBe(event !== "hidden" && event !== "denied");
  });

  it("distinguishes literal group names from filter choices even after filtering", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?by=group");
    const live = ui.start(async () => status([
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
    const live = ui.start(async () => status([check, other]));
    await live.refresh();
    const selection = document.getSelection()!;
    const code = () => ui.get('[data-check-id="a"] td:nth-last-child(2)');
    selection.selectAllChildren(code());
    for (const [group, columns] of [["Hosts", 7], [null, 6]] as const) {
      other.group = group;
      await live.refresh();
      expect(ui.get('[data-check-id="a"]').children).toHaveLength(columns);
      expect(selection.toString()).toBe("503");
      expect(code().contains(selection.anchorNode)).toBe(true);
    }
  });

  it.each([
    ["Hosts", "group:Hosts"], [null, "__ungrouped__"],
  ] as const)("lets the user clear a saved filter when only %s remains", async (group, key) => {
    using ui = createDomHarness("checks", "http://localhost/checks?group=" + encodeURIComponent(key));
    const live = ui.start(async () => status([{ ...tcp("db"), group }]));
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

  it.each(["all", "failures"])("keeps %s group and history disclosures independent", async filter => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=group&by=group&history=" + filter);
    const checks = Array.from({ length: 11 }, (_, i) => ({
      ...tcp(i ? "probe-" + (i + 10) : "group", "Probe " + i), group: filter,
    }));
    const samples = checks.map((_, i) => timeout(20 - i));
    const live = ui.start(async input => {
      if (input === statusPath) return status(checks, 21);
      if (input === "/api/v1/checks/group") return jsonResponse({ ...checks[0], ...probeSettings });
      return historyPage(samples);
    });
    await live.refresh();
    const buttons = ui.main.querySelectorAll<HTMLButtonElement>(".show-more");
    expect(buttons).toHaveLength(2);
    const group = buttons.item(0);
    const history = buttons.item(1);
    expect(group.id).not.toBe(history.id);
    expect(group.dataset.focus).not.toBe(history.dataset.focus);
    group.click();
    expect(Array.from(buttons, button => button.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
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
    const live = ui.start(async input => {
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

  it("switches pending checks on Back without replacing server evidence before validation", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=b&q=b");
    const checks = [tcp("a"), tcp("b")];
    let previous: AbortSignal | null | undefined;
    const previousPanel = ui.get("[data-check-settings]");
    previousPanel.dataset.checkSettings = "b";
    previousPanel.innerHTML = '<div class="table-scroll" data-focus="samples" tabindex="0"></div>';
    const old = ui.get(".table-scroll", previousPanel);
    old.focus();
    old.scrollLeft = 120;
    ui.start(async (input, options) => {
      if (input === statusPath) return status(checks);
      if (input === "/api/v1/checks/b") previous = options.signal;
      const check = checks.find(item => input === "/api/v1/checks/" + item.id);
      return check ? jsonResponse({ ...check, ...probeSettings }) : historyPage([timeout(5)]);
    });
    ui.triggerPopState("/checks?check=a&q=a&history=failures");
    expect(previous?.aborted).toBe(true);
    expect(ui.main.querySelector("[data-check-settings]")).not.toBeNull();
    await nextTurn();
    expect(ui.main.querySelector(".check-detail h2")?.textContent).toBe("a");
    expect(ui.main.querySelector('[data-focus="samples"]')?.scrollLeft).toBe(0);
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
    const live = ui.start(async input => {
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
    checks.reverse();
    await live.refresh();
    expect(document.activeElement).toBe(ui.main.querySelector("[data-check-ext] a"));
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
    ui.triggerPopState("/checks?sort=name");
    await nextTurn();
    expect(ui.main.querySelector(".check-detail")).toBeNull();
    expect(ui.get<HTMLSelectElement>('[aria-label^="Sort checks"]').value).toBe("name");
  });

  it("offers retry after a paused navigation is interrupted", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks");
    const check = tcp("a");
    const held = Promise.withResolvers<Response>();
    const live = ui.start(async path => {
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

  it.each(["cached", "in flight"])("drops %s older results when a fresh page is complete", async order => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const check = tcp("a");
    const older = Promise.withResolvers<Response>();
    let expired = false;
    const live = ui.start(async path => {
      if (path === statusPath) return status([check]);
      if (path === "/api/v1/checks/a") return jsonResponse({ ...check, ...probeSettings });
      if (path.includes("cursor=")) return older.promise;
      return expired ? historyPage([], null, 6) : historyPage([timeout(5)], "older");
    });
    await live.refresh();
    ui.get(".history-actions button").click();
    const rows = () => ui.main.querySelectorAll("[data-vigilo-history] tbody tr");
    if (order === "cached") {
      older.resolve(historyPage(saved([timeout(4)], 999)));
      await nextTurn();
      expect(rows()).toHaveLength(2);
    }
    expired = true;
    await live.refresh();
    if (order === "in flight") {
      older.resolve(historyPage(saved([timeout(4)], 999)));
      await nextTurn();
    }
    expect(rows()).toHaveLength(0);
    expect(ui.get(".check-detail").textContent).toContain("No results in the loaded history");
  });

  it.each(["cached", "in flight"])("keeps distinct identical probes across a refresh with %s history", async order => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const check = tcp("a");
    const older = Promise.withResolvers<Response>();
    const repeat = timeout(1);
    const head = { ...timeout(3), id: 3 };
    let samples = [head, { ...timeout(2), id: 2 }];
    const live = ui.start(async path => {
      if (path === statusPath) return status([check]);
      if (path === "/api/v1/checks/a") return jsonResponse({ ...check, ...probeSettings });
      if (path.includes("cursor=")) return older.promise;
      return historyPage(samples, "more");
    });
    await live.refresh();
    ui.get(".history-actions button").click();
    const finish = async () => {
      older.resolve(historyPage([{ ...repeat, id: 1 }]));
      await nextTurn();
    };
    if (order === "cached") await finish();
    samples = [{ ...repeat, id: 4 }, head];
    await live.refresh();
    if (order === "in flight") await finish();
    const rows = () => Array.from(ui.main.querySelectorAll<HTMLElement>("[data-vigilo-history] tbody tr"), row => row.dataset.owner);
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
    const batch = (start: number) => Array.from({ length: 100 }, (_, i) => ({
      // one new reading is indistinguishable from the old head except for its ID.
      ...timeout(start - i === 204 ? 103 : start - i), id: start - i,
    }));
    const older = Promise.withResolvers<Response>();
    let page: AbortSignal | null | undefined;
    let start = 103;
    const live = ui.start(async (path, options) => {
      if (path === statusPath) return status([check], 205);
      if (path === "/api/v1/checks/a") return jsonResponse({ ...check, ...probeSettings });
      if (path.endsWith("cursor=old")) {
        page = options.signal;
        return older.promise;
      }
      if (path.endsWith("cursor=new")) return historyPage(batch(104), "more");
      return historyPage(batch(start), start === 103 ? "old" : start === 204 ? "new" : "middle");
    });
    await live.refresh();
    const rows = () => ui.main.querySelectorAll("[data-vigilo-history] tbody tr");
    ui.get(".history-actions button").click();
    if (order === "cached") {
      older.resolve(historyPage(saved([timeout(3)], 3)));
      await nextTurn();
      expect(rows()).toHaveLength(101);
    }
    if (order === "two polls") {
      // an overlapping refresh can still use the page being loaded.
      start = 153;
      await live.refresh();
      expect(page?.aborted).toBe(false);
    }
    // 101 new results have pushed 104 off the first page, leaving a gap.
    start = 204;
    await live.refresh();
    if (order !== "cached") expect(page?.aborted).toBe(true);
    expect(rows()).toHaveLength(100);
    await clickAndWait(ui.get(".history-actions button"));
    expect(rows()).toHaveLength(200);
    if (order !== "cached") {
      older.resolve(forbidden());
      await nextTurn();
      expect(ui.live.textContent).toContain("Live");
      expect(rows()).toHaveLength(200);
    }
  });

  it("discards an old cursor when the retention window widens in flight", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const check = tcp("a");
    const older = Promise.withResolvers<Response>();
    let corrected = false;
    const live = ui.start(async path => {
      if (path === statusPath) return status([check]);
      if (path === "/api/v1/checks/a") return jsonResponse({ ...check, ...probeSettings });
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

  it("restarts from the latest cursor after expiry shrinks a full panel", () => {
    const detail = { ...tcp("a"), ...probeSettings } satisfies CheckDetail;
    const samples = Array.from({ length: 500 }, (_, i) => ({ ...timeout(510 - i), id: 500 - i }));
    // the last page may have been truncated. a delayed observation expires before its neighbors.
    samples[350] = { ...timeout(1), id: 150 };
    const full = { kind: "paged", detail, samples, cursor: null, id: "a", cutoff: 0 } as const;
    const first = { samples: samples.slice(0, 100), next_cursor: "new", retained_since_ms: 0 };
    expect(refreshSelection(full, full, detail, first)).toEqual(full);
    const refreshed = refreshSelection(full, full, detail, { ...first, retained_since_ms: 2 });
    expect(refreshed).toMatchObject({ kind: "latest", samples: first.samples, cursor: "new", cutoff: 2 });
  });

  it.each(["first", "older"])("honors the cutoff if the %s page arrives last", async last => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=a");
    const check = tcp("a");
    const older = Promise.withResolvers<Response>();
    const first = Promise.withResolvers<Response>();
    let overlap = false;
    let cutoff = 1;
    const live = ui.start(async path => {
      if (path === statusPath) return status([check]);
      if (path === "/api/v1/checks/a") return jsonResponse({ ...check, ...probeSettings });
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
    const live = ui.start(async (path, options) => {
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
    const live = ui.start(async path => {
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
    expect(ui.main.textContent).toBe("Checks");
  });

  it("validates labels and links in both summaries and details", () => {
    const id = "a".repeat(129);
    const probe = { ...tcp(id), ...probeSettings, timeout_ms: 2 };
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
    using ui = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=web");
    const latest = { source: "server", checked_at_ms: 2, duration_ms: 1, outcome: "down", reason: "connect", status_code: null };
    const web = { ...tcp("web", "Website"), latest };
    const runner = { ...web, id: "runner", name: "Runner", kind: "reported", latest: null };
    const dns = { ...web, id: "dns", name: "DNS" };
    const guest = { runner: "runner", source: "host", expected: "expected-running", name: "App.1",
      services: ["web"], state: "running", observed_at_ms: 1 };
    let patch = {};
    let checks = [dns, runner, web];
    const live = ui.start(async input => {
      if (input === statusPath) return status(checks);
      if (input === "/api/v1/checks/web") return jsonResponse({
        ...web, ...probeSettings, guest: { ...guest, ...patch },
        latest: { ...latest, tls_expires_at_ms: null, result: null, detail: "refused" },
      });
      return historyPage();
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
    patch = { services: ["dns", "web"] };
    await live.refresh();
    const selected = document.getSelection()!;
    selected.selectAllChildren(ui.get('[data-check="dns"] + span', panel()));
    expect(selected.toString()).toBe("Down");
    patch = { services: ["dns", "web"], observed_at_ms: 2 };
    await live.refresh();
    expect(selected.toString()).toBe("Down");
    expect(panel().querySelector('[data-check="dns"] + span')!.contains(selected.anchorNode)).toBe(true);
    patch = {};
    await live.refresh();
    expect(panel().querySelector('[data-check="dns"]')).toBeNull();
    expect(panel().textContent).toContain("Website Down");
    expect(selected.toString()).toBe("");
    expect(link().getAttribute("href")).toBe("/checks?check=runner");
    const filter = ui.get<HTMLInputElement>("#check-search");
    filter.value = "web site";
    filter.dispatchEvent(new Event("input"));
    expect(link().getAttribute("href")).toBe("/checks?check=runner&q=web+site");
    expect(panel().querySelectorAll("a")[1]?.getAttribute("href")).toBe("/checks?check=web&q=web+site");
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

  it("keeps the focused group and detail when a refresh has malformed metadata or evidence", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?check=db");
    const latest = { source: "server", checked_at_ms: 1, duration_ms: 2, outcome: "down", reason: "timeout", status_code: null };
    const probe = { ...tcp("db", "DB"), group: "Hosts", latest };
    let metadata = {};
    const http = { ...probe, ...probeSettings, kind: "http", follow_redirects: false, latest: null };
    expect(isDetail(http)).toBe(true);
    let detail: string | typeof http = "";
    const live = ui.start(async input => {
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
    const select = ui.get<HTMLSelectElement>("#check-group-filter");
    select.value = "group:Hosts";
    select.dispatchEvent(new Event("change"));
    select.focus();
    for ([metadata, detail] of [
      [{}, http],
      [{ group: "" }, "timeout"], [{ group: "g".repeat(65) }, "timeout"], [{ link: "" }, "timeout"],
      ...invalidDiagnostics.map(message => [{}, message] as const),
    ] as const) {
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.querySelector(".check-detail")).toBe(panel);
      expect(select.hidden).toBe(false);
      expect(document.activeElement).toBe(select);
      expect(select.value).toBe("group:Hosts");
    }
    metadata = { group: null };
    detail = "probe timed out";
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(select.hidden).toBe(true);
  });

  it("searches for retained incident checks without fetching removed detail", async () => {
    using ui = createDomHarness("checks", "http://localhost/checks?q=backup");
    const check = tcp("backup", "Backup");
    const other = tcp("other", "Other");
    const requests: string[] = [];
    let checks = [check, other];
    const live = ui.start(async path => {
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
    const live = ui.start(async input => {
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
    let history: Sample[] = [latest];
    let mismatch: Record<string, unknown> = {};
    const live = ui.start(async (input) => {
      const path = new URL(input, window.location.href).pathname;
      if (input === statusPath) return status([check], now, { ...server, started_at_ms: now, uptime_ms: 0 });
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
    expect(panel.querySelector(".detail-grid")?.textContent).not.toContain("Duration");
    expect(panel.querySelector("tbody")?.textContent).not.toContain("0 ms");
    expect(ui.main.querySelector('tr[data-check-id="backup"]')?.textContent).not.toContain("0 ms");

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
      result: { ...result, observed_at_ms: now - 1, run_id: "previous", outcome: "success" } }];
    await live.refresh();
    const pending = ui.get(".check-detail");
    expect(pending.querySelector(".detail-badges")?.textContent).toContain("Pending");
    expect(pending.querySelector(".check-detail > .detail-grid")?.textContent).not.toContain("Latest check");
    expect(pending.querySelector("tbody")?.textContent).toContain("Up");

    const skipped: Sample = { ...latest, outcome: "skipped", reason: null, detail: "run 2", checked_at_ms: now + 1,
      result: { ...result, outcome: "skipped", run_id: "2", observed_at_ms: now + 1 } };
    check = { ...check, latest: skipped };
    history = [skipped, ...history];
    await live.refresh();
    const updated = ui.get(".check-detail");
    expect(updated.querySelector(".detail-badges")?.textContent).toContain("Skipped");
    expect(updated.querySelector(".diag-callout")).toBeNull();
    expect(updated.querySelector("tbody")?.textContent).toContain("Skipped");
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
    const live = ui.start(async input => {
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
    const live = ui.start(async input => {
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
    let samples: unknown[] = [first, file("a", 3)];
    let refresh: Promise<Response> | undefined;
    let page = Promise.withResolvers<Response>();
    const cursors: string[] = [];
    const live = ui.start(async input => {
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
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(rows()).toBe(0);
    const valid = historyFor("log");
    const fields = { next_cursor: null, retained_since_ms: 0 };
    expect(valid({ samples: saved(samples, 10), ...fields })).toBe(false);
    expect(valid({ samples: saved([first, file("a", 4, 2)], 10), ...fields })).toBe(false);
    expect(valid({ samples: saved([file("a", afterRetention)], 10), ...fields })).toBe(true);
    samples = [first, retry, file("b", 4)];
    expect(valid({ samples: saved(samples, 10), ...fields })).toBe(true);
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(rows()).toBe(2);

    // the poll finishes first. the requested page must agree with both snapshots.
    more();
    latest = file("a", afterRetention);
    samples = [latest];
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    page.resolve(historyPage([file("a", 4, 2)]));
    await nextTurn();
    expect(ui.get(".history-actions [role=alert]").textContent).toContain("Could not load older results.");
    expect(rows()).toBe(1);
    page = Promise.withResolvers<Response>();
    more();
    latest = file("c", afterRetention + 1);
    samples = [latest];
    await live.refresh();
    page.resolve(historyPage([file("c", afterRetention + 1, 2)]));
    await nextTurn();
    expect(ui.get(".history-actions [role=alert]").textContent).toContain("Could not load older results.");
    expect(rows()).toBe(1);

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
    const live = ui.start(async path => {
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
});
