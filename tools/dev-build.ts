import { accessSync, constants, lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export function files(root: string, pattern: string) {
  return new Bun.Glob(pattern).scanSync({ cwd: root, dot: true, followSymlinks: true });
}

export function snapshot(root: string, paths: Iterable<string>) {
  const hashes = new Map<string, string>();
  for (const path of [...paths].sort()) {
    hashes.set(path, Bun.SHA256.hash(readFileSync(join(root, path)), "hex"));
  }
  return hashes;
}

export async function refreshBuild(
  root: string,
  marker: string,
  sources: string[],
  outputs: () => Map<string, string>,
  build: () => Promise<Map<string, string>>,
  settings: string | null = "",
) {
  mkdirSync(join(root, "target"), { recursive: true });
  // A temporary sibling can shadow an import and disappear before the build ends.
  const directories = new Set(sources.map(dirname));
  const versions = [...sources, ...directories].map((path) => {
    const file = join(root, path);
    return { file, before: statSync(file, { bigint: true }) };
  });
  const unchanged = () => versions.every(({ file, before }) => {
    const after = statSync(file, { bigint: true });
    return after.ino === before.ino && after.ctimeNs === before.ctimeNs;
  });
  const inputs = snapshot(root, sources);
  const state = (actual: Map<string, string>) => Bun.SHA256.hash(settings + JSON.stringify([...inputs, ...actual]), "hex");
  const previous = Bun.file(join(root, "target", marker));
  const recorded = (await previous.exists()) ? await previous.text() : "";
  const current = outputs();
  if (settings !== null && recorded === state(current) && unchanged()) return;

  await Bun.write(previous, "");
  const actual = await build();
  // An edit can be undone while the tools read it. Leave the next restart uncached.
  if (settings !== null && unchanged()) await Bun.write(previous, state(actual));
}

export async function refreshDemoBinary(root: string, goSettings: unknown, build: () => Promise<void>) {
  const path = "target/.lisette/bin/vigilo";
  const binary = join(root, path);
  const outputs = () => {
    const file = lstatSync(binary, { throwIfNoEntry: false });
    if (!file) return new Map<string, string>();
    if (!file.isFile()) throw new Error(`Expected a regular file at ${path}`);
    try {
      accessSync(binary, constants.X_OK);
    } catch {
      return new Map<string, string>();
    }
    return snapshot(root, [path]);
  };

  // Workspaces and flags such as -overlay can refer to files outside this checkout.
  const local = typeof goSettings === "object" && goSettings !== null
    && "GOWORK" in goSettings && (goSettings.GOWORK === "" || goSettings.GOWORK === "off")
    && "GOFLAGS" in goSettings && goSettings.GOFLAGS === "";
  // The two local Go modules embed the manifest, dashboard and artwork.
  const sources = [
    "lisette.toml",
    ...files(root, "src/**/*.lis"),
    ...files(root, "assets/**/*"),
    ...files(root, "{*.go,go.mod,go.sum}"),
    ...files(root, ".mise/{config.toml,mise.lock}"),
    ...files(root, "tools/{dev-build,dev-demo}.ts"),
  ];
  await refreshBuild(root, ".dev-demo", sources, outputs, async () => {
    await build();
    const actual = outputs();
    if (!actual.size) throw new Error(`Expected an executable at ${path} after building the demo`);
    return actual;
  }, local ? JSON.stringify([Bun.which("lis"), goSettings]) : null);
  return binary;
}
