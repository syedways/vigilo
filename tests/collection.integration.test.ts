import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  binary, checkServer, localReceiver, readProcess, reporter, request, runVigilo, runVigiloAsync, tcpClient,
  tcpListener, temporaryDirectory, testTimeoutMs, tokenFile, waitFor, waitUntil, writeConfig, writeToml,
} from "./fixtures";
import { readFrom } from "./openapi";
import type { HistoryPage } from "../web/model";
import { list, record, text } from "../web/guards";
import { isReport, type Report } from "../web/report";

const isBatch = list((value): value is Extract<Report, { collector: string }> =>
  record(value) && text(value.source) && text(value.check) &&
  isReport(value, value.source, value.check) && value.collector !== undefined,
);

function reports(stdout: string) {
  const batch: unknown = JSON.parse(stdout);
  if (!isBatch(batch)) throw new Error("unexpected collection results");
  return batch;
}

it("runs only checks declared for the selected source and prints replayable evidence offline", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const snapshot = join(dir, "private-snapshot");
  await writeFile(snapshot, "private");
  await utimes(snapshot, 123, 123);
  const checks = {
    snapshot: { collector: "file", expect: "present", path: snapshot, max_age: "24h" },
    exists: { collector: "file", expect: "present", path: snapshot },
    marker: { collector: "file", expect: "absent", path: join(dir, "private") },
    volume: { collector: "mount", path: "/proc", mount_source: "private" },
    service: { collector: "systemd", unit: "private.service", expect: "active" },
  };
  const file = await writeToml(dir, "collect.toml", { collect: { source: "nas", checks } });
  runVigilo(["config", "check", file]);
  const collect = ["collect", "--source", "nas"];
  const server = await writeConfig(dir, { auth: "none" });
  const queue = join(dir, "queue");
  for (const args of [
    ["--config", ""], ["--config", server], ["--config", file, "--flush"],
    ["--config", file, "--retry-exhausted"], ["--config", file, "--source", "other"],
  ]) {
    expect(runVigilo([...collect, "--queue", queue, ...args], 1).stdout).toBe("");
  }
  expect(await Bun.file(queue).exists()).toBe(false);
  for (const role of ["server", "agent"]) runVigilo([role, file], 1);

  const { stdout, stderr } = runVigilo([...collect, "--config", file], 0, "invalid stdin");
  expect(stdout + stderr).not.toContain("private");
  const batch = reports(stdout);
  expect(batch).toHaveLength(5);
  expect(batch).toEqual(expect.arrayContaining([
    expect.objectContaining({
      check: "snapshot", outcome: "unhealthy", reason: "stale",
      evidence: { stage: "file", modified_at_ms: 123000 },
    }),
    expect.objectContaining({
      check: "exists", outcome: "healthy", reason: "present",
      evidence: { stage: "file", modified_at_ms: 123000 },
    }),
    expect.objectContaining({ check: "marker", outcome: "healthy", reason: "absent", evidence: { stage: "file" } }),
    expect.objectContaining({ check: "volume", outcome: "unhealthy", reason: "wrong_source", evidence: { stage: "mount" } }),
    expect.objectContaining({ check: "service", outcome: "unavailable", reason: "query_failed", evidence: null }),
  ]));
  const fileTimes = new Set<number>();
  for (const item of batch) {
    expect(item.source).toBe("nas");
    expect(item.run_id).toBe(batch[0]!.run_id);
    if (item.check === "snapshot" || item.check === "exists") fileTimes.add(item.observed_at_ms);
  }
  expect(fileTimes.size).toBe(1);
  expect(JSON.parse(runVigilo(collect, 0, stdout).stdout)).toEqual(batch);
}, testTimeoutMs);

it("keeps resource selectors local and distinguishes unsupported readings from zero", async () => {
  await using fixture = await temporaryDirectory();
  const checks = {
    host: { resource: "host" },
    duplicate: { resource: "host" },
    sample: { resource: "filesystem", path: fixture.path },
    missing: { resource: "network", device: "vigilo-absent" },
    gone: { resource: "disk", device: "vigilo-absent" },
    sensor: { resource: "temperature", sensor: "hwmon4294967295/temp1_input" },
  };
  const file = await writeToml(fixture.path, "source.toml", { source: { id: "bench" }, checks });
  const exported = runVigilo(["config", "export", file]).stdout;
  const summary = runVigilo(["config", "show", file]).stdout;
  const shown: unknown = JSON.parse(summary);
  expect(shown).toMatchObject({ "bench-sample": { type: "filesystem" } });
  expect(exported).toContain("collector = 'network'");
  const collect = ["collect", "--source", "bench"];
  const { stdout, stderr } = runVigilo([...collect, "--config", file]);
  for (const selector of [fixture.path, "vigilo-absent", "hwmon4294967295"]) {
    expect(exported + summary + stdout + stderr).not.toContain(selector);
  }
  const batch = reports(stdout);
  expect(batch).toHaveLength(6);
  const host = batch.find(row => row.check === "bench-host");
  if (!host) throw new Error("missing host report");
  expect(batch).toContainEqual({ ...host, check: "bench-duplicate" });
  expect(batch).toContainEqual(expect.objectContaining({
    check: "bench-host", collector: "host", outcome: "healthy", reason: "measured",
    evidence: expect.objectContaining({
      epoch: expect.stringMatching(/^[0-9a-f]{32}$/),
      memory_total_bytes: expect.any(Number), memory_available_bytes: expect.any(Number),
    }),
  }));
  for (const name of ["sample", "missing", "gone", "sensor"]) {
    expect(batch).toContainEqual(expect.objectContaining({
      check: "bench-" + name, outcome: "unavailable", reason: "query_failed", evidence: null,
    }));
  }
  expect(JSON.parse(runVigilo(collect, 0, stdout).stdout)).toEqual(batch);
}, testTimeoutMs);

it("runs eight workers in parallel and fits a full batch with maximum length IDs", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const source = "s".repeat(128);
  const ids = Array.from({ length: 64 }, (_, index) => String(index).padStart(128, "x"));
  const checks = Object.fromEntries(ids.map((id, index) => [id, {
    collector: "systemd", unit: `private-${index}.service`, expect: "active",
  }]));
  const file = await writeToml(dir, "collect.toml", { collect: { source, checks } });
  const release = join(dir, "release");
  await writeFile(join(dir, "systemctl"), `#!/bin/sh
[ -z "$REPORT_TOKEN" ] || exit 3
: > "${dir}/worker-$$"
while [ ! -f "${release}" ]; do ${Bun.which("sleep")} 0.02; done
echo 'LoadState=loaded
ActiveState=deactivating
Type=notify-reload
Result=start-limit-hit
ExecMainStartTimestampMonotonic=1234567890123456'
`, { mode: 0o700 });
  const collect = ["collect", "--source", source];
  const child = Bun.spawn([binary, ...collect, "--config", file], {
    env: { PATH: dir, REPORT_TOKEN: "private" }, stdout: "pipe", stderr: "pipe", timeout: 8_000,
  });
  const output = readProcess(child);
  try {
    const first = await waitFor(async () => {
      const active = (await readdir(dir)).filter(name => name.startsWith("worker-"));
      return active.length >= 8 ? active : undefined;
    }, "first workers", 2_500);
    expect(first).toHaveLength(8);
  } finally {
    await Bun.write(release, "");
    await output;
  }
  const { stdout, stderr, exitCode } = await output;
  expect(exitCode, stderr).toBe(0);
  expect((await readdir(dir)).filter(name => name.startsWith("worker-"))).toHaveLength(ids.length);
  expect(stdout.length).toBeLessThanOrEqual(65536);
  expect(stdout).not.toContain("private");
  const results = reports(stdout);
  expect(results.map(item => item.check).sort()).toEqual(ids.toSorted());
  for (const item of results) expect(item.reason).toBe("unexpected_state");
  expect(JSON.parse(runVigilo(collect, 0, stdout).stdout)).toEqual(results);
}, testTimeoutMs);

it("queries a unit once per run and evaluates every expectation against the same evidence", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const service = { collector: "systemd", unit: "private.service" };
  const checks = {
    running: { ...service, expect: "active" },
    idle: { ...service, expect: "on-demand" },
    finished: { ...service, expect: "oneshot" },
  };
  const file = await writeToml(dir, "collect.toml", { collect: { source: "nas", checks } });
  const calls = join(dir, "calls");
  await writeFile(join(dir, "systemctl"), `#!/bin/sh
echo called >> "${calls}"
echo 'LoadState=loaded
ActiveState=inactive
Type=oneshot
Result=success
ExecMainStartTimestampMonotonic=123'
`, { mode: 0o700 });
  const runs = new Set<string>();
  for (const count of [1, 2]) {
    const child = Bun.spawn([binary, "collect", "--source", "nas", "--config", file], {
      env: { PATH: dir }, stdout: "pipe", stderr: "pipe", timeout: 5_000,
    });
    const { stdout, stderr, exitCode } = await readProcess(child);
    expect(exitCode, stderr).toBe(0);
    expect(await readFile(calls, "utf8")).toBe("called\n".repeat(count));
    const batch = reports(stdout);
    expect(batch).toHaveLength(3);
    expect(batch).toEqual(expect.arrayContaining([
      expect.objectContaining({ check: "running", outcome: "unhealthy", reason: "unexpected_state" }),
      expect.objectContaining({ check: "idle", outcome: "healthy", reason: "idle" }),
      expect.objectContaining({ check: "finished", outcome: "healthy", reason: "completed" }),
    ]));
    const { run_id, observed_at_ms, evidence } = batch[0]!;
    runs.add(run_id);
    expect(runs.size).toBe(count);
    for (const item of batch) {
      expect(item).toMatchObject({ source: "nas", run_id, observed_at_ms, evidence });
    }
  }
}, testTimeoutMs);

it.each(["deadline", "parent death"])("terminates stalled systemctl queries on %s", async reason => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const service = { collector: "systemd", unit: "busy.service", expect: "active" };
  const checks = { service, demand: { ...service, expect: "on-demand" } };
  const file = await writeToml(dir, "collect.toml", { collect: { source: "nas", checks } });
  const pidFile = join(dir, "pid");
  await writeFile(join(dir, "systemctl"), `#!/bin/sh
echo $$ > "${pidFile}"
exec ${Bun.which("sleep")} 20
`, { mode: 0o700 });
  const child = Bun.spawn([binary, "collect", "--source", "nas", "--config", file], {
    env: { PATH: dir }, stdout: "pipe", stderr: "pipe", timeout: 6_000,
  });
  const output = readProcess(child);
  let pid: string;
  try {
    pid = await waitFor(async () => {
      const marker = Bun.file(pidFile);
      if (await marker.exists()) return (await marker.text()).trim() || undefined;
    }, "systemctl process", 2_500);
    if (reason === "deadline") await child.exited;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await output;
  }
  const { exitCode, stdout, stderr } = await output;
  if (reason === "parent death") {
    expect(child.signalCode).toBe("SIGKILL");
  } else {
    expect(exitCode, stderr).toBe(0);
    const batch = reports(stdout);
    expect(batch).toHaveLength(2);
    expect(batch).toEqual(expect.arrayContaining(["service", "demand"].map(check =>
      expect.objectContaining({ check, outcome: "unavailable", reason: "timeout", evidence: null }),
    )));
  }
  await waitUntil(async () => {
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      return /^State:\s+Z/m.test(status);
    } catch (error) {
      // the process can disappear before open or between open and read.
      if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")) return true;
      throw error;
    }
  }, "systemctl cleanup", 1_500);
}, testTimeoutMs);

it("saves original local results across failed delivery, restart, replay and a full queue", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const source = "nas";
  const marker = join(dir, "private");
  const token = "ab".repeat(32);
  const sender = join(dir, "sender-token");
  await Bun.write(sender, "cd".repeat(32));
  const file = await writeToml(dir, "collect.toml", {
    collect: { source, checks: { marker: { collector: "file", path: marker, expect: "present" } } },
  });
  const queue = join(dir, "queue.db");
  const local = ["collect", "--source", source, "--queue", queue];
  const send = [...local, "--token-file", sender, "--server-url"];
  const observe = ["--config", file];
  using listener = tcpListener();
  using client = await tcpClient(listener.port);
  const first = runVigilo([...send, "http://127.0.0.1:" + client.localPort, ...observe], 1);
  expect(first.stderr).toContain("retained for retry");
  const missing = reports(first.stdout)[0]!;
  expect(missing.reason).toBe("missing");
  expect(await Bun.file(queue).text()).not.toContain("private");
  await Bun.write(marker, "private");
  const healthy = reports(runVigilo([...local, ...observe]).stdout)[0]!;
  expect(healthy.reason).toBe("present");
  expect(healthy.run_id).not.toBe(missing.run_id);
  const config = await writeConfig(dir, {
    auth: "none",
    storage: { path: join(dir, "state.db") },
    sources: { nas: await tokenFile(dir, "source-token", token) },
    checks: { marker: {
      kind: "reported", collector: "file", source, interval: "2m", report_within: "5m",
      failure_threshold: 1, recovery_threshold: 2,
    } },
  });
  await checkServer(config, async (address) => {
    const flush = [...send, address, "--flush"];
    expect(runVigilo(flush, 1).stderr).toContain("HTTP 401");
    await Bun.write(sender, token);
    const read = readFrom(address);
    const checkHistory = async () => {
      const history: HistoryPage = await read("/checks/marker/history");
      expect(history.samples.map(sample => sample.result)).toEqual([healthy, missing]);
    };
    runVigilo(flush);
    await checkHistory();
    runVigilo([...send, address], 0, JSON.stringify([missing, healthy]));
    await checkHistory();
    const { incidents } = await read("/incidents");
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ state: "firing", reason: "local_unhealthy" });
    runVigilo([...send, address, ...observe]);
    expect((await read("/incidents")).incidents).toMatchObject([{ id: incidents[0].id, state: "recovered" }]);
  });

  using db = new Database(queue, { create: false });
  db.run(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 256)
    INSERT INTO batches(payload, failures) SELECT ?, 32 FROM seq`, [first.stdout]);
  const full = runVigilo([...local, ...observe], 1);
  expect(full.stderr).toContain("queue full");
  expect(JSON.parse(full.stdout)).toMatchObject([{ check: "marker", reason: "present" }]);
}, testTimeoutMs);

it("replays a committed report once after the reporter dies before acknowledgement", async () => {
  await using fixture = await temporaryDirectory();
  const { sources, check } = await reporter(fixture.path);
  const config = await writeConfig(fixture.path, {
    auth: "none",
    storage: { path: join(fixture.path, "state.db") },
    sources,
    checks: { backup: { ...check, failure_threshold: 1 } },
  });
  const queue = join(fixture.path, "queue.db");
  const local = ["--source", check.source, "--queue", queue];
  await checkServer(config, async address => {
    const attempts: string[] = [];
    using proxy = localReceiver(async req => {
      const body = await req.text();
      attempts.push(body);
      const { status } = await request(address, new URL(req.url).pathname, {
        method: req.method, headers: req.headers, body,
      });
      if (attempts.length === 1 && status === 204) {
        // withhold even the response headers until the reporter is gone
        child.kill("SIGKILL");
        await child.exited;
      }
      return new Response(null, { status });
    });
    const send = [...local, "--server-url", proxy.url.origin, "--token-file", sources.runner.token_file];
    const observed = Date.now() - 60_000;
    const child = Bun.spawn([
      binary, "report", ...send, "--check", "backup", "--outcome", "failure", "--observed-at-ms", String(observed),
    ], { env: {}, stdout: "pipe", stderr: "pipe", timeout: 4_000 });
    const { stdout, stderr } = await readProcess(child);
    expect(child.signalCode, stderr).toBe("SIGKILL");
    const original = stdout.trim();
    expect(attempts).toEqual([original]);

    const read = readFrom(address);
    const { samples }: HistoryPage = await read("/checks/backup/history");
    expect(samples.map(sample => sample.result)).toEqual([JSON.parse(original)]);
    expect(samples[0]?.result).toMatchObject({ run_id: expect.any(String), observed_at_ms: observed });
    const { incidents } = await read("/incidents");
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ state: "firing", reason: "job_failed" });

    // expire the abandoned claim without waiting for the lease deadline
    using db = new Database(queue, { create: false });
    const expired = db.query(`UPDATE batches SET lease_until = 1
      WHERE lease_until > 0 AND failures = 0 RETURNING payload`).all();
    expect(expired).toEqual([{ payload: original }]);
    await runVigiloAsync(["collect", ...send, "--flush", "--due-only"], 0);
    expect(attempts).toEqual([original, original]);
    expect(JSON.parse(runVigilo(["collect", ...local, "--status"]).stdout)).toMatchObject({ queued: 0 });
    expect((await read("/checks/backup/history")).samples).toEqual(samples);
    expect((await read("/incidents")).incidents).toEqual(incidents);
  }, { timeout: 16_000 });
}, 2 * testTimeoutMs);
