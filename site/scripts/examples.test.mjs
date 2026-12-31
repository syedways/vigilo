import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeExamples } from "./write-examples.mjs";

test("regenerating examples retires both the snippet and the download", (t) => {
  const site = mkdtempSync(join(tmpdir(), "vigilo-examples-"));
  t.after(() => rmSync(site, { recursive: true, force: true }));
  const source = join(site, "src/examples");
  const partials = join(site, "src/content/partials");
  const downloads = join(site, "public/examples");
  mkdirSync(join(source, "integrations/bash"), { recursive: true });
  writeFileSync(join(source, "source.toml"), "[source]\n");
  const file = "integrations/bash/check.sh";
  const script = "exit 0\r\n\r\n";
  writeFileSync(join(source, file), script);
  const kept = { source: ["source.toml", "toml"] };
  writeExamples(site, { ...kept, check: [file, "bash"] });
  assert.equal(readFileSync(join(downloads, file), "utf8"), script);
  assert.equal(readFileSync(join(partials, "examples/check.md"), "utf8"), [
    '```bash title="bash/check.sh"', "exit 0", "```", "",
    "[Download bash/check.sh](/examples/integrations/bash/check.sh)", "",
  ].join("\n"));

  const guide = join(partials, "guide-list.mdx");
  const spec = join(site, "public/openapi.json");
  writeFileSync(guide, "Guides");
  writeFileSync(spec, "{}");
  writeFileSync(join(source, "source.toml"), "[source]\nid = 'nas'\n");
  writeExamples(site, kept);
  assert.equal(existsSync(join(downloads, file)), false);
  assert.equal(existsSync(join(partials, "examples/check.md")), false);
  assert.equal(readFileSync(join(downloads, "source.toml"), "utf8"), "[source]\nid = 'nas'\n");

  assert.throws(() => writeExamples(site, { missing: ["missing.toml", "toml"] }), { code: "ENOENT" });
  assert.ok(existsSync(join(downloads, "source.toml")));
  assert.ok(existsSync(join(partials, "examples/source.md")));

  writeExamples(site, {});
  assert.equal(existsSync(join(downloads, "source.toml")), false);
  assert.equal(existsSync(join(partials, "examples/source.md")), false);
  assert.equal(readFileSync(guide, "utf8"), "Guides");
  assert.equal(readFileSync(spec, "utf8"), "{}");
});

test("the monitoring client checks the reader token file before sending it", async (t) => {
  const token = "aB".repeat(32);
  const origin = "https://monitor.example.org";
  const request = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  t.after(() => { delete globalThis.Bun; });
  let run = 0;
  function read(contents, address = origin) {
    globalThis.Bun = {
      argv: ["bun", "read-monitoring.mjs", address, "reader.token"],
      file: () => new Blob([contents]),
    };
    return import(`../src/examples/read-monitoring.mjs?run=${run++}`);
  }

  for (const contents of [token, token + "\n", token + "\r\n"]) {
    await assert.rejects(read(contents), /GET \/api\/v1\/server returned HTTP 403/);
    const [url, options] = request.mock.calls.at(-1).arguments;
    assert.equal(url.href, origin + "/api/v1/server");
    assert.equal(options.headers.Authorization, "Bearer " + token);
    assert.equal(options.redirect, "error");
  }

  request.mock.resetCalls();
  for (const contents of [
    " " + token, "\uFEFF" + token, token + " ", token + "\r", token + "\n\n", token + "\r\nx",
  ]) {
    await assert.rejects(read(contents), /Invalid reader token/);
  }
  for (const address of [origin + "/api/v1", origin + "?q=1", origin + "#status", "https://admin@monitor.example.org"]) {
    await assert.rejects(read(token, address), /Supply a server origin/);
  }
  await assert.rejects(read(token, "http://monitor.example.org"), /Use HTTPS/);
  assert.equal(request.mock.callCount(), 0);
});
