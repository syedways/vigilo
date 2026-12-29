import { $ } from "bun";
import { describe, expect, it } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { historyFor, isDetail, isStatus } from "../web/model";
import { isReadiness } from "../web/readiness";
import { checkServer, request, temporaryDirectory, testTimeoutMs, writeConfig } from "./fixtures";

describe("Embedded dashboard assets", () => {
  const releaseOrder = [
    "app.css", "charts.css", "metrics.css", "app.js", "agents.js", "sources.js", "checks.js", "incidents.js",
    "renderer.js", "runtime.js", "resources.js", "resources.css",
  ];

  it("matches checked-in assets to tools/build-web.ts and enforces size budgets", async () => {
    await using scratch = await temporaryDirectory();
    await $`bun run tools/build-web.ts --out-dir ${scratch.path}`.quiet();

    const parser = new Bun.Transpiler({ loader: "js" });
    const measured: string[] = [];
    async function measure(file: string) {
      measured.push(file);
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

    // Every file built, tracked or embedded must be counted in the budget.
    measured.sort();
    expect(releaseOrder.toSorted()).toEqual(measured);
    expect((await readdir(scratch.path)).sort(), "bundler outputs").toEqual(measured);
    expect((await readdir("assets/dist")).sort(), "dashboard distribution").toEqual(measured);
    const format = "{{range .EmbedFiles}}{{println .}}{{end}}";
    const embedded = await $`go -C assets list -f ${format} .`.text();
    expect(embedded.trim().split("\n").sort()).toEqual(measured.map(file => "dist/" + file));
    expect(Bun.TOML.parse(await readFile(".mise/config.toml", "utf8"))).toMatchObject({
      tasks: { "web:build": { outputs: measured.map(file => "assets/dist/" + file) } },
    });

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
      expect(jsVersion).toMatch(/^[0-9a-f]{12}$/);
      expect(cssVersion).toBe(jsVersion);

      // Each file has an independent validator. The page version covers
      // every stylesheet and script in the order used by load_assets.
      const version = new Bun.CryptoHasher("sha256");
      for (const file of releaseOrder) {
        const path = "/assets/" + file;
        expect((await request(address, path)).status, path).toBe(401);
        expect((await request(address, path, { headers: readerHeaders })).status, path).toBe(401);
        const res = await request(address, path + "?v=" + jsVersion, { headers: adminHeaders });
        expect(res.status, path).toBe(200);
        expect(res.body, path).toBe(await readFile("assets/dist/" + file, "utf8"));
        const type = file.endsWith(".css") ? "text/css" : "text/javascript";
        expect(res.headers.get("content-type")).toBe(type + "; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe("private, no-cache");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        const tag = res.headers.get("etag") ?? "";
        expect(tag).toBe(`"sha256-${Bun.SHA256.hash(res.body, "hex").slice(0, 16)}"`);
        version.update(":" + tag);
      }
      expect(jsVersion).toBe(version.digest("hex").slice(0, 12));

      const asset = (headers: Record<string, string>) =>
        request(address, "/assets/app.js", { headers: { ...adminHeaders, ...headers } });
      const jsRes = await asset({});
      expect(jsRes.status).toBe(200);
      const etag = jsRes.headers.get("etag") ?? "";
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
      expect(agentsPage.body).toContain("data-vigilo-page='agents'");
      expect(agentsPage.body).toContain("Never seen");
      const checksPage = await request(address, "/checks?check=downcheck", { headers: adminHeaders });
      const sourcesPage = await request(address, "/sources", { headers: adminHeaders });
      expect(sourcesPage.body).toContain("No sources configured.");
      const resourcesPage = await request(address, "/resources", { headers: adminHeaders });
      const incidentsPage = await request(address, "/incidents", { headers: adminHeaders });
      expect(resourcesPage.body).toContain("No resources configured.");
      expect(resourcesPage.body).toContain("/assets/resources.css?v=" + jsVersion);
      expect((await request(address, "/resources", { headers: readerHeaders })).status).toBe(401);
      for (const [page, expected] of [[overview, "metrics"], [agentsPage, ""], [checksPage, "charts"], [resourcesPage, "charts"], [sourcesPage, ""], [incidentsPage, ""]] as const) {
        for (const style of ["metrics", "charts"]) {
          expect(page.body.includes(`/assets/${style}.css?v=${jsVersion}`)).toBe(expected === style);
        }
      }
      for (const [page, name] of [
        [agentsPage, "agents"], [checksPage, "checks"], [sourcesPage, "sources"], [incidentsPage, "incidents"],
        [resourcesPage, "resources"],
      ] as const) {
        expect(page.status, name).toBe(200);
        const path = "/assets/" + name + ".js";
        expect(page.body).toContain(path + "?v=" + jsVersion);
        expect(page.body).not.toContain("/assets/app.js");
      }
    });
  }, testTimeoutMs);
});
