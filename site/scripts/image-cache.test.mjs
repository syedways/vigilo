import assert from "node:assert/strict";
import { globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { sharedImages } from "./image-cache.mjs";

const image = "day.source_transform.avif";

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), "vigilo-images-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const shared = join(directory, "shared");
  function checkout({ lock = "locked", phone = "original", duplicate = false, warn = assert.fail } = {}) {
    const site = mkdtempSync(join(directory, "site-"));
    const root = pathToFileURL(site + "/");
    const config = { root, cacheDir: new URL("cache/", root) };
    const assets = join(site, "cache/assets");
    mkdirSync(assets, { recursive: true });
    const output = join(site, "dist/_astro");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(site, "aube-lock.yaml"), lock);
    mkdirSync(join(site, "src/assets"), { recursive: true });
    mkdirSync(join(site, "public/demo"), { recursive: true });
    writeFileSync(join(site, "src/assets/day.webp"), "landscape");
    writeFileSync(join(site, "public/demo/phone.webp"), phone);
    if (duplicate) writeFileSync(join(site, "public/demo/day.webp"), "screenshot");
    const { hooks } = sharedImages(shared);
    const logger = { warn };
    return {
      assets,
      start: () => hooks["astro:config:setup"]({ config, command: "build", logger }),
      render(name, bytes, cached = bytes) {
        writeFileSync(join(assets, name), cached);
        writeFileSync(join(output, name), bytes);
      },
      finish: () => hooks["astro:build:done"]({ dir: new URL("dist/", root), logger }),
    };
  }
  return { checkout, shared };
}

test("only completed image transforms cross checkouts with the same dependencies", (t) => {
  const { checkout } = workspace(t);
  const first = checkout();
  writeFileSync(join(first.assets, "day.old_transform.webp"), "interrupted");
  first.start();
  first.render("day.old_transform.webp", "interrupted");
  first.render(image, "optimized", "partial cache write");
  first.render("day.remote_transform.webp", "remote");
  writeFileSync(join(first.assets, "day.remote_transform.webp.json"), "{}");
  const parallel = checkout();
  parallel.start();
  assert.deepEqual(readdirSync(parallel.assets), []);
  first.finish();

  const next = checkout();
  next.start();
  assert.deepEqual(readdirSync(next.assets), [image]);
  assert.equal(readFileSync(join(next.assets, image), "utf8"), "optimized");
  const changed = checkout({ lock: "upgraded" });
  changed.start();
  assert.deepEqual(readdirSync(changed.assets), []);
});

test("a new screenshot skips obsolete variants and retains unchanged artwork", (t) => {
  const { checkout } = workspace(t);
  const first = checkout();
  first.start();
  first.render(image, "optimized");
  first.render("phone.previous_small.webp", "small");
  first.render("phone.previous_large.avif", "large");
  first.finish();

  const updated = checkout({ phone: "updated" });
  updated.start();
  assert.deepEqual(readdirSync(updated.assets), [image]);
  const original = checkout();
  original.start();
  assert.deepEqual(readdirSync(original.assets).sort(), [image, "phone.previous_large.avif", "phone.previous_small.webp"]);
});

test("duplicate source names stay local in both directions", (t) => {
  const { checkout, shared } = workspace(t);
  const first = checkout();
  first.start();
  first.render(image, "optimized");
  first.finish();

  const ambiguous = checkout({ duplicate: true });
  ambiguous.start();
  assert.deepEqual(readdirSync(ambiguous.assets), []);
  ambiguous.render("day.other_transform.webp", "other");
  ambiguous.finish();
  assert.deepEqual(globSync("**/*.webp", { cwd: shared }), []);
});

test("a damaged shared image misses and a fresh transform repairs it", (t) => {
  const { checkout, shared } = workspace(t);
  const first = checkout();
  first.start();
  first.render(image, "complete");
  first.finish();
  const [cached] = globSync("**/*.avif", { cwd: shared });
  writeFileSync(join(shared, cached), "partial");
  const repair = checkout();
  repair.start();
  assert.deepEqual(readdirSync(repair.assets), []);
  repair.render(image, "complete");
  repair.finish();
  const next = checkout();
  next.start();
  assert.equal(readFileSync(join(next.assets, image), "utf8"), "complete");
});

test("an unavailable shared directory leaves the local build alone", (t) => {
  const { checkout, shared } = workspace(t);
  writeFileSync(shared, "occupied");
  const warnings = [];
  const local = checkout({ warn: (message) => warnings.push(message) });
  local.start();
  local.finish();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Cannot restore cached images/);
  assert.equal(readFileSync(shared, "utf8"), "occupied");
});
