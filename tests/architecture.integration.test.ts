import { $ } from "bun";
import { expect, it } from "bun:test";
import { shape, text } from "../web/guards";
import { runVigilo } from "./fixtures";

it("restricts production imports to their owning packages", async () => {
  // .Imports excludes Go test files and transitive dependencies.
  const owners = new Map([
    ["github.com/godbus/dbus/v5", ["vigilo/isolation"]],
    ["modernc.org/sqlite", ["vigilo"]],
    ["vigilo.local/assets", ["vigilo/server"]],
    ["vigilo.local/manifest", ["vigilo/daemon"]],
    ["vigilo/isolation", ["vigilo", "vigilo/daemon"]],
    ["vigilo/execution", ["vigilo/isolation"]],
    ["os/exec", ["vigilo/daemon", "vigilo/isolation", "vigilo/units"]],
  ]);
  const format = '{{.ImportPath}} {{join .Imports " "}}';
  const graph = await $`go -C target list -f ${format} ./...`.text();
  for (const line of graph.trim().split("\n")) {
    const [pkg, ...imports] = line.split(" ");
    if (!pkg) throw new Error("Missing production package in go list output");
    for (const path of imports) {
      const allowed = owners.get(path);
      if (allowed) expect(allowed, `${pkg} imports ${path}`).toContain(pkg);
    }
  }
});

it("stamps the project version into local and emitted Go builds", async () => {
  const manifest: unknown = Bun.TOML.parse(await Bun.file("lisette.toml").text());
  const hasVersion = shape({ project: shape({ version: text }) });
  if (!hasVersion(manifest)) throw new Error("missing project version in lisette.toml");
  const tag = `v${manifest.project.version}`;
  expect(tag).toMatch(/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-rc\.[1-9]\d*)?$/);
  if (process.env.GITHUB_REF_TYPE === "tag") expect(process.env.GITHUB_REF_NAME).toBe(tag);

  const stdout = `vigilo ${tag}\n`;
  expect(runVigilo(["--version"])).toEqual({ stdout, stderr: "" });
  expect(await $`go -C target run -trimpath . --version`.text()).toBe(stdout);
}, 30_000);
