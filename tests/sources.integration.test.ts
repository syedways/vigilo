import { expect, it } from "bun:test";
import { join } from "node:path";
import {
  checkServer, postResults, request, temporaryDirectory, tokenFile, waitFor, waitUntil, writeConfig,
} from "./fixtures";
import { isSources } from "../web/source";
import { type CheckDetail, historyFor, isDetail } from "../web/model";
import { readFrom, spec, validate } from "./openapi";

const backupCheck = {
  kind: "reported", source: "storage", interval: "6h", report_within: "8h",
  failure_threshold: 1, recovery_threshold: 1,
};
const hostCheck = { kind: "reported", source: "host", interval: "1m", report_within: "5m" };

function postTo(address: string, token: string) {
  return async (body: unknown, credential = token) => (await postResults(address, credential, body)).status;
}

it("authorizes entire batches and exposes original evidence through sources, checks and incidents", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const token = "ab".repeat(32);
  const readToken = "cd".repeat(32);
  await Bun.write(join(dir, "password"), "password");
  const config = await writeConfig(dir, {
    storage: { path: join(dir, "db") },
    startup_grace: "1h",
    admin: { username: "admin", password_file: join(dir, "password") },
    readers: { status: await tokenFile(dir, "reader", readToken) },
    sources: { storage: await tokenFile(dir, "source", token) },
    checks: { backup: backupCheck },
  });
  const admin = { headers: { authorization: "Basic " + btoa("admin:password") } };
  await checkServer(config, async (address) => {
    const read = readFrom(address, admin.headers.authorization);
    const post = postTo(address, token);
    const now = Date.now() - 1000;
    const result = { source: "storage", check: "backup", run_id: "run-a", observed_at_ms: now, outcome: "failure", stage: "copy", exit_status: 23 };
    expect(await post(result, readToken)).toBe(401);
    expect(await post({ ...result, source: "wrong" })).toBe(403);
    expect(await post([result, { ...result, source: "wrong", run_id: "run-b" }])).toBe(403);
    expect(await post([result, { ...result, check: "wrong" }])).toBe(403);
    expect(await post({ ...result, observed_at_ms: now + 60_000 })).toBe(400);
    expect(await post({ ...result, stderr: "unexpected" })).toBe(400);
    expect(await post("x".repeat(65536))).toBe(413);
    const pending = await read("/checks/backup");
    expect(pending).toMatchObject({ source: "storage", availability: null, report_within_ms: 8 * 3600000,
      success_within_ms: null, latest: null, failure_threshold: 1, recovery_threshold: 1 });
    expect(isDetail(pending)).toBe(true);
    const fallback = (await request(address, "/checks?check=backup", admin)).body;
    for (const setting of ["Source</dt><dd><a data-focus='source' href='/reporting/sources?source=storage'>storage</a>", "Report within</dt><dd>8h", "Failure threshold</dt><dd>1", "Interval</dt><dd>6h"]) {
      expect(fallback).toContain(setting);
    }
    expect((await read("/server")).in_startup_grace).toBe(true);
    expect(fallback).toContain("<strong data-field='outcome' data-version=''>Pending</strong>");
    expect((await request(address, "/reporting/sources", admin)).body).toContain("Never seen");
    const reportingRedirect = await fetch(`${address}/reporting?q=storage`, { ...admin, redirect: "manual" });
    expect(reportingRedirect.status).toBe(303);
    expect(reportingRedirect.headers.get("location")).toBe("/reporting/sources?q=storage");
    expect((await request(address, "/sources", admin)).status).toBe(404);
    expect((await request(address, "/agents", admin)).status).toBe(404);
    const scoped = (await request(address, "/reporting/sources?source=storage&q=back&ignored=unsafe", admin)).body;
    expect(scoped).toContain("href='/checks?from=sources&amp;q=back&amp;source=storage&amp;check=backup'");
    expect(scoped).toContain("Clear filters");
    const missing = (await request(address, "/reporting/sources?source=stor", admin)).body;
    expect(missing).toContain("No sources match the active filter.");
    expect(missing).not.toContain("data-check-id='backup'");
    const filtered = (await request(address, "/checks?check=backup&from=sources&q=back&source=storage&ignored=unsafe", admin)).body;
    expect(filtered).toContain("href='/reporting/sources?q=back&amp;source=storage'>Back to source reports");
    const resource = (await request(address, "/checks?check=backup&from=resources&window=1h&resource=disk&q=free", admin)).body;
    expect(resource).toContain("href='/resources?q=free&amp;resource=disk&amp;window=1h'>Back to resources");
    const fromSources = (await request(address, "/checks?check=backup&from=sources", admin)).body;
    expect(fromSources).toContain("<a href='/reporting/sources'>Back to source reports</a>");
    expect(await post(result)).toBe(204);
    expect(await post(result)).toBe(204);
    expect(await post({ ...result, stage: "changed" })).toBe(400);
    const source = await read("/sources/storage");
    expect(source.checks[0].latest).toEqual(result);
    expect(source.checks[0].processed_at_ms).toBeGreaterThanOrEqual(source.last_report_at_ms);
    expect(source.checks[0].report_due_at_ms).toBe(now + 8 * 3_600_000);
    const page = await request(address, "/reporting/sources", admin);
    expect(page.body).toContain("run-a");
    expect(page.body).toContain("copy exit 23");
    for (const ms of [source.last_report_at_ms, now, source.checks[0].report_due_at_ms]) {
      const iso = new Date(ms).toISOString();
      const text = iso.slice(0, 19).replace("T", " ");
      expect(page.body).toContain(`<time datetime='${iso}'>${text} UTC</time>`);
    }
    const sample = (await read("/checks/backup")).latest;
    expect(sample.result).toEqual(result);
    const historyPage = await request(address, "/checks?check=backup", admin);
    expect(historyPage.body).toContain("Job failed");
    expect(historyPage.body).not.toContain("<td>0 ms</td>");
    expect(historyPage.body).not.toContain("data-field='duration'>0 ms</td>");
    expect((await read("/checks/backup/history")).samples).toEqual([{ ...sample, id: expect.any(Number) }]);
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
    expect(check.latest).toMatchObject({ outcome: "skipped", reason: null, result: next });
    expect((await read("/checks/backup/history")).samples[0]).toEqual({ ...check.latest, id: expect.any(Number) });
    const skippedPage = (await request(address, "/checks?check=backup", admin)).body;
    expect(skippedPage).toContain("<strong data-field='outcome' data-version='" + check.latest.source + ":" + check.latest.checked_at_ms + "'>Skipped</strong>");
    expect(skippedPage.match(/<td>Skipped<\/td>/g)).toHaveLength(2);
  });
});

it("keeps restore duration and the last verified success independent across a restart", async () => {
  await using fixture = await temporaryDirectory();
  const token = "ef".repeat(32);
  const config = await writeConfig(fixture.path, {
    auth: "none",
    storage: { path: join(fixture.path, "db") },
    sources: { storage: await tokenFile(fixture.path, "source", token) },
    checks: { restore: { ...backupCheck, interval: "168h", report_within: "192h", success_within: "216h" } },
  });
  const day = 86_400_000;
  const now = Date.now();
  const job = { source: "storage", check: "restore" };
  const verified = { ...job, run_id: "verified", observed_at_ms: now - 10 * day, outcome: "success" };
  const failed = { ...job, run_id: "failed", observed_at_ms: now - day, outcome: "failure", duration_ms: 62_345 };
  const skipped = { ...job, run_id: "skipped", observed_at_ms: now, outcome: "skipped", duration_ms: 0 };
  await checkServer(config, async address => {
    expect(await postTo(address, token)([verified, failed, skipped])).toBe(204);
  });
  await checkServer(config, async address => {
    const post = postTo(address, token);
    expect(await post(skipped)).toBe(204);
    expect(await post({ ...skipped, duration_ms: undefined })).toBe(400);
    const read = readFrom(address);
    const sources = await read("/sources");
    expect(isSources(sources)).toBe(true);
    expect(sources.sources[0].checks[0]).toMatchObject({
      latest: skipped, last_success_at_ms: verified.observed_at_ms,
      report_due_at_ms: now + 8 * day, success_due_at_ms: now - day, missing: false, stale: true,
    });
    const page = (await request(address, "/reporting/sources")).body;
    expect(page).toContain("Success overdue");
    expect(page).toContain("<td data-field='Evidence'>duration 0 ms</td>");
    expect(page).toContain(new Date(verified.observed_at_ms).toISOString());
    const history = (await read("/checks/restore/history")).samples;
    expect(history).not.toContainEqual(expect.objectContaining({ checked_at_ms: verified.observed_at_ms }));
    expect(history).toContainEqual(expect.objectContaining({ result: failed, duration_ms: 0, outcome: "down" }));
    expect(history).toContainEqual(expect.objectContaining({ result: skipped, duration_ms: 0, outcome: "skipped" }));
    const checks = (await request(address, "/checks?check=restore")).body;
    expect(checks).toContain("<td data-field='duration'>1m2.345s</td>");
    expect(checks).toContain("<td data-field='duration'>0 ms</td>");
  });
});

it("explains a failed job, overdue backup and never-seen sender through recovery", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const storage = "1a".repeat(32);
  const remote = "2b".repeat(32);
  const config = await writeConfig(dir, {
    auth: "none",
    storage: { path: join(dir, "db") },
    sources: {
      storage: await tokenFile(dir, "storage", storage),
      remote: await tokenFile(dir, "remote", remote),
    },
    checks: {
      upload: backupCheck,
      snapshot: backupCheck,
      sender: { ...backupCheck, source: "remote", interval: "1s", report_within: "2s", failure_threshold: 3 },
    },
    actions: { dry_run: true },
    notifications: { ops: { kind: "webhook", url: "http://127.0.0.1:9", method: "POST" } },
  });
  await checkServer(config, async (address) => {
    const read = readFrom(address);
    const post = postTo(address, storage);
    const now = Date.now();
    const upload = { source: "storage", check: "upload", run_id: "backup", observed_at_ms: now, outcome: "failure", stage: "replication", exit_status: 23 };
    const overdue = { source: "storage", check: "snapshot", run_id: "old", observed_at_ms: now - 9 * 3600_000, outcome: "success" };
    expect(await post(upload, remote)).toBe(403);
    expect(await post([upload, overdue])).toBe(204);
    const { sources } = await read("/sources");
    expect(isSources({ sources })).toBe(true);
    expect(sources).toHaveLength(2);
    expect(sources[0].id).toBe("remote");
    expect(sources[1]).toEqual(await read("/sources/storage"));
    expect(sources[1].checks.map((check: { latest: unknown }) => check.latest)).toEqual([overdue, upload]);
    const beforeFailure = await request(address, "/reporting/sources");
    const snapshot = beforeFailure.body.match(/<tr data-check-id='snapshot'.*?<\/tr>/s)?.[0];
    expect(snapshot).toContain("Missing report");
    expect(snapshot).toContain("<td>Success</td>");
    const tied = { ...overdue, run_id: "disputed", outcome: "failure" };
    expect(await post(tied)).toBe(204);
    expect((await read("/sources/storage")).checks[0].latest).toEqual(tied);
    expect((await read("/checks/snapshot")).latest.reason).toBe("missing_report");
    const incidents = await waitFor(async () => {
      const { incidents } = await read("/incidents?state=firing");
      return incidents.length === 3 ? incidents : undefined;
    }, "failed upload, overdue snapshot and missing sender");
    expect((await read("/sources/remote")).last_report_at_ms).toBeNull();
    const late = { source: "remote", check: "sender", run_id: "late", observed_at_ms: now - 10_000, outcome: "success" };
    expect(await post(late, remote)).toBe(204);
    const received = await read("/sources/remote");
    expect(received.last_report_at_ms).toBeGreaterThan(0);
    expect(received.checks[0].received_at_ms).toBe(received.last_report_at_ms);
    expect(received.checks[0].latest).toBeNull();
    expect(isSources(await read("/sources"))).toBe(true);
    const sourcesPage = await request(address, "/reporting/sources");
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
    expect(await post([result("storage", "snapshot"), result("storage", "upload")])).toBe(204);
    expect(await post(result("remote", "sender"), remote)).toBe(204);
    expect((await read("/incidents?state=recovered")).incidents).toHaveLength(3);
    expect((await request(address, "/incidents?incident=" + incidents[0].id)).body).toContain("Recovered");
  });
}, 12_000);

it("rotates and revokes both source credentials without changing job ownership", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const current = "a1".repeat(32);
  const previous = "b1".repeat(32);
  const { token_file } = await tokenFile(dir, "current", current);
  const { token_file: previous_token_file } = await tokenFile(dir, "previous", previous);
  const configure = (revoked: boolean) => writeConfig(dir, {
    auth: "none",
    storage: { path: join(dir, "db") },
    sources: { backup: { token_file, previous_token_file, revoked } },
    checks: { copy: { kind: "reported", source: "backup", interval: "6h", report_within: "8h" } },
  });
  await checkServer(await configure(false), async (address, { reload }) => {
    const result = { source: "backup", check: "copy", outcome: "success", run_id: "same", observed_at_ms: Date.now() };
    const post = async (token: string) => (await postResults(address, token, result)).status;
    expect(await post(previous)).toBe(204);
    expect(await post(current)).toBe(204);
    await configure(true);
    reload();
    await waitUntil(async () => (await post(current)) === 401, "source revocation", 1_000);
    expect(await post(previous)).toBe(401);
    expect(await post(current)).toBe(401);
    const read = readFrom(address);
    expect((await read("/checks/copy/history")).samples).toHaveLength(1);
  });
});

it("lists a registered source without checks or a storage directory", async () => {
  await using fixture = await temporaryDirectory();
  const token = "cd".repeat(32);
  const config = await writeConfig(fixture.path, {
    auth: "none",
    storage: { path: join(fixture.path, "absent", "db") },
    sources: { backup: await tokenFile(fixture.path, "source", token) },
  });
  await checkServer(config, async (address) => {
    const source = { id: "backup", last_report_at_ms: null, checks: [] };
    const read = readFrom(address);
    expect(await read("/sources")).toEqual({ sources: [source] });
    expect(await read("/sources/backup")).toEqual(source);
    const page = (await request(address, "/reporting/sources")).body;
    expect(page).toContain("<h2 data-owner='source:backup'>backup</h2>");
    expect(page).toContain("No expected checks");
    expect(page).not.toContain("Never seen");
    const result = { source: "backup", check: "copy", run_id: "a", observed_at_ms: Date.now(), outcome: "success" };
    expect((await postResults(address, token, result)).status).toBe(403);
  });
});

it("links probes to current runner evidence independently of probe results and delivery order", async () => {
  await using fixture = await temporaryDirectory();
  const token = "ab".repeat(32);
  const host = { kind: "reported", source: "host", collector: "systemd", report_within: "5m" };
  const config = await writeConfig(fixture.path, {
    auth: "none", storage: { path: join(fixture.path, "db") }, startup_grace: "1h",
    sources: { host: await tokenFile(fixture.path, "host", token) },
    checks: {
      runner: { ...host, guest: { name: "App.1", expected: "expected-running", services: ["web", "ssh"] } },
      idle: { ...host, guest: { name: "Idle", expected: "stopped-by-design" } },
      web: { url: "http://127.0.0.1:8080/private" }, ssh: { address: "127.0.0.1:22" },
    },
  });
  await checkServer(config, async address => {
    const read = readFrom(address);
    const link = { runner: "runner", source: "host", name: "App.1", expected: "expected-running", services: ["ssh", "web"] };
    const verify = async (state: NonNullable<CheckDetail["guest"]>["state"], observed_at_ms: number | null) => {
      for (const id of ["runner", "web", "ssh"]) {
        const detail = await read("/checks/" + id);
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
    expect((await read("/checks/idle")).guest.services).toEqual([]);
    await verify("pending", null);
    const observed = Date.now() - 100;
    const active = { load_state: "loaded", active_state: "active", service_type: "simple", result: "success", start_monotonic_us: 1,
      cpu_usage_ms: 0, memory_current_bytes: 4096 };
    const post = async (at: number, outcome: string, reason: string, evidence: object | null) => {
      const result = { check: "runner", source: "host", collector: "systemd", run_id: "r" + at,
        observed_at_ms: at, outcome, reason, evidence };
      const response = await postResults(address, token, result);
      expect(response.status, response.body).toBe(204);
    };
    const old = observed - 360_000;
    await post(old, "healthy", "active", active);
    await post(old, "healthy", "active", active);
    await verify("missing", old);
    await post(observed, "healthy", "active", active);
    await verify("running", observed);
    const detail = await read("/checks/runner");
    for (const patch of [{ latest: null }, { guest: { ...detail.guest, state: "missing" } },
      { guest: { ...detail.guest, observed_at_ms: observed - 1 } }]) {
      expect(isDetail({ ...detail, ...patch })).toBe(false);
    }
    expect((await request(address, "/reporting/sources")).body).toContain("CPU time 0 ms memory 4096 B");
    await post(observed + 1, "unhealthy", "unexpected_state", { ...active, active_state: "inactive" });
    await post(observed, "healthy", "active", active);
    await verify("stopped", observed + 1);
    const page = (await request(address, "/checks?check=web")).body;
    expect(page).toContain("Guest App.1 on host");
    const filtered = (await request(address, "/checks?check=web&by=group&q=web+site&history=failures&status=up&group=group%3AWeb")).body;
    const back = "/checks?by=group&amp;group=group%3AWeb&amp;q=web&#43;site&amp;status=up";
    expect(filtered).toContain("href='" + back + "'");
    expect(filtered).not.toContain("data-check-id=");
    for (const id of ["runner", "ssh"]) {
      const href = "/checks?by=group&amp;check=" + id + "&amp;group=group%3AWeb&amp;history=failures&amp;q=web&#43;site&amp;status=up";
      expect(filtered).toContain("data-focus='guest:" + id + "' href='" + href + "'");
    }
    expect(page).toContain("runner</a> stopped");
    expect(page).toContain("ssh</a> Startup grace");
    expect(page).not.toContain("/private");
    const observations = [
      ["unavailable", "timeout", null, "unavailable"],
      ["unhealthy", "unexpected_state", { ...active, active_state: "activating" }, "transitioning"],
      ["unhealthy", "failed", { ...active, active_state: "failed", result: "exit-code" }, "failed"],
      ["unhealthy", "unexpected_state", { ...active, active_state: "maintenance" }, "unavailable"],
      ["unhealthy", "missing", { load_state: "not-found", active_state: "inactive" }, "unavailable"],
      ["healthy", "active", { load_state: "loaded", active_state: "active", result: "success" }, "unavailable"],
    ] as const;
    for (const [i, [outcome, reason, evidence, state]] of observations.entries()) {
      const at = observed + 2 + i;
      await post(at, outcome, reason, evidence);
      await verify(state, at);
    }
    expect(JSON.stringify(await read("/status?view=summary"))).not.toContain("App.1");
  });
});

it("keeps local evidence scoped, typed and distinct from missed reports", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const token = "ab".repeat(32);
  const other = "cd".repeat(32);
  const expected = { ...hostCheck, failure_threshold: 1, recovery_threshold: 2 };
  const config = await writeConfig(dir, {
    auth: "none", storage: { path: join(dir, "db") },
    sources: { host: await tokenFile(dir, "host", token), other: await tokenFile(dir, "other", other) },
    checks: {
      backup: expected,
      volume: { ...expected, collector: "mount" },
      marker: { ...expected, collector: "file" },
      runner: { ...expected, collector: "systemd" },
      verify: { ...expected, collector: "script" },
    },
  });
  await checkServer(config, async (address) => {
    const read = readFrom(address);
    const post = postTo(address, token);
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
    expect((await read("/sources/host")).last_report_at_ms).toBeNull();
    const verify = { ...common, check: "verify", collector: "script", outcome: "unavailable", reason: "uncertain", evidence: null };
    expect(await post(verify, other)).toBe(403);
    expect(await post({ ...verify, check: "backup" })).toBe(403);
    expect(await post({ ...backup, check: "verify" })).toBe(403);
    const locals = [marker, runner, verify, volume];
    const batch = [backup, ...locals];
    expect(await post(batch)).toBe(204);
    expect(await post(batch)).toBe(204);
    const source = await read("/sources/host");
    expect(source.checks.map((item: { latest: unknown }) => item.latest)).toEqual(batch);
    expect(source.checks.map((item: { collector: string | null }) => item.collector)).toEqual([null, "file", "systemd", "script", "mount"]);
    const page = (await request(address, "/reporting/sources")).body;
    expect(page).toContain("exit-code");
    expect(page).toContain("uncertain");
    expect(page).toContain("<td>Unavailable</td>");
    expect(page).not.toContain("private");
    const status = await read("/status?view=summary");
    for (const index of [3, 4]) {
      expect(source.checks[index]).toMatchObject({ missing: false, last_success_at_ms: null, report_due_at_ms: now + 300_000 });
      expect(status.checks[index].latest.reason).toBe("local_unavailable");
      expect(status.checks[index].latest.result).toBeUndefined();
    }
    for (const result of locals) {
      const path = "/checks/" + result.check;
      const detail = await read(path);
      const history = await read(path + "/history");
      expect(detail.latest.result).toEqual(result);
      expect(history.samples).toEqual([{ ...detail.latest, id: expect.any(Number) }]);
      expect(isDetail(detail)).toBe(true);
      const validHistory = historyFor(result.check);
      expect(validHistory(history)).toBe(true);
      const reject = (latest: object) => {
        expect(isDetail({ ...detail, latest })).toBe(false);
        expect(validHistory({ ...history, samples: [{ ...latest, id: history.samples[0].id }] })).toBe(false);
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
        const reason = result === verify ? "query_failed" : "not_mounted";
        reject({ ...detail.latest, result: { ...result, reason } });
        reject({ ...detail.latest, reason: "local_unhealthy" });
      }
      expect((await request(address, "/checks?check=" + result.check)).body).toContain(detail.latest.detail);
    }
    const { incidents } = await read("/incidents");
    expect(incidents).toHaveLength(3);
    for (const incident of incidents) {
      const unavailable = incident.check_id !== "runner";
      expect(incident.reason).toBe(unavailable ? "local_unavailable" : "local_unhealthy");
      expect(incident.detail).toContain(incident.check_id === "verify" ? "uncertain" : unavailable ? "timeout" : "exit-code");
      const timeline = await read("/incidents/" + incident.id + "/transitions");
      expect(timeline.transitions[0].detail).toBe(incident.detail);
      const page = await request(address, "/incidents?incident=" + incident.id);
      expect(page.body).toContain(unavailable ? "Collector unavailable" : "Local check failed");
    }
  });
});

it("uses the same job and collector evidence variants for ingestion, monitoring and dashboard reads", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const token = "ab".repeat(32);
  const config = await writeConfig(dir, {
    auth: "none", storage: { path: join(dir, "db") },
    sources: { host: await tokenFile(dir, "token", token) },
    checks: {
      job: hostCheck,
      mount: { ...hostCheck, collector: "mount" },
      file: { ...hostCheck, collector: "file" },
      systemd: { ...hostCheck, collector: "systemd" },
      script: { ...hostCheck, collector: "script" },
      ...Object.fromEntries(["host", "disk", "network", "filesystem", "temperature"]
        .map(collector => [collector, { ...hostCheck, collector }])),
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
  const epoch = "0123456789abcdef".repeat(2);
  const disk = { collector: "disk", outcome: "healthy", reason: "measured", evidence: { epoch, read_bytes: 1, write_bytes: 2 } };
  const host = { ...disk, collector: "host", evidence: { epoch, cpu_busy_ticks: 10, cpu_total_ticks: 12,
    memory_total_bytes: 1024, memory_available_bytes: 512, load_1_milli: 0, load_5_milli: 1, load_15_milli: 2 } };
  const filesystem = { ...disk, collector: "filesystem", evidence: { read_only: false, total_bytes: 2, available_bytes: 0 } };
  const valid = [
    disk, host, { ...host, evidence: { ...host.evidence, memory_pressure_milli_percent: 100000 } },
    filesystem, { ...filesystem, evidence: { ...filesystem.evidence, read_only: true, total_inodes: 10, available_inodes: 0,
      quota_used_bytes: 21, quota_limit_bytes: 20 } },
    { ...disk, collector: "network", evidence: { epoch, received_bytes: 0, transmitted_bytes: Number.MAX_SAFE_INTEGER } },
    { ...disk, collector: "temperature", evidence: { temperature_millicelsius: -12000 } },
    { ...unavailable, collector: "temperature" },
    { ...service, evidence: { ...completed, cpu_usage_ms: 0, epoch } },
    job, { outcome: "success", duration_ms: 0 }, { outcome: "skipped", exit_status: 255, duration_ms: 9_223_372_036_854 },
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
    { ...disk, collector: "network" }, { ...disk, reason: "invalid_evidence" }, { ...disk, outcome: "unhealthy" },
    { ...disk, evidence: { ...disk.evidence, epoch: "invalid" } },
    { ...disk, evidence: { ...disk.evidence, read_bytes: 2 ** 53 } },
    { ...disk, evidence: { ...disk.evidence, device: "private" } },
    { ...host, evidence: { ...host.evidence, memory_pressure_milli_percent: 100001 } },
    { ...filesystem, evidence: { ...filesystem.evidence, total_inodes: 2 } },
    { ...filesystem, evidence: { ...filesystem.evidence, quota_limit_bytes: 42 } },
    { ...filesystem, evidence: { ...filesystem.evidence, read_only: 0 } },
    { ...disk, collector: "temperature", evidence: { temperature_millicelsius: -273151 } },
    { ...service, evidence: { ...completed, epoch } },
    ...[null, -1, 256, 3.5, "0"].map(exit_status => ({ ...job, exit_status })),
    ...[null, -1, 9_223_372_036_855, 3.5, "0"].map(duration_ms => ({ ...job, duration_ms })),
    { ...script, duration_ms: 0 },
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
    { ...file, reason: "absent" }, { ...file, stage: "copy" }, { ...file, exit_status: 0 }, { ...file, extra: true },
    { ...unavailable, evidence: {} }, { ...unavailable, reason: "missing" },
  ];
  await checkServer(config, async address => {
    let id = 0;
    for (const [accepted, cases] of [[true, valid], [false, invalid]] as const) {
      for (const fields of cases) {
        const check = "collector" in fields ? fields.collector : "job";
        const result = { source: "host", check, run_id: "r" + ++id, observed_at_ms: Date.now(), ...fields };
        const response = await postResults(address, token, result);
        expect(response.status, JSON.stringify(result)).toBe(accepted ? 204 : 400);
        validate(spec.components.schemas.Sample.properties.result, result, accepted);
        const outcome = fields.outcome === "skipped" ? "skipped" :
          ["success", "healthy"].includes(fields.outcome) ? "up" : "down";
        const sample = {
          source: "host", checked_at_ms: result.observed_at_ms, duration_ms: 0, tls_expires_at_ms: null,
          outcome, status_code: null, result, detail: fields.outcome === "success" ? null : "run " + result.run_id,
          reason: outcome !== "down" ? null : check === "job" ? "job_failed" : "local_" + fields.outcome,
        };
        const detail = { kind: "reported", availability: null, id: check, name: check, latest: sample, group: null, link: null, stale: false,
          source: "host", report_within_ms: 120000, success_within_ms: null, failure_threshold: 3,
          guest: null, recovery_threshold: 2, reminder_interval_ms: null, depends_on: [],
          timeout_ms: 0, interval_ms: 60000, follow_redirects: null, expected_status: null };
        expect(isDetail(detail), JSON.stringify(result)).toBe(accepted);
        expect(historyFor(check)({ samples: [{ ...sample, id: 1 }], next_cursor: null, retained_since_ms: 0 }), JSON.stringify(result)).toBe(accepted);
      }
    }
  });
});
