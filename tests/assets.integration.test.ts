import { $ } from "bun";
import { describe, expect, it } from "bun:test";
import { mkdtempDisposable, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { historyFor, isDetail, isStatus } from "../web/model";
import { isReadiness } from "../web/readiness";
import { checkServer, fixturePrefix, request, testTimeoutMs, writeConfig } from "./fixtures";

describe("Embedded dashboard assets", () => {
  it("matches checked-in assets to tools/build-web.ts and enforces size budgets", async () => {
    await using scratch = await mkdtempDisposable(fixturePrefix);
    const built = await $`bun run tools/build-web.ts --out-dir ${scratch.path}`.quiet();
    expect(built.exitCode).toBe(0);

    const sizes = new Map<string, { raw: number; gzip: number }>();
    const scripts = ["app.js", "agents.js", "sources.js", "checks.js", "incidents.js"];
    for (const file of [...scripts, "app.css"]) {
      const checkedIn = await readFile(join("assets/dist", file));
      const rebuilt = await readFile(join(scratch.path, file));
      expect(Buffer.compare(checkedIn, rebuilt), `${file} drifted from web/ sources`).toBe(0);
      sizes.set(file, { raw: checkedIn.length, gzip: gzipSync(checkedIn, { level: 9 }).length });
    }
    // Includes the shared stylesheet and the renderer used on each page.
    const budgets = new Map([
      ["checks.js", [94, 33]], ["app.js", [85, 29]], ["sources.js", [63, 21]],
      ["agents.js", [59, 20]], ["incidents.js", [62, 20]],
    ]);
    expect([...sizes.values()].reduce((sum, file) => sum + file.raw, 0)).toBeLessThanOrEqual(240 * 1024);
    for (const script of scripts) {
      const [rawKiB, gzipKiB] = budgets.get(script)!;
      expect(sizes.get(script)!.raw + sizes.get("app.css")!.raw).toBeLessThanOrEqual(rawKiB * 1024);
      expect(sizes.get(script)!.gzip + sizes.get("app.css")!.gzip).toBeLessThanOrEqual(gzipKiB * 1024);
    }

    const css = (await Promise.all(["styles", "inventory", "details"].map(name => readFile(`web/${name}.css`, "utf8")))).join("\n");
    expect(css).toContain("color-scheme: light dark");
    expect(css).toContain(":focus-visible");
    expect(css).toContain(".skip-link");
    expect(css).toContain("@media (max-width: 600px)");
    expect(css).not.toMatch(/(?:animation|transition)(?:-[a-z-]+)?\s*:/);
  }, testTimeoutMs);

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
      const header = overview.body.split("<div class='page-title'")[0]!;
      expect(header).toContain("class='brand'");
      expect(header).toContain("<nav aria-label='Main navigation'>");
      expect(header).toContain("data-vigilo-live");
      expect(header).toContain("<meta name='description'");
      expect(overview.body).not.toContain(">Dashboard<");
      expect(overview.body).toContain("data-vigilo-monitor");
      expect(overview.body).toContain("data-vigilo-overview");
      expect(overview.body).toContain("/assets/fav.svg");
      expect(overview.body).toContain("class='theme'");

      const stylesheet = await request(address, "/assets/app.css", { headers: adminHeaders });
      expect(stylesheet.body).toBe(await readFile("assets/dist/app.css", "utf8"));
      expect(stylesheet.body).not.toMatch(/(?:https?:|data:|@import)/);
      expect((await request(address, "/assets/day.webp", { headers: readerHeaders })).status).toBe(401);
      const types = new Map([
        ["svg", "image/svg+xml"], ["webp", "image/webp"], ["woff2", "font/woff2"], ["txt", "text/plain; charset=utf-8"],
      ]);
      let sizeOnDisk = 0;
      for (const file of await readdir("assets/lookout")) {
        const path = "/assets/" + file;
        const type = types.get(file.split(".").pop()!);
        expect(type).toBeDefined();
        if (!file.endsWith(".txt") && file !== "fav.svg") expect(stylesheet.body).toContain(path);
        const response = await fetch(new URL(path, address), {
          headers: adminHeaders, proxy: false, signal: AbortSignal.timeout(2_000),
        });
        expect(response.status, file).toBe(200);
        expect(response.headers.get("content-type")).toBe(type!);
        expect(response.headers.get("cache-control")).toBe("private, no-cache");
        expect(response.headers.get("etag")).toMatch(/^"sha256-[0-9a-f]{16}"$/);
        const bytes = await readFile(join("assets/lookout", file));
        expect(Buffer.compare(Buffer.from(await response.arrayBuffer()), bytes), file).toBe(0);
        sizeOnDisk += bytes.length;
      }
      // Count all packaged themes and notices, even though a cold load uses just one theme.
      expect(sizeOnDisk).toBeLessThanOrEqual(144 * 1024);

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
      const statusApi: unknown = JSON.parse((await request(address, "/api/v1/status?view=summary", { headers: adminHeaders })).body);
      if (!isStatus(statusApi)) throw new Error("Invalid dashboard StatusSnapshot");
      expect(statusApi.checks.map(check => check.id)).toEqual(["downcheck"]);
      expect(statusApi.agents).toEqual([{ name: "nuc", last_contact_ms: null, online: false }]);
      const checkDetailApi: unknown = JSON.parse((await request(address, "/api/v1/checks/downcheck", { headers: adminHeaders })).body);
      if (!isDetail(checkDetailApi)) throw new Error("Invalid dashboard CheckDetail");
      expect(checkDetailApi.id).toBe("downcheck");
      expect(checkDetailApi.kind).toBe("http");
      expect(checkDetailApi.interval_ms).toBe(3_600_000);
      const historyApi: unknown = JSON.parse((await request(address, "/api/v1/checks/downcheck/history?limit=100", { headers: adminHeaders })).body);
      if (!historyFor("downcheck")(historyApi)) throw new Error("Invalid dashboard HistoryPage");
      expect(Array.isArray(historyApi.samples)).toBe(true);
      const readinessApi: unknown = JSON.parse((await request(address, "/api/v1/readiness", { headers: adminHeaders })).body);
      if (!isReadiness(readinessApi)) throw new Error("Invalid dashboard Readiness");
      expect(readinessApi.ready).toBe(true);
      expect(readinessApi.storage).toBe("writable");
      expect(readinessApi.active_probes).toBe(1);

      const agentsPage = await request(address, "/agents", { headers: adminHeaders });
      expect(agentsPage.status).toBe(200);
      expect(agentsPage.body).toContain("data-vigilo-page='agents'");
      expect(agentsPage.body).toContain("Never seen");
      const checksPage = await request(address, "/checks?check=downcheck", { headers: adminHeaders });
      const sourcesPage = await request(address, "/sources", { headers: adminHeaders });
      expect(sourcesPage.body).toContain("No sources configured.");
      for (const [page, name] of [[agentsPage, "agents"], [checksPage, "checks"], [sourcesPage, "sources"]] as const) {
        const path = "/assets/" + name + ".js";
        expect(page.body).toContain(path + "?v=" + jsMatch![1]);
        expect(page.body).not.toContain("/assets/app.js");
        expect((await request(address, path, { headers: readerHeaders })).status).toBe(401);
        const script = await request(address, path, { headers: adminHeaders });
        expect(script.status).toBe(200);
        expect(script.body).toBe(await readFile("assets/dist/" + name + ".js", "utf8"));
      }
    });
  }, testTimeoutMs);
});
