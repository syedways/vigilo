import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const site = join(import.meta.dirname, "..");
const client = join(site, "dist/client");
const read = (path) => readFileSync(join(client, path), "utf8");
const pages = {
  home: read("index.html"),
  guide: read("monitor/scripts/index.html"),
  api: read("api/index.html"),
  operation: read("api/status/retrieve/index.html"),
};
const links = (html) => html.match(/<link\b[^>]*>/g) ?? [];

test("README documentation links reach published files and anchors", () => {
  const readme = readFileSync(join(site, "../README.md"), "utf8");
  const urls = new Set(readme.match(/https:\/\/vigilo\.syed\.page\/[^\s)"'<>]*/g));
  assert.ok(urls.size > 0, "no documentation links found in README.md");
  for (const url of urls) {
    const { pathname, hash } = new URL(url);
    const file = pathname.endsWith("/") ? pathname + "index.html" : pathname;
    assert.ok(statSync(join(client, file), { throwIfNoEntry: false })?.isFile(), url);
    if (hash) assert.ok(read(file).includes(` id="${decodeURIComponent(hash.slice(1))}"`), url);
  }
});

test("the UTF-8 declaration fits in the first 1024 bytes of every HTML page", () => {
  for (const path of globSync("**/*.html", { cwd: client })) {
    const prefix = readFileSync(join(client, path)).subarray(0, 1024);
    assert.match(prefix.toString(), /<meta charset="utf-8"\s*\/?>/i, path);
  }
});

test("only the homepage defers the shared router until layout", () => {
  const router = pages.guide.match(/<script type="module" src="(\/_astro\/ClientRouter\.[^"]+\.js)">/)?.[1];
  assert.ok(router && existsSync(join(client, router)));
  for (const page of [pages.guide, pages.api, pages.operation]) {
    assert.ok(page.includes(`<script type="module" src="${router}">`));
  }
  assert.ok(pages.home.includes(`<link rel="modulepreload" href="${router}" data-home-router>`));
  assert.ok(!pages.home.includes(`src="${router}"`));
});

test("incident triage and delivery checks precede the disposable exercise", () => {
  const guide = read("operate/investigate/index.html");
  const headings = Array.from(guide.matchAll(/<h2\b[^>]*id="([^"]+)"/g), ([, id]) => id);
  const triage = headings.indexOf("find-the-outage");
  const alert = headings.indexOf("trace-an-alert");
  const exercise = headings.indexOf("reproduce-the-outage-locally");
  assert.ok(triage >= 0 && triage < alert && alert < exercise);
  assert.ok(guide.indexOf('id="trace-an-alert"') < guide.indexOf("HTTPServer"));
  assert.ok(!pages.home.includes("Alert queued"));
});

test("published API schemas and linked examples retain the source bytes", () => {
  const spec = readFileSync(join(site, "public/openapi.json"));
  for (const path of ["openapi.json", "api/openapi.json"]) {
    assert.ok(readFileSync(join(client, path)).equals(spec), path);
  }

  const downloads = new Set();
  for (const page of globSync("**/*.html", { cwd: client })) {
    for (const [, path] of read(page).matchAll(/href="\/examples\/([^"]+)"/g)) downloads.add(path);
  }
  assert.ok(downloads.size > 0);
  for (const path of downloads) {
    const source = readFileSync(join(site, "src/examples", path));
    assert.ok(readFileSync(join(client, "examples", path)).equals(source), path);
  }
});

test("API request examples use the server origin and the permitted credentials", () => {
  function requestSample(path) {
    const html = read(`api/${path}/index.html`);
    const sample = html.match(/<pre\b[^>]*>[\s\S]*?<\/pre>/)?.[0] ?? "";
    return sample.replace(/<[^>]+>/g, "").replace(/&(?:lt|#x3c);/gi, "<").replace(/&(?:gt|#x3e);/gi, ">");
  }
  const history = requestSample("checks/history");
  assert.ok(history.includes("<base-url>/api/v1/checks/api/history"), history);
  assert.ok(history.includes("Authorization: Bearer <token>"), history);
  const readiness = requestSample("readiness/retrieve");
  assert.ok(readiness.includes("<base-url>/api/v1/readiness"), readiness);
  assert.ok(readiness.includes("Authorization: Basic <credentials>"), readiness);
  assert.ok(!readiness.includes("Bearer"), readiness);
  const incident = read("api/checks/incident/index.html");
  assert.ok(incident.includes("Requires the <code>incidents</code> scope."));
  assert.ok(pages.operation.includes("Requires the <code>monitoring</code> scope."));
});

test("error responses with variable messages document both required fields", () => {
  const status = read("api/status/retrieve/index.md");
  for (const code of [400, 403]) {
    for (const field of ["code", "message"]) {
      assert.ok(status.includes("getStatus.response." + code + ".error." + field + "`; string, required)"));
    }
  }
});

test("the API index has one endpoint filter and individual pages retain navigation filters", () => {
  assert.match(pages.api, /<input\b[^>]*data-nb-ix-input/);
  assert.doesNotMatch(pages.api, /<input\b[^>]*data-nb-sidebar-filter-input/);
  for (const page of [pages.guide, pages.operation]) {
    assert.match(page, /<input\b[^>]*data-nb-sidebar-filter-input/);
  }
  for (const page of [pages.guide, pages.operation, pages.api]) {
    assert.match(page, /<button\b[^>]*data-clear-filter[^>]*aria-label="Clear filter"/);
  }
});

test("guide topic links reach every generated section in order", () => {
  const html = read("guides/index.html");
  const jumps = html.match(/<nav\b[^>]*aria-label="Guide topics"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
  assert.ok(jumps, "missing topic navigation");
  const sections = Array.from(html.matchAll(/<h2\b[^>]*id="([^"]+)"/g), ([, id]) => id);
  assert.ok(sections.length > 0);
  assert.deepEqual(Array.from(jumps.matchAll(/href="#([^"]+)"/g), ([, id]) => id), sections);
});

test("each dashboard screenshot is keyboard accessible and has a phone image in both themes", () => {
  const gallery = pages.home.match(/<dialog\b[^>]*id="demo"[^>]*>([\s\S]*?)<\/dialog>/)?.[1];
  assert.ok(gallery);
  const slides = Array.from(gallery.matchAll(/<figure\b[^>]*>([\s\S]*?)<\/figure>/g));
  assert.ok(slides.length > 1);
  for (const [, slide] of slides) {
    const frame = slide.match(/<div\b[^>]*role="region"[^>]*>/)?.[0];
    assert.ok(frame);
    assert.match(frame, /aria-label="[^"]+"/);
    assert.match(frame, /tabindex="0"/);
    const pictures = Array.from(slide.matchAll(/<picture\b[^>]*data-theme="([^"]+)"[^>]*>([\s\S]*?)<\/picture>/g));
    assert.deepEqual(pictures.map(([, theme]) => theme).sort(), ["dark", "light"]);
    for (const [, , picture] of pictures) {
      assert.match(picture, /<source\b[^>]*media="\(max-width:[^"]+\)"[^>]*srcset="[^"]+"/);
    }
  }
});

test("the homepage inlines the same stylesheets that articles persist across navigation", () => {
  const { home } = pages;
  const sheets = new Set();
  for (const [, path, css] of home.matchAll(/<style\b[^>]*data-astro-transition-persist="(_astro\/[^"]+\.css)"[^>]*>([\s\S]*?)<\/style>/g)) {
    assert.ok(css === read(path), path);
    sheets.add(path);
  }
  assert.ok(!links(home).some((tag) => tag.includes('rel="stylesheet"')));
  for (const name of ["guide", "operation"]) {
    const styles = links(pages[name]).filter((tag) => tag.includes('rel="stylesheet"'));
    const paths = styles.map((tag) => {
      const path = tag.match(/href="\/([^"]+)"/)?.[1];
      assert.ok(path && tag.includes(`data-astro-transition-persist="${path}"`), tag);
      assert.ok(existsSync(join(client, path)), path);
      return path;
    });
    assert.ok(paths.some((path) => sheets.has(path)), name);
  }
});

test("inline syntax colors follow code and the desktop preload follows the table of contents", () => {
  const theme = readFileSync(join(site, "src/styles/globals.css"), "utf8");
  const xl = theme.match(/--breakpoint-xl:\s*([^;]+);/)?.[1];
  assert.ok(xl);
  const colors = read("_nimbus/shiki.css");
  assert.ok(colors.trim().length > 0);
  assert.ok(pages.guide.includes("data-nb-toc-rail"));
  assert.ok(pages.guide.includes("nb-shiki-"));
  for (const [name, html] of Object.entries(pages)) {
    const tags = links(html);
    const highlighted = /<span\b[^>]*class="[^"]*nb-shiki-/.test(html);
    assert.equal(html.includes(`<style>${colors}</style>`), highlighted, name);
    assert.ok(!tags.some((tag) => tag.includes("/_nimbus/shiki.css")));

    const preloads = tags.filter((tag) => tag.includes('rel="modulepreload"') && tag.includes("/toc.client."));
    assert.equal(preloads.length, html.includes("data-nb-toc-rail") ? 1 : 0, name);
    for (const tag of preloads) {
      const path = tag.match(/href="\/(_astro\/toc\.client\.[^"]+\.js)"/)?.[1];
      assert.ok(path && existsSync(join(client, path)), tag);
      assert.ok(tag.includes(`media="(min-width: ${xl})"`), tag);
    }
  }
});
