import { createHash, hash, randomUUID } from "node:crypto";
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

// Astro keys local images by the source and transform. Never share its
// mutable content store, Vite state, or remote images with expiry metadata.
const image = /^([\w-]+)\.[\w-]+_[\w-]+\.(avif|webp)$/;
function sharedName(name, bytes) {
  const digest = createHash("sha256").update(name).update("\0").update(bytes).digest("hex");
  return `${digest}-${name}`;
}

function publish(directory, name, bytes) {
  const temporary = join(directory, "." + randomUUID());
  try {
    writeFileSync(temporary, bytes, { flag: "wx" });
    renameSync(temporary, join(directory, name));
  } finally {
    rmSync(temporary, { force: true });
  }
}

function restore({ root, cacheDir }, directory) {
  const lock = hash("sha256", readFileSync(new URL("aube-lock.yaml", root)));
  const shared = join(directory, `${process.platform}-${process.arch}-${process.version}-${lock}`);
  const local = fileURLToPath(new URL("assets/", cacheDir));
  mkdirSync(local, { recursive: true });

  // Look up only the current artwork and screenshots. An older revision
  // can still use its own images without copying them into every checkout.
  const site = fileURLToPath(root);
  const sources = new Map();
  for (const path of globSync(["src/assets/*.webp", "public/demo/*.webp"], { cwd: site })) {
    const stem = basename(path, ".webp");
    const folder = join(shared, hash("sha256", readFileSync(join(site, path))));
    // Astro's output name omits the directory. Keep ambiguous stems local.
    sources.set(stem, sources.has(stem) ? null : folder);
  }
  for (const [stem, folder] of sources) {
    if (!folder) continue;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const name = entry.name.match(/^[a-f0-9]{64}-(.+)$/)?.[1];
      if (!entry.isFile() || !name || image.exec(name)?.[1] !== stem || existsSync(join(local, name))) continue;
      const bytes = readFileSync(join(folder, entry.name));
      if (entry.name === sharedName(name, bytes)) publish(local, name, bytes);
    }
  }

  // Only publish new transforms from a successful build. A previous build
  // in this checkout could have stopped halfway through writing an image.
  const existing = new Set(readdirSync(local));
  return (dir) => {
    const output = new URL("_astro/", dir);
    for (const entry of readdirSync(output, { withFileTypes: true })) {
      const { name } = entry;
      const folder = sources.get(image.exec(name)?.[1]);
      if (!folder || !entry.isFile() || existing.has(name)) continue;
      if (!existsSync(join(local, name)) || existsSync(join(local, name + ".json"))) continue;
      // Astro can finish the build even if writing its own cache failed.
      const bytes = readFileSync(new URL(name, output));
      publish(folder, sharedName(name, bytes), bytes);
    }
  };
}

function userCache() {
  const { XDG_CACHE_HOME } = process.env;
  const cache = XDG_CACHE_HOME && isAbsolute(XDG_CACHE_HOME) ? XDG_CACHE_HOME : join(homedir(), ".cache");
  return join(cache, "vigilo/docs-images");
}

export function sharedImages(directory) {
  let save;
  return {
    name: "vigilo:shared-images",
    hooks: {
      "astro:config:setup"({ config, command, logger }) {
        if (command !== "build") return;
        try {
          save = restore(config, directory ?? userCache());
        } catch (error) {
          logger.warn(`Cannot restore cached images: ${error}`);
        }
      },
      "astro:build:done"({ dir, logger }) {
        try {
          save?.(dir);
        } catch (error) {
          logger.warn(`Cannot save cached images: ${error}`);
        }
      },
    },
  };
}
