import { $ } from "bun";
import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { historyFor, isDetail, isStatus } from "../web/model";
import { isReadiness } from "../web/readiness";
import { checkServer, request, temporaryDirectory, testTimeoutMs, writeConfig } from "./fixtures";

describe("Embedded dashboard assets", () => {
  it("matches checked-in assets to tools/build-web.ts and enforces size budgets", async () => {
    await using scratch = await temporaryDirectory();
    await $`bun run tools/build-web.ts --out-dir ${scratch.path}`.quiet();

    const parser = new Bun.Transpiler({ loader: "js" });
    async function measure(file: string) {
      const checkedIn = await readFile(join("assets/dist", file));
      const rebuilt = await readFile(join(scratch.path, file));
      expect(Buffer.compare(checkedIn, rebuilt), `${file} drifted from web/ sources`).toBe(0);
      const imports = file.endsWith(".js") ? parser.scanImports(checkedIn).map(item => item.path) : [];
      return { raw: checkedIn.length, gzip: gzipSync(checkedIn, { level: 9 }).length, imports };
    }

    // count every module a page loads, but only once in the binary.
    const budgets = {
      "app.js": [52, 20],
      "agents.js": [38, 15],
      "sources.js": [42, 16],
      "resources.js": [42, 16],
      "checks.js": [66, 25],
      "incidents.js": [38, 15],
    } as const;
    const styles = await measure("app.css");
    const renderer = await measure("renderer.js");
    const runtime = await measure("runtime.js");
    const charts = await measure("charts.css");
    const metrics = await measure("metrics.css");
    const resources = await measure("resources.css");
    expect(renderer.imports).toEqual([]);
    expect(runtime.imports).toEqual([]);
    let total = styles.raw + renderer.raw + runtime.raw + charts.raw + metrics.raw + resources.raw;
    for (const [file, [rawKiB, gzipKiB]] of Object.entries(budgets)) {
      const script = await measure(file);
      // link the rebuilt module to catch missing named exports.
      await import(join(scratch.path, file));
      total += script.raw;
      const modules = new Set(script.imports);
      const preact = file === "agents.js" || file === "sources.js";
      expect([...modules], file).toEqual([preact ? "./renderer.js" : "./runtime.js"]);
      const loaded = [script, styles, preact ? renderer : runtime];
      if (file === "app.js") loaded.push(metrics);
      if (file === "checks.js" || file === "resources.js") loaded.push(charts);
      if (file === "resources.js") loaded.push(resources);
      expect(loaded.reduce((n, asset) => n + asset.raw, 0), file).toBeLessThanOrEqual(rawKiB * 1024);
      expect(loaded.reduce((n, asset) => n + asset.gzip, 0), file).toBeLessThanOrEqual(gzipKiB * 1024);
    }
    expect(total).toBeLessThanOrEqual(192 * 1024);

    const css = await readFile("web/styles.css", "utf8");
    expect(css).toContain("color-scheme: light dark");
    expect(css).toContain(":focus-visible");
    expect(css).toContain(".skip-link");
    expect(css).toContain("@media (max-width: 600px)");
    const extraStyles = await Promise.all(["metrics", "charts", "resources"].map(name =>
      readFile(`web/${name}.css`, "utf8")
    ));
    expect(css + extraStyles.join("\n")).not.toMatch(/(?:animation|transition)(?:-[a-z-]+)?\s*:/);
  }, testTimeoutMs);

  it("serves embedded assets behind admin auth with ETag/304 and agrees with /api/v1/*", async () => {
    await using fixture = await temporaryDirectory();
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

    await checkServer(configPath, async (address) => {
      expect((await request(address, "/assets/app.js")).status).toBe(401);
      for (const name of ["renderer.js", "runtime.js", "resources.css", "metrics.css", "charts.css"]) {
        const path = "/assets/" + name;
        expect((await request(address, path, { headers: readerHeaders })).status).toBe(401);
        const shared = await request(address, path, { headers: adminHeaders });
        expect(shared.status).toBe(200);
        expect(shared.headers.get("content-type")).toBe(name.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8");
        expect(shared.body).toBe(await readFile("assets/dist/" + name, "utf8"));
      }
      expect((await request(address, "/assets/app.js", { headers: readerHeaders })).status).toBe(401);
      expect((await request(address, "/assets/app.css", { headers: readerHeaders })).status).toBe(401);

      const overview = await request(address, "/", { headers: adminHeaders });
      expect(overview.status).toBe(200);
      expect(overview.body).toContain("class='skip-link'");
      expect(overview.body).toContain("aria-current='page'");
      expect(overview.body).toContain("data-vigilo-page='overview'");
      expect(overview.body).toContain("data-vigilo-live");
      expect(overview.body).toContain("data-vigilo-monitor");
      expect(overview.body).toContain("data-vigilo-overview");

      const cssVersion = /\/assets\/app\.css\?v=([0-9a-f]+)/.exec(overview.body)?.[1];
      const jsVersion = /\/assets\/app\.js\?v=([0-9a-f]+)/.exec(overview.body)?.[1];
      expect(jsVersion).toBeDefined();
      expect(cssVersion).toBe(jsVersion);

      const jsRes = await request(address, `/assets/app.js?v=${jsVersion}`, { headers: adminHeaders });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(jsRes.headers.get("cache-control")).toBe("private, no-cache");
      const etag = jsRes.headers.get("etag") ?? "";
      expect(etag).toMatch(/^"sha256-[0-9a-f]{16}"$/);

      const asset = (headers: Record<string, string>) =>
        request(address, "/assets/app.js", { headers: { ...adminHeaders, ...headers } });
      const denied = await request(address, "/assets/app.js", {
        headers: { ...readerHeaders, "if-none-match": etag, range: "bytes=2-9" },
      });
      expect(denied.status).toBe(401);
      expect(denied.headers.has("etag")).toBe(false);
      for (const validator of [etag, `W/${etag}`, "*"]) {
        const cached = await asset({ "if-none-match": validator });
        expect(cached.status).toBe(304);
        expect(cached.headers.get("etag")).toBe(etag);
        expect(cached.body).toBe("");
      }
      expect((await asset({ "if-match": '"stale"' })).status).toBe(412);

      const size = Buffer.byteLength(jsRes.body);
      const partial = await asset({ range: "bytes=2-9", "if-range": etag });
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

      async function api<T>(path: string, valid: (body: unknown) => body is T) {
        const res = await request(address, "/api/v1" + path, { headers: adminHeaders });
        expect(res.status, path).toBe(200);
        const body: unknown = JSON.parse(res.body);
        if (!valid(body)) throw new Error(`Invalid dashboard response for ${path}`);
        return body;
      }

      const status = await api("/status?view=summary", isStatus);
      expect(status.checks.map(check => check.id)).toEqual(["downcheck"]);
      expect(status.agents).toEqual([{ name: "nuc", last_contact_ms: null, online: false }]);
      const detail = await api("/checks/downcheck", isDetail);
      expect(detail).toMatchObject({ id: "downcheck", kind: "http", interval_ms: 3_600_000 });
      await api("/checks/downcheck/history?limit=100", historyFor("downcheck"));
      const readiness = await api("/readiness", isReadiness);
      expect(readiness).toMatchObject({ ready: true, storage: "writable", active_probes: 1 });

      const agentsPage = await request(address, "/agents", { headers: adminHeaders });
      expect(agentsPage.status).toBe(200);
      expect(agentsPage.body).toContain("data-vigilo-page='agents'");
      expect(agentsPage.body).toContain("Never seen");
      const checksPage = await request(address, "/checks?check=downcheck", { headers: adminHeaders });
      const sourcesPage = await request(address, "/sources", { headers: adminHeaders });
      expect(sourcesPage.body).toContain("No sources configured.");
      const resourcesPage = await request(address, "/resources", { headers: adminHeaders });
      expect(resourcesPage.status).toBe(200);
      expect(resourcesPage.body).toContain("No resources configured.");
      expect(resourcesPage.body).toContain("/assets/resources.css?v=" + jsVersion);
      expect((await request(address, "/resources", { headers: readerHeaders })).status).toBe(401);
      for (const [page, expected] of [[overview, "metrics"], [agentsPage, ""], [checksPage, "charts"], [resourcesPage, "charts"], [sourcesPage, ""]] as const) {
        for (const style of ["metrics", "charts"]) {
          expect(page.body.includes(`/assets/${style}.css?v=${jsVersion}`)).toBe(expected === style);
        }
      }
      for (const [page, name] of [[agentsPage, "agents"], [checksPage, "checks"], [sourcesPage, "sources"], [resourcesPage, "resources"]] as const) {
        const path = "/assets/" + name + ".js";
        expect(page.body).toContain(path + "?v=" + jsVersion);
        expect(page.body).not.toContain("/assets/app.js");
        expect((await request(address, path, { headers: readerHeaders })).status).toBe(401);
        const script = await request(address, path, { headers: adminHeaders });
        expect(script.status).toBe(200);
        expect(script.body).toBe(await readFile("assets/dist/" + name + ".js", "utf8"));
      }
    });
  }, testTimeoutMs);
});
