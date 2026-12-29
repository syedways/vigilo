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

// keep page-specific tree shaking while sharing a single copy of Preact.
const renderer: Bun.BunPlugin = {
  name: "shared-renderer",
  setup(build) {
    build.onResolve({ filter: /^preact(\/jsx-runtime)?$/ }, () => ({ path: "./renderer.js", external: true }));
  },
};

async function buildEntry(entry: string, outName: string): Promise<void> {
  const result = await Bun.build({
    entrypoints: [join(root, entry)],
    minify: true,
    target: "browser",
    format: "esm",
    plugins: entry.endsWith(".tsx") ? [renderer] : [],
  });
  const artifact = result.outputs[0];
  if (!artifact) {
    console.error(`no output produced for ${entry}`);
    process.exit(1);
  }
  const text = (await artifact.text()).replace(/[ \t]+$/gm, "").replace(/\s+$/, "") + "\n";
  await writeFile(join(targetDir, outName), text, "utf8");
}

await buildEntry("web/renderer.ts", "renderer.js");
await buildEntry("web/dashboard.tsx", "app.js");
await buildEntry("web/checks.tsx", "checks.js");
await buildEntry("web/sources.tsx", "sources.js");
await buildEntry("web/agents.tsx", "agents.js");
await buildEntry("web/incidents.tsx", "incidents.js");
await buildEntry("web/styles.css", "app.css");
await buildEntry("web/metrics.css", "metrics.css");
