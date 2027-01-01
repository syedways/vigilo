import { $ } from "bun";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const args = process.argv.slice(2).values();
let outDir = "assets/dist";
for (const arg of args) {
  if (arg === "--out-dir") {
    outDir = args.next().value ?? "";
  } else if (arg === "--help" || arg === "-h") {
    console.log("usage: bun run tools/build-web.ts [--out-dir <dir>]");
    process.exit(0);
  } else {
    console.error(`unknown argument: ${arg}`);
    process.exit(2);
  }
}

if (!outDir) {
  console.error("--out-dir requires a path");
  process.exit(2);
}

const root = resolve(import.meta.dir, "..");
const targetDir = resolve(root, outDir);

// the development watcher checks the emitted bytes against the files on disk.
export const builtAssets = new Map<string, string>();

// Each page loads one shared module. The two Preact views share their
// live controls and clock with the renderer, keeping the DOM helpers separate.
const runtime: Bun.BunPlugin = {
  name: "shared-runtime",
  setup(build) {
    build.onResolve({ filter: /^\.\/(dom|live|selection|time|shell|disclosure)$/ }, () => ({ path: "./runtime.js", external: true }));
  },
};

const renderer: Bun.BunPlugin = {
  name: "shared-renderer",
  setup(build) {
    build.onResolve({ filter: /^(preact(\/jsx-runtime)?|\.\/(live|time|controls|row-focus))$/ }, () => ({ path: "./renderer.js", external: true }));
  },
};

async function buildEntry(entry: string, plugin?: Bun.BunPlugin): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(root, entry)],
    minify: true,
    target: "browser",
    format: "esm",
    plugins: plugin ? [plugin] : [],
  });
  const artifact = result.outputs[0];
  if (!artifact || result.outputs.length !== 1) {
    console.error(`expected one output for ${entry}, got ${result.outputs.length}`);
    process.exit(1);
  }
  return (await artifact.text()).replace(/[ \t]+$/gm, "").replace(/\s+$/, "") + "\n";
}

const scripts: [entry: string, name: string, plugin?: Bun.BunPlugin][] = [
  ["web/renderer.ts", "renderer.js"],
  ["web/runtime.ts", "runtime.js"],
  ["web/dashboard.tsx", "app.js", runtime],
  ["web/resources.tsx", "resources.js", runtime],
  ["web/checks.tsx", "checks.js", runtime],
  ["web/sources.tsx", "sources.js", renderer],
  ["web/agents.tsx", "agents.js", renderer],
  ["web/incidents.tsx", "incidents.js", runtime],
];
const styles = ["app.css", "charts.css", "metrics.css", "events.css", "inventory.css", "reports.css", "resources.css"];

for (const [entry, name, plugin] of scripts) {
  builtAssets.set(name, await buildEntry(entry, plugin));
}
for (const file of styles) {
  const css = await $`tailwindcss --input ${"web/" + file} --minify --silent`.cwd(root).text();
  builtAssets.set(file, css.trimEnd() + "\n");
}

// finish every compiler before replacing any working asset.
const expected = [...scripts.map(([, name]) => name), ...styles];
if (builtAssets.size !== expected.length || expected.some(name => !builtAssets.has(name))) {
  throw new Error("expected one output per dashboard asset");
}

await mkdir(targetDir, { recursive: true });
const staged = new Map<string, string>();
try {
  for (const [name, text] of builtAssets) {
    const path = join(targetDir, name);
    const current = Bun.file(path);
    const bytes = Buffer.from(text);
    if (await current.exists() && bytes.equals(await current.bytes())) continue;

    const temporary = join(targetDir, `.${name}.${crypto.randomUUID()}.tmp`);
    await using file = await open(temporary, "wx");
    staged.set(temporary, path);
    await file.writeFile(bytes);
  }

  // publish each file atomically once all changed files are ready.
  for (const [temporary, path] of staged) {
    await rename(temporary, path);
    staged.delete(temporary);
  }
} finally {
  await Promise.all([...staged.keys()].map(path => rm(path, { force: true })));
}
