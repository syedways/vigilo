import { expect, it } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { checkServer, fixturePrefix, request, writeConfig } from "./fixtures";
import { isSources } from "../web/sources";
import { historyFor, isDetail } from "../web/model";
import { reader, spec, validate } from "./openapi";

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
    const pending = await read("/checks/backup");
    expect(pending).toMatchObject({ source: "storage", report_within_ms: 8 * 3600000,
      success_within_ms: null, latest: null, failure_threshold: 1, recovery_threshold: 1 });
    expect(isDetail(pending)).toBe(true);
    const fallback = (await request(address, "/checks?check=backup", admin)).body;
    for (const setting of ["Source</dt><dd>storage", "Report within</dt><dd>8h", "Failure threshold</dt><dd>1", "Interval</dt><dd>6h"]) {
      expect(fallback).toContain(setting);
    }
    expect((await read("/server")).in_startup_grace).toBe(true);
    expect((await request(address, "/checks?check=backup", admin)).body).toContain("<td data-version=''><span>Pending</span></td>");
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
    expect(historyPage.body).not.toContain("data-field='duration'>0 ms</td>");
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
    const skippedPage = (await request(address, "/checks?check=backup", admin)).body;
    expect(skippedPage).toContain("<td data-version='" + check.latest.source + ":" + check.latest.checked_at_ms + "'><span>Skipped</span></td>");
    expect(skippedPage.match(/<td>Skipped<\/td>/g)).toHaveLength(2);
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
    expect(isSources({ sources })).toBe(true);
    expect(sources).toHaveLength(2);
    expect(sources[0].id).toBe("remote");
    expect(sources[1]).toEqual(await read("/sources/storage"));
    expect(sources[1].checks.map((check: { latest: unknown }) => check.latest)).toEqual([overdue, upload]);
    const beforeFailure = await request(address, "/sources");
    expect(beforeFailure.body).toContain("snapshot</a><span> Job</span><div data-tone='warn'>Missing report</div></th><td>success</td>");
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
    expect(isSources(await read("/sources"))).toBe(true);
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
    const page = (await request(address, "/sources")).body;
    expect(page).toContain("<h2 data-owner='source:backup'>backup</h2>");
    expect(page).toContain("No expected checks.");
    expect(page).not.toContain("Never seen");
    const result = { source: "backup", check: "copy", run_id: "a", observed_at_ms: Date.now(), outcome: "success" };
    expect((await request(address, "/api/v1/report/results", {
      method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(result),
    })).status).toBe(403);
  });
});

it("links probes to current runner evidence independently of probe results and delivery order", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const token = "ab".repeat(32);
  const token_file = join(fixture.path, "host");
  await Bun.write(token_file, token);
  const host = { kind: "reported", source: "host", collector: "systemd", report_within: "5m" };
  const config = await writeConfig(fixture.path, {
    auth: "none", storage: { path: join(fixture.path, "db") }, startup_grace: "1h",
    sources: { host: { token_file } },
    checks: {
      runner: { ...host, guest: { name: "App.1", expected: "expected-running", services: ["web", "ssh"] } },
      idle: { ...host, guest: { name: "Idle", expected: "stopped-by-design" } },
      web: { url: "http://127.0.0.1:8080/private" }, ssh: { address: "127.0.0.1:22" },
    },
  });
  await checkServer(config, "SIGTERM", async address => {
    const { read } = reader("");
    const link = { runner: "runner", source: "host", name: "App.1", expected: "expected-running", services: ["ssh", "web"] };
    const verify = async (state: string, observed_at_ms: number | null) => {
      for (const id of ["runner", "web", "ssh"]) {
        const detail = await read(address, "/checks/" + id);
        expect(isDetail(detail)).toBe(true);
        expect(detail.guest).toEqual({ ...link, state, observed_at_ms });
        expect(detail.depends_on).toEqual([]);
        if (id !== "runner") {
          expect(detail.latest).toBeNull();
          expect(isDetail({ ...detail, stale: !detail.stale })).toBe(true);
          continue;
        }
        // Only a separate success deadline can make a runner stale without missing host evidence.
        const missing = { ...detail.guest, state: "missing" };
        for (const success_within_ms of [null, detail.interval_ms]) {
          const runner = { ...detail, success_within_ms };
          expect(isDetail({ ...runner, stale: false, guest: missing })).toBe(false);
          expect(isDetail({ ...runner, stale: true, guest: missing })).toBe(true);
          expect(isDetail({ ...runner, stale: true })).toBe(state === "missing" || success_within_ms !== null);
        }
        if (detail.latest?.result && state !== "missing") {
          for (const other of ["running", "failed", "stopped", "transitioning", "unavailable"]) {
            const response = { ...detail, guest: { ...detail.guest, state: other } };
            expect(isDetail(response)).toBe(state === other);
          }
        }
      }
    };
    expect((await read(address, "/checks/idle")).guest.services).toEqual([]);
    await verify("pending", null);
    const observed = Date.now() - 100;
    const active = { load_state: "loaded", active_state: "active", service_type: "simple", result: "success", start_monotonic_us: 1,
      cpu_usage_ms: 0, memory_current_bytes: 4096 };
    const post = async (at: number, outcome: string, reason: string, evidence: object | null) => {
      const result = { check: "runner", source: "host", collector: "systemd", run_id: "r" + at,
        observed_at_ms: at, outcome, reason, evidence };
      const response = await request(address, "/api/v1/report/results", {
        method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(result),
      });
      expect(response.status).toBe(204);
    };
    const old = observed - 360_000;
    await post(old, "healthy", "active", active);
    await post(old, "healthy", "active", active);
    await verify("missing", old);
    await post(observed, "healthy", "active", active);
    await verify("running", observed);
    const detail = await read(address, "/checks/runner");
    for (const patch of [{ latest: null }, { guest: { ...detail.guest, state: "missing" } },
      { guest: { ...detail.guest, observed_at_ms: observed - 1 } }]) {
      expect(isDetail({ ...detail, ...patch })).toBe(false);
    }
    expect((await request(address, "/sources")).body).toContain("CPU time 0 ms memory 4096 B");
    await post(observed + 1, "unhealthy", "unexpected_state", { ...active, active_state: "inactive" });
    await post(observed, "healthy", "active", active);
    await verify("stopped", observed + 1);
    const page = (await request(address, "/checks?check=web")).body;
    expect(page).toContain("Guest App.1 on host");
    const filtered = (await request(address, "/checks?check=web&by=group&q=web+site&history=failures&status=up&group=group%3AWeb")).body;
    for (const id of ["runner", "ssh"]) {
      const href = "/checks?by=group&amp;check=" + id + "&amp;group=group%3AWeb&amp;history=failures&amp;q=web&#43;site&amp;status=up";
      expect(filtered).toContain("data-focus='guest:" + id + "' href='" + href + "'");
      expect(filtered).toContain("<a href='" + href + "'");
    }
    expect(page).toContain("runner</a> stopped");
    expect(page).toContain("ssh</a> Startup grace");
    expect(page).not.toContain("/private");
    await post(observed + 2, "unavailable", "timeout", null);
    await verify("unavailable", observed + 2);
    await post(observed + 3, "unhealthy", "unexpected_state", { ...active, active_state: "activating" });
    await verify("transitioning", observed + 3);
    await post(observed + 4, "unhealthy", "failed", { ...active, active_state: "failed", result: "exit-code" });
    await verify("failed", observed + 4);
    for (const [i, [outcome, reason, evidence]] of ([
      ["unhealthy", "unexpected_state", { ...active, active_state: "maintenance" }],
      ["unhealthy", "missing", { load_state: "not-found", active_state: "inactive" }],
      ["healthy", "active", { load_state: "loaded", active_state: "active", result: "success" }],
    ] as const).entries()) {
      await post(observed + 5 + i, outcome, reason, evidence);
      await verify("unavailable", observed + 5 + i);
    }
    expect(JSON.stringify(await read(address, "/status?view=summary"))).not.toContain("App.1");
  });
});

it("keeps local evidence scoped, typed and distinct from missed reports", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const token = "ab".repeat(32);
  const other = "cd".repeat(32);
  await Bun.write(join(dir, "host"), token);
  await Bun.write(join(dir, "other"), other);
  const expected = { kind: "reported", source: "host", interval: "1m", report_within: "5m", failure_threshold: 1, recovery_threshold: 2 };
  const config = await writeConfig(dir, {
    auth: "none", storage: { path: join(dir, "db") },
    sources: { host: { token_file: join(dir, "host") }, other: { token_file: join(dir, "other") } },
    checks: {
      backup: expected,
      volume: { ...expected, collector: "mount" },
      marker: { ...expected, collector: "file" },
      runner: { ...expected, collector: "systemd" },
      verify: { ...expected, collector: "script" },
    },
  });
  await checkServer(config, "SIGTERM", async (address) => {
    const { read } = reader("");
    const post = async (input: unknown, credential = token) =>
      (await request(address, "/api/v1/report/results", {
        method: "POST", headers: { authorization: "Bearer " + credential }, body: JSON.stringify(input),
      })).status;
    const now = Date.now() - 1000;
    const common = { source: "host", run_id: "sample-1", observed_at_ms: now };
    const runner = { ...common, check: "runner", collector: "systemd", outcome: "unhealthy", reason: "failed",
      evidence: { load_state: "loaded", active_state: "failed", service_type: "simple", result: "exit-code", start_monotonic_us: 0 } };
    const marker = { ...common, check: "marker", collector: "file", outcome: "healthy", reason: "present",
      evidence: { stage: "file", modified_at_ms: now - 5 } };
    const volume = { ...common, check: "volume", collector: "mount", outcome: "unavailable", reason: "timeout", evidence: null };
    const backup = { ...common, check: "backup", outcome: "success" };
    expect(await post(runner, other)).toBe(403);
    expect(await post([marker, { ...runner, check: "volume" }])).toBe(403);
    expect(await post({ ...backup, check: "marker" })).toBe(403);
    expect(await post({ ...volume, check: "backup" })).toBe(403);
    expect(await post({ ...marker, evidence: { ...marker.evidence, path: "/private" } })).toBe(400);
    expect(await post({ ...runner, outcome: "healthy", reason: "active" })).toBe(400);
    expect(await post([runner, { ...marker, outcome: "unhealthy", reason: "stale",
      evidence: { stage: "file", modified_at_ms: now + 1 } }])).toBe(400);
    expect(await post({ ...volume, evidence: { stage: "mount", mount_source: "private" } })).toBe(400);
    expect(await post({ ...runner, observed_at_ms: now - 8 * 86_400_000 })).toBe(204);
    expect((await read(address, "/sources/host")).last_report_at_ms).toBeNull();
    const verify = { ...common, check: "verify", collector: "script", outcome: "unavailable", reason: "uncertain", evidence: null };
    expect(await post(verify, other)).toBe(403);
    expect(await post({ ...verify, check: "backup" })).toBe(403);
    expect(await post({ ...backup, check: "verify" })).toBe(403);
    const locals = [marker, runner, verify, volume];
    const batch = [backup, ...locals];
    expect(await post(batch)).toBe(204);
    expect(await post(batch)).toBe(204);
    const source = await read(address, "/sources/host");
    expect(source.checks.map((item: { latest: unknown }) => item.latest)).toEqual(batch);
    expect(source.checks.map((item: { collector: string | null }) => item.collector)).toEqual([null, "file", "systemd", "script", "mount"]);
    const page = (await request(address, "/sources")).body;
    expect(page).toContain("exit-code");
    expect(page).toContain("uncertain");
    expect(page).toContain("unavailable");
    expect(page).not.toContain("private");
    const status = await read(address, "/status?view=summary");
    for (const index of [3, 4]) {
      expect(source.checks[index]).toMatchObject({ missing: false, last_success_at_ms: null, report_due_at_ms: now + 300_000 });
      expect(status.checks[index].latest.reason).toBe("local_unavailable");
      expect(status.checks[index].latest.result).toBeUndefined();
    }
    for (const result of locals) {
      const path = "/checks/" + result.check;
      const detail = await read(address, path);
      const history = await read(address, path + "/history");
      expect(detail.latest.result).toEqual(result);
      expect(history.samples).toEqual([detail.latest]);
      expect(isDetail(detail)).toBe(true);
      const validHistory = historyFor(result.check);
      expect(validHistory(history)).toBe(true);
      const reject = (latest: unknown) => {
        expect(isDetail({ ...detail, latest })).toBe(false);
        expect(validHistory({ ...history, samples: [latest] })).toBe(false);
      };
      for (const change of [
        { source: "other" }, { check: "other" }, { observed_at_ms: now - 1 }, { run_id: "" },
        { collector: "job" }, { collector: undefined }, { outcome: "success" }, { reason: "invalid" },
        { evidence: result.evidence === null ? { stage: "mount" } : null }, { evidence: {} }, { stage: "copy" },
      ]) reject({ ...detail.latest, result: { ...result, ...change } });
      for (const change of [
        { detail: null }, { result: null }, { result: { ...backup, check: result.check } },
        { outcome: "skipped", reason: null }, { outcome: "down", reason: "job_failed" },
        { outcome: "down", reason: "missing_report", detail: null },
        { outcome: "down", reason: "stale_success", detail: null },
        { detail: null, result: { ...result, source: "other", observed_at_ms: now - 1 } },
        { detail: null, source: "server", outcome: "up", reason: null },
      ]) reject({ ...detail.latest, ...change });
      if (result === runner) {
        reject({ ...detail.latest, result: { ...runner, reason: "missing", evidence: { stage: "file" } } });
        reject({ ...detail.latest, result: { ...runner, evidence: { ...runner.evidence, active_state: "active", result: "success" } } });
        reject({ ...detail.latest, reason: "local_unavailable" });
      } else if (result === marker) {
        reject({ ...detail.latest, result: { ...marker, evidence: { stage: "file" } } });
        reject({ ...detail.latest, outcome: "down", reason: "local_unhealthy" });
      } else {
        reject({ ...detail.latest, result: { ...volume, reason: "not_mounted" } });
        reject({ ...detail.latest, reason: "local_unhealthy" });
      }
      expect((await request(address, "/checks?check=" + result.check)).body).toContain(detail.latest.detail);
    }
    const { incidents } = await read(address, "/incidents");
    expect(incidents).toHaveLength(3);
    for (const incident of incidents) {
      const unavailable = incident.check_id !== "runner";
      expect(incident.reason).toBe(unavailable ? "local_unavailable" : "local_unhealthy");
      expect(incident.detail).toContain(incident.check_id === "verify" ? "uncertain" : unavailable ? "timeout" : "exit-code");
      const timeline = await read(address, "/incidents/" + incident.id + "/transitions");
      expect(timeline.transitions[0].detail).toBe(incident.detail);
      const page = await request(address, "/incidents?incident=" + incident.id);
      expect(page.body).toContain(unavailable ? "Collector unavailable" : "Local check failed");
    }
  });
});

it("uses the same job and collector evidence variants for ingestion, monitoring and dashboard reads", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const token = "ab".repeat(32);
  await Bun.write(join(dir, "token"), token);
  const expected = { kind: "reported", source: "host", interval: "1m", report_within: "5m" };
  const config = await writeConfig(dir, {
    auth: "none", storage: { path: join(dir, "db") },
    sources: { host: { token_file: join(dir, "token") } },
    checks: {
      job: expected,
      mount: { ...expected, collector: "mount" },
      file: { ...expected, collector: "file" },
      systemd: { ...expected, collector: "systemd" },
      script: { ...expected, collector: "script" },
    },
  });
  const job = { outcome: "failure", stage: "copy", exit_status: 0 };
  const ready = { load_state: "loaded", active_state: "active", result: "success" };
  const idle = { ...ready, active_state: "inactive", service_type: "simple", start_monotonic_us: 0 };
  const completed = { ...idle, service_type: "oneshot", start_monotonic_us: 1 };
  const timer = { collector: "systemd", outcome: "healthy", reason: "active", evidence: ready };
  const service = { ...timer, reason: "completed", evidence: completed };
  const never = { ...service, outcome: "unhealthy", reason: "never_started", evidence: { ...completed, start_monotonic_us: 0 } };
  const mount = { collector: "mount", outcome: "healthy", reason: "mounted", evidence: { stage: "mount" } };
  const missing = { ...mount, outcome: "unhealthy", reason: "missing", evidence: { stage: "sentinel" } };
  const file = { collector: "file", outcome: "healthy", reason: "present", evidence: { stage: "file", modified_at_ms: 1 } };
  const unavailable = { ...file, outcome: "unavailable", reason: "query_failed", evidence: null };
  const script = { collector: "script", outcome: "healthy", reason: "passed", evidence: null };
  const valid = [
    job, { outcome: "success" }, { outcome: "skipped", exit_status: 255 },
    script, { ...script, outcome: "unhealthy", reason: "failed" },
    ...["refused", "unobserved", "timeout", "invalid_evidence", "interrupted", "uncertain"].map(reason => ({
      ...script, outcome: "unavailable", reason,
    })),
    timer, service, never, { ...timer, reason: "idle", evidence: idle },
    { ...service, evidence: { ...completed, cpu_usage_ms: 0, memory_current_bytes: 4096 } },
    { ...never, reason: "wrong_type", evidence: idle },
    { ...never, reason: "failed", evidence: { ...completed, result: "exit-code" } },
    { ...never, reason: "failed", evidence: { ...ready, active_state: "failed" } },
    { ...never, reason: "missing", evidence: { load_state: "not-found", active_state: "inactive" } },
    { ...never, reason: "not_loaded", evidence: { load_state: "masked", active_state: "inactive" } },
    { ...never, reason: "unexpected_state", evidence: { ...ready, active_state: "activating" } },
    mount, missing, { ...missing, reason: "not_writable", evidence: { stage: "access" } },
    file, { ...file, reason: "absent", evidence: { stage: "file" } },
    { ...file, reason: "stale", outcome: "unhealthy" }, unavailable,
  ];
  const invalid = [
    ...[null, -1, 256, 3.5, "0"].map(exit_status => ({ ...job, exit_status })),
    ...[null, "", "Stage", "a".repeat(65), 0].map(stage => ({ ...job, stage })),
    { ...script, evidence: {} }, { ...script, evidence: { stdout: "private" } },
    { ...script, reason: "failed" }, { ...script, reason: "timeout" }, { ...script, outcome: "unhealthy" },
    { ...unavailable, collector: "script" }, { ...unavailable, reason: "uncertain" },
    { ...job, extra: "input" }, { ...job, collector: "file" }, { ...job, reason: "missing" },
    { ...timer, evidence: { ...ready, service_type: "simple" } },
    { ...timer, evidence: { ...ready, start_monotonic_us: 0 } },
    { ...timer, evidence: { ...ready, result: "exit-code" } },
    { ...timer, evidence: { ...ready, unit: "private" } },
    { ...timer, evidence: { ...ready, memory_current_bytes: 1 } },
    ...["cpu_usage_ms", "memory_current_bytes"].flatMap(key => [null, "0", -1, 1.5, 2 ** 53].map(value =>
      ({ ...service, evidence: { ...completed, [key]: value } }))),
    { ...timer, reason: "idle", evidence: { ...ready, active_state: "inactive" } },
    { ...never, evidence: ready }, { ...never, evidence: completed }, { ...never, evidence: idle },
    { ...never, reason: "not_loaded", evidence: { ...ready, load_state: "masked" } },
    { ...never, reason: "missing", evidence: { load_state: "not-found", active_state: "unknown" } },
    { ...service, evidence: { ...ready, active_state: "activating" } },
    { ...service, evidence: { ...completed, active_state: "activating" } },
    ...[0, -1, null, 1.5, "1"].map(start_monotonic_us => ({ ...service, evidence: { ...completed, start_monotonic_us } })),
    ...["simple", "invalid", "", null].map(service_type => ({ ...service, evidence: { ...completed, service_type } })),
    { ...mount, evidence: { stage: "access" } }, { ...mount, evidence: { stage: "sentinel" } },
    { ...mount, evidence: { ...mount.evidence, modified_at_ms: 1 } },
    { ...missing, reason: "wrong_source" }, { ...missing, reason: "not_writable" },
    { ...file, evidence: { stage: "file" } }, { ...file, evidence: { ...file.evidence, modified_at_ms: null } },
    { ...file, evidence: { ...file.evidence, path: "/private" } },
    { ...file, reason: "absent" }, { ...file, stage: "copy" },
    { ...unavailable, evidence: {} }, { ...unavailable, reason: "missing" },
  ];
  await checkServer(config, "SIGTERM", async address => {
    let id = 0;
    for (const [accepted, cases] of [[true, valid], [false, invalid]] as const) {
      for (const fields of cases) {
        const check = "collector" in fields ? fields.collector : "job";
        const result = { source: "host", check, run_id: "r" + ++id, observed_at_ms: Date.now(), ...fields };
        const response = await request(address, "/api/v1/report/results", {
          method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(result),
        });
        expect(response.status, JSON.stringify(result)).toBe(accepted ? 204 : 400);
        validate(spec.components.schemas.Sample.properties.result, result, accepted);
        const outcome = fields.outcome === "skipped" ? "skipped" :
          ["success", "healthy"].includes(fields.outcome) ? "up" : "down";
        const sample = {
          source: "host", checked_at_ms: result.observed_at_ms, duration_ms: 0, tls_expires_at_ms: null,
          outcome, status_code: null, result, detail: fields.outcome === "success" ? null : "run " + result.run_id,
          reason: outcome !== "down" ? null : check === "job" ? "job_failed" : "local_" + fields.outcome,
        };
        const detail = { kind: "reported", id: check, name: check, latest: sample, group: null, link: null, stale: false,
          source: "host", report_within_ms: 120000, success_within_ms: null, failure_threshold: 3,
          guest: null, recovery_threshold: 2, reminder_interval_ms: null, depends_on: [],
          timeout_ms: 0, interval_ms: 60000, follow_redirects: null, expected_status: null };
        expect(isDetail(detail), JSON.stringify(result)).toBe(accepted);
        expect(historyFor(check)({ samples: [sample], next_cursor: null }), JSON.stringify(result)).toBe(accepted);
      }
    }
  });
});
