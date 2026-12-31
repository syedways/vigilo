// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { initAgents } from "../../web/agents";
import { initChecks } from "../../web/checks";
import { initDashboard } from "../../web/dashboard";
import { initIncidents } from "../../web/incidents";
import { initResources } from "../../web/resources";
import { bindInitialHandle, installRouter, setMonitorAllowed } from "../../web/router";
import { initSources } from "../../web/sources";
import type { FetchPage } from "../../web/connection";
import { emptyIncidents, get, jsonResponse, nextTurn, overviewPath, ready, readinessPath, server, statusPath } from "./fixtures";

function mountShell(href = "http://127.0.0.1:8080/") {
  window.happyDOM.setURL(href);
  document.head.replaceChildren();
  document.body.innerHTML = `
    <header id="top">
      <nav aria-label="Main">
        <a href="/" aria-current="page">Overview</a>
        <a href="/checks">Checks</a>
        <a href="/resources">Resources</a>
        <a href="/incidents">Incidents</a>
        <a href="/sources">Sources</a>
        <a href="/agents">Agents</a>
      </nav>
      <div class="live-bar flow" data-vigilo-live></div>
      <button type="button" class="theme" aria-label="Dark theme" hidden></button>
    </header>
    <div class="page-title wrap" data-page="Overview">
      <div class="crumb" hidden><a>Overview</a> / Details</div>
      <h1>Overview</h1>
      <p>Server overview</p>
    </div>
    <div data-vigilo-announce></div>
    <div data-vigilo-banner hidden></div>
    <main id="main-content" class="wrap stack" tabindex="-1" data-vigilo-page="overview">
      <section data-vigilo-monitor></section>
      <div data-vigilo-overview></div>
    </main>`;
}

const modules: Record<string, Record<string, unknown>> = {
  "/assets/app.js": { initDashboard },
  "/assets/checks.js": { initChecks },
  "/assets/resources.js": { initResources },
  "/assets/incidents.js": { initIncidents },
  "/assets/sources.js": { initSources },
  "/assets/agents.js": { initAgents },
};

const statusBody = {
  captured_at_ms: 1700000100000,
  server,
  checks: [{ id: "api", name: "Edge API", kind: "http", group: null, link: null, stale: false, latest: null }],
  agents: [{ name: "archive", last_contact_ms: null, online: false }],
};

function apiFetch(overrides: Record<string, () => Promise<Response> | Response> = {}): FetchPage {
  return async (path) => {
    const custom = overrides[path];
    if (custom) return custom();
    if (path === statusPath) return jsonResponse(statusBody);
    if (path === overviewPath) return jsonResponse(emptyIncidents);
    if (path === readinessPath) return jsonResponse(ready);
    if (path === "/api/v1/agents") return jsonResponse({ captured_at_ms: 1700000100000, agents: statusBody.agents });
    if (path === "/api/v1/sources") return jsonResponse({ sources: [] });
    if (path === "/api/v1/resources") return jsonResponse({ captured_at_ms: 1700000100000, resources: [] });
    return new Response("not found", { status: 404 });
  };
}

describe("Shell router", () => {
  it("keeps the current page visible until target data validates, then swaps atomically without Connecting flash", async () => {
    mountShell();
    const pendingAgents = Promise.withResolvers<Response>();
    const fetchFn = apiFetch({ "/api/v1/agents": () => pendingAgents.promise });
    const router = installRouter(document, {
      fetchFn,
      importModule: async (url) => modules[url] ?? Promise.reject(new Error(url)),
      skipStyles: true,
    });
    setMonitorAllowed(document, true);
    const initial = initDashboard(document, fetchFn);
    if (!initial || !router) throw new Error("failed to start overview");
    bindInitialHandle(document, initial);
    try {
      await nextTurn();
      expect(get("main").dataset.vigiloPage).toBe("overview");
      expect(get("[data-vigilo-live]").dataset.state).toBe("live");
      expect(get("main").textContent).toContain("Edge API");

      const agentsLink = get<HTMLAnchorElement>('header nav a[href="/agents"]');
      agentsLink.click();
      await nextTurn();
      // While Agents is still fetching, Overview remains mounted and inert with no skeleton flash.
      expect(get("main").dataset.vigiloPage).toBe("overview");
      expect(get("main").textContent).toContain("Edge API");
      expect(get("main").getAttribute("aria-busy")).toBe("true");
      expect(get("[data-vigilo-live]").dataset.state).toBe("live");
      expect(window.location.pathname).toBe("/");

      pendingAgents.resolve(jsonResponse({ captured_at_ms: 1700000100000, agents: statusBody.agents }));
      await nextTurn();
      expect(window.location.pathname).toBe("/agents");
      expect(get("main").dataset.vigiloPage).toBe("agents");
      expect(get("main").textContent).toContain("archive");
      expect(get("h1").textContent).toBe("Agents");
      expect(document.title).toBe("Agents (Vigilo)");
      expect(agentsLink.getAttribute("aria-current")).toBe("page");
      expect(get('header nav a[href="/"]').hasAttribute("aria-current")).toBe(false);
      expect(get("[data-vigilo-live]").dataset.state).toBe("live");
      expect(get("[data-vigilo-live]").textContent).not.toContain("Connecting");

      // Back navigates smoothly back to Overview without leaving Agents stuck.
      window.history.replaceState(null, "", "/");
      window.dispatchEvent(new PopStateEvent("popstate"));
      await nextTurn();
      expect(get("main").dataset.vigiloPage).toBe("overview");
      expect(get("main").textContent).toContain("Edge API");
      expect(get("h1").textContent).toBe("Overview");
      expect(get('header nav a[href="/"]').getAttribute("aria-current")).toBe("page");
    } finally {
      router.destroy();
      initial.destroy();
      document.head.replaceChildren();
      document.body.replaceChildren();
    }
  });

  it("keeps the current page usable if target navigation fails and cancels superseded transitions", async () => {
    mountShell();
    const slowSources = Promise.withResolvers<Response>();
    let failResources = true;
    const fetchFn = apiFetch({
      "/api/v1/sources": () => slowSources.promise,
      "/api/v1/resources": () => (failResources ? new Response("unavailable", { status: 503 }) : jsonResponse({ captured_at_ms: 1700000100000, resources: [] })),
    });
    const router = installRouter(document, {
      fetchFn,
      importModule: async (url) => modules[url] ?? Promise.reject(new Error(url)),
      skipStyles: true,
    });
    const initial = initDashboard(document, fetchFn);
    if (!initial || !router) throw new Error("failed to start overview");
    bindInitialHandle(document, initial);
    try {
      await nextTurn();
      // Failed navigation keeps Overview intact and surfaces an error banner.
      get<HTMLAnchorElement>('header nav a[href="/resources"]').click();
      await nextTurn();
      expect(get("main").dataset.vigiloPage).toBe("overview");
      expect(get("main").getAttribute("aria-busy")).toBeNull();
      expect(window.location.pathname).toBe("/");
      expect(get("[data-vigilo-banner]").hidden).toBe(false);
      expect(get("[data-vigilo-banner]").textContent).toContain("Couldn’t load Resources");

      // Rapid tab switch supersedes the slower first click.
      failResources = false;
      get<HTMLAnchorElement>('header nav a[href="/sources"]').click();
      await nextTurn();
      get<HTMLAnchorElement>('header nav a[href="/agents"]').click();
      await nextTurn();
      slowSources.resolve(jsonResponse({ sources: [] }));
      await nextTurn();
      expect(window.location.pathname).toBe("/agents");
      expect(get("main").dataset.vigiloPage).toBe("agents");
      expect(get("h1").textContent).toBe("Agents");
    } finally {
      router.destroy();
      initial.destroy();
      document.head.replaceChildren();
      document.body.replaceChildren();
    }
  });

  it("clears protected content immediately when a cross-page navigation loses authorization", async () => {
    mountShell();
    const fetchFn = apiFetch({
      "/api/v1/agents": () => new Response("unauthorized", { status: 401 }),
    });
    const router = installRouter(document, {
      fetchFn,
      importModule: async (url) => modules[url] ?? Promise.reject(new Error(url)),
      skipStyles: true,
    });
    const initial = initDashboard(document, fetchFn);
    if (!initial || !router) throw new Error("failed to start overview");
    bindInitialHandle(document, initial);
    try {
      await nextTurn();
      expect(get("main").textContent).toContain("Edge API");
      get<HTMLAnchorElement>('header nav a[href="/agents"]').click();
      await nextTurn();
      expect(window.location.pathname).toBe("/agents");
      expect(get("main").childNodes).toHaveLength(0);
      expect(get("[data-vigilo-live]").dataset.state).toBe("unauthorized");
    } finally {
      router.destroy();
      initial.destroy();
      document.head.replaceChildren();
      document.body.replaceChildren();
    }
  });

  it("ignores modified clicks and external links", async () => {
    mountShell();
    const fetchFn = apiFetch();
    const imported: string[] = [];
    const router = installRouter(document, {
      fetchFn,
      importModule: async (url) => {
        imported.push(url);
        return modules[url] ?? Promise.reject(new Error(url));
      },
      skipStyles: true,
    });
    const initial = initDashboard(document, fetchFn);
    if (!initial || !router) throw new Error("failed to start overview");
    bindInitialHandle(document, initial);
    try {
      await nextTurn();
      const agents = get<HTMLAnchorElement>('header nav a[href="/agents"]');
      const modified = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
      agents.dispatchEvent(modified);
      expect(modified.defaultPrevented).toBe(false);
      await nextTurn();
      expect(imported).toEqual([]);
      expect(get("main").dataset.vigiloPage).toBe("overview");
    } finally {
      router.destroy();
      initial.destroy();
      document.head.replaceChildren();
      document.body.replaceChildren();
    }
  });
});
