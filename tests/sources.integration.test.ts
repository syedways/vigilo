import { expect, it } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { checkServer, fixturePrefix, request, writeConfig } from "./fixtures";
import { spec, validate } from "./openapi";

it("authorizes entire batches and exposes original evidence through sources, checks and incidents", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const token = "ab".repeat(32);
  const reader = "cd".repeat(32);
  await Bun.write(join(dir, "source"), token);
  await Bun.write(join(dir, "reader"), reader);
  await Bun.write(join(dir, "password"), "password");
  const config = await writeConfig(dir, {
    storage: { path: join(dir, "db") },
    startup_grace: "1h",
    admin: { username: "admin", password_file: join(dir, "password") },
    readers: { status: { token_file: join(dir, "reader") } },
    sources: { storage: { token_file: join(dir, "source") } },
    checks: { backup: { kind: "reported", source: "storage", interval: "6h", report_within: "8h", failure_threshold: 1, recovery_threshold: 1 } },
  });
  const admin = { headers: { authorization: "Basic " + btoa("admin:password") } };
  await checkServer(config, "SIGTERM", async (address) => {
    const read = async (path: string) => JSON.parse((await request(address, "/api/v1" + path, admin)).body);
    const post = async (body: unknown, credential = token) =>
      (await request(address, "/api/v1/report/results", {
        method: "POST", headers: { authorization: "Bearer " + credential }, body: JSON.stringify(body),
      })).status;
    const now = Date.now() - 1000;
    const result = { source: "storage", check: "backup", run_id: "run-a", observed_at_ms: now, outcome: "failure", stage: "copy", exit_status: 23 };
    expect(await post(result, reader)).toBe(401);
    expect(await post({ ...result, source: "wrong" })).toBe(403);
    expect(await post([result, { ...result, source: "wrong", run_id: "run-b" }])).toBe(403);
    expect(await post([result, { ...result, check: "wrong" }])).toBe(403);
    expect(await post({ ...result, observed_at_ms: now + 60_000 })).toBe(400);
    expect(await post({ ...result, stderr: "unexpected" })).toBe(400);
    expect(await post("x".repeat(65536))).toBe(413);
    expect((await read("/checks/backup")).latest).toBeNull();
    expect((await read("/server")).in_startup_grace).toBe(true);
    expect((await request(address, "/checks?check=backup", admin)).body).toContain("<td>Pending</td>");
    expect((await request(address, "/sources", admin)).body).toContain("Never seen");
    expect(await post(result)).toBe(204);
    expect(await post(result)).toBe(204);
    expect(await post({ ...result, stage: "changed" })).toBe(400);
    const source = await read("/sources/storage");
    validate(spec.paths["/api/v1/sources/{id}"].get.responses["200"].content["application/json"].schema, source);
    expect(source.checks[0].latest).toEqual(result);
    expect(source.checks[0].report_due_at_ms).toBe(now + 8 * 3_600_000);
    const page = await request(address, "/sources", admin);
    expect(page.body).toContain("run-a");
    expect(page.body).toContain("copy exit 23");
    for (const ms of [source.last_report_at_ms, now, source.checks[0].report_due_at_ms]) {
      const iso = new Date(ms).toISOString();
      expect(page.body).toContain(`<time datetime='${iso}'>${iso} UTC</time>`);
    }
    const sample = (await read("/checks/backup")).latest;
    expect(sample.result).toEqual(result);
    const historyPage = await request(address, "/checks?check=backup", admin);
    expect(historyPage.body).toContain("Job failed");
    expect(historyPage.body).not.toContain("<td>0 ms</td>");
    expect((await read("/checks/backup/history")).samples).toEqual([sample]);
    const incident = (await read("/incidents")).incidents[0];
    expect(incident).toMatchObject({ state: "firing", reason: "job_failed", source: "storage" });
    expect(incident.detail).toContain("copy");
    const success = { ...result, run_id: "run-b", observed_at_ms: now + 1, outcome: "success", exit_status: 0 };
    const failure = { ...result, run_id: "run-c", observed_at_ms: now + 1 };
    expect(await post([success, failure])).toBe(204);
    expect((await read("/checks/backup/history")).samples.map((s: { result: unknown }) => s.result)).toEqual([failure, success, result]);
    const active = (await read("/incidents")).incidents;
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ id: incident.id, state: "firing" });
    const delayed = { ...success, run_id: "delayed", observed_at_ms: now - 1 };
    const before = await read("/checks/backup/incident");
    expect(await post(delayed)).toBe(204);
    const advanced = { last_success_at_ms: delayed.observed_at_ms };
    expect(await read("/checks/backup/incident")).toEqual({ ...before, ...advanced });
    expect(await read("/incidents/" + incident.id)).toEqual({ ...active[0], ...advanced });
    const completed = { ...success, run_id: "run-d", observed_at_ms: now + 2 };
    const skipped = { ...completed, run_id: "run-e", outcome: "skipped" };
    expect(await post([skipped, completed])).toBe(204);
    expect((await read("/checks/backup")).latest.result).toEqual(completed);
    expect((await read("/incidents")).incidents[0].state).toBe("recovered");
    const next = { ...skipped, run_id: "run-f", observed_at_ms: now + 3 };
    expect(await post(next)).toBe(204);
    const check = await read("/checks/backup");
    validate(spec.paths["/api/v1/checks/{id}"].get.responses["200"].content["application/json"].schema, check);
    expect(check.latest).toMatchObject({ outcome: "skipped", reason: null, result: next });
    expect((await read("/checks/backup/history")).samples[0]).toEqual(check.latest);
    expect((await request(address, "/checks?check=backup", admin)).body.match(/<td>Skipped<\/td>/g)).toHaveLength(3);
  });
});

it("explains a failed job, overdue backup and never-seen sender through recovery", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const storage = "1a".repeat(32);
  const remote = "2b".repeat(32);
  await Bun.write(join(dir, "storage"), storage);
  await Bun.write(join(dir, "remote"), remote);
  const expected = {
    kind: "reported", source: "storage", interval: "6h", report_within: "8h",
    failure_threshold: 1, recovery_threshold: 1,
  };
  const config = await writeConfig(dir, {
    auth: "none",
    storage: { path: join(dir, "db") },
    sources: {
      storage: { token_file: join(dir, "storage") },
      remote: { token_file: join(dir, "remote") },
    },
    checks: {
      upload: expected,
      snapshot: expected,
      sender: { ...expected, source: "remote", interval: "1s", report_within: "3s", failure_threshold: 3 },
    },
    actions: { dry_run: true },
    notifications: { ops: { kind: "webhook", url: "http://127.0.0.1:9", method: "POST" } },
  });
  await checkServer(config, "SIGTERM", async (address) => {
    const read = async (path: string) => JSON.parse((await request(address, "/api/v1" + path)).body);
    const submit = async (token: string, body: unknown) => (await request(address, "/api/v1/report/results", {
      method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body),
    })).status;
    const now = Date.now();
    const upload = { source: "storage", check: "upload", run_id: "backup", observed_at_ms: now, outcome: "failure", stage: "replication", exit_status: 23 };
    const overdue = { source: "storage", check: "snapshot", run_id: "old", observed_at_ms: now - 9 * 3600_000, outcome: "success" };
    expect(await submit(remote, upload)).toBe(403);
    expect(await submit(storage, [upload, overdue])).toBe(204);
    const { sources } = await read("/sources");
    expect(sources).toHaveLength(2);
    expect(sources[0].id).toBe("remote");
    expect(sources[1]).toEqual(await read("/sources/storage"));
    expect(sources[1].checks.map((check: { latest: unknown }) => check.latest)).toEqual([overdue, upload]);
    const tied = { ...overdue, run_id: "disputed", outcome: "failure" };
    expect(await submit(storage, tied)).toBe(204);
    expect((await read("/sources/storage")).checks[0].latest).toEqual(tied);
    expect((await read("/checks/snapshot")).latest.reason).toBe("missing_report");
    for (let i = 0; i < 100; i++) {
      if ((await read("/incidents?state=firing")).incidents.length === 3) break;
      await Bun.sleep(50);
    }
    const { incidents } = await read("/incidents?state=firing");
    expect(incidents).toHaveLength(3);
    expect((await read("/sources/remote")).last_report_at_ms).toBeNull();
    const late = { source: "remote", check: "sender", run_id: "late", observed_at_ms: now - 10_000, outcome: "success" };
    expect(await submit(remote, late)).toBe(204);
    const received = await read("/sources/remote");
    expect(received.last_report_at_ms).toBeGreaterThan(0);
    expect(received.checks[0].latest).toBeNull();
    const sourcesPage = await request(address, "/sources");
    expect(sourcesPage.body).toContain("No current result");
    expect(sourcesPage.body).not.toContain("Never seen");
    for (const item of incidents) {
      const failed = item.check_id === "upload";
      expect(item.reason).toBe(failed ? "job_failed" : "missing_report");
      const page = await request(address, "/incidents?incident=" + item.id);
      expect(page.body).toContain(failed ? "replication" : "Missing report");
      const actions = await read("/notifications?incident=" + item.id);
      expect(actions.notifications[0].status).toBe("dry_run");
    }
    const observed_at_ms = Date.now();
    const result = (source: string, check: string) => ({ source, check, observed_at_ms, run_id: "fresh", outcome: "success" });
    expect(await submit(storage, [result("storage", "snapshot"), result("storage", "upload")])).toBe(204);
    expect(await submit(remote, result("remote", "sender"))).toBe(204);
    expect((await read("/incidents?state=recovered")).incidents).toHaveLength(3);
    expect((await request(address, "/incidents?incident=" + incidents[0].id)).body).toContain("Recovered");
  });
}, 12_000);

it("rotates and revokes both source credentials without changing job ownership", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const current = "a1".repeat(32);
  const previous = "b1".repeat(32);
  const token_file = join(dir, "current");
  const previous_token_file = join(dir, "previous");
  await Bun.write(token_file, current);
  await Bun.write(previous_token_file, previous);
  const configure = (revoked: boolean) => writeConfig(dir, {
    auth: "none",
    storage: { path: join(dir, "db") },
    sources: { backup: { token_file, previous_token_file, revoked } },
    checks: { copy: { kind: "reported", source: "backup", interval: "6h", report_within: "8h" } },
  });
  await checkServer(await configure(false), "SIGTERM", async (address, reload) => {
    const body = JSON.stringify({
      source: "backup", check: "copy", outcome: "success", run_id: "same", observed_at_ms: Date.now(),
    });
    const post = async (token: string) => (await request(address, "/api/v1/report/results", {
      method: "POST", headers: { authorization: "Bearer " + token }, body,
    })).status;
    expect(await post(previous)).toBe(204);
    expect(await post(current)).toBe(204);
    await configure(true);
    reload();
    for (let i = 0; i < 50 && await post(current) !== 401; i++) await Bun.sleep(20);
    expect(await post(previous)).toBe(401);
    expect(await post(current)).toBe(401);
    const history = await request(address, "/api/v1/checks/copy/history");
    expect(JSON.parse(history.body).samples).toHaveLength(1);
  });
});

it("lists a registered source without checks or a storage directory", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const token = "cd".repeat(32);
  const token_file = join(fixture.path, "source");
  await Bun.write(token_file, token);
  const config = await writeConfig(fixture.path, {
    auth: "none",
    storage: { path: join(fixture.path, "absent", "db") },
    sources: { backup: { token_file } },
  });
  await checkServer(config, "SIGTERM", async (address) => {
    const source = { id: "backup", last_report_at_ms: null, checks: [] };
    expect(JSON.parse((await request(address, "/api/v1/sources")).body)).toEqual({ sources: [source] });
    expect(JSON.parse((await request(address, "/api/v1/sources/backup")).body)).toEqual(source);
    expect((await request(address, "/sources")).body).toContain("No expected checks.");
    const result = { source: "backup", check: "copy", run_id: "a", observed_at_ms: Date.now(), outcome: "success" };
    expect((await request(address, "/api/v1/report/results", {
      method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(result),
    })).status).toBe(403);
  });
});
