import { $ } from "bun";
import { describe, expect, it } from "bun:test";
import { renameSync } from "node:fs";
import { chmod, open, readdir, readFile, rename, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { refreshDemoBinary } from "../tools/dev-build";
import { refreshWebAssets } from "../tools/dev-web";
import { historyFor, isAgentList, isDetail, isStatus } from "../web/model";
import { isReadiness } from "../web/readiness";
import { checkServer, request, temporaryDirectory, testTimeoutMs, writeConfig } from "./fixtures";

describe("Embedded dashboard assets", () => {
  const releaseOrder = [
    "app.css", "charts.css", "metrics.css", "events.css", "inventory.css", "reports.css", "app.js", "agents.js", "sources.js", "checks.js", "incidents.js",
    "renderer.js", "runtime.js", "resources.js", "resources.css",
  ];

  const artwork = [
    "day.webp", "night.webp", "lake.webp", "fav.svg",
    "vigilo-logo-wordmark.svg", "vigilo-light-wordmark.svg", "DMMono_400Regular.woff2", "DMSans_700Bold.woff2",
    "Inter_Variable.woff2", "dm-mono-OFL.txt", "dm-sans-OFL.txt",
    "inter-OFL.txt",
  ];

  it("reuses development assets only while the sources and completed bundle still match", async () => {
    await using dir = await temporaryDirectory();
    const source = join(dir.path, "web/view.tsx");
    const asset = join(dir.path, "assets/dist/app.js");
    const bundler = join(dir.path, "tools/build-web.ts");
    await Bun.write(source, "first");
    await Bun.write(bundler, "build");

    let builds = 0;
    const build = async () => {
      builds++;
      const text = await Bun.file(source).text();
      await Bun.write(asset, text);
      return new Map([["app.js", text]]);
    };
    const refresh = () => refreshWebAssets(dir.path, build);

    // replace the source before the first asynchronous marker read resumes.
    const replacement = join(dir.path, "replacement");
    await Bun.write(replacement, "draft");
    const pending = refresh();
    renameSync(replacement, source);
    await pending;
    expect(await Bun.file(asset).text()).toBe("draft");
    await Bun.write(source, "first");
    await refresh();
    expect(await Bun.file(asset).text()).toBe("first");

    await Bun.write(join(dir.path, "src/main.lis"), "changed");
    await Bun.write(join(dir.path, "tools/vigilo.dev.toml"), "changed");
    await refresh();
    expect(builds).toBe(2);

    await Bun.write(replacement, "later");
    await utimes(replacement, 0, 0);
    await rename(replacement, source);
    await refresh();
    expect(await Bun.file(asset).text()).toBe("later");

    await unlink(asset);
    await refreshWebAssets(dir.path, async () => {
      await Bun.write(source, "draft");
      const emitted = await build();
      await Bun.write(replacement, "later");
      await rename(replacement, source);
      return emitted;
    });
    expect(await Bun.file(asset).text()).toBe("draft");
    await refresh();
    expect(await Bun.file(asset).text()).toBe("later");

    await Bun.write(bundler, "changed");
    await expect(
      refreshWebAssets(dir.path, async () => {
        await Bun.write(asset, "partial");
        throw new Error("build failed");
      }),
    ).rejects.toThrow("build failed");
    await refresh();
    expect(await Bun.file(asset).text()).toBe("later");
  });

  it("rebuilds styles for Tailwind inputs but reuses them for separately embedded artwork", async () => {
    await using dir = await temporaryDirectory();
    const template = join(dir.path, "src/server/ui.lis");
    const css = join(dir.path, "assets/dist/app.css");
    const lock = join(dir.path, ".mise/mise.lock");
    await Bun.write(join(dir.path, "tools/build-web.ts"), "build");
    await Bun.write(template, "first");
    await Bun.write(lock, "first");
    let builds = 0;
    const refresh = () => refreshWebAssets(dir.path, async () => {
      builds++;
      const text = await Bun.file(template).text();
      await Bun.write(css, text);
      return new Map([["app.css", text]]);
    });
    await refresh();
    await Bun.write(join(dir.path, "assets/lookout/day.webp"), "new artwork");
    await refresh();
    expect(builds).toBe(1);
    await Bun.write(template, "new class");
    await refresh();
    expect(await Bun.file(css).text()).toBe("new class");
    await Bun.write(lock, "new toolchain");
    await refresh();
    expect(builds).toBe(3);
    await Bun.write(css, "damaged");
    await refresh();
    expect(await Bun.file(css).text()).toBe("new class");
  });

  it("retries after a temporary source shadows an import during bundling", async () => {
    await using dir = await temporaryDirectory();
    const source = join(dir.path, "web/incident.ts");
    const shadow = source + "x";
    const asset = join(dir.path, "assets/dist/app.js");
    await Bun.write(join(dir.path, "tools/build-web.ts"), "build");
    await Bun.write(source, "original");
    const emit = async (path: string) => {
      const text = await Bun.file(path).text();
      await Bun.write(asset, text);
      return new Map([["app.js", text]]);
    };
    await refreshWebAssets(dir.path, async () => {
      await Bun.write(shadow, "temporary");
      const emitted = await emit(shadow);
      await unlink(shadow);
      return emitted;
    });
    await refreshWebAssets(dir.path, () => emit(source));
    expect(await Bun.file(asset).text()).toBe("original");
  });

  it.each(["removed", "replaced"])("retries if a development asset is %s while bundling", async (change) => {
    await using dir = await temporaryDirectory();
    const asset = join(dir.path, "assets/dist/app.js");
    await Bun.write(join(dir.path, "tools/build-web.ts"), "build");
    const build = async () => {
      await Bun.write(asset, "expected");
      return new Map([["app.js", "expected"]]);
    };

    await expect(
      refreshWebAssets(dir.path, async () => {
        const emitted = await build();
        if (change === "removed") await unlink(asset);
        else await Bun.write(asset, "unexpected");
        return emitted;
      }),
    ).rejects.toThrow("app.js changed during the build");

    await refreshWebAssets(dir.path, build);
    expect(await Bun.file(asset).text()).toBe("expected");
  });

  const nativeGo = { GOARCH: "amd64", GOFLAGS: "", GOWORK: "" };

  it("reuses only the demo binary built from the current sources and embedded files", async () => {
    await using dir = await temporaryDirectory();
    const inputs = [
      "src/main.lis", "src/server/status.lis", "lisette.toml", "manifest.go", "go.mod",
      "assets/assets.go", "assets/dist/app.js", "assets/lookout/fav.svg", ".mise/mise.lock",
    ];
    for (const input of inputs) await Bun.write(join(dir.path, input), "original");
    const binary = join(dir.path, "target/.lisette/bin/vigilo");
    let builds = 0;
    const refresh = (settings = nativeGo) => refreshDemoBinary(dir.path, settings, async () => {
      await Bun.write(binary, String(++builds));
      await chmod(binary, 0o700);
    });
    expect(await refresh()).toBe(binary);
    await refresh();
    expect(builds).toBe(1);
    await refresh({ ...nativeGo, GOARCH: "arm64" });
    await refresh();
    expect(builds).toBe(3);
    for (const input of inputs) {
      const before = builds;
      const file = join(dir.path, input);
      await Bun.write(file, "changed");
      await utimes(file, 0, 0);
      await refresh();
      expect(builds, input).toBe(before + 1);
    }
    const before = builds;
    await Bun.write(binary, "foreign build");
    await refresh();
    await chmod(binary, 0o600);
    await refresh();
    await unlink(binary);
    await refresh();
    expect(builds).toBe(before + 3);
    await unlink(binary);
    await symlink(join(dir.path, "manifest.go"), binary);
    await expect(refresh()).rejects.toThrow("regular file");
    expect(await Bun.file(join(dir.path, "manifest.go")).text()).toBe("changed");
  });

  it("rebuilds when Go can load inputs from outside the checkout", async () => {
    await using dir = await temporaryDirectory();
    await Bun.write(join(dir.path, "lisette.toml"), "original");
    const binary = join(dir.path, "target/.lisette/bin/vigilo");
    for (const setting of [{ GOWORK: "/other/go.work" }, { GOFLAGS: "-overlay=patch.json" }]) {
      let external = "first";
      const refresh = () => refreshDemoBinary(dir.path, { ...nativeGo, ...setting }, async () => {
        await Bun.write(binary, external);
        await chmod(binary, 0o700);
      });
      await refresh();
      external = "second";
      await refresh();
      expect(await Bun.file(binary).text()).toBe("second");
    }
  });

  it("retries a failed demo build and an edit undone during compilation", async () => {
    await using dir = await temporaryDirectory();
    const source = join(dir.path, "lisette.toml");
    const binary = join(dir.path, "target/.lisette/bin/vigilo");
    await Bun.write(source, "original");
    await expect(refreshDemoBinary(dir.path, nativeGo, async () => {
      await Bun.write(binary, "partial");
      await chmod(binary, 0o700);
      throw new Error("build failed");
    })).rejects.toThrow("build failed");
    await refreshDemoBinary(dir.path, nativeGo, async () => {
      await Bun.write(source, "transient");
      await Bun.write(binary, "transient");
      await Bun.write(source, "original");
    });
    expect(await Bun.file(binary).text()).toBe("transient");
    await refreshDemoBinary(dir.path, nativeGo, async () => { await Bun.write(binary, "original"); });
    expect(await Bun.file(binary).text()).toBe("original");
  });

  const buildCommand = (out: string) => [process.execPath, "run", "tools/build-web.ts", "--out-dir", out];

  async function failedBuild(root: string, tailwind: string) {
    await writeFile(join(root, "tailwindcss"), `#!/bin/sh\n${tailwind}\n`, { mode: 0o700 });
    const result = Bun.spawnSync(buildCommand(join(root, "dist")), { env: { PATH: root }, timeout: 3_000 });
    expect(result.exitCode).not.toBe(0);
    return result.stderr.toString();
  }

  it("preserves the previous assets on a late Tailwind failure and replaces them on retry", async () => {
    await using fixture = await temporaryDirectory();
    const out = join(fixture.path, "dist");
    for (const file of releaseOrder) await Bun.write(join(out, file), `previous ${file}`);
    const error = await failedBuild(fixture.path, `
case "$*" in
  *resources.css*) echo "forced Tailwind failure" >&2; exit 1 ;;
esac
echo 'new styles'
`);
    expect(error).toContain("forced Tailwind failure");
    expect((await readdir(out)).sort()).toEqual(releaseOrder.toSorted());
    for (const file of releaseOrder) expect(await Bun.file(join(out, file)).text(), file).toBe(`previous ${file}`);

    // keep a reader of the old file and one already up-to-date stylesheet.
    await using previous = await open(join(out, "app.js"), "r");
    const current = join(out, "app.css");
    await Bun.write(current, Bun.file("assets/dist/app.css"));
    await utimes(current, 0, 0);

    const retry = Bun.spawnSync(buildCommand(out), { timeout: 8_000 });
    expect(retry.exitCode, retry.stderr.toString()).toBe(0);
    expect(await previous.readFile("utf8")).toBe("previous app.js");
    expect((await stat(current)).mtimeMs).toBe(0);
    expect((await readdir(out)).sort()).toEqual(releaseOrder.toSorted());
    for (const file of releaseOrder) {
      const expected = await readFile(join("assets/dist", file));
      expect((await readFile(join(out, file))).equals(expected), file).toBe(true);
    }
  }, testTimeoutMs);

  it("cleans up staged assets when a destination cannot be replaced", async () => {
    await using fixture = await temporaryDirectory();
    const out = join(fixture.path, "dist");
    const existing = join(out, "app.css", "keep");
    await Bun.write(existing, "original");

    const error = await failedBuild(fixture.path, "echo 'new styles'");
    expect(error).toContain("app.css");
    expect(await Bun.file(existing).text()).toBe("original");
    expect((await readdir(out)).filter(name => !releaseOrder.includes(name))).toEqual([]);
  });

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
      "app.js": [101, 36],
      "agents.js": [66, 24],
      "sources.js": [72, 26],
      "resources.js": [80, 28],
      "checks.js": [114, 41],
      "incidents.js": [76, 27],
    } as const;
    const styles = await measure("app.css");
    const renderer = await measure("renderer.js");
    const runtime = await measure("runtime.js");
    const charts = await measure("charts.css");
    const events = await measure("events.css");
    const inventory = await measure("inventory.css");
    const reports = await measure("reports.css");
    const metrics = await measure("metrics.css");
    const resources = await measure("resources.css");
    expect([...new Set(renderer.imports)]).toEqual(["./runtime.js"]);
    expect(runtime.imports).toEqual([]);
    let total = events.raw + inventory.raw + reports.raw + styles.raw + renderer.raw + runtime.raw + charts.raw + metrics.raw + resources.raw;
    for (const [file, [rawKiB, gzipKiB]] of Object.entries(budgets)) {
      const script = await measure(file);
      // link the rebuilt module to catch missing named exports.
      await import(join(scratch.path, file));
      total += script.raw;
      const modules = new Set(script.imports);
      const reporting = file === "agents.js" || file === "sources.js";
      expect([...modules], file).toEqual([reporting ? "./renderer.js" : "./runtime.js"]);
      const loaded = [script, styles, runtime];
      if (reporting) loaded.push(renderer);
      if (file === "incidents.js") loaded.push(events);
      if (file === "app.js") loaded.push(inventory);
      if (reporting) loaded.push(reports);
      if (file === "app.js") loaded.push(metrics);
      if (file === "resources.js") loaded.push(resources);
      // The list and detail are distinct destinations, each with its own stylesheet.
      const views = file === "checks.js" ? [inventory, charts] : [undefined];
      for (const view of views) {
        const assets = view ? [...loaded, view] : loaded;
        expect(assets.reduce((n, asset) => n + asset.raw, 0), file).toBeLessThanOrEqual(rawKiB * 1024);
        expect(assets.reduce((n, asset) => n + asset.gzip, 0), file).toBeLessThanOrEqual(gzipKiB * 1024);
      }
    }
    expect(total).toBeLessThanOrEqual(292 * 1024);

    // Every file built, tracked or embedded must be counted in the budget.
    measured.sort();
    expect(releaseOrder.toSorted()).toEqual(measured);
    expect((await readdir(scratch.path)).sort(), "bundler outputs").toEqual(measured);
    expect((await readdir("assets/dist")).sort(), "dashboard distribution").toEqual(measured);
    const format = "{{range .EmbedFiles}}{{println .}}{{end}}";
    const embedded = await $`go -C assets list -f ${format} .`.text();
    expect((await readdir("assets/lookout")).sort()).toEqual(artwork.toSorted());
    expect(embedded.trim().split("\n").sort()).toEqual([
      ...measured.map(file => "dist/" + file), ...artwork.toSorted().map(file => "lookout/" + file),
    ]);
    expect(Bun.TOML.parse(await readFile(".mise/config.toml", "utf8"))).toMatchObject({
      tasks: { "web:build": { outputs: measured.map(file => "assets/dist/" + file) } },
    });

    const css = await readFile("assets/dist/app.css", "utf8");
    expect(css).toContain("color-scheme:light dark");
    expect(css).toContain(":focus-visible");
    expect(css).toContain(".skip-link");
    expect(css).toContain("@media (max-width:600px)");
    const extraStyles = await Promise.all(["metrics", "charts", "resources", "events", "inventory", "reports"].map(name =>
      readFile(`assets/dist/${name}.css`, "utf8")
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
    const identity = { ...adminHeaders, "accept-encoding": "identity" };

    await checkServer(configPath, async (address) => {
      const encoded = (path: string, headers: Record<string, string> = {}) =>
        fetch(new URL(path, address), {
          headers: { ...adminHeaders, "accept-encoding": "gzip", ...headers },
          decompress: false, proxy: false, signal: AbortSignal.timeout(2_000),
        });
      const overview = await request(address, "/", { headers: identity });
      expect(overview.headers.get("vary")).toBe("Accept-Encoding");
      expect(overview.headers.has("content-encoding")).toBe(false);
      const html = await encoded("/");
      expect(html.headers.get("vary")).toBe("Accept-Encoding");
      expect(html.headers.get("cache-control")).toBe("no-store");
      expect(html.headers.get("content-encoding")).toBe("gzip");
      expect(gunzipSync(await html.bytes()).toString()).toContain("data-vigilo-page='overview'");
      const forbidden = await encoded("/", readerHeaders);
      expect(forbidden.status).toBe(401);
      expect(forbidden.headers.has("content-encoding")).toBe(false);
      await forbidden.body?.cancel();
      const statusSummary = await encoded("/api/v1/status?view=summary");
      expect(statusSummary.status).toBe(200);
      expect(statusSummary.headers.get("cache-control")).toBe("no-store");
      expect(statusSummary.headers.has("content-encoding")).toBe(false);
      await statusSummary.body?.cancel();
      expect(overview.status).toBe(200);
      expect(overview.body).toContain("class='skip-link' href='#main-content'>Skip to main content</a>");
      expect(overview.body).toContain("aria-current='page'");
      expect(overview.body).toContain("data-vigilo-page='overview'");
      const header = overview.body.split("<div class='page-title ")[0]!;
      expect(header).toContain("class='brand'");
      expect(header).toContain("<nav aria-label='Main'");
      expect(header).toContain("data-vigilo-live");
      expect(header).toContain("<meta name='description'");
      expect(overview.body).not.toContain(">Dashboard<");
      expect(overview.body).toContain("data-vigilo-monitor");
      expect(overview.body).toContain("data-vigilo-overview");
      expect(overview.body).toContain("rel='preload' as='style' href='/assets/inventory.css?v=");
      expect(overview.body).toContain("/assets/fav.svg");
      expect(header).toContain("aria-label='Dark theme'");
      const footer = overview.body.split("<footer class='landscape ")[1]!;
      const docs = /href='(https:\/\/[^']+\/)operate\/dashboard\/' rel='noopener noreferrer'>Dashboard guide<\/a>/.exec(footer)?.[1];
      expect(docs).toBeDefined();
      expect(footer).not.toContain(">Docs</a>");
      expect(footer).toContain(`href='${docs}api/' rel='noopener noreferrer'>API</a>`);
      expect(footer).toContain("href='https://github.com/syedways/vigilo' rel='noopener noreferrer'>GitHub</a>");
      expect(footer).toMatch(/href='#top'[^>]*>Back to Top<\/a>/);

      const stylesheet = await request(address, "/assets/app.css", { headers: adminHeaders });
      expect(stylesheet.body).toBe(await readFile("assets/dist/app.css", "utf8"));
      // Tailwind's license comment includes a URL. All resources must still be local.
      expect(stylesheet.body.replace(/^\/\*![^*]*\*\//, "")).not.toMatch(/(?:https?:|data:|@import)/);
      const cssVersion = /\/assets\/app\.css\?v=([0-9a-f]+)/.exec(overview.body)?.[1];
      const jsVersion = /\/assets\/app\.js\?v=([0-9a-f]+)/.exec(overview.body)?.[1];
      expect(jsVersion).toMatch(/^[0-9a-f]{12}$/);
      expect(cssVersion).toBe(jsVersion);

      // Each file has an independent validator. The page version covers
      // every packaged file in the order used by load_assets.
      const version = new Bun.CryptoHasher("sha256");
      for (const file of releaseOrder) {
        const path = "/assets/" + file;
        expect((await request(address, path)).status, path).toBe(401);
        expect((await request(address, path, { headers: readerHeaders })).status, path).toBe(401);
        const res = await request(address, path + "?v=" + jsVersion, { headers: identity });
        expect(res.status, path).toBe(200);
        expect(res.body, path).toBe(await readFile("assets/dist/" + file, "utf8"));
        const type = file.endsWith(".css") ? "text/css" : "text/javascript";
        expect(res.headers.get("content-type")).toBe(type + "; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        const tag = res.headers.get("etag") ?? "";
        expect(tag).toBe(`"sha256-${Bun.SHA256.hash(res.body, "hex").slice(0, 16)}"`);
        version.update(":" + tag);
      }
      const types = new Map([
        ["svg", "image/svg+xml"], ["webp", "image/webp"], ["woff2", "font/woff2"], ["txt", "text/plain; charset=utf-8"],
      ]);
      let sizeOnDisk = 0;
      for (const file of artwork) {
        const path = "/assets/" + file;
        expect((await request(address, path)).status, path).toBe(401);
        expect((await request(address, path, { headers: readerHeaders })).status, path).toBe(401);
        const type = types.get(file.split(".").pop()!);
        expect(type).toBeDefined();
        if (!file.endsWith(".txt") && file !== "fav.svg") expect(stylesheet.body).toContain(path);
        const response = await fetch(new URL(path, address), {
          headers: identity, proxy: false, signal: AbortSignal.timeout(2_000),
        });
        expect(response.status, file).toBe(200);
        expect(response.headers.get("content-type")).toBe(type!);
        expect(response.headers.get("cache-control")).toBe("private, no-cache");
        expect(response.headers.get("etag")).toMatch(/^"sha256-[0-9a-f]{16}"$/);
        const bytes = await readFile(join("assets/lookout", file));
        expect(Buffer.compare(Buffer.from(await response.arrayBuffer()), bytes), file).toBe(0);
        const tag = response.headers.get("etag");
        expect(tag).toBe(`"sha256-${Bun.SHA256.hash(bytes, "hex").slice(0, 16)}"`);
        version.update(":" + tag);
        sizeOnDisk += bytes.length;
      }
      // Count all packaged themes and notices, even though a cold load uses just one theme.
      expect(sizeOnDisk).toBeLessThanOrEqual(224 * 1024);

      expect(jsVersion).toBe(version.digest("hex").slice(0, 12));

      const asset = (headers: Record<string, string>) =>
        request(address, "/assets/app.js", { headers: { ...identity, ...headers } });
      const jsRes = await asset({});
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("cache-control")).toBe("private, no-cache");
      const staleVersion = await request(address, "/assets/app.js?v=stale", { headers: adminHeaders });
      expect(staleVersion.status).toBe(200);
      expect(staleVersion.headers.get("cache-control")).toBe("private, no-cache");
      const etag = jsRes.headers.get("etag") ?? "";
      expect(jsRes.headers.get("vary")).toBe("Accept-Encoding");
      const gzip = { "accept-encoding": "gzip" };
      const compressed = await encoded("/assets/app.js?v=" + jsVersion, { "if-none-match": etag });
      expect(compressed.status).toBe(200);
      expect(compressed.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
      expect(compressed.headers.get("vary")).toBe("Accept-Encoding");
      expect(compressed.headers.get("content-encoding")).toBe("gzip");
      const raw = await compressed.bytes();
      expect(raw.byteLength).toBeLessThan(Buffer.byteLength(jsRes.body));
      expect(gunzipSync(raw).toString()).toBe(jsRes.body);
      const compressedTag = `"sha256-${Bun.SHA256.hash(raw, "hex").slice(0, 16)}"`;
      expect(compressed.headers.get("etag")).toBe(compressedTag);
      const hit = await asset({ ...gzip, "if-none-match": compressedTag });
      expect(hit.status).toBe(304);
      expect(hit.headers.get("etag")).toBe(compressedTag);
      expect(hit.headers.get("vary")).toBe("Accept-Encoding");
      expect((await asset({ "if-none-match": compressedTag })).status).toBe(200);
      expect((await asset({ ...gzip, "if-match": etag })).status).toBe(412);
      expect((await asset({ "accept-encoding": "gzip;q=0, *" })).headers.get("etag")).toBe(etag);
      expect((await asset({ "accept-encoding": "*;q=0" })).status).toBe(406);
      for (const file of ["app.css", "fav.svg", "inter-OFL.txt"]) {
        const zipped = await encoded("/assets/" + file);
        expect(zipped.headers.get("content-encoding"), file).toBe("gzip");
        const folder = file.endsWith(".css") ? "dist" : "lookout";
        expect(gunzipSync(await zipped.bytes())).toEqual(await readFile(join("assets", folder, file)));
      }
      for (const file of ["day.webp", "Inter_Variable.woff2"]) {
        const binary = await encoded("/assets/" + file);
        expect(binary.headers.has("content-encoding"), file).toBe(false);
        expect(Buffer.from(await binary.bytes())).toEqual(await readFile(join("assets/lookout", file)));
      }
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
      const partial = await asset({ ...gzip, range: "bytes=2-9", "if-range": etag });
      expect(partial.headers.has("content-encoding")).toBe(false);
      expect(partial.status).toBe(206);
      expect(partial.headers.get("content-range")).toBe(`bytes 2-9/${size}`);
      expect(partial.headers.get("etag")).toBe(etag);
      expect(Buffer.from(partial.body)).toEqual(Buffer.from(jsRes.body).subarray(2, 10));
      const unsatisfiable = await asset({ range: `bytes=${size}-` });
      expect(unsatisfiable.status).toBe(416);
      expect(unsatisfiable.headers.get("content-range")).toBe(`bytes */${size}`);
      const stale = await asset({ ...gzip, range: "bytes=2-9", "if-range": compressedTag });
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
      expect(status.agents).toEqual([{ name: "nuc", offline_after_ms: 90_000, last_contact_ms: null, online: false }]);
      expect((await api("/agents", isAgentList)).agents).toEqual(status.agents);
      const detail = await api("/checks/downcheck", isDetail);
      expect(detail).toMatchObject({ id: "downcheck", kind: "http", interval_ms: 3_600_000 });
      await api("/checks/downcheck/history?limit=100", historyFor("downcheck"));
      const readiness = await api("/readiness", isReadiness);
      expect(readiness).toMatchObject({ ready: true, storage: "writable", active_probes: 1 });

      const agentsPage = await request(address, "/reporting/agents", { headers: adminHeaders });
      expect(agentsPage.body).toContain("data-vigilo-page='agents'");
      expect(agentsPage.body).toContain("Never seen");
      const checksPage = await request(address, "/checks/downcheck", { headers: adminHeaders });
      const sourcesPage = await request(address, "/reporting/sources", { headers: adminHeaders });
      expect(sourcesPage.body).toContain("No sources configured.");
      const resourcesPage = await request(address, "/resources", { headers: adminHeaders });
      const incidentsPage = await request(address, "/incidents", { headers: adminHeaders });
      expect(resourcesPage.body).toContain("No resources configured.");
      expect(resourcesPage.body).toContain("/assets/resources.css?v=" + jsVersion);
      expect((await request(address, "/resources", { headers: readerHeaders })).status).toBe(401);
      for (const [page, expected] of [
        [overview, ["metrics", "inventory"]], [agentsPage, ["reports"]], [checksPage, ["charts"]],
        [await request(address, "/checks", { headers: adminHeaders }), ["inventory"]],
        [resourcesPage, ["resources"]], [sourcesPage, ["reports"]], [incidentsPage, ["events"]],
      ] as const) {
        expect(page.body).toContain("rel='modulepreload' href='/assets/runtime.js'");
        expect(page.body.includes("rel='modulepreload' href='/assets/renderer.js'")).toBe(page === sourcesPage || page === agentsPage);
        const styles = Array.from(page.body.matchAll(/href='\/assets\/(\w+)\.css\?v=([0-9a-f]+)'/g));
        expect(styles.map(match => match[1]).sort()).toEqual(["app", ...expected].sort());
        for (const match of styles) expect(match[2]).toBe(jsVersion);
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
