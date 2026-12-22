import { expect, it } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { fixturePrefix, runVigilo } from "./fixtures";

const example = join(import.meta.dir, "../site/src/examples/source.toml");
const show = (path: string) => JSON.parse(runVigilo(["config", "show", path]).stdout);

it("exports the documented source without requiring access to inputs or credentials", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  runVigilo(["config", "check", example]);
  const checks = show(example);
  expect(Object.keys(checks)).toEqual(["nas-backup", "nas-nginx", "nas-snapshot", "nas-storage"]);
  expect(checks["nas-snapshot"]).toMatchObject({
    type: "file", failure_threshold: 2, interval_ms: 120000, report_within_ms: 300000,
  });
  expect(checks["nas-backup"]).toMatchObject({ type: "job", report_within_ms: 28800000 });
  const exported = runVigilo(["config", "export", example]).stdout;
  expect(exported + JSON.stringify(checks)).not.toMatch(/\/srv|\.service|secret|example\.org|token|command/);
  const file = join(fixture.path, "server.toml");
  await Bun.write(file, exported);
  runVigilo(["config", "check", file], 1);
  await Bun.write(file, exported.replace("[server]", "[server]\nauth = 'none'\nsources.nas.token_file = '/run/absent'"));
  expect(show(file)).toEqual(checks);
});

it("uses the declared identity and defaults when collecting offline", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const file = join(fixture.path, "local.toml");
  await Bun.write(file, `[source]
id = "box"
interval = "1m"
report_within = "2m"
[checks.exists]
file = "${file}"
id = "pinned"
[checks.index]
command = ["/bin/check-private"]
failure_threshold = 2
report_within = "20m"
read_only_paths = ["/data/private"]
`);
  const checks = show(file);
  expect(checks.pinned.interval_ms).toBe(60000);
  expect(checks["box-index"]).toMatchObject({
    type: "script", timeout_ms: 10000, report_within_ms: 1200000, failure_threshold: 2,
  });
  const exported = runVigilo(["config", "export", file]).stdout;
  expect(exported).toContain("collector = 'script'");
  expect(exported).not.toMatch(/private|command|read_only_paths/);
  expect(JSON.stringify(checks)).not.toContain("private");
  const collect = ["collect", "--config", file, "--source"];
  expect(runVigilo([...collect, "other"], 1).stderr).toContain("configured source must match --source");
  const results = JSON.parse(runVigilo([...collect, "box"]).stdout);
  expect(results).toMatchObject([{ check: "pinned", outcome: "healthy", source: "box" }]);
});

it("rejects ambiguous declarations and invalid schedules without reading secrets", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const file = join(fixture.path, "invalid.toml");
  const service = "[checks.web]\nservice = 'web.service'\n";
  for (const bad of [
    "[checks.x]\ncommand = ['/bin/check']\nreport_within = '5m'",
    service + "mount = '/private'",
    service + "command = ['/private']",
    service + "max_age = '10m'",
    service + "failure_threshold = 0",
    service + "id = 'local-copy'\n[checks.copy]\nfile = '/x'",
    "[source]\ninterval = '5m'\n" + service,
    "[source]\nid = '_type'\n" + service,
    "[source]\nid = 'server'\n" + service,
    "[source]\ntoken_file = '/private'\n" + service,
    "[source]\nserver_url = 'http://remote'\ntoken_file = '/private'\n" + service,
    "[jobs.x]\nunit = 'backup@east@.service'\ninterval = '1h'\nreport_within = '2h'",
    "[jobs.x]\nunit = 'x@.service'\ninterval = '1h'\nreport_within = '2h'",
    "[jobs.x]\nunit = 'x.service'\ninterval = '2h'\nreport_within = '1h'",
    "[jobs.x]\nunit = 'x.service'\ninterval = '2h'",
  ]) {
    await Bun.write(file, bad);
    const result = runVigilo(["config", "show", file], 1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private");
  }
});

it("resolves dependencies only when the server has the complete inventory", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const file = join(fixture.path, "plan.toml");
  await Bun.write(file, "[checks.x]\nfile = '/data/private'\ndepends_on = ['gateway']\n");
  const exported = runVigilo(["config", "export", file]).stdout;
  const server = exported.replace("[server]", "[server]\nauth = 'none'\nsources.local.token_file = '/run/absent'");
  await Bun.write(file, server);
  expect(runVigilo(["config", "check", file], 1).stderr).toContain("unknown check gateway");
  await Bun.write(file, server + "\n[server.checks.gateway]\nurl = 'https://example.org'\n");
  runVigilo(["config", "check", file]);
});

it("keeps local script names independent of the reported identity", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const file = join(fixture.path, "checks.toml");
  const name = "a".repeat(64);
  const id = "b".repeat(128);
  const script = `[checks.${name}]\ncommand = ['/bin/check']\n`;
  await Bun.write(file, script);
  expect(Object.keys(show(file))).toEqual(["local-" + name]);
  await Bun.write(file, script + `id = '${id}'\n`);
  expect(Object.keys(show(file))).toEqual([id]);
  runVigilo(["integration", "check", "--config", file, "--check", name]);
  runVigilo(["integration", "check", "--config", file, "--check", id], 1);
  await Bun.write(file, script + `id = '${id}b'\n`);
  runVigilo(["config", "check", file], 1);
});
