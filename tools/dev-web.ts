import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export async function refreshWebAssets(root: string, build: () => Promise<ReadonlyMap<string, string>>) {
  const files = (pattern: string) => new Bun.Glob(pattern).scanSync({ cwd: root, dot: true, followSymlinks: true });

  function snapshot(paths: Iterable<string>) {
    const hashes = new Map<string, string>();
    for (const path of [...paths].sort()) {
      hashes.set(path, Bun.SHA256.hash(readFileSync(join(root, path)), "hex"));
    }
    return hashes;
  }

  // capture file versions before hashing so we also detect edits during the marker read.
  const sources = [
    "tools/build-web.ts",
    ...files("src/server/ui.lis"), // Tailwind scans the server-rendered markup.
    ...files(".mise/mise.lock"),
    ...files("web/**/*.{ts,tsx,css,js,mjs,cjs,json,lock,toml}"),
  ];
  // A temporary sibling can shadow an import and disappear before the build ends.
  const directories = new Set(sources.map(dirname));
  const versions = [...sources, ...directories].map((path) => {
    const file = join(root, path);
    return { file, before: statSync(file, { bigint: true }) };
  });
  const inputs = snapshot(sources);
  const outputs = () => snapshot(files("assets/dist/*"));
  const state = (assets: Map<string, string>) => Bun.SHA256.hash(JSON.stringify([...inputs, ...assets]), "hex");
  const previous = Bun.file(join(root, "target/.dev-web"));
  if ((await previous.exists()) && (await previous.text()) === state(outputs())) return;

  await Bun.write(previous, "");
  const emitted = await build();

  // an earlier output can change while the bundler is writing the remaining files.
  const actual = outputs();
  for (const [name, text] of emitted) {
    if (actual.get(join("assets", "dist", name)) !== Bun.SHA256.hash(text, "hex")) {
      throw new Error(`dashboard asset ${name} changed during the build`);
    }
  }

  // an edit can be undone while bun reads it. leave the next restart uncached.
  for (const { file, before } of versions) {
    const after = statSync(file, { bigint: true });
    if (after.ino !== before.ino || after.ctimeNs !== before.ctimeNs) return;
  }
  await Bun.write(previous, state(actual));
}

if (import.meta.main) {
  await refreshWebAssets(resolve(import.meta.dir, ".."), async () => (await import("./build-web")).builtAssets);
}
