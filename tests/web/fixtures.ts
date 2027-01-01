import { expect } from "bun:test";
import type { Window as HappyWindow } from "happy-dom";
import { gzipSync } from "node:zlib";
import { initAgents } from "../../web/agents";
import { initChecks } from "../../web/checks";
import { initDashboard } from "../../web/dashboard";
import { initResources } from "../../web/resources";
import { initIncidents } from "../../web/incidents";
import { initSources } from "../../web/sources";
import { type FetchPage, POLL_INTERVAL_MS } from "../../web/connection";
import type { Incident } from "../../web/incident";
import type { CheckInfo, ServerInfo } from "../../web/model";
import type { Readiness } from "../../web/readiness";

declare global {
  interface Window {
    readonly happyDOM: HappyWindow["happyDOM"];
  }
}

export const policy = {
  availability: {
    captured_at_ms: 1700000100000,
    windows: ([1, 7, 30] as const).map(days => ({
      days, up_ms: 0, down_ms: 0, unknown_ms: days * 86_400_000, uptime_percent: null,
    })),
  },
  guest: null,
  source: "server", report_within_ms: null, success_within_ms: null,
  failure_threshold: 3, recovery_threshold: 2, reminder_interval_ms: null, depends_on: [] as string[],
};
export const reportedPolicy = { ...policy, availability: null, source: "host", report_within_ms: 180000 };
export const statusPath = "/api/v1/status?view=summary";
export const overviewPath = "/api/v1/incidents?state=firing&limit=3";
export const readinessPath = "/api/v1/readiness";
export const sampleDefaults = { result: null, reason: null, detail: null, status_code: null, tls_expires_at_ms: null };
export const server = { started_at_ms: 0, uptime_ms: 10, startup_grace_ms: 100, in_startup_grace: true } satisfies ServerInfo;
export const invalidDiagnostics = ["", "x".repeat(257), "é".repeat(128) + "x", "\ud800", "\0"];
export const evidenceFields = {
  source: "host", reason: null, status_code: null, detail: null, suppressed_by: null, silenced_by: null,
  consecutive_failures: 1, consecutive_successes: 0,
};
export const incidentFields = {
  ...evidenceFields, check_id: "backup", recovered_at_ms: null, last_success_at_ms: null, next_reminder_at_ms: null,
};
const action = { check_id: "backup", suppression_reason: null, completed_at_ms: null };
export const result = { duration_ms: null, status_code: null, error_code: null, detail: null };
export const notification = {
  ...action, event_id: "incident:4:open:alerts", event_kind: "open", destination: "alerts", destination_kind: "ntfy",
  last_status_code: null, last_error: null, next_attempt_at_ms: null,
};
export const automation = { id: 1, ...action, ...result, kind: "http_get", attempted_at_ms: null };
export const forbidden = () => new Response("forbidden", { status: 403 });
export const emptyIncidents = { incidents: [], next_cursor: null };
export const incident = {
  ...incidentFields, id: 4, check_name: "Backup", state: "firing", reason: "missing_report",
  opened_at_ms: 1000, last_evidence_at_ms: 2000,
} satisfies Incident;
export const backup = {
  id: "backup", name: "Backup", kind: "reported", group: null, link: null, stale: true, latest: null,
} satisfies CheckInfo;

export const ready = {
  ready: true,
  captured_at_ms: 1700000100000,
  storage: "writable",
  sampled_at_ms: 1700000099000,
  active_probes: 2,
  overdue_probes: [],
  last_evaluation_at_ms: 1700000099500,
  evaluation_overdue: false,
  overdue_reports: 0,
  dry_run: false,
  actions: {
    pending_notifications: 0,
    pending_automations: 0,
    last_attempt_at_ms: null,
    last_attempt_outcome: null,
  },
} satisfies Readiness;

export function jsonResponse(body: unknown, status = 200) {
  return Response.json(body, { status });
}

export function get<T extends Element = HTMLElement>(selector: string, root: ParentNode = document) {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`missing element: ${selector}`);
  return element;
}

export const nextTurn = () => Bun.sleep(0);
export const nextFrame = () => new Promise(window.requestAnimationFrame.bind(window));

export function clickAndWait(element: HTMLElement) {
  element.click();
  return nextTurn();
}

export function chooseWindow(size: number, selector = '[aria-label="Inventory result window"]') {
  const select = get<HTMLSelectElement>(selector);
  select.focus();
  select.value = String(size);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
export const chartWindow = (size: number) => chooseWindow(size, '[data-focus="window"]');

const table = '<div class="table-scroll"></div>';
const pages = {
  overview: {
    init: initDashboard,
    html: '<section data-vigilo-monitor></section><div data-vigilo-overview></div><footer data-vigilo-server-meta><dl><dt>Uptime</dt><dd>0s</dd></dl></footer>',
  },
  checks: {
    init: initChecks,
    html: table + "<section data-check-settings><h2>History for </h2><p>No results yet.</p></section>",
  },
  incidents: {
    init: initIncidents,
    html: `<div data-vigilo-incidents><form><input name="check"><select name="state">
      <option value=""></option><option>recovered</option><option>firing</option>
    </select></form></div>`,
  },
  agents: { init: initAgents, html: table },
  resources: { init: initResources, html: "<div data-vigilo-resources></div>" },
  sources: { init: initSources, html: "<div data-vigilo-sources></div>" },
};

export const openPath = "/api/v1/incidents?state=firing&limit=100";

export function createDomHarness(page: keyof typeof pages, href = "http://127.0.0.1:8080/") {
  const { init, html } = pages[page];
  let handle: ReturnType<typeof init>;
  window.happyDOM.setURL(href);
  document.body.innerHTML = `
    <div data-vigilo-live></div><div data-vigilo-announce></div><div data-vigilo-banner hidden></div>
    <main data-vigilo-page="${page}">${html}</main><span data-vigilo-tz>Times in UTC</span>`;
  return {
    get,
    root: document.body,
    main: get("main"),
    live: get("[data-vigilo-live]"),
    announce: get("[data-vigilo-announce]"),
    banner: get("[data-vigilo-banner]"),
    tz: get("[data-vigilo-tz]"),
    startChecks(fetch: FetchPage) {
      return this.start((path, options) => path === openPath ? Promise.resolve(jsonResponse(emptyIncidents)) : fetch(path, options));
    },
    start(fetch: FetchPage) {
      if (handle) throw new Error(`${page} is already running`);
      handle = init(document, fetch);
      if (!handle) throw new Error(`could not initialize ${page}`);
      return handle;
    },
    selectText(element: Element, start: number, end: number) {
      const selection = document.getSelection()!;
      const text = element.firstChild!;
      selection.setBaseAndExtent(text, start, text, end);
      return selection;
    },
    initialHistoryLength: history.length,
    setVisibility(value: DocumentVisibilityState) {
      Object.defineProperty(document, "visibilityState", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    },
    triggerPopState(nextHref: string) {
      history.replaceState(null, "", nextHref);
      window.dispatchEvent(new PopStateEvent("popstate"));
    },
    [Symbol.dispose]() {
      handle?.destroy();
      document.getSelection()?.removeAllRanges();
      Reflect.deleteProperty(document, "visibilityState");
      document.body.replaceChildren();
    },
  };
}

export async function checkOverviewBudget(statusJson: string, firingJson: string) {
  const readinessJson = JSON.stringify({
    ...ready,
    captured_at_ms: 1797382800000,
    sampled_at_ms: 1797382799000,
    active_probes: 23,
    last_evaluation_at_ms: 1797382799500,
    actions: { ...ready.actions, last_attempt_at_ms: 1797382700000, last_attempt_outcome: "sent" },
  } satisfies Readiness);
  const payloads = [statusJson, firingJson, readinessJson];
  const pollBytes = payloads.reduce((total, body) => total + Buffer.byteLength(body), 0);
  const pollGzipBytes = payloads.reduce((total, body) => total + gzipSync(body, { level: 9 }).length, 0);
  expect(pollBytes).toBeLessThanOrEqual(16 * 1024);
  expect(POLL_INTERVAL_MS).toBe(5_000);
  const pollsPerMin = 60_000 / POLL_INTERVAL_MS;
  expect(pollGzipBytes * pollsPerMin).toBeLessThanOrEqual(20 * 1024);

  using harness = createDomHarness("overview");
  const paths: string[] = [];
  const handle = harness.start(async (path) => {
    paths.push(path);
    if (path === overviewPath) return new Response(firingJson);
    if (path === statusPath) return new Response(statusJson);
    if (path === readinessPath) return new Response(readinessJson);
    return new Response("not found", { status: 404 });
  });
  paths.length = 0;
  await handle.refresh();
  expect(paths.sort()).toEqual([overviewPath, readinessPath, statusPath]);
  const elementCount = harness.root.querySelectorAll("*").length;
  expect(elementCount).toBeLessThanOrEqual(1000);
  expect(harness.main.querySelectorAll("tr[data-check-id]").length).toBe(46);
  expect(harness.main.querySelector("[data-vigilo-monitor]")?.textContent).toContain("Ready");

  const buttons = harness.main.querySelectorAll<HTMLButtonElement>(".filter-group button");
  const byGroup = [...buttons].find(button => button.textContent === "By group");
  if (!byGroup) throw new Error("missing group filter");
  byGroup.click();
  expect(harness.root.querySelectorAll("*").length).toBeLessThanOrEqual(1000);
  expect(harness.main.querySelectorAll("section[data-config-group]").length).toBe(2);
  expect(harness.main.querySelectorAll("tr[data-check-id]").length).toBe(46);
}
