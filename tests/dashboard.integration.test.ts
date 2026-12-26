// @vitest-environment happy-dom
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { checkServer, fixturePrefix, request, writeConfig } from "./fixtures";
import { spec, validate } from "./openapi";
import { initDashboard } from "../web/dashboard";
import { isReadiness } from "../web/readiness";
import { initSources } from "../web/sources";
import { checkOverviewBudget, createDomHarness, overviewPath, readinessPath, statusPath } from "./web/fixtures";

describe("Live dashboard integration", () => {
  it.each(["jobs", "mixed"])("budgets a live refresh for 23 probes, 23 reported checks (%s) and six agents", async workload => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const dbPath = join(fixture.path, "state.db");
    const now = Date.now();
    const hosts = Array.from({ length: 6 }, (_, index) => `host-${index + 1}`);
    const tokens = Object.fromEntries(hosts.map((host, i) => [host, {
      agent: (20 + i).toString().repeat(32),
      source: (10 + i).toString().repeat(32),
    }]));
    const agents: Record<string, { token_file: string }> = {};
    const sources: Record<string, { token_file: string }> = {};
    for (const host of hosts) {
      const token_file = join(fixture.path, host);
      await Bun.write(token_file, tokens[host].source);
      sources[host] = { token_file };
      const agentFile = join(fixture.path, host + "-agent");
      await Bun.write(agentFile, tokens[host].agent);
      agents[host] = { token_file: agentFile };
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
      const source = hosts[i % hosts.length];
      const check = `producer-${number}-internal`;
      const common = { source, check, run_id: crypto.randomUUID(), observed_at_ms: now - i * 1000 };
      const expected = { group: "Hosts", kind: "reported", source, interval: "2m", report_within: "5m", failure_threshold: 1 };
      if (workload === "jobs" || i >= 12) {
        checks[check] = expected;
        return { ...common, stage: "copy", outcome: i < 2 ? "failure" : "success", exit_status: i < 2 ? 23 : 0 };
      }
      const collector = ["mount", "systemd", "file"][i % 3];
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
    await checkServer(config, "SIGTERM", async address => {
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
      for (const host of hosts) {
        const heartbeat = await request(address, "/api/v1/report/heartbeat", {
          method: "POST", headers: { authorization: "Bearer " + tokens[host].agent },
          body: JSON.stringify({ name: host }),
        });
        expect(heartbeat.status, heartbeat.body).toBe(204);
        const res = await request(address, "/api/v1/report/results", {
          method: "POST", headers: { authorization: "Bearer " + tokens[host].source },
          body: JSON.stringify(reports.filter(report => report.source === host)),
        });
        expect(res.status, res.body).toBe(204);
      }
      const full = JSON.parse((await request(address, "/api/v1/status")).body);
      validate(spec.components.schemas.StatusSnapshot, full);
      expect(full.checks.filter(check => check.latest.result)).toHaveLength(23);
      const status = await request(address, statusPath);
      const summary = JSON.parse(status.body);
      validate(spec.components.schemas.StatusSummary, summary);
      expect(summary.agents).toEqual(full.agents);
      expect(summary.agents.filter(agent => agent.online)).toHaveLength(6);
      expect(summary.checks).toEqual(full.checks.map(({ latest: { detail, result, tls_expires_at_ms, ...latest }, ...check }) => ({ ...check, latest })));
      const firing = await request(address, overviewPath);
      expect(JSON.parse(firing.body).incidents.map(item => item.reason)).toEqual(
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
      ui.main.innerHTML = /<main[^>]*>([\s\S]*)<\/main>/.exec(page.body)![1];
      const cells = () => [...ui.main.querySelectorAll("tbody tr")].map(row =>
        [...row.querySelectorAll("th, td")].map(cell => cell.querySelector("time")?.getAttribute("datetime") ?? cell.textContent));
      const ssr = cells();
      const tables = () => [...ui.main.querySelectorAll(".table-scroll")];
      const initial = tables();
      for (const table of initial) {
        expect(table.getAttribute("tabindex")).toBe("0");
        expect(table.getAttribute("data-focus")).toBe("source:" + table.closest("section")!.dataset.source);
      }
      initial[1].querySelector("a")!.focus();
      const focused = document.activeElement!.textContent;
      initial[0].scrollLeft = 120;
      initial[1].scrollLeft = 240;
      const requests: unknown[] = [];
      const handle = initSources(document, async (path, options) => {
        requests.push([path, options?.credentials]);
        return new Response(snapshot.body);
      })!;
      try {
        await Bun.sleep(0);
        expect(requests).toEqual([["/api/v1/sources", "same-origin"]]);
        expect(ui.live.textContent).toContain("Live");
        expect(cells()).toEqual(ssr);
        expect(document.activeElement?.textContent).toBe(focused);
        expect(tables().map(table => table.scrollLeft)).toEqual([120, 240, 0, 0, 0, 0]);
        const scroll = tables()[1] as HTMLElement;
        expect(scroll.tabIndex).toBe(0);
        scroll.focus();
        await handle.refresh();
        expect(document.activeElement).toBe(tables()[1]);
        expect(tables()[1].scrollLeft).toBe(240);
        expect(ssr).toHaveLength(reports.length);
        for (const report of reports) {
          const link = ui.main.querySelector(`a[href="/checks?check=${report.check}"]`)!;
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

  it("matches SSR and live monitor diagnostics with admin auth and omits them when auth is none", async () => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const password = crypto.randomUUID();
    const passwordFile = join(fixture.path, "admin.password");
    await Bun.write(passwordFile, `${password}\n`);
    const adminConfig = await writeConfig(fixture.path, {
      storage: { path: join(fixture.path, "admin.db") },
      admin: { username: "admin", password_file: passwordFile },
      actions: { dry_run: true },
      checks: { probe: { url: "http://127.0.0.1:0/down", interval: "1h" } },
    });
    const adminHeaders = { authorization: `Basic ${btoa(`admin:${password}`)}` };
    await checkServer(adminConfig, "SIGTERM", async address => {
      window.happyDOM.setURL(address);
      const page = await request(address, "/", { headers: adminHeaders });
      expect(page.status).toBe(200);
      expect(page.body).toContain("data-vigilo-monitor");
      expect(page.body).toContain("Dry run");

      const readinessRes = await request(address, readinessPath, { headers: adminHeaders });
      expect(readinessRes.status).toBe(200);
      const readinessBody: unknown = JSON.parse(readinessRes.body);
      validate(spec.components.schemas.Readiness, readinessBody);
      expect(isReadiness(readinessBody)).toBe(true);

      const ui = createDomHarness("overview", address);
      ui.main.innerHTML = /<main[^>]*>([\s\S]*)<\/main>/.exec(page.body)![1];
      const ssrSummary = ui.main.querySelector("#monitor-summary")?.textContent;
      const handle = initDashboard(document, async path => {
        const res = await request(address, String(path), { headers: adminHeaders });
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      })!;
      try {
        await handle.refresh();
        expect(ui.live.textContent).toContain("Live");
        expect(ui.main.querySelector("#monitor-summary")?.textContent).toBe(ssrSummary);
        expect(ui.main.querySelector('[data-field="action-mode"]')?.textContent).toBe("Dry run");
        expect(ui.main.querySelector('[data-field="active-probes"]')?.textContent).toBe("1");
      } finally {
        handle.destroy();
        ui.restoreGlobal();
      }
    });

    const openConfig = await writeConfig(fixture.path, {
      auth: "none",
      storage: { path: join(fixture.path, "open.db") },
      checks: { probe: { url: "http://127.0.0.1:0/down", interval: "1h" } },
    });
    await checkServer(openConfig, "SIGTERM", async address => {
      window.happyDOM.setURL(address);
      const page = await request(address, "/");
      expect(page.status).toBe(200);
      expect(page.body).not.toContain("data-vigilo-monitor");
      expect((await request(address, readinessPath)).status).toBe(403);

      const ui = createDomHarness("overview", address);
      ui.main.innerHTML = /<main[^>]*>([\s\S]*)<\/main>/.exec(page.body)![1];
      const paths: string[] = [];
      const handle = initDashboard(document, async path => {
        paths.push(String(path));
        const res = await request(address, String(path));
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      })!;
      try {
        await handle.refresh();
        expect(ui.live.textContent).toContain("Live");
        expect(paths).not.toContain(readinessPath);
        expect(ui.main.querySelector("[data-vigilo-monitor]")).toBeNull();
        expect(ui.main.querySelector('[data-check-id="probe"]')).not.toBeNull();
      } finally {
        handle.destroy();
        ui.restoreGlobal();
      }
    });
  });
});
