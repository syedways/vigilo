import type { FetchPage } from "./connection";
import { pageTitle } from "./shell";

export type PageId = "overview" | "checks" | "resources" | "incidents" | "sources" | "agents";

interface Route {
  readonly path: string;
  readonly page: PageId;
  readonly script: string;
  readonly init: string;
  readonly title: string;
  readonly styles: readonly string[];
}

const ROUTES: readonly Route[] = (
  [
    ["overview", "initDashboard", "Overview", "metrics inventory"],
    ["checks", "initChecks", "Checks", "inventory charts"],
    ["resources", "initResources", "Resources", "resources"],
    ["incidents", "initIncidents", "Incidents", "events"],
    ["sources", "initSources", "Source reports", "reports"],
    ["agents", "initAgents", "Agent check-ins", "reports"],
  ] as const
).map(([page, init, title, styles]) => ({
  path: page === "overview" ? "/" : page === "sources" || page === "agents" ? "/reporting/" + page : "/" + page,
  page,
  script: page === "overview" ? "app" : page,
  init,
  title,
  styles: styles.split(" "),
}));

const ROUTE_STYLES = new Set(ROUTES.flatMap((route) => route.styles));

export interface LiveHandle {
  destroy(): void;
}

export interface LiveControls {
  pauseForNav(): void;
  resumeAfterNav(error?: string): void;
  popstate(): void;
}

export interface LiveStage {
  readonly main: HTMLElement;
  styles?: string[];
  readonly url: URL;
  commit(activate: () => void): void;
  fail(): void;
  afterRender(): void;
  controls?: LiveControls | undefined;
  claimed?: boolean | undefined;
}

type PageInit = (doc?: Document, fetchFn?: FetchPage) => LiveHandle | undefined;

interface RouterState {
  pathname: string;
  version: string;
  seq: number;
  active?: LiveHandle | undefined;
  activeControls?: LiveControls | undefined;
  staging?: LiveStage | undefined;
  pending?: { cancel(): void; resumeBoot?: () => void } | undefined;
  initialError?: string;
  monitorAllowed?: boolean | undefined;
  prefetched: Set<PageId>;
  modules: Map<string, Promise<Record<string, unknown>>>;
  styles: Map<string, Promise<HTMLLinkElement>>;
  go(url: URL, mode: "push" | "pop", trigger?: Element | null): Promise<void>;
  destroy(scope?: "navigation"): void;
}

const ROUTER_KEY = Symbol.for("vigilo.router");

type WindowWithRouter = Window & { [ROUTER_KEY]?: RouterState };

function getRouter(doc: Document): RouterState | undefined {
  return (doc.defaultView as WindowWithRouter | null)?.[ROUTER_KEY];
}

export function routeFor(pathname: string, params?: URLSearchParams): Route | undefined {
  const route = ROUTES.find((route) => route.path === pathname);
  return route?.page === "checks" ? { ...route, styles: [params?.get("check") ? "charts" : "inventory"] } : route;
}

export function currentSearch(doc: Document): string {
  return getRouter(doc)?.staging?.url.search ?? doc.defaultView?.location.search ?? "";
}

export function currentHref(doc: Document): string {
  return getRouter(doc)?.staging?.url.href ?? doc.defaultView?.location.href ?? "http://localhost/";
}

export function stageMain(doc: Document, page: PageId): HTMLElement | null {
  const stage = getRouter(doc)?.staging;
  if (stage?.main.dataset.vigiloPage === page) return stage.main;
  return doc.querySelector<HTMLElement>(`main[data-vigilo-page="${page}"]`);
}

export function claimStage(doc: Document): LiveStage | undefined {
  const stage = getRouter(doc)?.staging;
  if (!stage || stage.claimed) return undefined;
  stage.claimed = true;
  return stage;
}

export function hasRouter(doc: Document): boolean {
  return Boolean(getRouter(doc));
}

// an open tab may import an updated page with an earlier router.
// its destroy method stops all activity, including navigation.
export function stopNavigation(doc: Document) {
  getRouter(doc)?.destroy("navigation");
}

export function setMonitorAllowed(doc: Document, allowed: boolean) {
  const router = getRouter(doc);
  if (router) router.monitorAllowed = allowed;
}

export function bindInitialHandle(doc: Document, handle: LiveHandle) {
  const router = getRouter(doc);
  if (router && !router.active) router.active = handle;
}

export function bindInitialControls(doc: Document, controls: LiveControls) {
  const router = getRouter(doc);
  if (router && !router.activeControls) router.activeControls = controls;
  return router?.initialError ?? "";
}

function assetVersion(doc: Document): string {
  const href = doc
    .querySelector<HTMLLinkElement>('link[rel="stylesheet"][href*="/assets/app.css?v="]')
    ?.getAttribute("href");
  return href ? (new URL(href, doc.defaultView?.location.href ?? "http://localhost/").searchParams.get("v") ?? "") : "";
}

function styleLinks(doc: Document): Map<string, HTMLLinkElement> {
  const found = new Map<string, HTMLLinkElement>();
  for (const link of doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const match = /^\/assets\/([a-z]+)\.css(?:\?|$)/.exec(link.getAttribute("href") ?? "");
    if (match && ROUTE_STYLES.has(match[1]!)) found.set(match[1]!, link);
  }
  return found;
}

function loadStyle(doc: Document, state: RouterState, name: string): Promise<HTMLLinkElement> {
  const cached = state.styles.get(name);
  if (cached) return cached;
  const existing = styleLinks(doc).get(name);
  if (existing) {
    const ready = Promise.resolve(existing);
    state.styles.set(name, ready);
    return ready;
  }
  const link = doc.createElement("link");
  link.rel = "stylesheet";
  link.media = "not all";
  link.href = `/assets/${name}.css` + (state.version ? `?v=${state.version}` : "");
  const promise = new Promise<HTMLLinkElement>((resolve, reject) => {
    link.addEventListener("load", () => resolve(link), { once: true });
    link.addEventListener(
      "error",
      () => {
        link.remove();
        state.styles.delete(name);
        reject(new Error(name));
      },
      { once: true },
    );
  });
  state.styles.set(name, promise);
  doc.head.append(link);
  return promise;
}

function activateStyles(doc: Document, styles: readonly string[]) {
  for (const [name, link] of styleLinks(doc)) link.media = styles.includes(name) ? "" : "not all";
}

// The URL predicts a Checks layout, but a confirmed removal resolves to the list.
// Delay switching sheets until the same commit that replaces the outgoing view.
export function prepareStyle(doc: Document, name: string) {
  const router = getRouter(doc);
  if (router?.version)
    return loadStyle(doc, router, name).then((link) => () => {
      if (router.staging) {
        if (router.staging.main.dataset.vigiloPage === "checks") router.staging.styles = [name];
      } else if (link.media) {
        if (router.pathname === "/checks") activateStyles(doc, [name]);
        else link.media = "";
      }
    });
}

function importRoute(
  state: RouterState,
  route: Route,
  loader: (url: string) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const cached = state.modules.get(route.script);
  if (cached) return cached;
  const url = `/assets/${route.script}.js` + (state.version ? `?v=${state.version}` : "");
  const promise = loader(url).catch((error) => {
    state.modules.delete(route.script);
    throw error;
  });
  state.modules.set(route.script, promise);
  return promise;
}

const INCIDENTS_FORM =
  '<div data-vigilo-incidents=""><form class="toolbar" action="/incidents" method="get">' +
  '<input name="check" type="search" aria-label="Filter by exact check ID" placeholder="Exact check ID" pattern="[a-z0-9_\\-]+">' +
  '<select name="state" aria-label="Filter by incident state">' +
  '<option value="">All states</option><option value="firing">Open</option><option value="recovered">Recovered</option>' +
  "</select>" +
  '<button type="submit">Apply</button><a href="/incidents">Clear filters</a>' +
  "</form></div>";

function createMain(doc: Document, page: PageId, url: URL, monitorAllowed?: boolean): HTMLElement {
  const main = doc.createElement("main");
  main.id = "main-content";
  main.className = "wrap stack";
  main.tabIndex = -1;
  main.dataset.vigiloPage = page;
  if (page === "overview") {
    main.innerHTML =
      (monitorAllowed !== false
        ? '<section class="panel py-3.5" data-vigilo-monitor aria-label="Monitor diagnostics" hidden></section>'
        : "") + "<div data-vigilo-overview></div>";
  } else if (page === "resources") {
    main.innerHTML = "<div data-vigilo-resources></div>";
  } else if (page === "sources") {
    main.innerHTML = "<div data-vigilo-sources></div>";
  } else if (page === "incidents") {
    main.innerHTML = INCIDENTS_FORM;
    const input = main.querySelector<HTMLInputElement>("[name=check]");
    const select = main.querySelector<HTMLSelectElement>("[name=state]");
    if (input) input.value = url.searchParams.get("check") ?? "";
    const state = url.searchParams.get("state");
    if (select) select.value = state === "firing" || state === "recovered" ? state : "";
  }
  return main;
}

function updateChrome(doc: Document, route: Route) {
  const reporting = route.page === "sources" || route.page === "agents";
  for (const link of doc.querySelectorAll<HTMLAnchorElement>("header nav a[href]")) {
    if (link.hasAttribute("data-reporting") && reporting) link.setAttribute("aria-current", "true");
    else if (link.pathname === route.path) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const band = doc.querySelector<HTMLElement>(".page-title");
  if (band) {
    band.dataset.page = reporting ? "Reporting" : route.title;
    band.querySelector("nav")?.toggleAttribute("hidden", !reporting);
    pageTitle(doc, "");
  }
  doc.title = route.title + " (Vigilo)";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asPageInit(value: unknown): PageInit | undefined {
  if (typeof value !== "function") return undefined;
  return (doc?: Document, fetchFn?: FetchPage) => {
    const result: unknown = Reflect.apply(value, undefined, [doc, fetchFn]);
    if (!isRecord(result) || typeof result.destroy !== "function") return undefined;
    const destroy = result.destroy;
    return {
      destroy() {
        Reflect.apply(destroy, result, []);
      },
    };
  };
}

async function defaultImport(url: string): Promise<Record<string, unknown>> {
  const mod: unknown = await import(/* @vite-ignore */ url);
  if (!isRecord(mod)) throw new Error(url);
  return mod;
}

function navTarget(
  win: Window,
  target: EventTarget | null,
): { link: HTMLAnchorElement; url: URL; route: Route } | undefined {
  if (!(target instanceof Element)) return;
  const link = target.closest<HTMLAnchorElement>("a[href]");
  if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
  let url: URL;
  try {
    url = new URL(link.href, win.location.href);
  } catch {
    return;
  }
  if (url.origin !== win.location.origin) return;
  const route = routeFor(url.pathname, url.searchParams);
  return route ? { link, url, route } : undefined;
}

export interface RouterOptions {
  fetchFn?: FetchPage;
  importModule?: (url: string) => Promise<Record<string, unknown>>;
  skipStyles?: boolean;
}

export function installRouter(doc: Document, options: RouterOptions = {}): RouterState | undefined {
  const win = doc.defaultView as WindowWithRouter | null;
  if (!win) return;
  const existing = win[ROUTER_KEY];
  if (existing) return existing;

  const fetchFn = options.fetchFn ?? fetch;
  const loader = options.importModule ?? defaultImport;
  const lifecycle = new AbortController();
  const { signal } = lifecycle;

  const { location } = win;
  const push = (url: URL) => win.history.pushState(null, "", url.pathname + url.search + url.hash);
  const state: RouterState = {
    pathname: location.pathname,
    version: assetVersion(doc),
    seq: 0,
    prefetched: new Set(),
    modules: new Map(),
    styles: new Map(),
    async go(url, mode, trigger) {
      if (signal.aborted) return;
      const route = routeFor(url.pathname, url.searchParams);
      if (!route) return location.assign(url.href);
      state.pending?.cancel();
      const navId = ++state.seq;
      const oldMain = doc.querySelector<HTMLElement>("main[data-vigilo-page]");
      if (!oldMain) return location.assign(url.href);

      const origin = trigger && oldMain.contains(trigger) ? trigger : doc.activeElement;
      const fromMain = oldMain.contains(origin);
      const focusIfLost = (target: HTMLElement) => {
        if (fromMain && (!doc.activeElement || doc.activeElement === doc.body)) target.focus({ preventScroll: true });
      };
      let nextHandle: LiveHandle | undefined;
      let stage: LiveStage | undefined;
      let cancelled = false;
      let committed = false;

      const releaseOld = () => {
        oldMain.inert = false;
        oldMain.removeAttribute("aria-busy");
      };
      const cleanup = () => {
        if (state.pending === pending) {
          const { resumeBoot } = state.pending;
          if (resumeBoot) queueMicrotask(resumeBoot);
          state.pending = undefined;
        }
        if (stage && state.staging === stage) state.staging = undefined;
        stage = undefined;
      };
      const fallback = () => {
        cleanup();
        releaseOld();
        if (mode === "pop") location.reload();
        else location.assign(url.href);
      };
      const pending = {
        cancel() {
          if (cancelled || committed) return;
          cancelled = true;
          cleanup();
          nextHandle?.destroy();
          releaseOld();
        },
      };
      state.pending = pending;
      state.activeControls?.pauseForNav();
      oldMain.inert = true;
      oldMain.setAttribute("aria-busy", "true");

      const stale = () => cancelled || navId !== state.seq;
      let mod: Record<string, unknown>;
      try {
        const styleLoads = options.skipStyles
          ? Promise.resolve([])
          : Promise.all(route.styles.map((name) => loadStyle(doc, state, name)));
        [mod] = await Promise.all([importRoute(state, route, loader), styleLoads]);
      } catch {
        if (!stale()) fallback();
        return;
      }
      if (stale()) return;

      const init = asPageInit(mod[route.init]);
      if (!init) return fallback();

      const newMain = createMain(doc, route.page, url, state.monitorAllowed);
      const currentStage: LiveStage = {
        main: newMain,
        url,
        commit(activate) {
          if (committed || stale()) return;
          committed = true;
          cleanup();
          const prev = state.active;
          state.active = undefined;
          state.activeControls = undefined;
          prev?.destroy();
          if (mode === "push") push(url);
          state.pathname = url.pathname;
          if (!options.skipStyles) activateStyles(doc, currentStage.styles ?? route.styles);
          oldMain.replaceWith(newMain);
          updateChrome(doc, route);
          state.active = nextHandle;
          state.activeControls = currentStage.controls;
          activate();
        },
        afterRender() {
          if (url.hash) doc.getElementById(url.hash.slice(1))?.scrollIntoView();
          else if (mode === "push") win.scrollTo(0, 0);
          focusIfLost(newMain);
        },
        fail() {
          if (committed || stale()) return;
          cancelled = true;
          cleanup();
          nextHandle?.destroy();
          releaseOld();
          // A push can supersede Back or Forward after the address has already moved.
          if (mode === "pop" || location.pathname !== state.pathname) return location.reload();
          // Inert drops keyboard focus. Try the link first, then the retained main if it can no longer take focus.
          if (origin instanceof HTMLElement && oldMain.contains(origin)) focusIfLost(origin);
          focusIfLost(oldMain);
          const message = `Couldn’t load ${route.title}. Try opening it again.`;
          if (state.activeControls) return state.activeControls.resumeAfterNav(message);
          // Preserve the failure until a deferred first render takes ownership.
          state.initialError = message;
          const banner = doc.querySelector<HTMLElement>("[data-vigilo-banner]");
          const announce = doc.querySelector<HTMLElement>("[data-vigilo-announce]");
          if (banner) {
            banner.hidden = false;
            banner.dataset.tone = "bad";
            banner.textContent = message;
          }
          if (announce) announce.textContent = message;
        },
      };

      stage = currentStage;
      state.staging = currentStage;
      try {
        nextHandle = init(doc, fetchFn);
      } catch {
        return currentStage.fail();
      }
      if (!nextHandle) currentStage.fail();
      else if (state.staging !== currentStage && state.pathname === url.pathname) state.active = nextHandle;
    },
    destroy(scope) {
      state.pending?.cancel();
      lifecycle.abort();
      // keep the sign-in message active and prevent a late module from booting again.
      if (scope === "navigation") return;
      state.active?.destroy();
      state.active = undefined;
      state.activeControls = undefined;
      if (win[ROUTER_KEY] === state) delete win[ROUTER_KEY];
    },
  };

  function prefetch(target: EventTarget | null) {
    const hit = navTarget(win!, target);
    if (!hit || hit.url.pathname === state.pathname || state.prefetched.has(hit.route.page)) return;
    state.prefetched.add(hit.route.page);
    if (!options.skipStyles) {
      for (const name of hit.route.styles) void loadStyle(doc, state, name).catch(() => undefined);
    }
    void importRoute(state, hit.route, loader).catch(() => undefined);
  }

  doc.addEventListener(
    "click",
    (event) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      if (event.target instanceof Element && event.target.closest("[inert]")) {
        event.preventDefault();
        return;
      }
      const hit = navTarget(win, event.target);
      if (!hit) return;
      const { link, url } = hit;
      if (url.pathname === state.pathname) {
        if (state.pending) {
          state.pending.cancel();
          state.activeControls?.resumeAfterNav();
        }
        // Back or Forward can move the address before the new view commits.
        if (url.pathname === location.pathname && url.search === location.search) {
          if (url.hash) return;
          event.preventDefault();
          win.scrollTo(0, 0);
          return;
        }
        event.preventDefault();
        push(url);
        state.activeControls?.popstate();
        if (!url.hash) win.scrollTo(0, 0);
        return;
      }
      event.preventDefault();
      void state.go(url, "push", link);
    },
    { signal },
  );

  win.addEventListener(
    "popstate",
    () => {
      const url = new URL(location.href);
      if (url.pathname === state.pathname) {
        state.pending?.cancel();
        state.activeControls?.resumeAfterNav();
        state.activeControls?.popstate();
        return;
      }
      void state.go(url, "pop");
    },
    { signal },
  );

  doc.addEventListener("pointerover", (event) => prefetch(event.target), { passive: true, signal });
  doc.addEventListener("focusin", (event) => prefetch(event.target), { passive: true, signal });

  win[ROUTER_KEY] = state;
  return state;
}

export function bootPage(page: PageId, init: PageInit) {
  if (typeof document === "undefined" || getRouter(document)) return;
  const main = document.querySelector<HTMLElement>(`main[data-vigilo-page="${page}"]`);
  if (!main) return;
  const router = installRouter(document);
  if (page === "overview") setMonitorAllowed(document, Boolean(main.querySelector("[data-vigilo-monitor]")));
  const run = () => {
    if (!main.isConnected || router !== getRouter(document) || router?.active) return;
    if (router?.pending) {
      router.pending.resumeBoot = run;
      return;
    }
    if (!document.querySelector("main a:active")) {
      const handle = init(document, fetch);
      if (handle) bindInitialHandle(document, handle);
      return;
    }
    const gesture = new AbortController();
    const release = () => {
      gesture.abort();
      window.requestAnimationFrame(run);
    };
    for (const name of ["pointerup", "pointercancel", "blur"]) {
      window.addEventListener(name, release, { capture: name !== "blur", signal: gesture.signal });
    }
  };
  run();
}
