// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  checkServer, getJson, openServerDatabase, postResults, request, temporaryDirectory, testTimeoutMs, tokenFile,
  waitUntil, writeConfig,
} from "./fixtures";
import { reader, spec, validate } from "./openapi";
import { isIncidents } from "../web/incident-api";
import { type AgentInfo, type CheckInfo, historyFor, isDetail, isStatus, type Sample } from "../web/model";
import { isReadiness } from "../web/readiness";
import { checkOverviewBudget, createDomHarness, overviewPath, readinessPath, statusPath } from "./web/fixtures";

function mainContent(html: string) {
  const content = /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1];
  if (!content) throw new Error("missing server-rendered main content");
  return content;
}

// Each view starts with an empty shell and reads through the same OpenAPI client.
function apiViews(address: string, authorization: string) {
  const api = reader(authorization);
  return async function checkView(
    page: Parameters<typeof createDomHarness>[0],
    route: string,
    inspect: (ui: ReturnType<typeof createDomHarness>) => void,
  ) {
    using ui = createDomHarness(page, address + route);
    // Surface contract errors that the poller would report as connection failures.
    const errors: unknown[] = [];
    ui.start(async (path, options) => {
      try {
        expect(options.method ?? "GET").toBe("GET");
        expect(options.credentials).toBe("same-origin");
        expect(path).toStartWith("/api/v1/");
        const { raw } = await api.responseFor(address, path.slice("/api/v1".length));
        return new Response(raw, { headers: { "content-type": "application/json" } });
      } catch (error) {
        errors.push(error);
        throw error;
      }
    });
    await waitUntil(() => ui.live.dataset.state !== "connecting", page + " from the monitoring API");
    if (errors.length) throw errors[0];
    expect(ui.live.dataset.state, page).toBe("live");
    inspect(ui);
  };
}

describe("Live dashboard integration", () => {
  it("reconstructs all six views from documented monitoring reads without server HTML", async () => {
    await using fixture = await temporaryDirectory();
    const source = "ab".repeat(32);
    const agent = "cd".repeat(32);
    const password = crypto.randomUUID();
    const passwordFile = join(fixture.path, "admin.password");
    await Bun.write(passwordFile, password);
    const config = await writeConfig(fixture.path, {
      admin: { username: "admin", password_file: passwordFile }, storage: { path: join(fixture.path, "state.db") },
      agents: { archive: await tokenFile(fixture.path, "agent", agent) },
      sources: { storage: await tokenFile(fixture.path, "source", source) },
      alert_policies: { space: { measurement: "available_bytes", below: 100, clear_at: 120 } },
      checks: {
        volume: {
          kind: "reported", source: "storage", collector: "filesystem", interval: "1m", report_within: "5m",
          alert_policy: "space", failure_threshold: 1, recovery_threshold: 2,
        },
      },
    });
    await checkServer(config, async address => {
      window.happyDOM.setURL(address);
      const heartbeat = await request(address, "/api/v1/report/heartbeat", {
        method: "POST", headers: { authorization: "Bearer " + agent }, body: JSON.stringify({ name: "archive" }),
      });
      expect(heartbeat.status, heartbeat.body).toBe(204);
      const now = Date.now();
      const sent = await postResults(address, source, [60, 50].map((available_bytes, i) => ({
        source: "storage", check: "volume", collector: "filesystem", run_id: "sample-" + i,
        observed_at_ms: now - 90_000 + i * 60_000, outcome: "healthy", reason: "measured",
        evidence: { total_bytes: 200, available_bytes, read_only: false },
      })));
      expect(sent.status, sent.body).toBe(204);

      const view = apiViews(address, `Basic ${btoa(`admin:${password}`)}`);
      await view("overview", "/", ui => {
        expect(ui.get('.metrics a[href="/resources"]').hidden).toBe(true);
        expect(ui.get('.metrics a[href="/checks?status=attention"]').textContent).toBe("1 open");
        expect(ui.get('[data-check-id="volume"] [data-field="reason"]').textContent).toBe("Incident open");
        expect(ui.get('[data-vigilo-monitor] [data-field="active-probes"]').textContent).toBe("0");
      });
      await view("checks", "/checks/volume", ui => {
        const trend = ui.get("[data-policy-trend]");
        expect(trend.textContent).toContain("60 B");
        expect(trend.textContent).toContain("50 B");
        expect(trend.querySelector("a")?.getAttribute("href")).toBe("/resources/volume?metric=available_bytes");
      });
      await view("resources", "/resources/volume?metric=available_bytes&window=1h", ui => {
        expect(ui.get(".resource-plot").textContent).toContain("2 / 60 readings");
        expect(ui.get("#resource-reading").textContent).toContain("50 B");
        const warning = ui.get('[data-resource="volume"] .resource-warning');
        expect(warning.textContent).toBe("Free space below 100 B");
        expect(warning.getAttribute("href")).toBe("/checks/volume?from=resources&metric=available_bytes&resource=volume&window=1h");
      });
      await view("incidents", "/incidents", ui => {
        expect(ui.get("#incident-1").getAttribute("href")).toBe("/incidents/1");
        expect(ui.main.querySelector(".incident-facts")).toBeNull();
      });
      await view("incidents", "/incidents/1", ui => {
        expect(ui.get(".incident-facts code").textContent).toBe("volume");
        expect(ui.get('[data-owner^="transition:"]').getAttribute("data-state")).toBe("firing");
      });
      await view("sources", "/reporting/sources", ui => {
        expect(ui.get('[data-check-id="volume"] [data-field="Latest run"]').textContent).toBe("sample-1");
      });
      await view("agents", "/reporting/agents", ui => {
        expect(ui.get('[data-agent-name="archive"] .pill').textContent).toBe("Online");
      });
      const recovering = await postResults(address, source, [{
        source: "storage", check: "volume", collector: "filesystem", run_id: "sample-2",
        observed_at_ms: now, outcome: "healthy", reason: "measured",
        evidence: { total_bytes: 200, available_bytes: 160, read_only: false },
      }]);
      expect(recovering.status, recovering.body).toBe(204);
      for (const page of ["overview", "checks"] as const) {
        await view(page, page === "overview" ? "/" : "/checks?status=attention", ui => {
          const row = ui.get('[data-group="attention"] [data-check-id="volume"]');
          expect(row.textContent).toContain("Up");
          expect(row.querySelector('[data-field="reason"]')?.textContent).toBe("Recovering");
          expect(row.querySelector("a[href='/incidents/1']")?.textContent).toBe("Open #1");
          if (page === "overview") expect(ui.get(".metrics").textContent).toContain("1 recovering");
        });
      }
      await view("checks", "/checks/volume", ui => {
        expect(ui.get('[data-focus="open"]').textContent).toContain("Open #1 · Recovery 1 / 2");
        expect(ui.main.textContent).toContain("Last failure · Measurement threshold");
      });
    });
  }, testTimeoutMs);

  it("keeps server-rendered incident detail on failed Back until the filtered list validates", async () => {
    await using fixture = await temporaryDirectory();
    const token = "ab".repeat(32);
    const config = await writeConfig(fixture.path, {
      auth: "none", storage: { path: join(fixture.path, "state.db") },
      sources: { host: await tokenFile(fixture.path, "source", token) },
      checks: { backup: { kind: "reported", source: "host", report_within: "3m", failure_threshold: 1 } },
    });
    await checkServer(config, async address => {
      const route = "/incidents/1?state=recovered";
      using ui = createDomHarness("incidents", address + route);
      const result = await postResults(address, token, {
        source: "host", check: "backup", run_id: "first", observed_at_ms: Date.now() - 1000, outcome: "failure",
      });
      expect(result.status, result.body).toBe(204);
      const page = await request(address, route);
      expect(page.status, page.body).toBe(200);
      ui.main.innerHTML = mainContent(page.body);
      const form = ui.get("form");
      expect(form.hidden).toBe(true);
      const detail = ui.get('[data-owner="detail:1"]');
      const transition = ui.get('[data-owner^="transition:"]');
      let available = false;
      const live = ui.start(async (path, options) => available
        ? fetch(new URL(path, address), options)
        : new Response(null, { status: 503 }));
      expect(transition.isConnected).toBe(true);
      ui.triggerPopState("/incidents?state=recovered");
      await live.refresh();
      expect(form.hidden).toBe(true);
      expect(detail.isConnected).toBe(true);
      expect(transition.isConnected).toBe(true);
      expect(ui.banner.textContent).toContain("Showing the previous view");
      available = true;
      await live.refresh();
      expect(form.isConnected).toBe(true);
      expect(form.hidden).toBe(false);
      expect(ui.get<HTMLSelectElement>('[name="state"]').value).toBe("recovered");
      expect(detail.isConnected).toBe(false);
      expect(transition.isConnected).toBe(false);
    });
  }, testTimeoutMs);

  it("hydrates the server resource view from the published inventory and time series", async () => {
    await using fixture = await temporaryDirectory();
    const token = "ab".repeat(32);
    const config = await writeConfig(fixture.path, {
      auth: "none", storage: { path: join(fixture.path, "state.db") },
      sources: {
        host: await tokenFile(fixture.path, "source", token),
        spare: await tokenFile(fixture.path, "spare", "cd".repeat(32)),
      },
      checks: {
        volume: { kind: "reported", source: "host", collector: "filesystem",
          name: "Archive & logs", interval: "1m", report_within: "5m" },
        backup: { kind: "reported", source: "spare", collector: "disk", interval: "1m", report_within: "5m" },
      },
    });
    await checkServer(config, async address => {
      const route = "/resources/volume?window=1h&metric=available_bytes&q=a";
      using ui = createDomHarness("resources", address + route);
      const at = Date.now() - 5000;
      const response = await postResults(address, token, {
        source: "host", check: "volume", observed_at_ms: at, collector: "filesystem", run_id: "first",
        outcome: "healthy", reason: "measured",
        evidence: { read_only: true, total_bytes: 4096, available_bytes: 1024, total_inodes: 100, available_inodes: 0 },
      });
      expect(response.status, response.body).toBe(204);
      const params = (key: string) => new URL(ui.get(`[data-focus="${key}"]`).getAttribute("href")!, address).searchParams;
      const filters = "q=Archive+%26+logs&scope=filesystem&sort=available_percent";
      const filterState = Object.fromEntries(new URLSearchParams(filters));
      const list = await request(address, "/resources?window=1h&" + filters);
      ui.main.innerHTML = mainContent(list.body);
      expect(ui.main.textContent).toContain("1 of 2 resources");
      expect(ui.main.querySelector('[data-focus="open:backup"]')).toBeNull();
      expect(ui.get('#resource-results p a').getAttribute("href")).toBe("/resources?sort=available_percent&window=1h");
      for (const key of ["open:volume", "reading:volume:available_bytes"]) {
        expect(ui.get('[data-focus="' + key + '"]').getAttribute("href")).toStartWith("/resources/volume?");
        expect(Object.fromEntries(params(key))).toMatchObject({ ...filterState, window: "1h" });
      }
      const page = await request(address, route);
      expect(page.status, page.body).toBe(200);
      expect((await request(address, "/resources/unknown")).status).toBe(404);
      expect((await request(address, "/resources/volume?window=1y")).status).toBe(400);
      const summary: unknown = JSON.parse((await request(address, statusPath)).body);
      if (!isStatus(summary)) throw new Error("unexpected resource status");
      expect(summary.resources).toMatchObject({ total: 2, current: 1, least_free_percent: 25 });
      ui.main.innerHTML = mainContent(page.body);
      expect(ui.get('[data-focus="open:volume"]').textContent).toBe("Archive & logs");
      const link = () => ui.get('[data-focus="window:7d"]');
      const links = () => ["resource-sources", "window:1h", "window:24h", "window:7d"].map(key =>
        ui.get(`[data-focus="${key}"]`).textContent);
      const serverLinks = links();
      const expectFilters = () => {
        expect(ui.get('[data-focus="resource-sources"]').getAttribute("href")).toBe("/reporting/sources?source=host");
        expect(ui.get('[data-focus="resource-results"]').getAttribute("href")).toBe("#resource-results");
        expect(Object.fromEntries(params("resource-check"))).toEqual({
          from: "resources", q: "a", resource: "volume", metric: "available_bytes", window: "1h",
        });
        expect(link().getAttribute("href")).toStartWith("/resources/volume?");
        expect(Object.fromEntries(params("window:7d"))).toEqual({
          q: "a", metric: "available_bytes", window: "7d",
        });
        expect(Object.fromEntries(params("close-resource"))).toEqual({ q: "a" });
      };
      expectFilters();
      const group = () => ui.get<HTMLDetailsElement>('[data-owner="source:spare"]');
      expect(group().open).toBe(true);
      group().open = false;
      expect(ui.get('[data-focus="resource-history"]').textContent).toContain("1 / 60");
      expect(ui.get('[data-focus="resource-history"] tbody th').textContent).toBe("Free space");
      expect(ui.get('[data-owner="resource:volume"] [data-field]').getAttribute("data-field")).toBe("available_bytes");
      const observed = () => ui.get('[data-focus="reading:volume:available_bytes"]');
      for (const a of [ui.get('[data-focus="open:volume"]'), observed()]) {
        expect(new URL(a.getAttribute("href")!, address).searchParams.get("window")).toBe("1h");
      }
      expect(observed().closest("[data-field]")?.getAttribute("title")).toBe("1024 bytes");
      expect(observed().textContent).toContain("1 KiB");
      expect(observed().textContent).toContain("25%");
      const warning = () => ui.get('[data-focus="check:volume"]');
      expect(warning().textContent).toBe("No free inodes");
      const requestPaths: string[] = [];
      link().focus();
      ui.start(async (path, options) => {
        requestPaths.push(path);
        return fetch(new URL(path, address), options);
      });
      await waitUntil(() => ui.live.textContent.includes("Live"), "resource hydration");
      expect(requestPaths).toEqual(["/api/v1/resources", "/api/v1/resources/volume?window=1h"]);
      expect(document.activeElement).toBe(link());
      expect(links()).toEqual(serverLinks);
      expectFilters();
      expect(group().open).toBe(false);
      expect(ui.get(".resource-plot").textContent).toContain("1 / 60");
      expect(observed().textContent).toContain("25%");
      expect(warning().textContent).toBe("No free inodes");
      expect(ui.get(".resource-detail .resource-measures").textContent).toContain("0% free");
      expect(ui.get('[data-field="read_only"]').textContent).toContain("Yes");
      expect(ui.get("#resource-reading").textContent).toContain("1 KiB");
      expect(ui.get("#resource-reading").title).toBe("1024 bytes");
    });
  }, testTimeoutMs);

  it("preserves selected policy evidence through first refresh after a tied failure revokes a success", async () => {
    await using fixture = await temporaryDirectory();
    const token = "ab".repeat(32);
    const config = await writeConfig(fixture.path, {
      auth: "none", storage: { path: join(fixture.path, "state.db") },
      sources: { host: await tokenFile(fixture.path, "source", token) },
      alert_policies: { daily: { success_within: "26h" } },
      checks: { backup: { kind: "reported", source: "host", report_within: "3m", alert_policy: "daily" } },
    });
    await checkServer(config, async address => {
      window.happyDOM.setURL(address);
      const timing = async () => {
        const response = await request(address, "/api/v1/checks/backup");
        expect(response.status).toBe(200);
        const detail: unknown = JSON.parse(response.body);
        if (!isDetail(detail) || !detail.job_timing) throw new Error("missing backup timing");
        return detail.job_timing;
      };
      const registered = await timing();
      const observed_at_ms = Date.now() - 1000;
      const report = { source: "host", check: "backup", observed_at_ms };
      for (const outcome of ["success", "failure"]) {
        const res = await postResults(address, token, { ...report, outcome, run_id: outcome });
        expect(res.status, res.body).toBe(204);
        expect((await timing()).last_success_at_ms).toBe(outcome === "success" ? observed_at_ms : null);
      }
      expect((await timing()).success_due_at_ms).toBe(registered.success_due_at_ms);

      const history = await getJson(address, "/api/v1/checks/backup/history", historyFor("backup"));
      const success = history.samples.find(sample => sample.result?.run_id === "success");
      if (!success) throw new Error("missing reported success");
      const route = "/checks/backup";
      const html = mainContent((await request(address, route)).body);
      for (const [selector, text] of [
        ['[data-field="Last success"]', "No qualifying success"],
        ['[data-owner="trend:backup:' + success.id + '"] dd', "Reported success"],
      ] as const) {
        using ui = createDomHarness("checks", address + route);
        ui.main.innerHTML = html;
        const before = ui.get(selector);
        const disclosure = before.closest("details");
        if (disclosure) disclosure.open = true;
        expect(before.textContent).toBe(text);
        const link = () => ui.get('[data-focus="policy-link"]');
        link().focus();
        const selected = document.getSelection();
        if (!selected) throw new Error("missing policy selection");
        selected.selectAllChildren(before);
        ui.start((path, options) => fetch(new URL(path, address), options));
        await waitUntil(() => ui.live.textContent.includes("Live"), "policy hydration");
        expect(document.activeElement).toBe(link());
        expect(before.isConnected).toBe(false);
        expect(selected.toString()).toBe(text);
        expect(selected.anchorNode).toBe(ui.get(selector));
        if (disclosure) expect(ui.get(selector).closest("details")?.open).toBe(true);
      }
    });
  }, testTimeoutMs);

  it("matches elapsed availability in the public API, server rendering and live detail", async () => {
    await using fixture = await temporaryDirectory();
    const dbPath = join(fixture.path, "state.db");
    const config = await writeConfig(fixture.path, {
      auth: "none", startup_grace: "1h", storage: { path: dbPath }, checks: { api: { address: "127.0.0.1:1" } },
    });
    await checkServer(config, async address => {
      using db = openServerDatabase(dbPath);
      const now = Date.now();
      const hour = 3_600_000;
      // both renderers must round the 6.25% tie in the longer windows the same way.
      db.run("INSERT INTO probe_intervals VALUES ('api',?,?,0)", [now - 145 * hour, now - 26 * hour]);
      db.run("INSERT INTO probe_intervals VALUES ('api',?1,?2,1),('api',?2,?3,0)", [
        now - 10 * hour, now - 2 * hour, now - hour,
      ]);
      using ui = createDomHarness("checks", address + "/checks/api");
      const api = await request(address, "/api/v1/checks/api");
      const detail: unknown = JSON.parse(api.body);
      validate(spec.components.schemas.CheckDetail, detail);
      if (!isDetail(detail)) throw new Error("unexpected probe detail");
      expect(detail.availability?.windows[0]).toEqual({
        days: 1, up_ms: 8 * hour, down_ms: hour, unknown_ms: 15 * hour, uptime_percent: 800 / 9,
      });
      ui.main.innerHTML = mainContent((await request(address, "/checks/api")).body);
      const rows = () => Array.from(ui.main.querySelectorAll("[data-availability] > div"), row =>
        Array.from(row.children, cell => cell.textContent));
      const initial = rows();
      expect(initial).toHaveLength(3);
      expect(initial[0]).toEqual(["24 hours", "88.9% uptime · 9h covered", "8h up\n1h down", "15h unknown"]);
      expect(initial[1]![1]).toBe("6.3% uptime · 5d 8h covered");
      const live = ui.start(async path => {
        const res = await request(address, path);
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      });
      await live.refresh();
      expect(ui.live.textContent).toContain("Live");
      expect(rows()).toEqual(initial);
    });
  }, testTimeoutMs);

  it.each(["jobs", "mixed"])("budgets a live refresh for 23 probes, 23 reported checks (%s) and six agents", async workload => {
    await using fixture = await temporaryDirectory();
    const dbPath = join(fixture.path, "state.db");
    const now = Date.now();
    const hosts = Array.from({ length: 6 }, (_, i) => ({
      name: `host-${i + 1}`,
      agent: String(20 + i).repeat(32),
      source: String(10 + i).repeat(32),
    }));
    const agents: Record<string, { token_file: string }> = {};
    const sources: Record<string, { token_file: string }> = {};
    for (const { name, agent, source } of hosts) {
      sources[name] = await tokenFile(fixture.path, name, source);
      agents[name] = await tokenFile(fixture.path, name + "-agent", agent);
    }

    const checks: Record<string, object> = {};
    const reports = Array.from({ length: 23 }, (_, i) => {
      const number = String(i + 1).padStart(2, "0");
      const probe = `probe-${number}-internal`;
      checks[probe] = {
        ...(i < 20 ? { url: `https://service-${number}.internal/` } : { address: "127.0.0.1:1" }),
        group: "Web", name: i % 3 === 0 ? `Service ${number}` : probe,
        ...(i % 5 === 0 ? { link: `https://service-${number}.internal/` } : {}),
        interval: "30s",
      };
      const source = hosts[i % hosts.length]!.name;
      const check = `producer-${number}-internal`;
      const common = { source, check, run_id: crypto.randomUUID(), observed_at_ms: now - i * 1000 };
      const expected = { group: "Hosts", kind: "reported", source, interval: "2m", report_within: "5m", failure_threshold: 1 };
      if (workload === "jobs" || i >= 12) {
        checks[check] = expected;
        return { ...common, stage: "copy", outcome: i < 2 ? "failure" : "success", exit_status: i < 2 ? 23 : 0 };
      }
      const collector = ["mount", "systemd", "file"][i % 3]!;
      checks[check] = { ...expected, collector };
      const local = { ...common, collector, outcome: "healthy" };
      if (i === 0) return { ...local, outcome: "unavailable", reason: "timeout", evidence: null };
      if (collector === "mount") return { ...local, reason: "mounted", evidence: { stage: "mount" } };
      if (collector === "file") return { ...local, reason: "present", evidence: { stage: "file", modified_at_ms: now - 30_000 } };
      return {
        ...local, outcome: i === 1 ? "unhealthy" : "healthy", reason: i === 1 ? "failed" : "active",
        evidence: { load_state: "loaded", active_state: i === 1 ? "failed" : "active", result: i === 1 ? "resources" : "success" },
      };
    });
    const config = await writeConfig(fixture.path, {
      auth: "none", startup_grace: "1h", storage: { path: dbPath }, checks, agents, sources,
    });
    await checkServer(config, async address => {
      // happy-dom enforces same-origin requests during report setup, before hydration.
      window.happyDOM.setURL(address);
      using db = openServerDatabase(dbPath);
      const insert = db.prepare(`INSERT INTO check_results
        (check_name, source, checked_at_ms, duration_ms, outcome, status_code, tls_expires_at_ms)
        VALUES (?, 'server', ?, ?, 'up', ?, ?)`);
      const probes = Object.keys(checks).filter(id => id.startsWith("probe-"));
      db.transaction(() => {
        for (const [i, id] of probes.entries()) {
          insert.run(id, now - i * 1000, 15 + i, i < 20 ? 200 : null, i < 20 ? now + 60 * 86_400_000 : null);
        }
      }).immediate();
      for (const { name, agent, source } of hosts) {
        const heartbeat = await request(address, "/api/v1/report/heartbeat", {
          method: "POST", headers: { authorization: "Bearer " + agent },
          body: JSON.stringify({ name }),
        });
        expect(heartbeat.status, heartbeat.body).toBe(204);
        const batch = reports.filter(report => report.source === name);
        const res = await postResults(address, source, batch);
        expect(res.status, res.body).toBe(204);
      }
      const full: { checks: CheckInfo<Sample>[]; agents: AgentInfo[] } =
        JSON.parse((await request(address, "/api/v1/status")).body);
      validate(spec.components.schemas.StatusSnapshot, full);
      expect(full.checks.filter(check => check.latest?.result)).toHaveLength(23);
      const status = await request(address, statusPath);
      const summary: unknown = JSON.parse(status.body);
      validate(spec.components.schemas.StatusSummary, summary);
      if (!isStatus(summary)) throw new Error("unexpected status summary");
      expect(summary.checks).toHaveLength(46);
      expect(summary.resources).toEqual(workload === "jobs" ? undefined : {
        total: 4, current: 0, highest_load_1m: null, least_free_percent: null, largest_cgroup_bytes: null,
      });
      expect(summary.agents).toEqual(full.agents);
      expect(summary.agents.filter(agent => agent.online)).toHaveLength(6);
      expect(summary.checks).toEqual(full.checks.map(({ latest, ...check }) => {
        if (!latest) throw new Error(`missing seeded sample for ${check.id}`);
        const { detail, result, tls_expires_at_ms, ...sample } = latest;
        return { ...check, latest: sample };
      }));
      const firing = await request(address, overviewPath);
      const incidentPage: unknown = JSON.parse(firing.body);
      if (!isIncidents(incidentPage)) throw new Error("unexpected incident list");
      expect(incidentPage.incidents.map(item => item.reason)).toEqual(
        workload === "jobs" ? ["job_failed", "job_failed"] : ["local_unhealthy", "local_unavailable"],
      );
      await checkOverviewBudget(status.body, firing.body);

      using ui = createDomHarness("sources", address);
      const snapshot = await request(address, "/api/v1/sources");
      const bytes = Buffer.byteLength(snapshot.body);
      const compressed = gzipSync(snapshot.body, { level: 9 }).length;
      expect(bytes).toBeLessThanOrEqual(16 * 1024);
      expect(compressed).toBeLessThanOrEqual(2 * 1024);
      const page = await request(address, "/reporting/sources");
      ui.main.innerHTML = mainContent(page.body);
      // Match the server cells to the live summary and its exact values in the drawer.
      const cells = () => [...ui.main.querySelectorAll("[data-check-id]")].map(row =>
        [...row.querySelectorAll("th, td:nth-child(2), [data-field]")].map(cell =>
          cell.querySelector("time")?.getAttribute("datetime") ?? cell.textContent));
      const ssr = cells();
      if (workload === "mixed") {
        expect(ssr.find(row => row[0]?.startsWith("producer-02-internal"))?.[3]).toBe("loaded failed resources");
        expect(ssr.find(row => row[0]?.startsWith("producer-04-internal"))?.[3]).toBe("mounted");
      }
      const tables = () => ui.main.querySelectorAll<HTMLElement>(".table-scroll");
      for (const group of ui.main.querySelectorAll("details")) group.open = true;
      const initial = tables();
      for (const table of initial) {
        expect(table.getAttribute("tabindex")).toBe("0");
        expect(table.getAttribute("data-focus")).toBe("source:" + table.closest("section")!.dataset.source);
      }
      initial.item(1).querySelector("a")!.focus();
      const focused = document.activeElement!.textContent;
      initial.item(0).scrollLeft = 120;
      initial.item(1).scrollLeft = 240;
      const requests: unknown[] = [];
      const handle = ui.start(async (path, options) => {
        requests.push([path, options.credentials]);
        return new Response(snapshot.body);
      });
      await waitUntil(() => ui.live.textContent.includes("Live"), "sources refresh");
      expect(requests).toEqual([["/api/v1/sources", "same-origin"]]);
      expect(cells()).toEqual(ssr);
      expect(document.activeElement?.textContent).toBe(focused);
      expect(Array.from(tables(), table => table.scrollLeft)).toEqual([120, 240, 0, 0, 0, 0]);
      const scroll = tables().item(1);
      expect(scroll.tabIndex).toBe(0);
      scroll.focus();
      await handle.refresh();
      expect(document.activeElement).toBe(tables().item(1));
      expect(tables().item(1).scrollLeft).toBe(240);
      expect(ssr).toHaveLength(reports.length);
      for (const report of reports) {
        const link = ui.get<HTMLAnchorElement>(`a[href="/checks/${report.check}?from=sources"]`);
        expect(link.closest("[data-check-id]")!.textContent).toContain(report.run_id);
        expect(link.closest("section")!.querySelector("h2")!.textContent).toBe(report.source);
      }
      const search = ui.main.querySelector("input")!;
      search.value = "HOST-1";
      search.dispatchEvent(new Event("input"));
      expect(cells()).toHaveLength(4);
      search.value = "";
      search.dispatchEvent(new Event("input"));
      ui.get<HTMLButtonElement>('.filter-group button[data-focus="failures"]').click();
      expect(cells().map(row => row[1])).toEqual(workload === "jobs" ? ["Failure", "Failure"] : ["Unavailable", "Unhealthy"]);
    });
  }, testTimeoutMs);

  it.each(["admin", "none"])("matches SSR and live monitor visibility with %s auth", async auth => {
    await using fixture = await temporaryDirectory();
    const password = crypto.randomUUID();
    const passwordFile = join(fixture.path, "admin.password");
    const admin = auth === "admin";
    if (admin) await Bun.write(passwordFile, `${password}\n`);
    const config = await writeConfig(fixture.path, {
      storage: { path: join(fixture.path, "state.db") },
      checks: { probe: { url: "http://127.0.0.1:0/down", interval: "1h" } },
      ...(admin
        ? { admin: { username: "admin", password_file: passwordFile }, actions: { dry_run: true } }
        : { auth: "none" }),
    });
    const options = admin ? { headers: { authorization: `Basic ${btoa(`admin:${password}`)}` } } : undefined;
    await checkServer(config, async address => {
      using ui = createDomHarness("overview", address);
      const get = (path: string) => request(address, path, options);
      const page = await get("/");
      expect(page.status).toBe(200);
      const readiness = await get(readinessPath);
      if (admin) {
        expect(readiness.status).toBe(200);
        const body: unknown = JSON.parse(readiness.body);
        validate(spec.components.schemas.Readiness, body);
        expect(isReadiness(body)).toBe(true);
      } else {
        expect(page.body).not.toContain("data-vigilo-monitor");
        expect(readiness.status).toBe(403);
      }

      ui.main.innerHTML = mainContent(page.body);
      const paths: string[] = [];
      const ssrSummary = admin ? ui.get("[data-vigilo-monitor] #monitor-summary").textContent : "";
      if (admin) expect(ssrSummary).toContain("Dry run");
      const handle = ui.start(async path => {
        paths.push(path);
        const res = await get(path);
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      });
      await handle.refresh();
      expect(ui.live.textContent).toContain("Live");
      if (admin) {
        expect(ui.get("[data-vigilo-monitor] #monitor-summary").textContent).toBe(ssrSummary);
        expect(ui.main.querySelector('[data-field="action-mode"]')?.textContent).toBe("Dry run");
        expect(ui.main.querySelector('[data-field="active-probes"]')?.textContent).toBe("1");
      } else {
        expect(paths).not.toContain(readinessPath);
        expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
        expect(ui.main.querySelector('[data-check-id="probe"]')).not.toBeNull();
      }
    });
  }, testTimeoutMs);
});
