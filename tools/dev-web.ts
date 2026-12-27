import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export async function refreshWebAssets(root: string, build: () => Promise<unknown>) {
  const files = (pattern: string) => new Bun.Glob(pattern).scanSync({ cwd: root, dot: true, followSymlinks: true });

  function fingerprint(paths: Iterable<string>) {
    const hash = new Bun.CryptoHasher("sha256");
    for (const path of [...paths].sort()) {
      hash.update(path);
      hash.update("\0");
      hash.update(Bun.SHA256.hash(readFileSync(join(root, path))));
    }
    return hash.digest("hex");
  }

  // capture inputs before bundling so edits during a build force another pass.
  const inputs = fingerprint(["tools/build-web.ts", ...files("web/**/*.{ts,tsx,css,js,mjs,cjs,json,lock}")]);
  const state = () => inputs + fingerprint(files("assets/dist/*"));
  const previous = Bun.file(join(root, "target/.dev-web"));
  if ((await previous.exists()) && (await previous.text()) === state()) return;

  // a failed or interrupted build may have written only some of the assets.
  await Bun.write(previous, "");
  await build();
  await Bun.write(previous, state());
}

if (import.meta.main) await refreshWebAssets(resolve(import.meta.dir, ".."), () => import("./build-web"));
