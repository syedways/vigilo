// @vitest-environment happy-dom
import { describe, expect, it, jest } from "bun:test";
import { initAgents } from "../../web/agents";
import { initChecks } from "../../web/checks";
import { initDashboard } from "../../web/dashboard";
import { initIncidents } from "../../web/incidents";
import { initResources } from "../../web/resources";
import { bindInitialHandle, bootPage, installRouter, setMonitorAllowed } from "../../web/router";
import { initSources } from "../../web/sources";
import { localTime } from "../../web/time";
import type { FetchPage } from "../../web/connection";
import { createDomHarness, emptyIncidents, forbidden, get, jsonResponse, nextTurn, overviewPath, ready, readinessPath, server, statusPath } from "./fixtures";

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
        <a href="/reporting/sources" data-reporting>Reporting</a>
      </nav>
      <div class="live-bar flow" data-vigilo-live></div>
      <button type="button" class="theme" aria-label="Dark theme" hidden></button>
    <div class="page-title wrap" data-page="Overview">
      <nav aria-label="Reporting" hidden>
        <a href="/reporting/sources">Source reports</a>
        <a href="/reporting/agents">Agent check-ins</a>
      </nav>
      <div class="crumb" hidden><a>Overview</a> / Details</div>
      <h1>Overview</h1>
      <p role="status"></p>
    </div>
    </header>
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
  agents: [{ name: "archive", offline_after_ms: 90_000, last_contact_ms: null, online: false }],
};

function apiFetch(overrides: Record<string, () => Promise<Response> | Response> = {}): FetchPage {
  return async (path) => {
    const custom = overrides[path];
    if (custom) return custom();
    if (path === statusPath) return jsonResponse(statusBody);
    if (path === overviewPath || path === "/api/v1/incidents?state=firing&limit=100") return jsonResponse(emptyIncidents);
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

      const agentsLink = get<HTMLAnchorElement>('header nav a[href="/reporting/agents"]');
      get('main a[href="/reporting/agents"]').click();
      await nextTurn();
      // While Agents is still fetching, Overview remains mounted and inert with no skeleton flash.
      expect(get("main").dataset.vigiloPage).toBe("overview");
      expect(get("main").textContent).toContain("Edge API");
      expect(get("main").getAttribute("aria-busy")).toBe("true");
      expect(get("[data-vigilo-live]").dataset.state).toBe("live");
      expect(window.location.pathname).toBe("/");

      pendingAgents.resolve(jsonResponse({ captured_at_ms: 1700000100000, agents: statusBody.agents }));
      await nextTurn();
      expect(window.location.pathname).toBe("/reporting/agents");
      expect(get("main").dataset.vigiloPage).toBe("agents");
      expect(get("main").textContent).toContain("archive");
      expect(document.title).toBe("Agent check-ins (Vigilo)");
      expect(get(".crumb a").textContent).toBe("Reporting");
      expect(get(".page-title [role=status]").textContent).toBe("1 agent");
      expect(agentsLink.getAttribute("aria-current")).toBe("page");
      expect(agentsLink.closest("nav")!.hidden).toBe(false);
      expect(get("[data-reporting]").getAttribute("aria-current")).toBe("true");
      expect(get("h1").textContent).toBe("Reporting");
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
      expect(agentsLink.closest("nav")!.hidden).toBe(true);
      expect(get(".page-title [role=status]").textContent).toBe("");
      expect(get("[data-reporting]").hasAttribute("aria-current")).toBe(false);
    } finally {
      router.destroy();
      initial.destroy();
      document.head.replaceChildren();
      document.body.replaceChildren();
    }
  });

  it("commits inventory before diagnostics settle and keeps polling it through a Monitor timeout", async () => {
    mountShell();
    const pending = Promise.withResolvers<Response>();
    let slow = false;
    let probes = 0;
    let polls = 0;
    const fetchFn = apiFetch({
      [statusPath]: () => {
        polls++;
        return jsonResponse(statusBody);
      },
      [readinessPath]: () => {
        probes++;
        return slow ? pending.promise : jsonResponse(ready);
      },
      "/api/v1/resources": () => new Response(null, { status: 503 }),
    });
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
      get('main a[href="/reporting/agents"]').click();
      await nextTurn();
      expect(get("main").dataset.vigiloPage).toBe("agents");
      jest.useFakeTimers({ now: statusBody.captured_at_ms });
      slow = true;
      get('header nav a[href="/"]').click();
      await jest.advanceTimersByTimeAsync(0);
      expect(get("main").dataset.vigiloPage).toBe("overview");
      expect(get("main").textContent).toContain("Edge API");
      const live = get("[data-vigilo-live]");
      expect(live.dataset.state).toBe("partial");
      expect(get(".pill", live).title).toBe("Updated " + localTime(statusBody.captured_at_ms));
      const banner = get("[data-vigilo-banner]");
      expect(banner.textContent).toContain("Monitor diagnostics");
      expect(banner.textContent).not.toContain("Last updated");
      await jest.advanceTimersByTimeAsync(25_000);
      expect(polls).toBe(7);
      expect(probes).toBe(2);
      expect(get(".pill", live).title).toBe("Updated " + localTime(statusBody.captured_at_ms + 25_000));
      await jest.advanceTimersByTimeAsync(5_000);
      expect(live.dataset.state).toBe("partial");
      get('header nav a[href="/resources"]').click();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(banner.textContent).toContain("Couldn’t load Resources");
      expect(banner.textContent).toContain("Monitor diagnostics");
      const announce = get("[data-vigilo-announce]");
      expect(announce.textContent).toBe(banner.textContent);
      const pause = get("button", live);
      pause.click();
      expect(announce.textContent).toContain("Live updates paused.");
      pause.click();
      expect(announce.textContent).toContain("Live updates resumed.");
      expect(banner.textContent).toContain("Couldn’t load Resources");
      slow = false;
      get("button + button", live).click();
      await jest.advanceTimersByTimeAsync(0);
      expect(live.dataset.state).toBe("live");
      expect(banner.hidden).toBe(true);
    } finally {
      router.destroy();
      initial.destroy();
      jest.useRealTimers();
      document.head.replaceChildren();
      document.body.replaceChildren();
    }
  });

  it.each([200, 403])("keeps the current page usable after failure and ignores a superseded %i", async status => {
    mountShell();
    const slowAgents = Promise.withResolvers<Response>();
    let failResources = true;
    const fetchFn = apiFetch({
      "/api/v1/agents": () => slowAgents.promise,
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
      const announce = get("[data-vigilo-announce]");
      expect(announce.textContent).toContain("Couldn’t load Resources");

      // Rapid tab switch supersedes the slower first click.
      failResources = false;
      get<HTMLAnchorElement>('main a[href="/reporting/agents"]').click();
      await nextTurn();
      get("[data-reporting]").click();
      await nextTurn();
      slowAgents.resolve(jsonResponse({ captured_at_ms: 1700000100000, agents: statusBody.agents }, status));
      await nextTurn();
      expect(window.location.pathname).toBe("/reporting/sources");
      expect(get("main").dataset.vigiloPage).toBe("sources");
      expect(get("h1").textContent).toBe("Reporting");
      expect(get("[data-vigilo-banner]").hidden).toBe(true);
      expect(announce.textContent).toBe("");
      expect(get("main").textContent).toContain("No sources configured.");
      expect(get("[data-vigilo-live]").dataset.state).toBe("live");

      get<HTMLAnchorElement>('header nav a[href="/resources"]').click();
      await nextTurn();
      expect(get("main").dataset.vigiloPage).toBe("resources");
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
    const requests: string[] = [];
    const router = installRouter(document, {
      fetchFn(path, options) {
        requests.push(path);
        return fetchFn(path, options);
      },
      importModule: async (url) => modules[url] ?? Promise.reject(new Error(url)),
      skipStyles: true,
    });
    const initial = initDashboard(document, fetchFn);
    if (!initial || !router) throw new Error("failed to start overview");
    bindInitialHandle(document, initial);
    try {
      await nextTurn();
      expect(get("main").textContent).toContain("Edge API");
      get<HTMLAnchorElement>('main a[href="/reporting/agents"]').click();
      await nextTurn();
      expect(window.location.pathname).toBe("/reporting/agents");
      expect(get("main").childNodes).toHaveLength(0);
      expect(get("[data-vigilo-live]").dataset.state).toBe("unauthorized");

      // returning to Overview in the same document must not restart polling.
      window.history.replaceState(null, "", "/");
      window.dispatchEvent(new PopStateEvent("popstate"));
      await nextTurn();
      expect(requests).toEqual(["/api/v1/agents"]);
      expect(get("main").childNodes).toHaveLength(0);
      expect(get("[data-vigilo-live]").dataset.state).toBe("unauthorized");
    } finally {
      router.destroy();
      initial.destroy();
      document.head.replaceChildren();
      document.body.replaceChildren();
    }
  });

  it("clears a newly loaded page when the open tab still has the earlier router", async () => {
    using ui = createDomHarness("agents", "http://127.0.0.1:8080/reporting/agents");
    // a page imported after an upgrade can only rely on the original teardown method.
    const key = Symbol.for("vigilo.router");
    let stopped = false;
    Reflect.set(window, key, { destroy() { stopped = true; } });
    try {
      const allowed = apiFetch();
      let denied = false;
      const live = ui.start(async (path, options) => denied ? forbidden() : allowed(path, options));
      await live.refresh();
      expect(ui.main.textContent).toContain("archive");
      denied = true;
      await live.refresh();
      expect(ui.main.childNodes).toHaveLength(0);
      expect(ui.live.dataset.state).toBe("unauthorized");
      expect(stopped).toBe(true);
    } finally {
      Reflect.deleteProperty(window, key);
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
      const agents = get<HTMLAnchorElement>('main a[href="/reporting/agents"]');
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

  it("cancels pending cross-page navigation and resumes polling on same-pathname clicks", async () => {
    mountShell("http://127.0.0.1:8080/checks?q=edge");
    const main = get("main");
    main.dataset.vigiloPage = "checks";
    main.innerHTML = "";
    const slowSources = Promise.withResolvers<Response>();
    let statusReads = 0;
    const fetchFn = apiFetch({
      [statusPath]: () => {
        statusReads++;
        return jsonResponse(statusBody);
      },
      "/api/v1/sources": () => slowSources.promise,
    });
    const router = installRouter(document, {
      fetchFn,
      importModule: async (url) => modules[url] ?? Promise.reject(new Error(url)),
      skipStyles: true,
    });
    const initial = initChecks(document, fetchFn);
    if (!initial || !router) throw new Error("failed to start checks");
    bindInitialHandle(document, initial);
    try {
      await nextTurn();
      const before = statusReads;
      // Start a slow cross-page navigation, then click the same-path tab with a different query.
      get<HTMLAnchorElement>('[data-reporting]').click();
      await nextTurn();
      expect(get("main").getAttribute("aria-busy")).toBe("true");
      get<HTMLAnchorElement>('header nav a[href="/checks"]').click();
      await nextTurn();
      expect(window.location.pathname).toBe("/checks");
      expect(window.location.search).toBe("");
      expect(get("main").getAttribute("aria-busy")).toBeNull();
      // Polling resumed and manual Refresh works (not stuck in navPaused).
      await initial.refresh();
      expect(statusReads).toBeGreaterThan(before);

      // Same-query click while a cross-page navigation is pending cancels it and stays on Checks.
      get<HTMLAnchorElement>('[data-reporting]').click();
      await nextTurn();
      get<HTMLAnchorElement>('header nav a[href="/checks"]').click();
      slowSources.resolve(jsonResponse({ sources: [] }));
      await nextTurn();
      expect(window.location.pathname).toBe("/checks");
      expect(get("main").dataset.vigiloPage).toBe("checks");
      expect(get("main").getAttribute("aria-busy")).toBeNull();
    } finally {
      router.destroy();
      initial.destroy();
      document.head.replaceChildren();
      document.body.replaceChildren();
    }
  });

  it("completes staged cross-page navigation if the tab becomes hidden mid-transition", async () => {
    mountShell();
    const pendingAgents = Promise.withResolvers<Response>();
    const fetchFn = apiFetch({ "/api/v1/agents": () => pendingAgents.promise });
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
      get<HTMLAnchorElement>('main a[href="/reporting/agents"]').click();
      // Hide tab while navigation is in flight; staged transition must still commit without deadlocking.
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      await nextTurn();
      pendingAgents.resolve(jsonResponse({ captured_at_ms: 1700000100000, agents: statusBody.agents }));
      await nextTurn();
      expect(window.location.pathname).toBe("/reporting/agents");
      expect(get("main").dataset.vigiloPage).toBe("agents");
      expect(get("main").getAttribute("aria-busy")).toBeNull();
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
      router.destroy();
      initial.destroy();
      document.head.replaceChildren();
      document.body.replaceChildren();
    }
  });

  for (const timing of ["before", "after"]) {
    it(`keeps a failed navigation ${timing} the deferred first frame and boots the original page`, async () => {
      mountShell();
      const main = get("main");
      const link = document.createElement("a");
      link.href = "/reporting/agents";
      link.textContent = "Agent check-ins";
      main.append(link);
      const failure = Promise.withResolvers<Response>();
      const fetchFn = apiFetch({ "/api/v1/agents": () => failure.promise });
      const originalQuery = document.querySelector.bind(document);
      const originalFrame = window.requestAnimationFrame.bind(window);
      const frame = Promise.withResolvers<FrameRequestCallback>();
      let booted = false;
      try {
        // Hold the server link until a navigation can start before the first frame.
        document.querySelector = ((selector: string) =>
          selector === "main a:active" ? link : originalQuery(selector)) as typeof document.querySelector;
        bootPage("overview", () => {
          booted = true;
          return initDashboard(document, fetchFn);
        });
        document.querySelector = originalQuery;
        const router = installRouter(document);
        if (!router) throw new Error("missing router");
        router.modules.set("agents", Promise.resolve({ initAgents: () => initAgents(document, fetchFn) }));
        router.styles.set("reports", Promise.resolve(document.createElement("link")));
        window.requestAnimationFrame = callback => {
          frame.resolve(callback);
          return 1;
        };
        window.dispatchEvent(new Event("pointerup"));
        window.requestAnimationFrame = originalFrame;
        const render = await frame.promise;
        await router.go(new URL(link.href), "push", link);
        if (timing === "after") render(0);
        expect(booted).toBe(false);
        failure.resolve(new Response(null, { status: 503 }));
        await nextTurn();
        expect(get("[data-vigilo-banner]").textContent).toContain("Couldn’t load Agent check-ins");
        if (timing === "before") render(0);
        await nextTurn();
        expect(booted).toBe(true);
        expect(get("main")).toBe(main);
        expect(get("[data-vigilo-live]").dataset.state).toBe("live");
        expect(get("[data-vigilo-banner]").hidden).toBe(false);
        expect(get("[data-vigilo-announce]").textContent).toContain("Couldn’t load Agent check-ins");
      } finally {
        document.querySelector = originalQuery;
        window.requestAnimationFrame = originalFrame;
        installRouter(document)?.destroy();
        document.head.replaceChildren();
        document.body.replaceChildren();
      }
    });
  }
});
