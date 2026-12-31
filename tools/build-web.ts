import { $ } from "bun";
import { mkdir, writeFile } from "node:fs/promises";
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
await mkdir(targetDir, { recursive: true });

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

async function buildEntry(entry: string, outName: string, plugin?: Bun.BunPlugin): Promise<void> {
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
  const text = (await artifact.text()).replace(/[ \t]+$/gm, "").replace(/\s+$/, "") + "\n";
  await emit(outName, text);
}

async function emit(outName: string, text: string) {
  await writeFile(join(targetDir, outName), text);
  if (!import.meta.main) builtAssets.set(outName, text);
}

await buildEntry("web/renderer.ts", "renderer.js");
await buildEntry("web/runtime.ts", "runtime.js");
await buildEntry("web/dashboard.tsx", "app.js", runtime);
await buildEntry("web/resources.tsx", "resources.js", runtime);
await buildEntry("web/checks.tsx", "checks.js", runtime);
await buildEntry("web/sources.tsx", "sources.js", renderer);
await buildEntry("web/agents.tsx", "agents.js", renderer);
await buildEntry("web/incidents.tsx", "incidents.js", runtime);
for (const file of ["app.css", "charts.css", "metrics.css", "events.css", "inventory.css", "reports.css", "resources.css"]) {
  const css = await $`tailwindcss --input ${"web/" + file} --minify --silent`.cwd(root).text();
  await emit(file, css.trimEnd() + "\n");
}
