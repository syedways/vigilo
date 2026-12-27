import { $ } from "bun";
import { expect, it } from "bun:test";

it("keeps process launch, driver registration and asset embedding at their owners", async () => {
  // inspect production imports after compilation, excluding test fixtures and transitive Go dependencies.
  const owners = new Map([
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
