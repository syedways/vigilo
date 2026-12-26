import { $ } from "bun";
import { describe, expect, it } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { historyFor, isDetail, isStatus } from "../web/model";
import { isReadiness } from "../web/readiness";
import { checkServer, request, temporaryDirectory, testTimeoutMs, writeConfig } from "./fixtures";

describe("Embedded dashboard assets", () => {
  it("matches checked-in assets to tools/build-web.ts and enforces size budgets", async () => {
    await using scratch = await temporaryDirectory();
    const built = await $`bun run tools/build-web.ts --out-dir ${scratch.path}`.quiet();
    expect(built.exitCode).toBe(0);

    async function measure(file: string) {
      const checkedIn = await readFile(join("assets/dist", file));
      const rebuilt = await readFile(join(scratch.path, file));
      expect(Buffer.compare(checkedIn, rebuilt), `${file} drifted from web/ sources`).toBe(0);
      return { raw: checkedIn.length, gzip: gzipSync(checkedIn, { level: 9 }).length };
    }

    // Include the responsive tables, row disclosures and local timestamps on each page.
    // The shared stylesheet counts once toward the total.
    const budgets = {
      "app.js": [88, 30],
      "agents.js": [62, 21],
      "sources.js": [66, 22],
      "checks.js": [98, 34],
      "incidents.js": [64, 20],
    } as const;
    const styles = await measure("app.css");
    let total = styles.raw;
    for (const [file, [rawKiB, gzipKiB]] of Object.entries(budgets)) {
      const script = await measure(file);
      total += script.raw;
      expect(script.raw + styles.raw, file).toBeLessThanOrEqual(rawKiB * 1024);
      expect(script.gzip + styles.gzip, file).toBeLessThanOrEqual(gzipKiB * 1024);
    }
    expect(total).toBeLessThanOrEqual(248 * 1024);

    const css = (await Promise.all(["styles", "inventory", "details"].map(name => readFile(`web/${name}.css`, "utf8")))).join("\n");
    expect(css).toContain("color-scheme: light dark");
    expect(css).toContain(":focus-visible");
    expect(css).toContain(".skip-link");
    expect(css).toContain("@media (max-width: 600px)");
    expect(css).not.toMatch(/(?:animation|transition)(?:-[a-z-]+)?\s*:/);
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
      const footer = overview.body.split("<footer class='landscape'>")[1]!;
      const docs = /href='(https:\/\/[^']+\/)' rel='noopener noreferrer'>Docs<\/a>/.exec(footer)?.[1];
      expect(docs).toBeDefined();
      expect(footer).toContain(`href='${docs}api/' rel='noopener noreferrer'>API reference</a>`);
      expect(footer).toContain("href='https://github.com/syedways/vigilo' rel='noopener noreferrer'>GitHub</a>");
      expect(footer).toContain("href='#top'>Back to Top</a>");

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
      const history = await api("/checks/downcheck/history?limit=100", historyFor("downcheck"));
      expect(Array.isArray(history.samples)).toBe(true);
      const readiness = await api("/readiness", isReadiness);
      expect(readiness).toMatchObject({ ready: true, storage: "writable", active_probes: 1 });

      const agentsPage = await request(address, "/agents", { headers: adminHeaders });
      expect(agentsPage.status).toBe(200);
      expect(agentsPage.body).toContain("data-vigilo-page='agents'");
      expect(agentsPage.body).toContain("Never seen");
      const checksPage = await request(address, "/checks?check=downcheck", { headers: adminHeaders });
      const sourcesPage = await request(address, "/sources", { headers: adminHeaders });
      expect(sourcesPage.body).toContain("No sources configured.");
      for (const [page, name] of [[agentsPage, "agents"], [checksPage, "checks"], [sourcesPage, "sources"]] as const) {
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
