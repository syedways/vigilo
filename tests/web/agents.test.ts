// @vitest-environment happy-dom
import { describe, expect, it, onTestFinished, setSystemTime } from "bun:test";
import type { AgentInfo, AgentList } from "../../web/model";
import { createDomHarness, forbidden, jsonResponse } from "./fixtures";

function agentList(agents: AgentInfo[], captured_at_ms = 3) {
  return jsonResponse({ captured_at_ms, agents } satisfies AgentList);
}

describe("Agents dashboard", () => {
  it.each([["th", "tor"], ["td", "eve"]])("preserves a partial selection in the server-rendered %s label", async (cell, selected) => {
    using ui = createDomHarness("agents");
    ui.get(".table-scroll").innerHTML = '<table><tbody><tr data-owner="agent:storage"><th>storage</th><td>Never seen</td></tr></tbody></table>';
    const selection = ui.selectText(ui.get("tbody " + cell), 1, 4);
    const live = ui.start(async () => agentList([{ name: "storage", offline_after_ms: 2000, last_contact_ms: null, online: false }]));
    await live.refresh();
    expect(selection.toString()).toBe(selected);
    expect(ui.get("tbody " + cell).contains(selection.anchorNode)).toBe(true);
  });

  it("keeps registration focused when the inventory stays empty", async () => {
    using ui = createDomHarness("agents");
    const live = ui.start(async () => agentList([]));
    await live.refresh();
    const link = ui.get("a", ui.main);
    link.focus();
    await live.refresh();
    expect(document.activeElement).toBe(link);
  });

  it("preserves a selected heartbeat age through refresh until the next unselected tick", async () => {
    using ui = createDomHarness("agents");
    onTestFinished(() => setSystemTime());
    setSystemTime(60_000);
    const agent = { name: "nas", online: true, offline_after_ms: 90_000, last_contact_ms: 1000 };
    const live = ui.start(async () => agentList([agent], Date.now()));
    await live.refresh();
    const stamp = ui.get("tbody time");
    expect(stamp.textContent).toBe("59s ago");
    const selection = ui.selectText(stamp, 0, 2);
    expect(selection.toString()).toBe("59");
    setSystemTime(61_000);
    await live.refresh();
    expect(selection.toString()).toBe("59");
    expect(stamp.textContent).toBe("59s ago");
    selection.removeAllRanges();
    ui.setVisibility("visible");
    expect(stamp.textContent).toBe("1m ago");
  });

  it("keeps a selected name on reorder but drops a changed contact observation", async () => {
    using ui = createDomHarness("agents");
    const backup = { name: "backup", online: true, offline_after_ms: 2000, last_contact_ms: 3 };
    const storage = { name: "storage", online: true, offline_after_ms: 2000, last_contact_ms: 2 };
    let captured = 2000;
    const live = ui.start(async () => agentList([backup, storage], captured));
    await live.refresh();
    const search = ui.get("#agent-search");
    search.focus();
    const selection = document.getSelection()!;
    const row = () => ui.get('[data-agent-name="storage"]');
    selection.selectAllChildren(ui.get("th", row()));
    captured = 2003;
    storage.online = false;
    await live.refresh();
    expect(ui.get("[data-agent-name]")).toBe(row());
    expect(selection.toString()).toBe("storage");
    expect(row().contains(selection.anchorNode)).toBe(true);
    expect(document.activeElement).toBe(search);
    selection.selectAllChildren(ui.get("time", row()));
    expect(selection.toString()).not.toBe("");
    storage.last_contact_ms = captured;
    storage.online = true;
    await live.refresh();
    expect(selection.toString()).toBe("");
    expect(document.activeElement).toBe(search);
  });

  it("prioritizes newly offline agents and flags additional exceptions", async () => {
    using ui = createDomHarness("agents");
    const agents: AgentInfo[] = Array.from({ length: 11 }, (_, i) => ({ name: "host-" + (10 + i), offline_after_ms: 2000, last_contact_ms: 1, online: true }));
    const live = ui.start(async () => agentList(agents, 2001));
    await live.refresh();
    const last = () => ui.get('[data-agent-name="host-20"]');
    expect(last().hidden).toBe(true);
    const toggle = ui.get('[data-agent-name="host-19"] .row-toggle');
    toggle.focus();
    await live.refresh();
    expect(document.activeElement).toBe(toggle);
    const host19 = agents[9]!;
    host19.online = false;
    await live.refresh();
    expect(ui.live.textContent).toContain("Live");
    expect(ui.get("[data-agent-name]").dataset.agentName).toBe("host-19");
    const offline = ui.get('button[data-focus="offline"]');
    expect(offline.textContent).toBe("Offline 1");
    expect(offline.querySelector("[data-tone=bad]")?.textContent).toBe("1");
    expect(document.activeElement).toBe(toggle);
    host19.online = true;
    agents[10] = { name: "host-20", online: false, offline_after_ms: 2000, last_contact_ms: null };
    await live.refresh();
    expect(toggle.closest("tbody")!.hidden).toBe(false);
    expect(document.activeElement).toBe(toggle);
    const more = ui.get<HTMLButtonElement>(".show-more");
    expect(more.textContent).toBe("Show less");
    toggle.click();
    more.click();
    await live.refresh();
    expect(toggle.closest("tbody")!.hidden).toBe(true);
    expect(document.activeElement).toBe(more);
    const first = ui.get('[data-agent-name="host-10"]');
    ui.get(".row-toggle", first).focus();
    agents[0] = { name: "host-10", online: false, offline_after_ms: 2000, last_contact_ms: null };
    await live.refresh();
    expect(last().hidden).toBe(false);
    expect(document.activeElement).toBe(ui.get(".row-toggle", first));
    offline.focus();
    for (const agent of agents) Object.assign(agent, { online: false, last_contact_ms: null });
    await live.refresh();
    expect(document.activeElement).toBe(offline);
    expect(offline.textContent).toBe("Offline 0");
    expect(offline.querySelector("[data-tone=bad]")).toBeNull();
    expect(ui.main.querySelector(".show-more")?.textContent).toContain("attention");
  });

  it("surfaces lost contact ahead of a long list of never-seen agents", async () => {
    using ui = createDomHarness("agents");
    const pending = Array.from({ length: 32 }, (_, i) => ({
      name: "app-" + (10 + i), offline_after_ms: 90_000, last_contact_ms: null, online: false,
    }));
    const last = { name: "web", offline_after_ms: 90_000, last_contact_ms: 1000, online: false };
    const live = ui.start(async () => agentList([...pending, last], 95_000));
    await live.refresh();
    expect(ui.get("[data-agent-name]").dataset.agentName).toBe("web");
    expect(ui.get(".show-more").textContent).toContain("23 more");
    ui.get('button[data-focus="offline"]').click();
    expect(ui.main.querySelectorAll("[data-agent-name]")).toHaveLength(1);
    expect(ui.get("tbody time").getAttribute("datetime")).toBe(new Date(1000).toISOString());
  });

  it("keeps an exact machine link visible among similar names while respecting status", async () => {
    using ui = createDomHarness("agents");
    const nas = { name: "nas", online: true, offline_after_ms: 90_000, last_contact_ms: 1 };
    const others = Array.from({ length: 12 }, (_, i) => ({
      ...nas, name: "nas-" + (i + 10), online: false, last_contact_ms: null,
    }));
    const live = ui.start(async () => agentList([nas, ...others]));
    await live.refresh();
    const machine = () => ui.main.querySelector<HTMLElement>('[data-agent-name="nas"]');
    expect(machine()!.hasAttribute("data-unseen")).toBe(false);
    expect(ui.get('[data-agent-name="nas-10"]').hasAttribute("data-unseen")).toBe(true);
    expect(machine()!.hidden).toBe(true);
    ui.triggerPopState("/reporting/agents?q=NAS");
    expect(ui.get("[data-agent-name]")).toBe(machine()!);
    expect(machine()!.hidden).toBe(false);
    expect(ui.get(".toolbar > button").hidden).toBe(false);
    ui.triggerPopState("/reporting/agents?q=NAS&status=never_seen");
    expect(machine()).toBeNull();
  });

  it("restores shared agent filters and searches beyond the first ten rows", async () => {
    using ui = createDomHarness("agents", "http://127.0.0.1:8080/reporting/agents?q=host&status=online");
    const agents = Array.from({ length: 12 }, (_, i) => ({
      name: "host-" + (10 + i), offline_after_ms: 2000, last_contact_ms: i ? 1 : null, online: i > 0,
    }));
    const live = ui.start(async () => agentList(agents));
    await live.refresh();
    const search = ui.get<HTMLInputElement>("#agent-search");
    expect(search.value).toBe("host");
    expect(ui.main.querySelector("[aria-pressed=true]")?.textContent).toBe("Online 11");
    expect(ui.main.querySelectorAll("[data-agent-name]:not([hidden])")).toHaveLength(10);
    expect(ui.main.querySelector('[data-agent-name="host-10"]')).toBeNull();
    const more = ui.get<HTMLButtonElement>(".show-more");
    more.focus();
    more.click();
    await live.refresh();
    expect(document.activeElement?.textContent).toBe("Show less");
    expect(ui.main.querySelectorAll("[data-agent-name]:not([hidden])")).toHaveLength(11);
    search.focus();
    search.value = "host-21";
    search.dispatchEvent(new Event("input"));
    expect(ui.main.querySelector("tbody th")?.textContent).toBe("host-21");
    const labels = Array.from(ui.main.querySelectorAll(".filter-group button"), button => button.textContent);
    expect(labels).toEqual(["All 12", "Online 11", "Offline 0", "Never seen 1"]);
    expect(ui.main.querySelector(".show-more")).toBeNull();
    expect(window.location.search).toBe("?q=host-21&status=online");
    ui.triggerPopState("/reporting/agents");
    expect(ui.main.querySelectorAll("[data-agent-name]")).toHaveLength(12);
    ui.triggerPopState("/reporting/agents?q=host-21&status=online#main-content");
    expect(ui.get<HTMLInputElement>("#agent-search").value).toBe("host-21");
    expect(ui.main.querySelector("[aria-pressed=true]")?.textContent).toBe("Online 11");
    ui.get('button[data-focus="offline"]').click();
    expect(ui.main.querySelector("[data-agent-name]")).toBeNull();
    expect(ui.main.textContent).toContain("No agents match the active filter.");
    ui.get('button[data-focus="all"]').click();
    expect(ui.main.querySelectorAll("[data-agent-name]")).toHaveLength(1);
    expect(ui.get(".toolbar > button").hidden).toBe(false);
    ui.get('button[data-focus="online"]').click();
    const clear = ui.get<HTMLButtonElement>(".toolbar > button");
    expect(clear.hidden).toBe(false);
    clear.click();
    expect(clear.hidden).toBe(true);
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("#main-content");
    expect(ui.main.querySelectorAll("[data-agent-name]")).toHaveLength(12);
    expect(document.activeElement).toBe(ui.get("#agent-search"));
  });

  it("preserves agent filters and focus, rejects invalid refreshes and stops on lost access", async () => {
    using ui = createDomHarness("agents");
    const online = { name: "storage", offline_after_ms: 2000, last_contact_ms: 1, online: true };
    let agents = [{ name: "backup", offline_after_ms: 2000, last_contact_ms: null, online: false }, online];
    let denied = false;
    let calls = 0;
    const live = ui.start(async (path, options) => {
      expect(path).toBe("/api/v1/agents");
      expect(options.cache).toBe("no-store");
      expect(options.credentials).toBe("same-origin");
      calls++;
      return denied ? forbidden() : agentList(agents);
    });
    await live.refresh();
    expect(ui.main.querySelectorAll("[data-agent-name]")).toHaveLength(2);
    const row = () => ui.get('[data-agent-name="storage"] .row-toggle');
    const search = ui.get<HTMLInputElement>("#agent-search");
    search.value = "sto";
    search.dispatchEvent(new Event("input"));
    expect(ui.main.querySelectorAll("[data-agent-name]")).toHaveLength(1);
    row().focus();
    await live.refresh();
    expect(document.activeElement).toBe(row());
    expect(search.value).toBe("sto");
    expect(window.location.search).toBe("?q=sto");
    agents = [online, online];
    await live.refresh();
    expect(ui.live.textContent).toContain("Disconnected");
    expect(document.activeElement).toBe(row());
    agents = [];
    await live.refresh();
    expect(document.activeElement).toBe(search);
    agents = [online];
    await live.refresh();
    expect(ui.main.querySelector('[data-agent-name="storage"]')).not.toBeNull();
    denied = true;
    await live.refresh();
    expect(ui.main.textContent).not.toContain("storage");
    const stopped = calls;
    await live.refresh();
    expect(calls).toBe(stopped);
  });
});
