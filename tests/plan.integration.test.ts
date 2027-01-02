import { record } from "../web/guards";
import { expect, it } from "bun:test";
import { join } from "node:path";
import { checkServer, postResults, request, runVigilo, temporaryDirectory, testTimeoutMs, tokenFile } from "./fixtures";

const example = join(import.meta.dir, "../site/src/examples/source.toml");

function show(path: string) {
  const checks: unknown = JSON.parse(runVigilo(["config", "show", path]).stdout);
  if (!record(checks)) throw new Error("expected checks keyed by ID");
  return checks;
}

it("exports the documented source without requiring access to inputs or credentials", async () => {
  await using fixture = await temporaryDirectory();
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

it("exports the Linux resource plan and alerts on sustained low disk space", async () => {
  await using fixture = await temporaryDirectory();
  const dir = join(import.meta.dir, "../site/src/examples/resources");
  const source = join(dir, "source.toml");
  runVigilo(["config", "check", source]);
  const checks = show(source);
  expect(checks).toMatchObject({
    "nas-machine": { type: "host", source: "nas" },
    "nas-capacity": {
      type: "filesystem", source: "nas", report_within_ms: 300000, failure_threshold: 1, recovery_threshold: 1,
    },
  });

  const token = "ab".repeat(32);
  const { token_file } = await tokenFile(fixture.path, "nas.token", token);
  const policy = await Bun.file(join(dir, "headroom.toml")).text();
  const exported = runVigilo(["config", "export", source]).stdout;
  const settings = Bun.TOML.stringify({
    server: { auth: "none", listen: "127.0.0.1:0", storage: { path: join(fixture.path, "state.db") } },
  });
  const attach = (id: string) => [
    settings,
    exported.replace("[server]", "").replace(`[server.checks.${id}]`, '$&\nalert_policy = "headroom"'),
    policy.replace("/absolute/path/to/monitor/nas.token", token_file),
  ].join("\n");
  const file = join(fixture.path, "vigilo.toml");
  await Bun.write(file, attach("nas-machine"));
  expect(runVigilo(["config", "check", file], 1).stderr).toContain("measurement does not match the configured collector");
  const config = attach("nas-capacity");
  await Bun.write(file, config);
  expect(show(file)).toEqual(checks);

  // Keep the first observation fresh while replaying five minutes of readings in one test.
  await Bun.write(file, config.replaceAll(/^report_within = .+$/gm, 'report_within = "10m"'));
  await checkServer(file, async address => {
    const start = Date.now() - 360_000;
    const gib = 1024 ** 3;
    const capacity = "/api/v1/checks/nas-capacity";
    const detail = await request(address, capacity);
    expect(detail.status, detail.body).toBe(200);
    const policyDetail: unknown = JSON.parse(detail.body);
    expect(policyDetail).toMatchObject({
      alert_policy: { name: "headroom", measurement: "available_bytes", below: 10 * gib, clear_at: 12 * gib, sustain_ms: 300000 },
    });
    const reading = async (seconds: number, available: number): Promise<unknown> => {
      const sent = await postResults(address, token, [{
        source: "nas", check: "nas-capacity", collector: "filesystem", run_id: "sample-" + seconds,
        observed_at_ms: start + seconds * 1000, outcome: "healthy", reason: "measured",
        evidence: { total_bytes: 100 * gib, available_bytes: available, read_only: false },
      }]);
      expect(sent.status, sent.body).toBe(204);
      const incident = await request(address, capacity + "/incident");
      expect(incident.status, incident.body).toBe(200);
      return JSON.parse(incident.body);
    };
    const low = 10 * gib - 1;
    expect(await reading(0, low)).toMatchObject({ state: "unknown" });
    expect(await reading(240, low)).toMatchObject({ state: "unknown" });
    expect(await reading(300, low)).toMatchObject({ state: "firing", reason: "measurement_threshold" });
    expect(await reading(330, 12 * gib - 1)).toMatchObject({ state: "firing" });
    expect(await reading(360, 12 * gib)).toMatchObject({ state: "recovered" });
  });
}, testTimeoutMs);

it("uses the declared identity and defaults when collecting offline", async () => {
  await using fixture = await temporaryDirectory();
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
  expect(checks.pinned).toMatchObject({ interval_ms: 60000 });
  expect(checks["box-index"]).toMatchObject({
    type: "script", timeout_ms: 10000, report_within_ms: 1200000, failure_threshold: 2,
  });
  const exported = runVigilo(["config", "export", file]).stdout;
  expect(exported).toContain("collector = 'script'");
  expect(exported).not.toMatch(/private|command|read_only_paths/);
  expect(JSON.stringify(checks)).not.toContain("private");
  const collect = ["collect", "--config", file, "--source"];
  expect(runVigilo([...collect, "other"], 1).stderr).toContain("configured source must match --source");
  const results: unknown = JSON.parse(runVigilo([...collect, "box"]).stdout);
  expect(results).toMatchObject([{ check: "pinned", outcome: "healthy", source: "box" }]);
});

it("rejects ambiguous declarations and invalid schedules without reading secrets", async () => {
  await using fixture = await temporaryDirectory();
  const file = join(fixture.path, "invalid.toml");
  const service = "[checks.web]\nservice = 'web.service'\n";
  const job = "[jobs.x]\nunit = 'x.service'\ninterval = '2h'";
  const ambiguous = "select one of service, file, mount, command or resource";
  for (const [bad, diagnostic] of [
    ["[checks.x]\ncommand = ['/bin/check']\nreport_within = '5m'", "script report_within must exceed interval"],
    [service + "mount = '/private'", ambiguous],
    [service + "command = ['/private']", ambiguous],
    [service + "resource = 'host'", ambiguous],
    [service + "max_age = '10m'", "invalid collector settings"],
    [service + "failure_threshold = 0", "failure_threshold must be between"],
    [service + "id = 'local-copy'\n[checks.copy]\nfile = '/x'", "duplicate check ID local-copy"],
    ["[source]\ninterval = '5m'\n" + service, "source.report_within must exceed interval"],
    ["[source]\nid = '_type'\n" + service, "reserved source ID"],
    ["[source]\nid = 'server'\n" + service, "invalid reporting source"],
    ["[source]\ntoken_file = '/private'\n" + service, "server_url must be an HTTPS origin"],
    ["[source]\nserver_url = 'http://remote'\ntoken_file = '/private'\n" + service, "server_url must be an HTTPS origin"],
    ["[jobs.x]\nunit = 'backup@east@.service'\ninterval = '1h'\nreport_within = '2h'", "expected one service"],
    ["[jobs.x]\nunit = 'x@.service'\ninterval = '1h'\nreport_within = '2h'", "expected one service"],
    [job + "\nreport_within = '1h'", "report_within must be at least"],
    [job, "require report_within or success_within"],
  ] as const) {
    await Bun.write(file, bad);
    const result = runVigilo(["config", "show", file], 1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(diagnostic);
    if (bad.includes("/private")) expect(result.stderr).not.toContain("private");
  }
});

it("resolves dependencies only when the server has the complete inventory", async () => {
  await using fixture = await temporaryDirectory();
  const file = join(fixture.path, "plan.toml");
  await Bun.write(file, "[checks.x]\nfile = '/data/private'\ndepends_on = ['gateway']\n");
  const exported = runVigilo(["config", "export", file]).stdout;
  const server = exported.replace("[server]", "[server]\nauth = 'none'\nsources.local.token_file = '/run/absent'");
  await Bun.write(file, server);
  expect(runVigilo(["config", "check", file], 1).stderr).toContain("unknown check gateway");
  await Bun.write(file, server + "\n[server.checks.gateway]\nurl = 'https://example.org'\n");
  runVigilo(["config", "check", file]);
  expect(show(file)).toMatchObject({ gateway: { source: "server" }, "local-x": { source: "local" } });
});

it("keeps local script names independent of the reported identity", async () => {
  await using fixture = await temporaryDirectory();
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
