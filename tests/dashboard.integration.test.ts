// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { checkServer, postResults, request, temporaryDirectory, tokenFile, waitUntil, writeConfig } from "./fixtures";
import { spec, validate } from "./openapi";
import { initDashboard } from "../web/dashboard";
import type { Incident } from "../web/incident";
import type { AgentInfo, CheckInfo, Sample, StatusSnapshot } from "../web/model";
import { isReadiness } from "../web/readiness";
import { initSources } from "../web/sources";
import { checkOverviewBudget, createDomHarness, overviewPath, readinessPath, statusPath } from "./web/fixtures";

function mainContent(html: string) {
  const content = /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1];
  if (!content) throw new Error("missing server-rendered main content");
  return content;
}

describe("Live dashboard integration", () => {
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
      window.happyDOM.setURL(address);
      // startup grace pauses probes, but the server can still hold the write lock.
      using db = new Database(dbPath, { create: false });
      db.run("PRAGMA busy_timeout=2000");
      const insert = db.prepare(`INSERT INTO check_results
        (check_name, source, checked_at_ms, duration_ms, outcome, status_code, tls_expires_at_ms)
        VALUES (?, 'server', ?, ?, 'up', ?, ?)`);
      const probes = Object.keys(checks).filter(id => id.startsWith("probe-"));
      expect(probes).toHaveLength(23);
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
      const summary: StatusSnapshot = JSON.parse(status.body);
      validate(spec.components.schemas.StatusSummary, summary);
      expect(summary.agents).toEqual(full.agents);
      expect(summary.agents.filter(agent => agent.online)).toHaveLength(6);
      expect(summary.checks).toEqual(full.checks.map(({ latest, ...check }) => {
        const { detail, result, tls_expires_at_ms, ...sample } = latest!;
        return { ...check, latest: sample };
      }));
      const firing = await request(address, overviewPath);
      const { incidents }: { incidents: Incident[] } = JSON.parse(firing.body);
      expect(incidents.map(item => item.reason)).toEqual(
        workload === "jobs" ? ["job_failed", "job_failed"] : ["local_unhealthy", "local_unavailable"],
      );
      await checkOverviewBudget(status.body, firing.body);

      const ui = createDomHarness("sources", address);
      const snapshot = await request(address, "/api/v1/sources");
      const bytes = Buffer.byteLength(snapshot.body);
      const compressed = gzipSync(snapshot.body, { level: 9 }).length;
      expect(bytes).toBeLessThanOrEqual(16 * 1024);
      expect(compressed).toBeLessThanOrEqual(2 * 1024);
      const page = await request(address, "/sources");
      ui.main.innerHTML = mainContent(page.body);
      const cells = () => [...ui.main.querySelectorAll("tbody tr")].map(row =>
        [...row.querySelectorAll("th, td")].map(cell => cell.querySelector("time")?.getAttribute("datetime") ?? cell.textContent));
      const ssr = cells();
      const tables = () => ui.main.querySelectorAll<HTMLElement>(".table-scroll");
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
      const handle = initSources(document, async (path, options) => {
        requests.push([path, options?.credentials]);
        return new Response(snapshot.body);
      })!;
      try {
        await waitUntil(() => ui.live.textContent.includes("Live"), "sources refresh");
        expect(requests).toEqual([["/api/v1/sources", "same-origin"]]);
        expect(ui.live.textContent).toContain("Live");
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
          const link = ui.main.querySelector<HTMLAnchorElement>(`a[href="/checks?check=${report.check}"]`)!;
          expect(link.closest("tr")!.textContent).toContain(report.run_id);
          expect(link.closest("section")!.querySelector("h2")!.textContent).toBe(report.source);
        }
        const search = ui.main.querySelector("input")!;
        search.value = "HOST-1";
        search.dispatchEvent(new Event("input"));
        expect(cells()).toHaveLength(4);
        search.value = "";
        search.dispatchEvent(new Event("input"));
        ui.main.querySelectorAll("button")[1]!.click();
        expect(cells().map(row => row[1])).toEqual(workload === "jobs" ? ["failure", "failure"] : ["unavailable", "unhealthy"]);
      } finally {
        handle.destroy();
        ui.restoreGlobal();
      }
    });
  });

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
      window.happyDOM.setURL(address);
      const get = (path: string) => request(address, path, options);
      const page = await get("/");
      expect(page.status).toBe(200);
      const readiness = await get(readinessPath);
      if (admin) {
        expect(page.body).toContain("data-vigilo-monitor");
        expect(page.body).toContain("Dry run");
        expect(readiness.status).toBe(200);
        const body: unknown = JSON.parse(readiness.body);
        validate(spec.components.schemas.Readiness, body);
        expect(isReadiness(body)).toBe(true);
      } else {
        expect(page.body).not.toContain("data-vigilo-monitor");
        expect(readiness.status).toBe(403);
      }

      const ui = createDomHarness("overview", address);
      if (admin) ui.main.innerHTML = mainContent(page.body);
      const ssrSummary = ui.main.querySelector("#monitor-summary")?.textContent;
      const handle = initDashboard(document, async path => {
        const res = await get(String(path));
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      })!;
      try {
        await handle.refresh();
        expect(ui.live.textContent).toContain("Live");
        if (admin) {
          expect(ui.main.querySelector("#monitor-summary")?.textContent).toBe(ssrSummary);
          expect(ui.main.querySelector('[data-field="action-mode"]')?.textContent).toBe("Dry run");
          expect(ui.main.querySelector('[data-field="active-probes"]')?.textContent).toBe("1");
        } else {
          expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
          expect(ui.main.querySelector('[data-check-id="probe"]')).not.toBeNull();
        }
      } finally {
        handle.destroy();
        ui.restoreGlobal();
      }
    });
  });
});
