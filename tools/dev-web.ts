import { join, resolve } from "node:path";
import { files, refreshBuild, snapshot } from "./dev-build";

export async function refreshWebAssets(root: string, build: () => Promise<ReadonlyMap<string, string>>) {
  const sources = [
    "tools/build-web.ts",
    ...files(root, "src/server/ui.lis"), // Tailwind scans the server-rendered markup.
    ...files(root, ".mise/mise.lock"),
    ...files(root, "web/**/*.{ts,tsx,css,js,mjs,cjs,json,lock,toml}"),
  ];
  const outputs = () => snapshot(root, files(root, "assets/dist/*"));
  await refreshBuild(root, ".dev-web", sources, outputs, async () => {
    const emitted = await build();
    // An earlier output can change while the bundler is writing the remaining files.
    const actual = outputs();
    for (const [name, text] of emitted) {
      if (actual.get(join("assets", "dist", name)) !== Bun.SHA256.hash(text, "hex")) {
        throw new Error(`dashboard asset ${name} changed during the build`);
      }
    }
    return actual;
  });
}

if (import.meta.main) {
  await refreshWebAssets(resolve(import.meta.dir, ".."), async () => (await import("./build-web")).builtAssets);
}
