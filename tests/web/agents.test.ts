// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { initAgents } from "../../web/agents";
import type { AgentInfo } from "../../web/model";
import { createDomHarness, jsonResponse, server, statusPath } from "./fixtures";

describe("Agents dashboard", () => {
  it("prioritizes newly offline agents and flags additional exceptions", async () => {
    const ui = createDomHarness("agents");
    const agents: AgentInfo[] = Array.from({ length: 11 }, (_, i) => ({ name: "host-" + (10 + i), last_contact_ms: 1, online: true }));
    const live = initAgents(document, async () => jsonResponse({ captured_at_ms: 2001, checks: [], agents, server }))!;
    try {
      await live.refresh();
      const last = () => ui.main.querySelector<HTMLElement>('[data-agent-name="host-20"]')!;
      expect(last().hidden).toBe(true);
      const stamp = ui.main.querySelector<HTMLElement>('[data-agent-name="host-19"] summary')!;
      stamp.focus();
      await live.refresh();
      expect(document.activeElement).toBe(stamp);
      agents[9].online = false;
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(ui.main.querySelector("[data-agent-name]")?.getAttribute("data-agent-name")).toBe("host-19");
      expect(document.activeElement).toBe(stamp);
      agents[9].online = true;
      agents[10] = { name: "host-20", online: false, last_contact_ms: null };
      await live.refresh();
      expect(stamp.closest("tr")!.hidden).toBe(true);
      expect(document.activeElement).toBe(ui.main.querySelector(".show-more"));
      const first = ui.main.querySelector<HTMLElement>('[data-agent-name="host-10"]')!;
      first.querySelector("summary")!.focus();
      agents[0] = { name: "host-10", online: false, last_contact_ms: null };
      await live.refresh();
      expect(last().hidden).toBe(false);
      expect(document.activeElement).toBe(first);
      for (const agent of agents) Object.assign(agent, { online: false, last_contact_ms: null });
      await live.refresh();
      expect(ui.main.querySelector(".show-more")?.textContent).toContain("attention");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("restores shared agent filters and searches beyond the first ten rows", async () => {
    const ui = createDomHarness("agents", "http://127.0.0.1:8080/agents?q=host&status=online");
    const agents = Array.from({ length: 12 }, (_, i) => ({
      name: "host-" + (10 + i), last_contact_ms: i ? 1 : null, online: i > 0,
    }));
    const live = initAgents(document, async () => jsonResponse({ captured_at_ms: 3, checks: [], agents, server }))!;
    try {
      await live.refresh();
      const search = ui.main.querySelector<HTMLInputElement>("#agent-search")!;
      expect(search.value).toBe("host");
      expect(ui.main.querySelector("[aria-pressed=true]")?.textContent).toBe("Online");
      expect(ui.main.querySelectorAll("tbody tr:not([hidden])")).toHaveLength(10);
      expect(ui.main.querySelector('[data-agent-name="host-10"]')).toBeNull();
      const more = ui.main.querySelector<HTMLButtonElement>(".show-more")!;
      more.focus();
      more.click();
      await live.refresh();
      expect(document.activeElement?.textContent).toBe("Show less");
      expect(ui.main.querySelectorAll("tbody tr:not([hidden])")).toHaveLength(11);
      search.focus();
      search.value = "host-21";
      search.dispatchEvent(new Event("input"));
      expect(ui.main.querySelector("tbody th")?.textContent).toBe("host-21");
      expect(ui.main.querySelector(".show-more")).toBeNull();
      expect(window.location.search).toBe("?q=host-21&status=online");
      ui.triggerPopState("/agents");
      expect(ui.main.querySelectorAll("tbody tr")).toHaveLength(12);
      ui.triggerPopState("/agents?q=host-21&status=online#main-content");
      expect(ui.main.querySelector<HTMLInputElement>("#agent-search")!.value).toBe("host-21");
      expect(ui.main.querySelector("[aria-pressed=true]")?.textContent).toBe("Online");
      expect(ui.main.querySelectorAll("tbody tr")).toHaveLength(1);
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  it("preserves agent filters and focus, rejects invalid refreshes and stops on lost access", async () => {
    const ui = createDomHarness("agents");
    const online = { name: "storage", last_contact_ms: 1, online: true };
    let agents = [{ name: "backup", last_contact_ms: null, online: false }, online];
    let denied = false;
    let calls = 0;
    const handle = initAgents(document, async (path, options) => {
      expect(path).toBe(statusPath);
      expect(options?.credentials).toBe("same-origin");
      calls++;
      return denied ? new Response(null, { status: 403 }) : jsonResponse({ captured_at_ms: 3, checks: [], agents, server });
    })!;
    try {
      await handle.refresh();
      expect(ui.main.querySelectorAll("tbody tr")).toHaveLength(2);
      const row = () => ui.main.querySelector<HTMLElement>('[data-agent-name="storage"]')!;
      const search = ui.main.querySelector<HTMLInputElement>("#agent-search")!;
      search.value = "sto";
      search.dispatchEvent(new Event("input"));
      expect(ui.main.querySelectorAll("tbody tr")).toHaveLength(1);
      row().focus();
      await handle.refresh();
      expect(document.activeElement).toBe(row());
      expect(search.value).toBe("sto");
      expect(window.location.search).toBe("?q=sto");
      agents = [online, online];
      await handle.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(document.activeElement).toBe(row());
      agents = [];
      await handle.refresh();
      expect(document.activeElement).toBe(search);
      agents = [online];
      await handle.refresh();
      expect(row()).not.toBeNull();
      denied = true;
      await handle.refresh();
      expect(ui.main.textContent).not.toContain("storage");
      const stopped = calls;
      await handle.refresh();
      expect(calls).toBe(stopped);
    } finally {
      handle.destroy();
      ui.restoreGlobal();
    }
  });

});
