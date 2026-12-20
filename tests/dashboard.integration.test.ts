import { $ } from "bun";
import { describe, expect, it } from "bun:test";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { initIncidents } from "../web/incidents";
import { initDashboard } from "../web/dashboard";
import {
  type AgentInfo,
  type CheckDetail,
  type CheckInfo,
  type HistoryPage,
  MAX_BACKOFF_MS,
  POLL_INTERVAL_MS,
  STALE_AFTER_MS,
  type ServerInfo,
  type StatusSnapshot,
  UNGROUPED_KEY,
  buildAvailabilitySlots,
  buildLatencySeries,
  checkDisplayName,
  checkOutcomeLabel,
  checkOutcomeTone,
  configuredGroups,
  currentUptimeMs,
  deriveConnectionState,
  filterAgents,
  filterAndGroupChecks,
  formatDurationMs,
  formatExpectedStatus,
  formatTlsExpiry,
  formatUptime,
  freezeUptimeClock,
  groupChecksByConfiguredGroup,
  kindLabel,
  mergeHistorySamples,
  nextBackoffMs,
  niceScaleMax,
  reasonLabel,
  safeHttpUrl,
  selectStatusMessage,
  summarizeCounts,
  summarizeSamples,
  syncUptimeClock,
} from "../web/model";
import { checkServer, fixturePrefix, request, testTimeoutMs, writeConfig } from "./fixtures";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createDomHarness(initialPage: "overview" | "checks" | "agents" | "incidents", href = "http://127.0.0.1:8080/") {
  let activeElement: FakeElement | null = null;
  let currentHref = href;
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  const pushedUrls: string[] = [];

  class FakeClassList {
    constructor(private readonly el: FakeElement) {}
    contains(name: string): boolean {
      const raw = this.el.getAttribute("class") ?? "";
      return raw ? raw.trim().split(/\s+/).includes(name) : false;
    }
  }

  function matchesSimple(el: FakeElement, part: string): boolean {
    if (part === "*") return true;
    if (part.startsWith("#")) return el.getAttribute("id") === part.slice(1);
    let rest = part;
    const tagMatch = /^[a-zA-Z0-9-]+/.exec(rest);
    if (tagMatch) {
      if (el.tagName !== tagMatch[0]) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest.startsWith(".")) {
        const next = /^[.]([a-zA-Z0-9_-]+)/.exec(rest);
        if (!next || !el.classList.contains(next[1])) return false;
        rest = rest.slice(next[0].length);
      } else if (rest.startsWith("[")) {
        const end = rest.indexOf("]");
        if (end < 0) return false;
        const inner = rest.slice(1, end);
        const eq = inner.indexOf("=");
        if (eq >= 0) {
          const k = inner.slice(0, eq);
          const v = inner.slice(eq + 1).replace(/^["']|["']$/g, "");
          if (el.getAttribute(k) !== v) return false;
        } else if (!el.attrs.has(inner)) {
          return false;
        }
        rest = rest.slice(end + 1);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el: FakeElement, selector: string): boolean {
    const parts = selector.trim().split(/\s+/);
    if (!matchesSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  }

  class FakeElement {
    readonly attrs = new Map<string, string>();
    private readonly childNodes: (FakeElement | string)[] = [];
    parentNode: FakeElement | null = null;
    hidden = false;
    value = "";
    selected = false;
    tabIndex = 0;
    private readonly listeners = new Map<string, Set<(ev?: unknown) => void>>();
    readonly classList = new FakeClassList(this);

    constructor(readonly tagName: string) {}

    get children(): FakeElement[] {
      return this.childNodes.filter((c): c is FakeElement => typeof c !== "string");
    }

    setAttribute(name: string, value: string): void {
      this.attrs.set(name, value);
      if (name === "hidden") this.hidden = true;
    }

    getAttribute(name: string): string | null {
      return this.attrs.get(name) ?? null;
    }

    removeAttribute(name: string): void {
      this.attrs.delete(name);
      if (name === "hidden") this.hidden = false;
    }

    append(...nodes: (FakeElement | string)[]): void {
      for (const node of nodes) {
        if (typeof node === "string") {
          this.childNodes.push(node);
        } else if (node.tagName === "#fragment") {
          const moved = [...node.childNodes];
          node.childNodes.length = 0;
          this.append(...moved);
        } else {
          if (node.parentNode) {
            const idx = node.parentNode.childNodes.indexOf(node);
            if (idx >= 0) node.parentNode.childNodes.splice(idx, 1);
          }
          node.parentNode = this;
          this.childNodes.push(node);
        }
      }
    }

    replaceChildren(...nodes: (FakeElement | string)[]): void {
      for (const child of this.childNodes) {
        if (typeof child !== "string") child.parentNode = null;
      }
      this.childNodes.length = 0;
      this.append(...nodes);
    }

    replaceWith(...nodes: (FakeElement | string)[]): void {
      const parent = this.parentNode;
      if (!parent) return;
      const idx = parent.childNodes.indexOf(this);
      if (idx < 0) return;
      this.parentNode = null;
      parent.childNodes.splice(idx, 1);
      const expanded: (FakeElement | string)[] = [];
      for (const node of nodes) {
        if (typeof node !== "string" && node.tagName === "#fragment") {
          expanded.push(...node.childNodes);
          node.childNodes.length = 0;
        } else {
          if (typeof node !== "string") node.parentNode = parent;
          expanded.push(node);
        }
      }
      parent.childNodes.splice(idx, 0, ...expanded);
    }

    after(...nodes: (FakeElement | string)[]): void {
      const parent = this.parentNode;
      if (!parent) return;
      const idx = parent.childNodes.indexOf(this);
      if (idx < 0) return;
      const expanded: (FakeElement | string)[] = [];
      for (const node of nodes) {
        if (typeof node !== "string" && node.tagName === "#fragment") {
          expanded.push(...node.childNodes);
          node.childNodes.length = 0;
        } else {
          if (typeof node !== "string") node.parentNode = parent;
          expanded.push(node);
        }
      }
      parent.childNodes.splice(idx + 1, 0, ...expanded);
    }

    get nextElementSibling(): FakeElement | null {
      const parent = this.parentNode;
      if (!parent) return null;
      const idx = parent.childNodes.indexOf(this);
      for (let i = idx + 1; i < parent.childNodes.length; i++) {
        const c = parent.childNodes[i];
        if (typeof c !== "string") return c;
      }
      return null;
    }

    get firstElementChild(): FakeElement | null {
      for (const c of this.childNodes) {
        if (typeof c !== "string") return c;
      }
      return null;
    }

    get textContent(): string {
      return this.childNodes
        .map((c) => (typeof c === "string" ? c : c.textContent))
        .join("");
    }

    set textContent(val: string) {
      this.replaceChildren(val);
    }

    remove(): void {
      const parent = this.parentNode;
      if (!parent) return;
      const idx = parent.childNodes.indexOf(this);
      if (idx >= 0) parent.childNodes.splice(idx, 1);
      this.parentNode = null;
    }

    addEventListener(type: string, fn: (ev?: unknown) => void): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }

    removeEventListener(type: string, fn: (ev?: unknown) => void): void {
      this.listeners.get(type)?.delete(fn);
    }

    dispatchEvent(type: string, ev?: unknown): void {
      const event = ev ?? { currentTarget: this, target: this, button: 0, preventDefault() {} };
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }

    click(): void {
      this.dispatchEvent("click");
    }

    focus(): void {
      activeElement = this;
    }

    contains(other: FakeElement | null): boolean {
      let cur: FakeElement | null = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    closest(selector: string): FakeElement | null {
      let cur: FakeElement | null = this;
      while (cur) {
        if (matchesSimple(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    querySelectorAll<T = FakeElement>(selector: string): T[] {
      const out: FakeElement[] = [];
      const walk = (node: FakeElement) => {
        for (const child of node.childNodes) {
          if (typeof child === "string") continue;
          if (matchesSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out as unknown as T[];
    }

    querySelector<T = FakeElement>(selector: string): T | null {
      return this.querySelectorAll<T>(selector)[0] ?? null;
    }
  }

  const root = new FakeElement("html");
  const live = new FakeElement("div");
  live.setAttribute("data-vigilo-live", "");
  const announce = new FakeElement("div");
  announce.setAttribute("data-vigilo-announce", "");
  announce.setAttribute("aria-live", "polite");
  const banner = new FakeElement("div");
  banner.setAttribute("data-vigilo-banner", "");
  banner.setAttribute("hidden", "");
  const main = new FakeElement("main");
  main.setAttribute("data-vigilo-page", initialPage);

  if (initialPage === "overview") {
    const ov = new FakeElement("div");
    ov.setAttribute("data-vigilo-overview", "");
    const footer = new FakeElement("footer");
    footer.setAttribute("class", "server-meta");
    footer.setAttribute("data-vigilo-server-meta", "");
    const dl = new FakeElement("dl");
    const dt1 = new FakeElement("dt");
    dt1.textContent = "Started (UTC)";
    const dd1 = new FakeElement("dd");
    const t = new FakeElement("time");
    t.setAttribute("datetime", "2026-12-15T00:00:00Z");
    t.textContent = "2026-12-15T00:00:00Z";
    dd1.append(t);
    const dt2 = new FakeElement("dt");
    dt2.textContent = "Uptime";
    const dd2 = new FakeElement("dd");
    dd2.textContent = "0s";
    dl.append(dt1, dd1, dt2, dd2);
    footer.append(dl);
    main.append(ov, footer);
  } else if (initialPage === "incidents") {
    const form = new FakeElement("form");
    const input = new FakeElement("input");
    input.setAttribute("name", "check");
    const select = new FakeElement("select");
    select.setAttribute("name", "state");
    const host = new FakeElement("div");
    host.setAttribute("data-vigilo-incidents", "0");
    form.append(input, select);
    main.append(form, host);
  } else if (initialPage === "checks") {
    const tableScroll = new FakeElement("div");
    tableScroll.setAttribute("class", "table-scroll");
    main.append(tableScroll);
    const h2 = new FakeElement("h2");
    h2.textContent = "History for ";
    const p = new FakeElement("p");
    p.textContent = "No results yet.";
    main.append(h2, p);
  } else {
    const tableScroll = new FakeElement("div");
    tableScroll.setAttribute("class", "table-scroll");
    main.append(tableScroll);
  }

  root.append(live, announce, banner, main);

  const prevDoc = (globalThis as { document?: unknown }).document;
  let visibility: DocumentVisibilityState = "visible";

  const fakeWin = {
    location: {
      get href() {
        return currentHref;
      },
      set href(next: string) {
        currentHref = next;
      },
    },
    history: {
      pushState(_state: unknown, _title: string, nextUrl?: string | URL | null) {
        if (nextUrl != null) {
          const resolved = new URL(String(nextUrl), currentHref).toString();
          currentHref = resolved;
          pushedUrls.push(String(nextUrl));
        }
      },
    },
    addEventListener(type: string, fn: () => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      winListeners.get(type)?.delete(fn);
    },
  };

  const fakeDoc = {
    defaultView: fakeWin,
    get visibilityState() {
      return visibility;
    },
    get activeElement() {
      return activeElement;
    },
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag);
    },
    createDocumentFragment() {
      return new FakeElement("#fragment");
    },
    querySelector(sel: string) {
      return root.querySelector(sel);
    },
    querySelectorAll(sel: string) {
      return root.querySelectorAll(sel);
    },
    addEventListener(type: string, fn: () => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
  };
  (globalThis as { document?: unknown }).document = fakeDoc;

  return {
    root,
    live,
    announce,
    banner,
    main,
    pushedUrls,
    get locationHref() {
      return currentHref;
    },
    get activeElement() {
      return activeElement;
    },
    setVisibility(next: DocumentVisibilityState) {
      visibility = next;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    },
    triggerPopState(nextHref: string) {
      currentHref = new URL(nextHref, currentHref).toString();
      for (const fn of winListeners.get("popstate") ?? []) fn();
    },
    doc: fakeDoc as unknown as Document,
    restoreGlobal() {
      (globalThis as { document?: unknown }).document = prevDoc;
    },
  };
}

describe("Interactive dashboard", () => {
  it("matches checked-in assets to tools/build-web.ts and enforces size budgets", async () => {
    await using scratch = await mkdtempDisposable(fixturePrefix);
    const built = await $`bun run tools/build-web.ts --out-dir ${scratch.path}`.quiet();
    expect(built.exitCode).toBe(0);

    const sizes = new Map<string, { raw: number; gzip: number }>();
    for (const file of ["app.js", "incidents.js", "app.css"]) {
      const checkedIn = await readFile(join("assets/dist", file));
      const rebuilt = await readFile(join(scratch.path, file));
      expect(Buffer.compare(checkedIn, rebuilt), `${file} drifted from web/ sources`).toBe(0);
      sizes.set(file, { raw: checkedIn.length, gzip: gzipSync(checkedIn, { level: 9 }).length });
    }
    for (const script of ["app.js", "incidents.js"]) {
      expect(sizes.get(script)!.raw + sizes.get("app.css")!.raw).toBeLessThanOrEqual(40 * 1024);
      expect(sizes.get(script)!.gzip + sizes.get("app.css")!.gzip).toBeLessThanOrEqual(15 * 1024);
    }

    const css = await readFile("web/styles.css", "utf8");
    expect(css).toContain("color-scheme: light dark");
    expect(css).toContain(":focus-visible");
    expect(css).toContain(".skip-link");
    expect(css).toContain("@media (max-width: 600px)");
    expect(css).toContain("prefers-reduced-motion");
  }, testTimeoutMs);

  it("distinguishes an overdue success from a missing report and omits probe timing", async () => {
    const harness = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=backup");
    const now = Date.now();
    const latest = { source: "storage", checked_at_ms: now, duration_ms: 0, outcome: "down", reason: "job_failed" };
    let check: CheckDetail = { id: "backup", kind: "reported", stale: true, latest, interval_ms: 60000, timeout_ms: 0 };
    let history = [latest];
    const handle = initDashboard(harness.doc, async (input) => {
      const path = new URL(String(input), harness.locationHref).pathname;
      if (path === "/api/v1/status") return jsonResponse({
        captured_at_ms: now, server: { started_at_ms: now, uptime_ms: 0 }, checks: [check], agents: [],
      });
      if (path === "/api/v1/checks/backup") return jsonResponse(check);
      if (path === "/api/v1/checks/backup/history") return jsonResponse({ samples: history, next_cursor: null });
      return new Response(null, { status: 404 });
    });
    try {
      await handle.refresh();
      const panel = harness.main.querySelector(".check-detail")!;
      expect(panel.querySelector(".diag-callout")?.textContent).toContain("Job failed");
      expect(panel.querySelector(".diag-callout")?.textContent).toContain("report or success deadline");
      expect(panel.textContent).not.toContain("No recent result");
      expect(panel.querySelector("svg.chart-svg")).toBeNull();
      expect(panel.querySelector("svg.avail-svg")).not.toBeNull();
      expect(panel.querySelector(".detail-grid")?.textContent).not.toContain("Duration");
      expect(panel.querySelector("tbody")?.textContent).not.toContain("0 ms");
      expect(harness.main.querySelector('tr[data-check-id="backup"]')?.textContent).not.toContain("0 ms");

      check = { ...check, latest: null, stale: false };
      history = [{ ...latest, outcome: "up", reason: "" }];
      await handle.refresh();
      const pending = harness.main.querySelector(".check-detail")!;
      expect(pending.querySelector(".detail-badges")?.textContent).toContain("Pending");
      expect(pending.querySelector(".sample-age")).toBeNull();
      expect(pending.querySelector("tbody")?.textContent).toContain("Up");

      const skipped = { ...latest, outcome: "skipped", reason: "", checked_at_ms: now + 1 };
      check = { ...check, latest: skipped };
      history = [skipped, ...history];
      await handle.refresh();
      const updated = harness.main.querySelector(".check-detail")!;
      expect(updated.querySelector(".detail-badges")?.textContent).toContain("Skipped");
      expect(updated.querySelector(".diag-callout")).toBeNull();
      expect(updated.querySelector("tbody")?.textContent).toContain("Skipped");
      expect(updated.querySelector("svg.avail-svg")?.textContent).toContain("100.0% (1/1 up)");
      const failures = updated.querySelectorAll(".history-header button").find((b) => b.textContent.startsWith("Failures only"))!;
      expect(failures.textContent).toBe("Failures only (0)");
      failures.click();
      expect(updated.querySelector("[data-vigilo-history]")?.textContent).toContain("No failed samples");
      expect(summarizeSamples([skipped])).toMatchObject({ down: 0, availabilityPct: null });
    } finally {
      handle.destroy();
      harness.restoreGlobal();
    }
  });

  it("keeps incident detail, independent cursors and expanded attempts across refreshes", async () => {
    const ui = createDomHarness("incidents", "http://localhost/incidents");
    const requests: string[] = [];
    const now = 1797382800000;
    const incident = {
      id: 2, check_id: "backup", check_name: "Backup", source: "host", state: "firing",
      opened_at_ms: now, next_reminder_at_ms: now + 60_000, last_evidence_at_ms: now,
      reason: "future_code", detail: "<script>private evidence</script>", suppressed_by: "router", silenced_by: "deploy",
    };
    let overlap = true;
    let recoveredDuringRead = false;
    let delayedAttempt: AbortSignal | undefined;
    let delayAttempts = false;
    let newest = 2;
    let mode = 200;
    const fetchFn = async (path: string, opts: RequestInit) => {
      requests.push(path);
      expect(opts.cache).toBe("no-store");
      expect(opts.credentials).toBe("same-origin");
      const { pathname, searchParams: q } = new URL(path, ui.locationHref);
      switch (pathname) {
        case "/api/v1/incidents": {
          if (overlap) {
            if (q.get("state") === "firing") {
              await Promise.resolve();
              recoveredDuringRead = true;
              return jsonResponse({ incidents: [{ ...incident, id: 4 }, incident], next_cursor: null });
            }
            const recovered = { ...incident, id: 4, state: "recovered" };
            return jsonResponse({ incidents: recoveredDuringRead ? [recovered] : [], next_cursor: null });
          }
          const id = q.get("cursor") ? 1 : newest;
          return jsonResponse({
            incidents: q.get("state") === "recovered" ? [] : [{ ...incident, id }],
            next_cursor: id > 1 ? "old+" : null,
          });
        }
        case "/api/v1/action-summaries":
          if (mode !== 200) return jsonResponse({}, mode);
          return jsonResponse({
            dry_run: true, summaries: q.get("incidents")?.split(",").map(id => ({
              incident_id: Number(id), counts: {
                failed: 2, automation_succeeded: 1, automation_failed: 2, automation_uncertain: 1,
                automation_suppressed: 1, automation_dry_run: 1,
              },
            })) ?? [],
          });
        case "/api/v1/silences":
          return jsonResponse({ silences: [
            { id: "deploy", reason: "Planned window", checks: ["backup"], groups: [], starts_at_ms: 0, ends_at_ms: now, active: true },
            { id: "other", checks: [], groups: [], starts_at_ms: null, ends_at_ms: now, active: true },
          ] });
        case "/api/v1/incidents/2":
          return jsonResponse(incident);
        case "/api/v1/notifications":
          if (q.has("cursor")) return jsonResponse({ notifications: [], next_cursor: null });
          return jsonResponse({
            notifications: [{
              id: 7, destination: "alerts", destination_kind: "ntfy", event_kind: "open",
              attempt_count: 2, max_attempts: 2, status: "failed", created_at_ms: now,
            }],
            next_cursor: "n/1",
          });
        case "/api/v1/notifications/7/attempts":
          if (delayAttempts) {
            delayedAttempt = opts.signal!;
            await new Promise(resolve => delayedAttempt!.addEventListener("abort", resolve));
            return jsonResponse({}, 403);
          }
          if (mode !== 200) return jsonResponse({}, mode);
          return jsonResponse({ attempts: [
            { attempt_number: 3, attempted_at_ms: now + 200, outcome: "newer-attempt", duration_ms: 10 },
            { attempt_number: 2, attempted_at_ms: now + 100, outcome: "failed", status_code: 502, detail: "HTTP 502", duration_ms: 15 },
            { attempt_number: 1, attempted_at_ms: now, outcome: "interrupted", duration_ms: 0 },
          ] });
        case "/api/v1/automations":
          return jsonResponse({
            automations: ["succeeded", "failed", "uncertain", "suppressed", "dry_run"].map(status => ({
              automation: "wake", kind: "http_get", status, created_at_ms: now,
            })),
            next_cursor: "a+1",
          });
        default:
          if (pathname.endsWith("/transitions")) return jsonResponse({ transitions: [
            { ...incident, occurred_at_ms: now, from_state: "pending", to_state: "firing" },
            { ...incident, occurred_at_ms: now - 500, from_state: "unknown", to_state: "pending" },
          ] });
          throw new Error("unexpected request " + path);
      }
    };
    const live = initIncidents(ui.doc, fetchFn as typeof fetch)!;
    try {
      await Bun.sleep(0);
      expect(ui.live.textContent).toContain("Live");
      expect(requests).toHaveLength(7);
      expect(requests).toContain("/api/v1/action-summaries?incidents=2%2C4");
      expect(ui.main.querySelectorAll("#incident-4")).toHaveLength(1);
      expect(ui.main.textContent).toContain("Notifications for #2");
      overlap = false;
      expect(requests.some(p => p.endsWith("/attempts"))).toBe(false);
      const text = ui.main.textContent;
      for (const part of ["Dry-run mode", "future_code", "private evidence", "2 failed, 1 automation ok",
        "Suppressed by router", "Silenced by deploy", "Planned window", "Next reminder",
        "uncertain", "suppressed", "dry_run", "succeeded"]) expect(text).toContain(part);
      expect(text).toContain("1970-01-01T00:00:00Z to ");
      expect(text).toContain("Until 2026-12-16T01:00:00Z");
      expect(text.indexOf("Unknown → Pending")).toBeLessThan(text.indexOf("Pending → Firing"));
      expect(ui.main.querySelector("script")).toBeNull();

      const pause = ui.live.querySelector("button")!;
      pause.click();
      newest = 3;
      const beforeExpand = requests.length;
      const attempts = ui.main.querySelector("#attempts-7")!;
      attempts.focus();
      attempts.click();
      await Bun.sleep(0);
      expect(ui.activeElement).toBe(ui.main.querySelector("#attempts-7"));
      expect(ui.main.textContent).toContain("#1 interrupted");
      expect(ui.main.textContent.match(/HTTP 502/g)).toHaveLength(1);
      expect(requests.slice(beforeExpand)).toEqual(["/api/v1/notifications/7/attempts"]);
      expect(ui.main.querySelector("#incident-3")).toBeNull();
      expect(ui.main.textContent).not.toContain("newer-attempt");
      ui.triggerPopState("/incidents#main-content");
      ui.triggerPopState("/incidents");
      await Bun.sleep(0);
      expect(requests).toHaveLength(beforeExpand + 1);
      expect(ui.main.textContent).toContain("Notifications for #2");
      expect(ui.main.textContent).toContain("#1 interrupted");
      mode = 503;
      attempts.click();
      expect(requests).toHaveLength(beforeExpand + 1);
      expect(ui.main.textContent).not.toContain("#1 interrupted");
      expect(attempts.getAttribute("aria-expanded")).toBe("false");
      attempts.click();
      await Bun.sleep(0);
      expect(ui.main.textContent).toContain("Close and reopen to retry");
      attempts.click();
      mode = 200;
      attempts.click();
      await Bun.sleep(0);
      pause.click();
      await Bun.sleep(0);
      expect(ui.main.textContent).toContain("Notifications for #2");
      expect(ui.main.textContent).toContain("#1 interrupted");
      expect(ui.main.querySelector("#incident-3")).not.toBeNull();
      const refreshedAttempts = ui.main.querySelector("#attempts-7")!;
      refreshedAttempts.click();
      delayAttempts = true;
      refreshedAttempts.click();
      expect(delayedAttempt?.aborted).toBe(false);
      ui.main.querySelector("#older-notifications")!.click();
      expect(delayedAttempt?.aborted).toBe(true);
      delayAttempts = false;
      await Bun.sleep(0);
      expect(ui.live.textContent).toContain("Live");
      ui.main.querySelector("#older-automations")!.click();
      await Bun.sleep(0);
      expect(ui.locationHref).toContain("notif_cursor=n%2F1");
      expect(ui.locationHref).toContain("automation_cursor=a%2B1");
      expect(requests).toContain("/api/v1/notifications?incident=2&cursor=n%2F1");
      expect(ui.main.textContent).toContain("No older notifications recorded.");
      ui.main.querySelector("#latest-notifications")!.click();
      await Bun.sleep(0);
      expect(ui.locationHref).not.toContain("notif_cursor");
      expect(ui.locationHref).toContain("automation_cursor=a%2B1");
      expect(ui.main.querySelector("#attempts-7")).not.toBeNull();
      ui.main.querySelector("#older-firing")!.click();
      await Bun.sleep(0);
      await live.refresh();
      expect(ui.locationHref).toContain("cursor=old%2B");
      expect(ui.main.querySelector("#incident-1")).not.toBeNull();
      ui.triggerPopState("/incidents?incident=2");
      await Bun.sleep(0);
      expect(ui.main.textContent).toContain("Notifications for #2");
      ui.main.querySelector("#incident-3")!.click();
      await Bun.sleep(0);
      expect(ui.locationHref).toContain("incident=3");
      expect(ui.activeElement).toBe(ui.main.querySelector("#incident-detail"));

      ui.main.querySelector("[name=check]")!.value = "backup";
      ui.main.querySelector("[name=state]")!.value = "recovered";
      ui.main.querySelector("form")!.dispatchEvent("submit");
      await Bun.sleep(0);
      expect(ui.locationHref).toContain("state=recovered&check=backup");
      expect(ui.main.textContent).toContain("No incidents recorded.");
      ui.triggerPopState("/incidents?incident=2");
      await Bun.sleep(0);
      mode = 503;
      await live.refresh();
      expect(ui.live.textContent).toContain("Disconnected");
      expect(ui.main.textContent).toContain("private evidence");
      mode = 200;
      ui.setVisibility("hidden");
      const hiddenCount = requests.length;
      await live.refresh();
      expect(requests).toHaveLength(hiddenCount);
      ui.setVisibility("visible");
      await Bun.sleep(0);
      expect(ui.live.textContent).toContain("Live");
      ui.main.querySelector("#incident-3")!.click();
      pause.click();
      await Bun.sleep(0);
      expect(ui.locationHref).toContain("incident=3");
      expect(ui.main.textContent).not.toContain("private evidence");
      expect(ui.main.textContent).toContain("Refresh to retry");
      mode = 503;
      ui.triggerPopState("/incidents?incident=2");
      await Bun.sleep(0);
      expect(ui.main.textContent).toContain("Refresh to retry");
      expect(ui.main.textContent).not.toContain("private evidence");
      mode = 200;
      await live.refresh();
      expect(ui.main.textContent).toContain("Notifications for #2");
      ui.triggerPopState("/incidents?incident=3");
      await Bun.sleep(0);
      expect(ui.main.textContent).toContain("Notifications for #3");
      const pausedCount = requests.length;
      ui.setVisibility("hidden");
      ui.setVisibility("visible");
      expect(requests).toHaveLength(pausedCount);
      mode = 503;
      await live.refresh();
      expect(ui.live.textContent).toContain("Paused");
      expect(ui.banner.textContent).toContain("Refresh failed");
      expect(ui.main.textContent).toContain("Notifications for #3");
      mode = 200;
      await live.refresh();
      expect(ui.banner.hidden).toBe(true);
      expect(ui.announce.textContent).toContain("Live updates paused");
      expect(ui.live.textContent).toContain("Paused");
      pause.click();
      await Bun.sleep(0);
      mode = 403;
      await live.refresh();
      expect(ui.main.textContent).toBe("Incidents");
      expect(ui.live.textContent).toContain("Auth required");
      const count = requests.length;
      await live.refresh();
      expect(requests).toHaveLength(count);
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  for (const evidence of ["transition", "notification", "superseded opening", "queued automation"]) {
    it("retries a filtered firing list when recovery appears in a " + evidence, async () => {
      const ui = createDomHarness("incidents", "http://localhost/incidents?state=firing&incident=4");
      const row = { id: 4, check_name: "Backup", opened_at_ms: 1000, last_evidence_at_ms: 2000 };
      let reads = 0;
      let persistent = false;
      const fetchFn = async (path: string) => {
        switch (new URL(path, ui.locationHref).pathname) {
          case "/api/v1/incidents":
            reads++;
            return jsonResponse({ incidents: reads === 1 || persistent ? [{ ...row, state: "firing" }] : [] });
          case "/api/v1/action-summaries": {
            const counts = evidence === "queued automation" ? { automation_abandoned: 1 }
              : evidence === "transition" ? {} : { suppressed: 1 };
            return jsonResponse({ summaries: reads === 1 || persistent ? [{ incident_id: 4, counts }] : [] });
          }
          case "/api/v1/incidents/4":
            return jsonResponse({ ...row, state: "recovered", recovered_at_ms: 2000 });
          case "/api/v1/incidents/4/transitions":
            return jsonResponse({ transitions: evidence === "transition" ? [
              { from_state: "firing", to_state: "recovered", occurred_at_ms: 2000 },
            ] : [] });
          case "/api/v1/notifications":
            return jsonResponse({ notifications: evidence === "notification" || evidence === "superseded opening" ? [{
              id: 7, event_kind: evidence === "notification" ? "recover" : "open", status: "suppressed",
              suppression_reason: evidence === "notification" ? "silence" : "superseded",
              created_at_ms: 2000, attempt_count: 0, max_attempts: 1,
            }] : [] });
          case "/api/v1/automations":
            return jsonResponse({ automations: evidence === "queued automation" ? [
              { automation: "wake", status: "abandoned", created_at_ms: 1000, detail: "incident recovered before execution" },
            ] : [] });
          default:
            return jsonResponse({ summaries: [], automations: [], silences: [] });
        }
      };
      const live = initIncidents(ui.doc, fetchFn as typeof fetch)!;
      try {
        await Bun.sleep(0);
        expect(reads).toBe(2);
        expect(ui.main.querySelector("#incident-4")).toBeNull();
        expect(ui.main.textContent).toContain("No incidents on this page.");
        expect(ui.main.textContent).toContain("Recovered");
        const previous = ui.main.textContent;
        persistent = true;
        await live.refresh();
        expect(reads).toBe(4);
        expect(ui.live.textContent).toContain("Disconnected");
        expect(ui.main.textContent).toBe(previous);
      } finally {
        live.destroy();
        ui.restoreGlobal();
      }
    });
  }

  for (const replaced of [false, true]) {
    it("rechecks the reminder deadline after " + (replaced ? "supersession" : "dispatch"), async () => {
      const ui = createDomHarness("incidents", "http://localhost/incidents?state=firing");
      let deadline = 2000;
      let reads = 0;
      const row = () => ({ id: 4, check_name: "Backup", state: "firing", opened_at_ms: 500,
        last_evidence_at_ms: 1000, next_reminder_at_ms: deadline });
      const fetchFn = async (path: string) => {
        switch (new URL(path, ui.locationHref).pathname) {
          case "/api/v1/incidents":
            reads++;
            return jsonResponse({ incidents: [row()] });
          case "/api/v1/incidents/4":
            return jsonResponse(row());
          case "/api/v1/action-summaries":
            return jsonResponse({ summaries: [{ incident_id: 4, counts: { suppressed: 1 } }] });
          case "/api/v1/notifications":
            deadline = 3000;
            return jsonResponse({ notifications: [{
              id: 7, event_kind: "reminder", status: "suppressed", created_at_ms: replaced ? 1000 : 2000,
              suppression_reason: replaced ? "superseded" : "silence", attempt_count: 0, max_attempts: 1,
            }] });
          default:
            return jsonResponse({ silences: [], transitions: [], automations: [] });
        }
      };
      const live = initIncidents(ui.doc, fetchFn as typeof fetch)!;
      try {
        await Bun.sleep(0);
        expect(reads).toBe(2);
        expect(ui.main.textContent).toContain("Next reminder 1970-01-01T00:00:03Z");
        expect(ui.main.textContent).not.toContain("Next reminder 1970-01-01T00:00:02Z");
        await live.refresh();
        expect(reads).toBe(3);
        expect(ui.live.textContent).toContain("Live");
      } finally {
        live.destroy();
        ui.restoreGlobal();
      }
    });
  }

  for (const cause of ["restart", "recovery"]) {
    it("rechecks an off-list pinned incident when an automation is abandoned on " + cause, async () => {
      const ui = createDomHarness("incidents", "http://localhost/incidents?state=firing&incident=4&transition_cursor=old");
      let recovered = false;
      let reads = 0;
      const fetchFn = async (path: string) => {
        switch (new URL(path, ui.locationHref).pathname) {
          case "/api/v1/incidents":
            reads++;
            return jsonResponse({ incidents: [] });
          case "/api/v1/incidents/4":
            return jsonResponse({ id: 4, check_name: "Backup", opened_at_ms: 1000, last_evidence_at_ms: 2000,
              state: recovered ? "recovered" : "firing" });
          case "/api/v1/automations":
            recovered = cause === "recovery";
            return jsonResponse({ automations: [{
              automation: "wake", status: "abandoned", created_at_ms: 1000,
              detail: recovered ? "incident recovered before execution" : "server restarted",
            }] });
          default:
            return jsonResponse({ transitions: [], notifications: [], silences: [], summaries: [] });
        }
      };
      const live = initIncidents(ui.doc, fetchFn as typeof fetch)!;
      try {
        await Bun.sleep(0);
        expect(ui.main.textContent).toContain("abandoned");
        if (cause === "restart") {
          expect(reads).toBe(1);
          expect(ui.main.textContent).toContain("Firing");
          expect(ui.main.textContent).toContain("server restarted");
        } else {
          expect(reads).toBe(2);
          expect(ui.main.textContent).toContain("Recovered");
          expect(ui.main.textContent).toContain("incident recovered before execution");
        }
      } finally {
        live.destroy();
        ui.restoreGlobal();
      }
    });
  }

  it("retries when selected action totals and detail disagree in either read order", async () => {
    const ui = createDomHarness("incidents", "http://localhost/incidents?state=firing");
    let reads = 0;
    let staleSummary = true;
    let automationFailed = false;
    let staleAutomation = false;
    let missingNotification = false;
    let olderNotifications = false;
    let sent = 1;
    const fetchFn = async (path: string) => {
      switch (new URL(path, ui.locationHref).pathname) {
        case "/api/v1/incidents":
          reads++;
          return jsonResponse({ incidents: [
            { id: 1, state: "firing", check_name: "Backup", opened_at_ms: 1000, last_evidence_at_ms: 1000 },
          ] });
        case "/api/v1/action-summaries": {
          const counts = {
            [staleSummary ? "pending" : "sent"]: sent,
            [automationFailed ? "automation_failed" : "automation_pending"]: 1,
          };
          staleSummary = false;
          if (olderNotifications) sent = 2;
          return jsonResponse({ summaries: [{ incident_id: 1, counts }] });
        }
        case "/api/v1/notifications":
          if (missingNotification) {
            missingNotification = false;
            return jsonResponse({ notifications: [] });
          }
          return jsonResponse({ notifications: [
            { id: 2, status: "sent", created_at_ms: 1000, attempt_count: 1, max_attempts: 1 },
          ], next_cursor: olderNotifications ? "older" : null });
        case "/api/v1/automations": {
          const status = automationFailed && !staleAutomation ? "failed" : "in_flight";
          staleAutomation = false;
          return jsonResponse({ automations: [{ automation: "wake", status, created_at_ms: 1000 }] });
        }
        default:
          return jsonResponse({ silences: [], transitions: [] });
      }
    };
    const live = initIncidents(ui.doc, fetchFn as typeof fetch)!;
    try {
      await Bun.sleep(0);
      expect(reads).toBe(2);
      expect(ui.main.textContent).toContain("1 sent, 1 automation pending");
      expect(ui.main.textContent).toContain("in_flight");
      automationFailed = true;
      staleAutomation = true;
      await live.refresh();
      expect(reads).toBe(4);
      expect(ui.main.textContent).toContain("1 sent, 1 automation failed");
      expect(ui.main.textContent).not.toContain("in_flight");
      missingNotification = true;
      await live.refresh();
      expect(reads).toBe(6);
      olderNotifications = true;
      await live.refresh();
      expect(reads).toBe(8);
      expect(ui.main.textContent).toContain("2 sent, 1 automation failed");
      expect(ui.main.textContent).toContain("Older notifications");
      expect(ui.live.textContent).toContain("Live");
    } finally {
      live.destroy();
      ui.restoreGlobal();
    }
  });

  for (const denied of [401, 403]) {
    it("clears incident evidence when expanding an attempt returns " + denied, async () => {
      const ui = createDomHarness("incidents", "http://localhost/incidents?incident=1");
      let attemptReads = 0;
      const fetchFn = async (path: string) => {
        const url = new URL(path, ui.locationHref);
        switch (url.pathname) {
          case "/api/v1/incidents":
            return jsonResponse({ incidents: url.searchParams.get("state") === "firing" ? [{
              id: 1, state: "firing", check_name: "private", opened_at_ms: 1000, last_evidence_at_ms: 1000,
            }] : [] });
          case "/api/v1/action-summaries":
            return jsonResponse({ summaries: [{ incident_id: 1, counts: { failed: 1 } }] });
          case "/api/v1/notifications":
            return jsonResponse({ notifications: [{ id: 9, status: "failed", attempt_count: 1, max_attempts: 1, created_at_ms: 1000 }] });
          case "/api/v1/notifications/9/attempts":
            attemptReads++;
            return new Response(null, { status: denied });
          default:
            return jsonResponse({ transitions: [], automations: [], silences: [] });
        }
      };
      const live = initIncidents(ui.doc, fetchFn as typeof fetch)!;
      try {
        await Bun.sleep(0);
        expect(ui.main.textContent).toContain("private");
        expect(attemptReads).toBe(0);
        ui.main.querySelector("#attempts-9")!.click();
        await Bun.sleep(0);
        expect(attemptReads).toBe(1);
        expect(ui.main.textContent).toBe("Incidents");
        expect(ui.live.textContent).toContain("Auth required");
      } finally {
        live.destroy();
        ui.restoreGlobal();
      }
    });
  }

  it("enforces pilot workload refresh traffic and DOM element budgets", async () => {
    const now = 1797382800000;
    const checks: CheckInfo[] = Array.from({ length: 46 }, (_, idx) => {
      const isTcp = idx % 8 === 0;
      const isDown = idx === 1 || idx === 8;
      const id = idx < 23 ? `probe-${String(idx + 1).padStart(2, "0")}.internal` : `producer-${String(idx - 22).padStart(2, "0")}.internal`;
      return {
        id,
        name: idx % 3 === 0 ? `Service ${idx + 1}` : id,
        kind: isTcp ? "tcp" : "http",
        group: idx < 23 ? "Web" : "Hosts",
        link: idx % 5 === 0 ? `https://service-${idx + 1}.internal/` : null,
        stale: false,
        latest: idx === 45 ? null : {
          source: "server",
          checked_at_ms: now - idx * 1000,
          duration_ms: 15 + idx,
          outcome: isDown ? "down" : "up",
          reason: idx === 1 ? "unexpected_response" : idx === 8 ? "timeout" : null,
          status_code: isTcp || idx === 8 ? null : (idx === 1 ? 503 : 200),
          tls_expires_at_ms: isTcp ? null : now + 60 * 86_400_000,
          detail: idx === 1 ? "expected 200, got 503" : idx === 8 ? "context deadline exceeded" : null,
        },
      };
    });
    const agents: AgentInfo[] = Array.from({ length: 6 }, (_, idx) => ({
      name: `host-${idx + 1}`,
      last_contact_ms: idx === 5 ? null : now - idx * 30_000,
      online: idx < 3,
    }));

    const serverInfo: ServerInfo = {
      started_at_ms: now - 60_000,
      uptime_ms: 60_000,
      startup_grace_ms: 10_000,
      in_startup_grace: false,
    };
    const statusSnapshot: StatusSnapshot = {
      captured_at_ms: now,
      server: serverInfo,
      checks,
      agents,
    };
    const statusPayload = JSON.stringify(statusSnapshot);
    const pollBytes = Buffer.byteLength(statusPayload);
    const pollGzipBytes = gzipSync(statusPayload, { level: 9 }).length;
    expect(pollBytes).toBeLessThanOrEqual(16 * 1024);
    expect(POLL_INTERVAL_MS).toBe(5_000);
    const pollsPerMin = 60_000 / POLL_INTERVAL_MS;
    expect(pollBytes * pollsPerMin).toBeLessThanOrEqual(192 * 1024);
    expect(pollGzipBytes * pollsPerMin).toBeLessThanOrEqual(20 * 1024);

    const harness = createDomHarness("overview");
    try {
      const handle = initDashboard(harness.doc, async (input) => {
        const path = String(input);
        if (path === "/api/v1/status") return jsonResponse(statusSnapshot);
        return new Response("not found", { status: 404 });
      });
      expect(handle).toBeDefined();
      await handle!.refresh();
      const elementCount = harness.root.querySelectorAll("*").length;
      expect(elementCount).toBeLessThanOrEqual(1000);
      expect(harness.main.querySelectorAll("tr[data-check-id]").length).toBe(46);

      const byGroupBtn = harness.main.querySelectorAll(".filter-group button").find((b) => b.textContent === "By group")!;
      byGroupBtn.click();
      expect(harness.root.querySelectorAll("*").length).toBeLessThanOrEqual(1000);
      expect(harness.main.querySelectorAll("section[data-config-group]").length).toBe(2);
      expect(harness.main.querySelectorAll("tr[data-check-id]").length).toBe(46);
      handle!.destroy();
    } finally {
      harness.restoreGlobal();
    }
  });

  it("handles grouping, search, filters, focus preservation, stale, backoff, and 401 halt", async () => {
    const now = 1797382800000;
    let checksPayload: CheckInfo[] = [
      { id: "api", name: "Public API", kind: "http", group: "Web", link: "https://api.example/", stale: false, latest: { source: "server", checked_at_ms: now, duration_ms: 12, outcome: "up", status_code: 200 } },
      { id: "db", name: "Primary DB", kind: "tcp", group: "Storage", link: null, stale: false, latest: { source: "server", checked_at_ms: now, duration_ms: 45, outcome: "down", reason: "connect", detail: "connection refused" } },
      { id: "queue", name: "queue", kind: "http", group: null, link: null, stale: false, latest: null },
    ];
    let agentsPayload: AgentInfo[] = [
      { name: "nuc", last_contact_ms: now, online: true },
      { name: "backup", last_contact_ms: null, online: false },
    ];
    let mode: "ok" | "fail" | "unauth" = "ok";

    const harness = createDomHarness("overview");
    try {
      const handle = initDashboard(harness.doc, async (input) => {
        if (mode === "unauth") return new Response("unauthorized", { status: 401 });
        if (mode === "fail") return new Response("unavailable", { status: 503 });
        const path = String(input);
        if (path === "/api/v1/status") {
          return jsonResponse({
            captured_at_ms: now,
            server: { started_at_ms: now - 65_000, uptime_ms: 65_000, startup_grace_ms: 0, in_startup_grace: false },
            checks: checksPayload,
            agents: agentsPayload,
          });
        }
        return new Response("not found", { status: 404 });
      })!;

      await handle.refresh();
      const groups = harness.main.querySelectorAll("section.group");
      expect(groups.map((g) => g.getAttribute("data-group"))).toEqual(["attention", "pending", "up"]);
      expect(harness.main.querySelectorAll("dl").length).toBe(0);
      expect(harness.main.querySelector("[data-vigilo-server-meta]")?.textContent).toContain("Server started ");
      const dbRow = harness.main.querySelector('tr[data-check-id="db"]')!;
      expect(dbRow.children[0].textContent).toBe("Primary DB");
      expect(dbRow.children[1].textContent).toBe("Storage");
      expect(dbRow.children[2].textContent).toBe("TCP");
      expect(dbRow.children[3].textContent).toBe("Down");
      expect(dbRow.children[4].textContent).toBe("Connect");
      const apiRow = harness.main.querySelector('tr[data-check-id="api"]')!;
      expect(apiRow.children[0].textContent).toBe("Public API (Link)");

      // Focus the `api` check link while it is in `up`, then move it to `attention` on refresh.
      const apiLink = harness.main.querySelector('tr[data-check-id="api"] a')!;
      apiLink.focus();
      expect(harness.activeElement).toBe(apiLink);

      checksPayload = [
        { id: "api", name: "Public API", kind: "http", group: "Web", link: null, stale: false, latest: { source: "server", checked_at_ms: now + 30_000, duration_ms: 5001, outcome: "down", reason: "timeout" } },
        { id: "db", name: "Primary DB", kind: "tcp", group: "Storage", link: null, stale: false, latest: { source: "server", checked_at_ms: now + 30_000, duration_ms: 45, outcome: "down", reason: "connect" } },
        { id: "queue", name: "queue", kind: "http", group: null, link: null, stale: false, latest: null },
      ];
      await handle.refresh();
      expect(harness.activeElement?.textContent).toBe("Public API");
      expect(apiRow.children[0].textContent).toBe("Public API");
      expect(harness.main.querySelectorAll('section[data-group="attention"] tr[data-check-id]').length).toBe(2);

      // Search matches ID, display name, and group.
      const search = harness.main.querySelector("#check-search")!;
      search.value = "storage";
      search.dispatchEvent("input");
      expect(harness.main.querySelectorAll("tr[data-check-id]").map((r) => r.getAttribute("data-check-id"))).toEqual([
        "db",
      ]);
      search.value = "que";
      search.dispatchEvent("input");
      expect(harness.main.querySelectorAll("tr[data-check-id]").map((r) => r.getAttribute("data-check-id"))).toEqual([
        "queue",
      ]);
      search.value = "";
      search.dispatchEvent("input");

      const filterBtns = harness.main.querySelectorAll(".filter-group button");
      const healthyBtn = filterBtns.find((b) => b.textContent === "Healthy")!;
      healthyBtn.click();
      expect(healthyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(harness.main.querySelector("p")?.textContent).toBe("No checks match the active filter.");
      const allBtn = filterBtns.find((b) => b.textContent === "All")!;
      allBtn.click();

      // Configured group selector & By group mode with focus preservation.
      const groupSelect = harness.main.querySelector("#check-group-filter")!;
      expect(groupSelect.hidden).toBe(false);
      expect(groupSelect.querySelectorAll("option").map((o) => o.getAttribute("value"))).toEqual([
        "all",
        "group:Storage",
        "group:Web",
        UNGROUPED_KEY,
      ]);

      const apiFocusLink = harness.main.querySelector('tr[data-check-id="api"] a')!;
      apiFocusLink.focus();
      const byGroupBtn = filterBtns.find((b) => b.textContent === "By group")!;
      byGroupBtn.click();
      expect(byGroupBtn.getAttribute("aria-pressed")).toBe("true");
      expect(harness.activeElement?.textContent).toBe("Public API");
      const configSections = harness.main.querySelectorAll("section[data-config-group]");
      expect(configSections.map((s) => s.getAttribute("data-config-group"))).toEqual([
        "group:Storage",
        "group:Web",
        UNGROUPED_KEY,
      ]);
      expect(configSections[0].querySelector(".group-summary")?.textContent).toContain("1 needs attention");

      groupSelect.value = "group:Storage";
      groupSelect.dispatchEvent("change");
      expect(harness.main.querySelectorAll("tr[data-check-id]").map((r) => r.getAttribute("data-check-id"))).toEqual([
        "db",
      ]);
      groupSelect.value = UNGROUPED_KEY;
      groupSelect.dispatchEvent("change");
      expect(harness.main.querySelectorAll("tr[data-check-id]").map((r) => r.getAttribute("data-check-id"))).toEqual([
        "queue",
      ]);
      groupSelect.value = "all";
      groupSelect.dispatchEvent("change");
      filterBtns.find((b) => b.textContent === "By status")!.click();

      // Pause & disconnected & 401 states.
      const pauseBtn = harness.live.querySelector("button")!;
      pauseBtn.click();
      expect(pauseBtn.getAttribute("aria-pressed")).toBe("true");
      expect(harness.live.querySelector(".pill")?.textContent).toBe("Paused");
      pauseBtn.click();
      expect(pauseBtn.getAttribute("aria-pressed")).toBe("false");

      mode = "fail";
      await handle.refresh();
      expect(harness.live.querySelector(".pill")?.textContent).toBe("Disconnected");
      expect(harness.banner.hidden).toBe(false);
      expect(harness.announce.textContent).toContain("Connection lost");

      mode = "unauth";
      await handle.refresh();
      expect(harness.live.querySelector(".pill")?.textContent).toBe("Auth required");
      expect(harness.banner.textContent).toContain("Authentication required");

      // Visibility pause/resume.
      harness.setVisibility("hidden");
      harness.setVisibility("visible");
      handle.destroy();
    } finally {
      harness.restoreGlobal();
    }

    // Checks page drill-down, availability strip, latency chart, diagnostic callout, pushState/popstate, and pagination.
    const checksHarness = createDomHarness("checks", "http://127.0.0.1:8080/checks?check=api");
    try {
      const apiDetail: CheckDetail = {
        id: "api",
        name: "Public API",
        kind: "http",
        group: "Web",
        link: "https://api.example/",
        interval_ms: 15_000,
        timeout_ms: 5_000,
        expected_status: [200, 204],
        follow_redirects: false,
        stale: false,
        latest: {
          source: "server",
          checked_at_ms: now,
          duration_ms: 42,
          outcome: "down",
          reason: "unexpected_response",
          status_code: 503,
          tls_expires_at_ms: now + 5 * 86_400_000,
          detail: "expected 200, got 503",
        },
      };
      const dbDetail: CheckDetail = {
        id: "db",
        name: "Primary DB",
        kind: "tcp",
        group: "Storage",
        link: null,
        interval_ms: 30_000,
        timeout_ms: 2_000,
        expected_status: null,
        follow_redirects: null,
        stale: false,
        latest: {
          source: "server",
          checked_at_ms: now,
          duration_ms: 9,
          outcome: "up",
        },
      };
      const apiHistoryPage1: HistoryPage = {
        samples: [
          {
            source: "server",
            checked_at_ms: now,
            duration_ms: 42,
            outcome: "down",
            reason: "unexpected_response",
            status_code: 503,
            tls_expires_at_ms: now + 5 * 86_400_000,
            detail: "expected 200, got 503",
          },
          {
            source: "server",
            checked_at_ms: now - 15_000,
            duration_ms: 19,
            outcome: "up",
            status_code: 200,
            tls_expires_at_ms: now + 5 * 86_400_000,
          },
        ],
        next_cursor: "page2",
      };
      const apiHistoryPage2: HistoryPage = {
        samples: [
          {
            source: "server",
            checked_at_ms: now - 30_000,
            duration_ms: 24,
            outcome: "up",
            status_code: 200,
            tls_expires_at_ms: now + 5 * 86_400_000,
          },
        ],
        next_cursor: null,
      };
      const dbHistoryPage: HistoryPage = {
        samples: [
          {
            source: "server",
            checked_at_ms: now,
            duration_ms: 9,
            outcome: "up",
          },
        ],
        next_cursor: null,
      };

      let denyPoll = false;
      let pendingPage = false;
      const handle = initDashboard(checksHarness.doc, async (input, options) => {
        if (denyPoll) return new Response(null, { status: 403 });
        const reqUrl = new URL(String(input), "http://127.0.0.1");
        const path = reqUrl.pathname;
        if (path === "/api/v1/status") {
          return jsonResponse({
            captured_at_ms: now,
            server: { started_at_ms: now - 65_000, uptime_ms: 65_000, startup_grace_ms: 0, in_startup_grace: false },
            checks: checksPayload,
            agents: agentsPayload,
          });
        }
        if (path === "/api/v1/checks/api") return jsonResponse(apiDetail);
        if (path === "/api/v1/checks/db") return jsonResponse(dbDetail);
        if (path === "/api/v1/checks/api/history") {
          const cursor = reqUrl.searchParams.get("cursor");
          if (!cursor) return jsonResponse(apiHistoryPage1);
          if (pendingPage) {
            return new Promise<Response>((_, reject) => {
              options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            });
          }
          return cursor === "retry" ? jsonResponse(apiHistoryPage2) : new Response(null, { status: 503 });
        }
        if (path === "/api/v1/checks/db/history") return jsonResponse(dbHistoryPage);
        return new Response("not found", { status: 404 });
      })!;

      await handle.refresh();
      const detailSection = checksHarness.main.querySelector(".check-detail")!;
      expect(detailSection.querySelector("h2")?.textContent).toBe("Public API");
      expect(detailSection.querySelector(".detail-id")?.textContent).toBe("ID: api");
      expect(detailSection.querySelector(".diag-callout")?.textContent).toContain("expected 200, got 503");
      expect(detailSection.querySelector(".diag-callout")?.textContent).toContain("TLS certificate:");
      expect(detailSection.querySelector(".detail-grid")?.textContent).toContain("200, 204");
      expect(detailSection.querySelector(".detail-grid")?.textContent).toContain("15s");

      // SVG availability strip and latency chart with interactive readout & accessible fallback.
      const availSvg = detailSection.querySelector("svg.avail-svg")!;
      expect(availSvg.querySelector("title")?.textContent).toContain("50.0%");
      expect(availSvg.querySelector("desc")?.textContent).toContain("1 passing and 1 failing");
      const firstBar = availSvg.querySelectorAll("rect.avail-bar")[0];
      firstBar.dispatchEvent("focus");
      expect(detailSection.querySelector(".chart-readout")?.textContent).toContain("Up");

      firstBar.dispatchEvent("keydown", { currentTarget: firstBar, key: "ArrowRight", preventDefault() {} });
      expect(checksHarness.activeElement).toBe(firstBar.nextElementSibling);
      const latencySvg = detailSection.querySelector("svg.chart-svg")!;
      expect(latencySvg.querySelector("title")?.textContent).toContain("2 samples");
      expect(latencySvg.querySelectorAll("circle.chart-point").length).toBe(1);
      expect(latencySvg.querySelectorAll("rect.chart-point").length).toBe(1);
      expect(detailSection.querySelector("details.chart-alt")?.textContent).toContain("Unexpected response: 1");

      const historyHeading = checksHarness.main.querySelectorAll("h2").find((h) =>
        h.textContent.startsWith("History for ")
      );
      expect(historyHeading?.textContent).toBe("History for Public API");
      const historyWrap = checksHarness.main.querySelector("[data-vigilo-history]")!;
      const headers = historyWrap.querySelectorAll("thead th").map((th) => th.textContent);
      expect(headers).toEqual(["Time (UTC)", "Result", "Reason", "HTTP status", "TLS expiry", "Duration", "Detail"]);
      const rowCells = historyWrap.querySelectorAll("tbody td").map((td) => td.textContent);
      expect(rowCells[1]).toBe("Down");
      expect(rowCells[2]).toBe("Unexpected response");
      expect(rowCells[3]).toBe("503");
      expect(rowCells[4]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(rowCells[5]).toBe("42 ms");
      expect(rowCells[6]).toBe("expected 200, got 503");

      // Load older samples via cursor & keep merged samples deduplicated across polls.
      const loadMoreBtn = detailSection.querySelector(".history-actions button")!;
      expect(loadMoreBtn.textContent).toBe("Load older samples");
      loadMoreBtn.focus();
      loadMoreBtn.click();
      expect(checksHarness.activeElement?.getAttribute("aria-disabled")).toBe("true");
      await new Promise((r) => setTimeout(r, 0));
      expect(checksHarness.activeElement?.getAttribute("aria-disabled")).toBe("false");
      apiHistoryPage1.next_cursor = "retry";
      await handle.refresh();
      checksHarness.main.querySelector(".history-actions button")!.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(3);
      expect(checksHarness.main.querySelector(".history-actions button")).toBeNull();
      expect(checksHarness.activeElement).toBe(checksHarness.main.querySelector(".history-section"));

      await handle.refresh();
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(3);

      // History filter: Failures only.
      const histBtns = checksHarness.main.querySelectorAll(".history-header button");
      histBtns.find((b) => b.textContent.startsWith("Failures only"))!.click();
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(1);
      checksHarness.main.querySelectorAll(".history-header button").find((b) => b.textContent.startsWith("All"))!.click();
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(3);

      const breakdown = checksHarness.main.querySelector("details")!;
      breakdown.open = true;
      histBtns[0].focus();
      await handle.refresh();
      expect(checksHarness.main.querySelector("details")).toBe(breakdown);
      apiHistoryPage1.samples.pop();
      apiHistoryPage1.samples.unshift({ ...apiHistoryPage1.samples[0], checked_at_ms: now + 15000 });
      await handle.refresh();
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(4);
      expect(checksHarness.main.querySelector("details")?.open).toBe(true);
      expect(checksHarness.activeElement).toBe(checksHarness.main.querySelector(".history-header button"));
      expect(checksHarness.main.querySelectorAll('.chart-point[tabindex="0"]')).toHaveLength(1);

      // In-place check selection updates URL and loads db drill-down.
      const dbLink = checksHarness.main.querySelector('tr[data-check-id="db"] a')!;
      dbLink.click();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      expect(checksHarness.pushedUrls).toEqual(["/checks?check=db"]);
      expect(checksHarness.locationHref).toBe("http://127.0.0.1:8080/checks?check=db");
      expect(checksHarness.main.querySelector(".check-detail h2")?.textContent).toBe("Primary DB");
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr").length).toBe(1);

      expect(checksHarness.main.querySelector("details.chart-alt")).toBeNull();
      expect(checksHarness.main.querySelector(".history-jump")).not.toBeNull();

      // Browser back/popstate switches selection back to api.
      checksHarness.triggerPopState("/checks?check=api");
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      expect(checksHarness.main.querySelector(".check-detail h2")?.textContent).toBe("Public API");

      pendingPage = true;
      checksHarness.main.querySelector(".history-actions button")!.click();
      expect(checksHarness.main.querySelector(".history-actions button")?.textContent).toBe("Loading...");
      denyPoll = true;
      await handle.refresh();
      expect(checksHarness.main.querySelector(".history-actions button")).toBeNull();
      expect(checksHarness.main.querySelectorAll("[data-vigilo-history] tbody tr")).toHaveLength(2);
      handle.destroy();
    } finally {
      checksHarness.restoreGlobal();
    }

    // pure model boundary checks
    expect(safeHttpUrl("https://example.com/ok")).toBe("https://example.com/ok");
    expect(safeHttpUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080/");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("  ")).toBeNull();
    expect(configuredGroups(checksPayload).map((g) => g.key)).toEqual(["group:Storage", "group:Web", UNGROUPED_KEY]);
    expect(groupChecksByConfiguredGroup(checksPayload, "", "all").map((g) => g.label)).toEqual([
      "Storage",
      "Web",
      "Ungrouped",
    ]);
    const reserved = ["all", "__ungrouped__", null].map((group) => ({ ...checksPayload[0], group }));
    expect(groupChecksByConfiguredGroup(reserved, "", "all")).toHaveLength(3);
    for (const { key } of configuredGroups(reserved)) {
      expect(groupChecksByConfiguredGroup(reserved, "", "all", key)[0].checks).toHaveLength(1);
    }
    expect(formatDurationMs(500)).toBe("500 ms");
    expect(formatDurationMs(15_000)).toBe("15s");
    expect(formatDurationMs(1_500)).toBe("1.5s");
    expect(formatExpectedStatus(null)).toBe("2xx (default)");
    expect(formatExpectedStatus([405, 401])).toBe("401, 405");
    expect(formatTlsExpiry(now + 5 * 86_400_000, now).tone).toBe("warn");
    expect(formatTlsExpiry(now - 2 * 86_400_000, now)).toMatchObject({ tone: "bad", summary: "Expired 2d ago" });
    expect(formatTlsExpiry(now + 30 * 86_400_000, now).tone).toBe("ok");
    expect(niceScaleMax(0)).toBe(10);
    expect(niceScaleMax(42)).toBe(50);
    expect(niceScaleMax(210)).toBe(250);
    const merged = mergeHistorySamples(
      [{ source: "server", checked_at_ms: 2000, duration_ms: 10, outcome: "up" }],
      [
        { source: "server", checked_at_ms: 2000, duration_ms: 10, outcome: "up" },
        { source: "server", checked_at_ms: 1000, duration_ms: 20, outcome: "down", reason: "timeout" },
      ],
    );
    expect(merged.length).toBe(2);
    expect(summarizeSamples([])).toMatchObject({ total: 0, medianMs: null, availabilityPct: null });
    const tied = summarizeSamples([{ ...merged[0], duration_ms: 42 }, merged[0]]);
    expect(tied.latestMs).toBe(42);
    expect(tied.chronological.map((sample) => sample.duration_ms)).toEqual([10, 42]);
    const sampleStats = summarizeSamples(merged);
    expect(sampleStats.availabilityPct).toBe(50);
    expect(sampleStats.medianMs).toBe(15);
    expect(sampleStats.p95Ms).toBe(20);
    expect(sampleStats.reasonCounts).toEqual([{ reason: "timeout", label: "Timed out", count: 1 }]);
    expect(buildAvailabilitySlots(sampleStats.chronological, 60).map((s) => s.tone)).toEqual(["bad", "ok"]);
    expect(buildAvailabilitySlots(Array.from({ length: 120 }, (_, i) => ({
      source: "server",
      checked_at_ms: i * 1000,
      duration_ms: 10,
      outcome: i % 2 === 0 ? "up" : "down",
    })), 10).every((s) => s.tone === "warn")).toBe(true);
    const backdated = summarizeSamples([{ ...merged[0], checked_at_ms: 1500 }, ...merged]).chronological;
    const series = buildLatencySeries(backdated, 600, 170, { top: 14, right: 12, bottom: 26, left: 48 });
    expect(series.points.map((p) => p.x)).toEqual([48, 318, 588]);
    expect(series.linePath).toStartWith("M");
    expect(series.areaPath).toEndWith("Z");
    const singleSeries = buildLatencySeries([merged[0]], 600, 170, { top: 14, right: 12, bottom: 26, left: 48 });
    expect(singleSeries.points.length).toBe(1);
    expect(singleSeries.areaPath).toBe("");

    expect(formatUptime(3661_000)).toBe("1h1m1s");
    let clock = syncUptimeClock(undefined, { started_at_ms: 1000, uptime_ms: 10_000 }, 20_000);
    expect(currentUptimeMs(clock, "live", 23_400)).toBe(13_400);
    // Minor (<1.5s) poll latency drift stays monotonic rather than jumping backward.
    clock = syncUptimeClock(clock, { started_at_ms: 1000, uptime_ms: 14_800 }, 25_000);
    expect(currentUptimeMs(clock, "live", 25_000)).toBe(15_000);
    // Server restart resets clock cleanly.
    clock = syncUptimeClock(clock, { started_at_ms: 30_000, uptime_ms: 1_000 }, 31_000);
    expect(currentUptimeMs(clock, "live", 32_000)).toBe(2_000);
    // Freeze on disconnect/stale/pause stops ticking without jumping.
    const frozen = freezeUptimeClock(clock, 34_000);
    expect(currentUptimeMs(frozen, "disconnected", 40_000)).toBe(4_000);
    expect(currentUptimeMs(frozen, "stale", 40_000)).toBe(4_000);
    expect(currentUptimeMs(frozen, "paused", 40_000)).toBe(4_000);
    expect(currentUptimeMs(frozen, "unauthorized", 40_000)).toBe(4_000);
    expect(checkDisplayName({ id: "api", kind: "http" })).toBe("api");
    expect(checkDisplayName({ id: "api", name: "Public API", kind: "http" })).toBe("Public API");
    expect(checkOutcomeLabel({ id: "q", kind: "http", latest: null }, true)).toBe("Startup grace");
    expect(checkOutcomeLabel({ id: "job", kind: "reported", latest: null }, true)).toBe("Pending");
    expect(checkOutcomeLabel({ id: "q", kind: "http", latest: null }, false)).toBe("Pending");
    expect(checkOutcomeLabel({ id: "q", kind: "http", stale: true, latest: { source: "server", checked_at_ms: 0, duration_ms: 1, outcome: "up" } })).toBe("Up (Stale)");
    expect(checkOutcomeTone({ id: "q", kind: "http", stale: true, latest: { source: "server", checked_at_ms: 0, duration_ms: 1, outcome: "up" } })).toBe("warn");
    expect(kindLabel("http")).toBe("HTTP");
    expect(kindLabel("tcp")).toBe("TCP");
    expect(reasonLabel("unexpected_response")).toBe("Unexpected response");
    expect(reasonLabel("timeout")).toBe("Timed out");
    expect(reasonLabel(null)).toBe("");
    expect(nextBackoffMs(0)).toBe(POLL_INTERVAL_MS);
    expect(nextBackoffMs(1)).toBe(10_000);
    expect(nextBackoffMs(2)).toBe(20_000);
    expect(nextBackoffMs(3)).toBe(40_000);
    expect(nextBackoffMs(4)).toBe(MAX_BACKOFF_MS);
    expect(nextBackoffMs(5)).toBe(MAX_BACKOFF_MS);
    expect(deriveConnectionState({ paused: false, conn: "live", lastOkMs: 1000, nowMs: 1000 + STALE_AFTER_MS + 1 })).toBe("stale");
    expect(selectStatusMessage("stale", 0).banner).toContain("stale");
    expect(filterAgents(agentsPayload, "nuc", "online").map((a) => a.name)).toEqual(["nuc"]);
    expect(filterAndGroupChecks(checksPayload, "", "all").attention.length).toBe(2);
    expect(summarizeCounts(checksPayload, agentsPayload).onlineAgents).toBe(1);
  });

  it("serves embedded assets behind admin auth with ETag/304 and agrees with /api/v1/*", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const dir = fixture.path;
    const password = "dashboard-admin-secret";
    const readerToken = "ab".repeat(32);
    await Bun.write(join(dir, "password"), `${password}\n`);
    await Bun.write(join(dir, "reader"), readerToken);
    await Bun.write(join(dir, "agent"), "cd".repeat(32));
    const configPath = await writeConfig(dir, {
      storage: { path: join(dir, "state.db") },
      admin: { username: "admin", password_file: join(dir, "password") },
      readers: { client: { token_file: join(dir, "reader") } },
      agents: { nuc: { token_file: join(dir, "agent") } },
      checks: {
        downcheck: { url: "http://127.0.0.1:0/down", interval: "1h" },
      },
    });
    const adminHeaders = { authorization: `Basic ${btoa(`admin:${password}`)}` };
    const readerHeaders = { authorization: `Bearer ${readerToken}` };

    await checkServer(configPath, "SIGTERM", async (address) => {
      expect((await request(address, "/assets/app.js")).status).toBe(401);
      expect((await request(address, "/assets/app.js", { headers: readerHeaders })).status).toBe(401);
      expect((await request(address, "/assets/app.css", { headers: readerHeaders })).status).toBe(401);

      const overview = await request(address, "/", { headers: adminHeaders });
      expect(overview.status).toBe(200);
      expect(overview.body).toContain("class='skip-link'");
      expect(overview.body).toContain("aria-current='page'");
      expect(overview.body).toContain("data-vigilo-page='overview'");
      expect(overview.body).toContain("data-vigilo-live");
      expect(overview.body).toContain("data-vigilo-overview");

      const cssMatch = /\/assets\/app\.css\?v=([0-9a-f]+)/.exec(overview.body);
      const jsMatch = /\/assets\/app\.js\?v=([0-9a-f]+)/.exec(overview.body);
      expect(cssMatch).not.toBeNull();
      expect(jsMatch).not.toBeNull();
      expect(cssMatch![1]).toBe(jsMatch![1]);

      const jsRes = await request(address, `/assets/app.js?v=${jsMatch![1]}`, { headers: adminHeaders });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(jsRes.headers.get("cache-control")).toBe("private, no-cache");
      const etag = jsRes.headers.get("etag");
      expect(etag).toMatch(/^"sha256-[0-9a-f]{16}"$/);

      const asset = (headers: Record<string, string>) =>
        request(address, "/assets/app.js", { headers: { ...adminHeaders, ...headers } });
      const denied = await request(address, "/assets/app.js", {
        headers: { ...readerHeaders, "if-none-match": etag!, range: "bytes=2-9" },
      });
      expect(denied.status).toBe(401);
      expect(denied.headers.has("etag")).toBe(false);
      for (const validator of [etag!, `W/${etag}`, "*"]) {
        const cached = await asset({ "if-none-match": validator });
        expect(cached.status).toBe(304);
        expect(cached.headers.get("etag")).toBe(etag);
        expect(cached.body).toBe("");
      }
      expect((await asset({ "if-match": '"stale"' })).status).toBe(412);

      const size = Buffer.byteLength(jsRes.body);
      const partial = await asset({ range: "bytes=2-9", "if-range": etag! });
      expect(partial.status).toBe(206);
      expect(partial.headers.get("content-range")).toBe(`bytes 2-9/${size}`);
      expect(partial.headers.get("etag")).toBe(etag);
      expect(Buffer.from(partial.body)).toEqual(Buffer.from(jsRes.body).subarray(2, 10));
      const unsatisfiable = await asset({ range: `bytes=${size}-` });
      expect(unsatisfiable.status).toBe(416);
      expect(unsatisfiable.headers.get("content-range")).toBe(`bytes */${size}`);
      const stale = await asset({ range: "bytes=2-9", "if-range": '"stale"' });
      expect(stale.status).toBe(200);
      expect(stale.body).toBe(jsRes.body);

      // API/UI parity against live /api/v1/status, /api/v1/checks/{id}, and /history data.
      const statusApi = JSON.parse((await request(address, "/api/v1/status", { headers: adminHeaders })).body) as StatusSnapshot;
      const counts = summarizeCounts(statusApi.checks, statusApi.agents);
      expect(counts.attention + counts.pending + counts.up).toBe(1);
      expect(counts.onlineAgents).toBe(0);
      expect(counts.totalAgents).toBe(1);
      const checkDetailApi = JSON.parse((await request(address, "/api/v1/checks/downcheck", { headers: adminHeaders })).body) as CheckDetail;
      expect(checkDetailApi.id).toBe("downcheck");
      expect(checkDetailApi.kind).toBe("http");
      expect(checkDetailApi.interval_ms).toBe(3_600_000);
      const historyApi = JSON.parse((await request(address, "/api/v1/checks/downcheck/history?limit=100", { headers: adminHeaders })).body) as HistoryPage;
      expect(Array.isArray(historyApi.samples)).toBe(true);

      const agentsPage = await request(address, "/agents", { headers: adminHeaders });
      expect(agentsPage.status).toBe(200);
      expect(agentsPage.body).toContain("data-vigilo-page='agents'");
      expect(agentsPage.body).toContain("Never seen");
    });
  }, testTimeoutMs);
});
