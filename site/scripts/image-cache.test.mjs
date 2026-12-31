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
  function checkout(lock = "locked", warn = assert.fail) {
    const site = mkdtempSync(join(directory, "site-"));
    const root = pathToFileURL(site + "/");
    const config = { root, cacheDir: new URL("cache/", root) };
    const assets = join(site, "cache/assets");
    mkdirSync(assets, { recursive: true });
    const output = join(site, "dist/_astro");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(site, "aube-lock.yaml"), lock);
    const { hooks } = sharedImages(shared);
    const logger = { warn };
    return {
      assets,
      output,
      start: () => hooks["astro:config:setup"]({ config, command: "build", logger }),
      finish: () => hooks["astro:build:done"]({ dir: new URL("dist/", root), logger }),
    };
  }
  return { checkout, shared };
}

test("only completed image transforms cross checkouts with the same dependencies", (t) => {
  const { checkout } = workspace(t);
  const first = checkout();
  writeFileSync(join(first.assets, "old.source_transform.webp"), "interrupted");
  first.start();
  writeFileSync(join(first.output, "old.source_transform.webp"), "interrupted");
  writeFileSync(join(first.assets, image), "partial cache write");
  writeFileSync(join(first.output, image), "optimized");
  writeFileSync(join(first.assets, "remote.source_transform.webp"), "remote");
  writeFileSync(join(first.output, "remote.source_transform.webp"), "remote");
  writeFileSync(join(first.assets, "remote.source_transform.webp.json"), "{}");
  const parallel = checkout();
  parallel.start();
  assert.deepEqual(readdirSync(parallel.assets), []);
  first.finish();

  const next = checkout();
  next.start();
  assert.deepEqual(readdirSync(next.assets), [image]);
  assert.equal(readFileSync(join(next.assets, image), "utf8"), "optimized");
  const changed = checkout("upgraded");
  changed.start();
  assert.deepEqual(readdirSync(changed.assets), []);
});

test("a damaged shared image misses and a fresh transform repairs it", (t) => {
  const { checkout, shared } = workspace(t);
  const first = checkout();
  first.start();
  writeFileSync(join(first.assets, image), "complete");
  writeFileSync(join(first.output, image), "complete");
  first.finish();
  const [cached] = globSync("**/*.avif", { cwd: shared });
  writeFileSync(join(shared, cached), "partial");
  const repair = checkout();
  repair.start();
  assert.deepEqual(readdirSync(repair.assets), []);
  writeFileSync(join(repair.assets, image), "complete");
  writeFileSync(join(repair.output, image), "complete");
  repair.finish();
  const next = checkout();
  next.start();
  assert.equal(readFileSync(join(next.assets, image), "utf8"), "complete");
});

test("an unavailable shared directory leaves the local build alone", (t) => {
  const { checkout, shared } = workspace(t);
  writeFileSync(shared, "occupied");
  const warnings = [];
  const local = checkout("locked", (message) => warnings.push(message));
  local.start();
  local.finish();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Cannot restore cached images/);
  assert.equal(readFileSync(shared, "utf8"), "occupied");
});
