import { expect, it } from "bun:test";
import { join, relative } from "node:path";

// Use the browser's resolved graph, including indirect imports and excluding types.
async function dependencies(...entries: string[]) {
  const web = join(import.meta.dir, "../../web");
  const { metafile } = await Bun.build({
    entrypoints: entries.map(file => join(web, file)),
    target: "browser",
    metafile: true,
  });
  if (!metafile) throw new Error("Missing dashboard dependency graph");
  const inputs = Object.keys(metafile.inputs).map(path => relative(web, path));
  expect(inputs).toEqual(expect.arrayContaining(entries));
  return inputs;
}

it("keeps monitoring data and request logic independent of rendering", async () => {
  const inputs = await dependencies(
    "model.ts", "source.ts", "resource-api.ts", "history.ts", "check-api.ts", "incident-api.ts", "readiness.ts", "connection.ts",
  );
  expect(inputs.filter(file => /\.tsx$|^(dom|selection|row-focus)\.ts$|\/preact\//.test(file))).toEqual([]);
});

it("keeps the check inventory out of agent and source tables", async () => {
  const inputs = await dependencies("agents.tsx", "sources.tsx");
  expect(inputs).not.toContain("inventory.tsx");
  expect(inputs).not.toContain("groups.tsx");
});
