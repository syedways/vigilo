import type { FetchPage } from "./connection";
import { pageTitle } from "./shell";
import { expandRow } from "./disclosure";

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
  resumeAfterNav(error?: string, retry?: () => void): void;
  popstate(target?: string): void;
}

export interface LiveStage {
  readonly main: HTMLElement;
  styles?: string[];
  readonly url: URL;
  commit(activate: () => void): void;
  fail(): void;
  afterRender(): void;
  controls?: LiveControls | undefined;
}

type PageInit = (doc?: Document, fetchFn?: FetchPage) => LiveHandle | undefined;

interface RouterState {
  pathname: string;
  push: (href: string | URL) => void;
  version: string;
  active?: LiveHandle | undefined;
  activeControls?: LiveControls | undefined;
  staging?: LiveStage | undefined;
  pending?: { cancel(): void; resumeBoot?: () => void } | undefined;
  initialError?: string;
  monitorAllowed?: boolean | undefined;
  modules: Map<string, Promise<Record<string, unknown>>>;
  styles: Map<string, Promise<HTMLLinkElement>>;
  go(url: URL, mode: "push" | "pop", trigger?: Element | null): Promise<void>;
  destroy(scope?: "navigation"): void;
}

const ROUTER_KEY = Symbol.for("vigilo.router");

type WindowWithRouter = Window & { [ROUTER_KEY]?: RouterState };

export function getRouter(doc: Document): RouterState | undefined {
  return (doc.defaultView as WindowWithRouter | null)?.[ROUTER_KEY];
}

// A collection and its detail pages share the mounted controller.
function collection(path: string) {
  return path.replace(/^\/(checks|resources)\/[a-z0-9_-]+$|^\/(incidents)\/[1-9]\d*$/, "/$1$2");
}

export function routeFor(pathname: string): Route | undefined {
  const path = collection(pathname);
  const route = ROUTES.find((route) => route.path === path);
  return route?.page === "checks" ? { ...route, styles: [path === pathname ? "inventory" : "charts"] } : route;
}

function currentLocation(doc: Document) {
  return getRouter(doc)?.staging?.url ?? doc.defaultView?.location;
}

export function currentSearch(doc: Document): string {
  return currentLocation(doc)?.search ?? "";
}

export function currentHref(doc: Document): string {
  return currentLocation(doc)?.href ?? "http://localhost/";
}

export function stageMain(doc: Document, page: PageId): HTMLElement | null {
  const stage = getRouter(doc)?.staging;
  if (stage?.main.dataset.vigiloPage === page) return stage.main;
  return doc.querySelector<HTMLElement>(`main[data-vigilo-page="${page}"]`);
}

export function setMonitorAllowed(doc: Document, allowed: boolean) {
  const router = getRouter(doc);
  if (router) router.monitorAllowed = allowed;
}

export function bindInitialHandle(doc: Document, handle: LiveHandle) {
  const router = getRouter(doc);
  if (router && !router.active) router.active = handle;
}

function assetVersion(doc: Document): string {
  const link = doc.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href*="/assets/app.css?v="]');
  return link ? new URL(link.href).search : "";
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
  link.href = `/assets/${name}.css` + state.version;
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
  const url = `/assets/${route.script}.js` + state.version;
  const promise = loader(url).catch((error) => {
    state.modules.delete(route.script);
    throw error;
  });
  state.modules.set(route.script, promise);
  return promise;
}

function createMain(doc: Document, page: PageId, monitorAllowed?: boolean): HTMLElement {
  const main = doc.createElement("main");
  main.id = "main-content";
  main.className = "wrap stack";
  main.tabIndex = -1;
  main.dataset.vigiloPage = page;
  if (page === "overview") {
    main.innerHTML =
      (monitorAllowed !== false
        ? '<section class="panel" data-vigilo-monitor aria-label="Monitor diagnostics" hidden></section>'
        : "") + "<div data-vigilo-overview></div>";
  } else if (page === "resources" || page === "sources") main.innerHTML = `<div data-vigilo-${page}></div>`;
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
    pageTitle(doc);
  }
  doc.title = route.title + " (Vigilo)";
}

// Keep identifiers in memory. Only a position goes into browser history.
function rememberPage(win: Window, main: HTMLElement, origin: Element | null) {
  const opened = Array.from(
    main.querySelectorAll<HTMLElement>(
      "details[open] > summary[data-focus], :is(.show-more,.row-toggle)[aria-expanded=true]",
    ),
    (el) => el.dataset.focus!,
  );
  const href = origin && main.contains(origin) && origin.getAttribute("href");
  const key = origin?.getAttribute("data-focus");
  const top = href ? origin.getBoundingClientRect().top : 0;
  const y = win.scrollY;
  return (next: HTMLElement) => {
    for (const key of opened) {
      const toggle = next.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`);
      if (toggle?.parentElement instanceof HTMLDetailsElement) {
        toggle.parentElement.open = true;
        // A folded source creates its rows lazily on toggle.
        toggle.parentElement.dispatchEvent(new Event("toggle"));
      } else if (toggle?.getAttribute("aria-expanded") === "false") toggle.click();
    }
    const links = href && Array.from(next.querySelectorAll<HTMLAnchorElement>(`a[href="${CSS.escape(href)}"]`));
    const link = links && (links.find((a) => a.dataset.focus === key) ?? links[0]);
    if (!link) return win.scrollTo(0, y);
    const group = link.closest("details");
    if (group) group.open = true;
    if (link.closest("[hidden]")) {
      const more = link.closest(".table-scroll")?.nextElementSibling;
      if (more instanceof HTMLElement && more.matches(".show-more")) more.click();
    }
    // The server lists incident links inline, before the live row has a toggle.
    if (link.closest(".check-extra")) expandRow(link.closest("tr")?.querySelector(".row-toggle"));
    link.focus({ preventScroll: true });
    win.scrollBy(0, link.getBoundingClientRect().top - top);
  };
}

function isPageInit(value: unknown): value is PageInit {
  return typeof value === "function";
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
  const route = routeFor(url.pathname);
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
  const loader = options.importModule ?? ((url: string) => import(/* @vite-ignore */ url));
  const lifecycle = new AbortController();
  const { signal } = lifecycle;

  const { location, history } = win;
  const index = () => Number(history.state) || 0;
  let current = index();
  let rollback = false;
  const pages = new Map<number, ReturnType<typeof rememberPage>>();
  const push = (url: URL | string) => {
    current = index() + 1;
    pages.delete(current);
    history.pushState(current, "", url);
  };
  const state: RouterState = {
    pathname: collection(location.pathname),
    push,
    version: assetVersion(doc),
    modules: new Map(),
    styles: new Map(),
    async go(url, mode, trigger) {
      if (signal.aborted) return;
      const route = routeFor(url.pathname);
      if (!route) return location.assign(url.href);
      state.pending?.cancel();
      const oldMain = doc.querySelector<HTMLElement>("main[data-vigilo-page]");
      if (!oldMain) return location.assign(url.href);

      const origin = trigger && oldMain.contains(trigger) ? trigger : doc.activeElement;
      const fromMain = oldMain.contains(origin);
      const previous = rememberPage(win, oldMain, origin);
      const focusIfLost = (target: HTMLElement) => {
        if (fromMain && (!doc.activeElement || doc.activeElement === doc.body)) target.focus({ preventScroll: true });
      };
      let nextHandle: LiveHandle | undefined;
      const stale = () => state.pending !== pending;
      const cleanup = () => {
        const resume = state.pending?.resumeBoot;
        if (resume) queueMicrotask(resume);
        state.pending = state.staging = undefined;
      };
      const pending = {
        cancel() {
          cleanup();
          nextHandle?.destroy();
          oldMain.inert = false;
          oldMain.removeAttribute("aria-busy");
        },
      };
      state.pending = pending;
      state.activeControls?.pauseForNav();
      oldMain.inert = true;
      oldMain.setAttribute("aria-busy", "true");

      const fail = () => {
        if (stale()) return;
        pending.cancel();
        // A push can supersede Back or Forward after the address has already moved.
        if (mode === "push" && collection(location.pathname) !== state.pathname) {
          void state.go(new URL(location.href), "pop");
          return;
        }
        const delta = current - index();
        if (mode === "pop" && delta) {
          rollback = true;
          history.go(delta);
        }
        // Inert drops keyboard focus. Try the link first, then the retained main if it can no longer take focus.
        if (origin instanceof HTMLElement && oldMain.contains(origin)) focusIfLost(origin);
        focusIfLost(oldMain);
        const message = `Couldn’t load ${route.title}. Try opening it again.`;
        if (state.activeControls)
          return state.activeControls.resumeAfterNav(message, () => {
            if (mode === "pop" && delta) history.go(-delta);
            else void state.go(url, mode, trigger);
          });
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
      };
      let mod: Record<string, unknown>;
      try {
        const styleLoads = options.skipStyles
          ? Promise.resolve([])
          : Promise.all(route.styles.map((name) => loadStyle(doc, state, name)));
        [mod] = await Promise.all([importRoute(state, route, loader), styleLoads]);
      } catch {
        return fail();
      }
      if (stale()) return;

      const init = mod[route.init];
      if (!isPageInit(init)) return fail();

      const newMain = createMain(doc, route.page, state.monitorAllowed);
      const currentStage: LiveStage = {
        main: newMain,
        url,
        commit(activate) {
          if (stale()) return;
          cleanup();
          const prev = state.active;
          state.active = undefined;
          state.activeControls = undefined;
          prev?.destroy();
          pages.set(current, previous);
          if (mode === "push") push(url);
          else current = index();
          state.pathname = route.path;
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
          if (!url.hash && mode === "pop") pages.get(current)?.(newMain);
        },
        fail,
      };

      state.staging = currentStage;
      try {
        nextHandle = init(doc, fetchFn);
      } catch {
        return currentStage.fail();
      }
      if (typeof nextHandle?.destroy !== "function") {
        nextHandle = undefined;
        fail();
      } else if (state.staging !== currentStage && state.pathname === route.path) state.active = nextHandle;
    },
    destroy(scope) {
      state.pending?.cancel();
      lifecycle.abort();
      pages.clear();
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
    if (!hit || hit.route.path === state.pathname || state.modules.has(hit.route.script)) return;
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
      if (hit.route.path === state.pathname) {
        state.pending?.cancel();
        state.activeControls?.resumeAfterNav();
        // Back or Forward can move the address before the new view commits.
        if (url.pathname === location.pathname && url.search === location.search) {
          if (url.hash) return;
          event.preventDefault();
          if (state.pathname === "/incidents") state.activeControls?.popstate();
          win.scrollTo(0, 0);
          return;
        }
        event.preventDefault();
        if (state.pathname === "/incidents" && state.activeControls) {
          state.activeControls.popstate(url.href);
          return;
        }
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
      const samePage = collection(url.pathname) === state.pathname;
      // A failed traversal returns to the view that is already mounted.
      // Refreshing it would clear the retry for the failed destination.
      if (rollback) {
        rollback = false;
        if (!state.pending && index() === current && samePage) return;
      }
      if (samePage) {
        // Native fragment entries have no application history state.
        if (url.hash && history.state == null) history.replaceState(current + 1, "");
        current = index();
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
