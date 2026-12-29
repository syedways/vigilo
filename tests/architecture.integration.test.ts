import { $ } from "bun";
import { expect, it } from "bun:test";

it("restricts production imports to their owning packages", async () => {
  // .Imports excludes Go test files and transitive dependencies.
  const owners = new Map([
    ["github.com/godbus/dbus/v5", ["vigilo/isolation"]],
    ["modernc.org/sqlite", ["vigilo"]],
    ["vigilo.local/assets", ["vigilo/server"]],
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
