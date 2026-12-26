import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
let outDir = "assets/dist";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out-dir") {
    outDir = args[i + 1] ?? "";
    i++;
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log("usage: bun run tools/build-web.ts [--out-dir <dir>]");
    process.exit(0);
  } else {
    console.error(`unknown argument: ${args[i]}`);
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

async function buildEntry(entry: string, outName: string): Promise<void> {
  const result = await Bun.build({
    entrypoints: [join(root, entry)],
    // The binary serves the artwork and fonts beside the generated bundles.
    external: ["/assets/*"],
    minify: true,
    target: "browser",
    format: "esm",
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  const artifact = result.outputs[0];
  if (!artifact) {
    console.error(`no output produced for ${entry}`);
    process.exit(1);
  }
  const text = (await artifact.text()).replace(/[ \t]+$/gm, "").replace(/\s+$/, "") + "\n";
  await writeFile(join(targetDir, outName), text, "utf8");
}

await buildEntry("web/dashboard.tsx", "app.js");
await buildEntry("web/checks.tsx", "checks.js");
await buildEntry("web/sources.tsx", "sources.js");
await buildEntry("web/agents.tsx", "agents.js");
await buildEntry("web/incidents.tsx", "incidents.js");
await buildEntry("web/styles.css", "app.css");
