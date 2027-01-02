import { expect, it } from "bun:test";
import { join } from "node:path";
import {
  checkServer, openServerDatabase, postResults, request, temporaryDirectory,
  testTimeoutMs, tokenFile, waitUntil, writeConfig,
} from "./fixtures";
import { reader, operations, readFrom, spec, validate } from "./openapi";
import { type HistoryPage, isDetail } from "../web/model";
import { record } from "../web/guards";

it("matches all monitoring examples to their OpenAPI schemas", () => {
  for (const { get } of operations) {
    const { example, schema } = get.responses["200"].content["application/json"];
    validate(schema, example);
  }
  for (const response of Object.values(spec.components.responses)) {
    const { example, schema } = response.content["application/json"];
    validate(schema, example);
  }
}, testTimeoutMs);

it("enforces evidence and configuration limits in the published schemas", () => {
  const batch = spec.paths["/api/v1/action-summaries"].get.parameters[0]!;
  expect(batch).toMatchObject({ style: "form", explode: false });
  validate(batch.schema, [42, 1]);
  for (const ids of [[], [1, 1], [0], [1.5], Array.from({ length: 201 }, (_, i) => i + 1)]) {
    validate(batch.schema, ids, false);
  }

  const schemas = spec.components.schemas;
  const detailed = [schemas.Sample, schemas.IncidentInfo, schemas.IncidentTransitionInfo, schemas.CheckIncidentInfo];
  const policyReasons = ["certificate_expiring", "certificate_unverified", "measurement_threshold", "measurement_missing"];
  for (const schema of [...detailed, schemas.SampleSummary]) {
    const { properties } = schema;
    const incident = schema !== schemas.Sample && schema !== schemas.SampleSummary;
    for (const reason of policyReasons) validate(properties.reason, reason, incident);
    for (const reason of [
      null, "dns", "connect", "tls", "timeout", "unexpected_response", "error", "job_failed",
      "local_unhealthy", "local_unavailable", "missing_report", "stale_success",
    ]) {
      validate(properties.reason, reason);
    }
    validate(properties.reason, "unknown_reason", false);
    for (const code of [null, 100, 999]) validate(properties.status_code, code);
    for (const code of [99, 1000, 200.5]) validate(properties.status_code, code, false);
  }
  for (const { properties } of detailed) {
    for (const detail of [null, "x", "x".repeat(256)]) validate(properties.detail, detail);
    for (const detail of ["", "x".repeat(257)]) validate(properties.detail, detail, false);
  }
  for (const field of ["failure_threshold", "recovery_threshold"] as const) {
    expect(schemas.CheckDetail.properties[field]).toMatchObject({ minimum: 1, maximum: 1000 });
  }
  expect(schemas.SilenceInfo.properties.reason.anyOf).toContainEqual({ type: "string", minLength: 1, maxLength: 256 });
});

it("lists permitted endpoints with their documented scopes and query parameters", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const incidents = "ef".repeat(32);
  const credential = await tokenFile(dir, "incidents", incidents);
  await Bun.write(join(dir, "password"), "password");
  const config = await writeConfig(dir, {
    admin: { username: "admin", password_file: join(dir, "password") },
    readers: { inc: { ...credential, scopes: ["incidents"] } },
  });

  await checkServer(config, async (address, { runClient }) => {
    const all = await readFrom(address, "Basic " + btoa("admin:password"))("");
    expect(all.endpoints).toHaveLength(operations.length - 1);
    for (const { path, get } of operations) {
      if (path === "/api/v1") continue;
      const query = get.parameters.filter(field => field.in === "query").map(field => field.name);
      const scopes = "security" in get ? get.security.flatMap(grant => "reader" in grant ? grant.reader : []) : [];
      const access = scopes[0] ?? "admin";
      expect(all.endpoints).toContainEqual({ path, access, query });
    }

    const incidentIndex = await reader("Bearer " + incidents).read(address, "");
    expect(incidentIndex).toEqual(spec.paths["/api/v1"].get.responses["200"].content["application/json"].example);
    expect(incidentIndex.endpoints).toContainEqual({ path: "/api/v1/checks/{id}/incident", access: "incidents", query: [] });
    const rejected = await runClient(
      [process.execPath, "site/src/examples/read-monitoring.mjs", address, credential.token_file], AbortSignal.timeout(2_000),
    );
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.stderr).toContain("GET /api/v1/server returned HTTP 403 (forbidden)");
    expect(rejected.stderr).not.toContain(incidents);
  });
}, testTimeoutMs);

it("projects effective alert settings without altering reported observations", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const token = "ab".repeat(32);
  const source = { kind: "reported", source: "host", report_within: "3m" };
  const config = await writeConfig(dir, {
    storage: { path: join(dir, "state.db") }, auth: "none",
    agents: { machine: await tokenFile(dir, "machine", "cd".repeat(32)) },
    sources: { host: await tokenFile(dir, "host", token) },
    alert_policies: {
      contact: { silent_after: "3m" },
      daily: { success_within: "26h" },
      memory: { measurement: "memory_current_bytes", above: 100, clear_at: 0 },
    },
    checks: {
      host: { kind: "agent", agent: "machine", alert_policy: "contact", interval: "1s" },
      backup: { ...source, alert_policy: "daily" },
      service: { ...source, collector: "systemd", alert_policy: "memory", failure_threshold: 1 },
    },
  });
  await checkServer(config, async address => {
    const read = readFrom(address);
    const result = {
      source: "host", check: "service", run_id: "first", collector: "systemd",
      outcome: "healthy", reason: "active", observed_at_ms: Date.now() - 100,
      evidence: { load_state: "loaded", active_state: "active", service_type: "simple", result: "success",
        start_monotonic_us: 1, memory_current_bytes: 101 },
    };
    expect((await postResults(address, token, result)).status).toBe(204);
    const expected = {
      backup: { name: "daily", success_within_ms: 93_600_000 },
      host: { name: "contact", agent: "machine", silent_after_ms: 180_000 },
      service: { name: "memory", collector: "systemd", measurement: "memory_current_bytes", above: 100, clear_at: 0, sustain_ms: 0 },
    };
    for (const [id, rule] of Object.entries(expected)) {
      const check = await read("/checks/" + id);
      expect(isDetail(check)).toBe(true);
      expect(check.alert_policy).toEqual(rule);
      const html = (await request(address, "/checks/" + id)).body;
      expect(html).toContain("<dt>Alert policy</dt><dd>" + rule.name + "</dd>");
      if (id === "backup") {
        expect(check.job_timing.last_success_at_ms).toBeNull();
        expect(check.job_timing.success_due_at_ms - check.job_timing.report_due_at_ms).toBe(93_600_000 - 180_000);
        expect(html).toContain("/reporting/sources?source=host");
        expect(html).toContain(new Date(check.job_timing.success_due_at_ms).toISOString());
      } else {
        expect(check).not.toHaveProperty("job_timing");
        if (id === "service") {
          expect(html).toContain("/resources/service?metric=memory_current_bytes");
          expect(html).toContain("<dd>101 B</dd>");
          expect(html).toContain("<dd>0 B</dd>");
        } else {
          expect(html).toContain("/reporting/agents?q=machine");
          expect(html).toContain("Never seen");
        }
      }
    }
    expect((await read("/checks/service")).latest).toMatchObject({ outcome: "up", result });
    expect(await read("/checks/service/incident")).toMatchObject({ state: "firing", reason: "measurement_threshold" });
    expect((await read("/sources/host")).checks.map(({ id }: { id: string }) => id)).toEqual(["backup", "service"]);
    expect((await read("/agents/machine")).last_contact_ms).toBeNull();
    expect((await read("/checks/host")).latest).toBeNull();
    const post = await request(address, "/api/v1/report/heartbeat", {
      method: "POST", body: '{"name":"machine"}', headers: { authorization: "Bearer " + "cd".repeat(32) },
    });
    expect(post.status).toBe(204);
    await waitUntil(async () => (await read("/checks/host")).latest !== null, "contact sample");
    const contact = await read("/checks/host");
    expect(isDetail(contact)).toBe(true);
    expect(contact.availability).toBeNull();
    using db = openServerDatabase(join(dir, "state.db"));
    expect(db.query("SELECT COUNT(*) AS n FROM probe_intervals WHERE check_name = 'host'").get()).toEqual({ n: 0 });
    expect(contact.latest).toMatchObject({ source: "server", outcome: "up", result: null, duration_ms: 0 });
    const page = (await request(address, "/checks/host")).body;
    expect(page).toContain("data-field='duration'>—</td>");
    const hostHistory = await read("/checks/host/history");
    expect(page).toContain("data-owner='sample:host:" + hostHistory.samples[0].id + "'");
    expect(page).not.toContain(">0 ms</td>");
    expect((await read("/checks/backup")).latest).toBeNull();
    const heartbeat = (await read("/agents/machine")).last_contact_ms;
    expect(page).toContain(new Date(heartbeat).toISOString());
    expect(page).toContain("In time");
    const job = { source: "host", check: "backup", observed_at_ms: Date.now() - 100, outcome: "success", run_id: "good" };
    const skip = { ...job, observed_at_ms: job.observed_at_ms + 1, outcome: "skipped", run_id: "skip" };
    expect((await postResults(address, token, [job, skip])).status).toBe(204);
    const backup = await read("/checks/backup");
    expect(isDetail(backup)).toBe(true);
    expect(backup.job_timing).toMatchObject({
      last_success_at_ms: job.observed_at_ms, success_due_at_ms: job.observed_at_ms + 93_600_000,
      report_due_at_ms: skip.observed_at_ms + 180_000,
    });
  });
}, testTimeoutMs);

it("applies sustained filesystem headroom limits without changing measured bytes or freshness", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const token = "ab".repeat(32);
  const config = await writeConfig(dir, {
    auth: "none", storage: { path: join(dir, "state.db") },
    sources: { host: await tokenFile(dir, "host", token) },
    alert_policies: { space: { measurement: "available_bytes", below: 100, clear_at: 120, sustain: "30s" } },
    checks: {
      volume: {
        kind: "reported", source: "host", collector: "filesystem", interval: "10s", report_within: "5m",
        alert_policy: "space", failure_threshold: 2, recovery_threshold: 2,
      },
    },
  });
  await checkServer(config, async address => {
    const read = readFrom(address);
    const start = Date.now() - 60_000;
    const readings = [0, 30, 40].map(offset => ({
      source: "host", check: "volume", collector: "filesystem", run_id: "sample-" + offset,
      observed_at_ms: start + offset * 1000, outcome: "healthy", reason: "measured",
      evidence: { total_bytes: 200, available_bytes: 0, read_only: false },
    }));
    const sent = await postResults(address, token, readings);
    expect(sent.status, sent.body).toBe(204);
    expect(await read("/checks/volume/incident")).toMatchObject({ state: "firing", reason: "measurement_threshold" });
    const check = await read("/checks/volume");
    expect(isDetail(check)).toBe(true);
    expect(check).toMatchObject({
      stale: false, availability: null, latest: { outcome: "up", reason: null },
      alert_policy: { collector: "filesystem", measurement: "available_bytes", below: 100, clear_at: 120, sustain_ms: 30000 },
    });
    const resource = (await read("/resources")).resources[0];
    expect(resource.measurements).toContainEqual({ metric: "available_bytes", unit: "bytes", value: 0 });
  });
}, testTimeoutMs);

it("accepts default probe names and escaped links longer than the configuration limits", async () => {
  await using fixture = await temporaryDirectory();
  const id = "a".repeat(129);
  const link = "https://example.com/" + "é".repeat(400);
  const group = "g".repeat(64);
  const config = await writeConfig(fixture.path, {
    auth: "none",
    startup_grace: "1h",
    storage: { path: join(fixture.path, "state.db") },
    checks: { [id]: { address: "127.0.0.1:80", link, group: ` ${group} ` } },
  });
  await checkServer(config, async (address) => {
    const schemas = spec.components.schemas;
    for (const [route, schema] of [
      ["/status?view=summary", schemas.StatusSummary],
      ["/status", schemas.StatusSnapshot],
      ["/checks", schemas.CheckList],
      ["/checks/" + id, schemas.CheckDetail],
    ] as const) {
      const response = await request(address, "/api/v1" + route);
      expect(response.status, route).toBe(200);
      const body = JSON.parse(response.body);
      validate(schema, body);
      expect(body.checks ? body.checks[0] : body).toMatchObject({ id, name: id, group, link: encodeURI(link) });
    }
  });
}, testTimeoutMs);

it("returns scoped cgroup measurements and elapsed rates with bounded history", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const token = "ab".repeat(32);
  const monitor = "cd".repeat(32);
  const incidents = "ef".repeat(32);
  const unit = { kind: "reported", source: "host", collector: "systemd", interval: "1m", report_within: "5m" };
  await Bun.write(join(dir, "password"), "password");
  const config = await writeConfig(dir, {
    storage: { path: join(dir, "state.db") },
    admin: { username: "admin", password_file: join(dir, "password") },
    readers: {
      mon: await tokenFile(dir, "monitor", monitor),
      inc: { ...await tokenFile(dir, "incidents", incidents), scopes: ["incidents"] },
    },
    sources: { host: await tokenFile(dir, "source", token) },
    checks: {
      web: { address: "127.0.0.1:1", interval: "1h" },
      runner: { ...unit, guest: { name: "web", expected: "expected-running", services: ["web"] } },
      worker: unit,
    },
  });
  await checkServer(config, async (address) => {
    const { covered, read } = reader("Bearer " + monitor);
    for (const path of ["/resources", "/resources/runner"]) {
      await read(address, path, 403, { authorization: "Bearer " + incidents });
      await read(address, path, 401, { authorization: "Bearer " + token });
    }
    await read(address, "/resources?extra=1", 400);
    await read(address, "/resources/web", 404);
    await read(address, "/resources/runner?window=7d&window=1h", 400);
    const empty = await read(address, "/resources/runner");
    expect(empty.observed_at_ms).toEqual(Array(288).fill(null));
    expect(empty.series).toEqual([]);
    const at = Date.now() - 5000;
    const observation = (when: number, cpu: number) => ({
      check: "runner", source: "host", collector: "systemd", run_id: "run-" + when, observed_at_ms: when,
      outcome: "healthy", reason: "active", evidence: {
        load_state: "loaded", active_state: "active", service_type: "simple", result: "success",
        start_monotonic_us: 1, epoch: "a".repeat(32), cpu_usage_ms: cpu, memory_current_bytes: 0,
      },
    });
    const res = await postResults(address, token, [observation(at, 9000), observation(at - 2000, 5000)]);
    expect(res.status, res.body).toBe(204);
    const snapshot = await read(address, "/resources");
    expect(snapshot.resources[0]).toMatchObject({
      source: "host", id: "runner", scope: "guest", guest: "web", services: ["web"],
      observed_at_ms: at, stale: false,
      measurements: [
        { metric: "cpu_usage_ms", unit: "milliseconds", value: 9000 },
        { metric: "memory_current_bytes", unit: "bytes", value: 0 },
        { metric: "cpu_cores", unit: "cores", value: 2 },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toContain("epoch");
    const history = await read(address, "/resources/runner?window=1h");
    expect(history.step_ms).toBe(60000);
    expect(history.captured_at_ms - history.start_at_ms).toBe(3600000);
    expect(history.observed_at_ms.at(-1)).toBe(at);
    expect(history.series[2]).toMatchObject({ metric: "cpu_cores", minimum: 2, maximum: 2, mean: 2, count: 1 });
    expect(history.series[2].values).toEqual([...Array(59).fill(null), 2]);
    const paths = Object.keys(spec.paths).filter(path => path.includes("/resources"));
    expect([...covered].sort()).toEqual(paths.sort());
  });
}, testTimeoutMs);

it("reads monitoring data through the published contract across inserts and restarts", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const dbPath = join(dir, "state.db");
  const token = "ab".repeat(32);
  const admin = { headers: { authorization: "Basic " + btoa("admin:password") } };
  const clientToken = await tokenFile(dir, "reader", token);
  await Bun.write(join(dir, "password"), "password");
  const config = await writeConfig(dir, {
    storage: { path: dbPath },
    admin: { username: "admin", password_file: join(dir, "password") },
    readers: { client: clientToken },
    agents: { web: await tokenFile(dir, "agent", "cd".repeat(32)) },
    sources: { jobs: await tokenFile(dir, "source", "ef".repeat(32)) },
    checks: {
      web: { address: "127.0.0.1:1", interval: "1h" },
      api: { url: "http://127.0.0.1:0/private", interval: "1h" },
    },
  });
  let start = 0;
  const history = "/checks/api/history";
  // include setup and every cursor read in the example’s deadline
  const deadline = AbortSignal.timeout(6_000);
  await checkServer(config, async (address, { runClient }) => {
    const { covered, read: readValidated } = reader("Bearer " + token);
    const read = (route: string, status = 200, method = "GET", bearer = token) =>
      readValidated(address, route, status, { authorization: "Bearer " + bearer }, method);

    const { endpoints } = await read("");
    expect(endpoints).toContainEqual({ path: "/api/v1/status", access: "monitoring", query: ["view"] });
    expect(endpoints).toContainEqual({ path: "/api/v1/checks/{id}/history", access: "monitoring", query: ["limit", "cursor"] });
    expect(new Set(endpoints.map((endpoint: { access: string }) => endpoint.access))).toEqual(new Set(["monitoring"]));
    await read("", 401, "GET", "cd".repeat(32));
    await read("", 401, "GET", "ef".repeat(32));
    await read("", 405, "POST");
    await read("?extra=x", 400);

    const server = await read("/server");
    expect((await read("/readiness", 403)).error.message).toContain("admin");
    await read("/readiness", 401, "GET", "cd".repeat(32));
    await read("/readiness", 401, "GET", "ef".repeat(32));
    await readValidated(address, "/readiness?extra=1", 400, admin.headers);
    await readValidated(address, "/readiness", 405, admin.headers, "POST");
    expect(spec.paths["/api/v1/readiness"].get.security).toEqual([{ admin: [] }]);
    const progress = await readValidated(address, "/readiness", 200, admin.headers);
    expect(progress).toMatchObject({
      ready: true, storage: "writable", active_probes: 2, overdue_probes: [],
      last_evaluation_at_ms: null, evaluation_overdue: false, overdue_reports: 0,
      actions: { pending_notifications: 0, pending_automations: 0, last_attempt_outcome: null },
    });
    expect(server.startup_grace_ms).toBe(0);
    expect(server.in_startup_grace).toBe(false);
    start = server.started_at_ms;
    const overview = (await request(address, "/", admin)).body;
    expect(overview).toContain(new Date(start).toISOString());
    const after = await read("/server");
    const seconds = Number(/<dd>(\d+)s<\/dd>/.exec(overview)![1]);
    expect(seconds).toBeGreaterThanOrEqual(Math.floor(server.uptime_ms / 1000));
    expect(seconds).toBeLessThanOrEqual(Math.floor(after.uptime_ms / 1000));
    await read("/server", 401, "GET", "cd".repeat(32));
    await read("/server", 401, "GET", "invalid");
    await read("/server", 405, "POST");
    await read("/server?filter=x", 400);
    await read("/status", 401, "GET", "cd".repeat(32));
    await read("/status", 401, "GET", "invalid");
    await read("/status", 405, "POST");
    await read("/status?view=summary", 401, "GET", "ef".repeat(32));
    for (const [query, hint] of [
      ["filter=x", "view=summary"], ["view=", "view=summary"], ["view=full", "view=summary"], ["view=private", "view=summary"],
      ["view=summary&extra=x", "view=summary"], ["view=summary&view=summary", "only once"], ["view=%ZZ", "encoding"],
    ] as const) {
      const { error } = await read("/status?" + query, 400);
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(hint);
      expect(error.message).not.toContain("private");
    }
    await read("/agents", 401, "GET", "cd".repeat(32));
    await read("/agents/unknown", 404);
    await read("/sources/unknown", 404);
    await read("/sources", 401, "GET", "ef".repeat(32));
    const source = { id: "jobs", last_report_at_ms: null, checks: [] };
    expect(await read("/sources/jobs")).toEqual(source);
    expect(await read("/sources")).toEqual({ sources: [source] });
    await read("/checks/unknown/history", 404);
    for (const [query, hint] of [
      ["limit=0", "1 to 100"], ["limit=101", "1 to 100"], ["limit=1&limit=2", "only once"],
      ["cursor=", "next_cursor"], ["cursor=bad", "next_cursor"], ["limit=%ZZ", "encoding"], ["extra=x", "GET /api/v1"],
    ] as const) {
      expect((await read(history + "?" + query, 400)).error.message).toContain(hint);
    }
    const unseen = { name: "web", offline_after_ms: 90_000, last_contact_ms: null, online: false };
    expect(await read("/agents/web")).toEqual(unseen);
    expect((await read("/agents")).agents).toEqual([unseen]);
    expect((await request(address, "/reporting/agents", admin)).body).toContain("Never seen");

    using db = openServerDatabase(dbPath);
    const results = db.query("SELECT id FROM check_results");
    await waitUntil(() => results.all().length === 2, "both initial probes", 1_000);
    const failed = await read("/checks/api");
    const { captured_at_ms, windows } = failed.availability;
    expect(windows[0].up_ms).toBe(0);
    expect(windows[0].down_ms).toBe(captured_at_ms - failed.latest.checked_at_ms);
    db.run("DELETE FROM check_results");
    const empty: HistoryPage = await read(history);
    expect(empty).toEqual({ samples: [], next_cursor: null, retained_since_ms: expect.any(Number) });
    const week = 7 * 86_400_000;
    expect(empty.retained_since_ms).toBeGreaterThanOrEqual(start - week);
    expect(empty.retained_since_ms).toBeLessThanOrEqual(Date.now() - week);
    const pendingChecks = [
      { id: "api", name: "api", kind: "http", group: null, link: null, stale: false, latest: null },
      { id: "web", name: "web", kind: "tcp", group: null, link: null, stale: false, latest: null },
    ];
    expect((await read("/checks")).checks).toEqual(pendingChecks);
    expect((await request(address, "/checks", admin)).body).toContain("Pending");
    const pendingSnapshot = await read("/status");
    expect(pendingSnapshot.captured_at_ms).toBeGreaterThanOrEqual(start);
    expect(pendingSnapshot.server.started_at_ms).toBe(start);
    expect(pendingSnapshot.checks).toEqual(pendingChecks);
    expect(pendingSnapshot.agents).toEqual([unseen]);
    expect((await read("/status?view=summary")).checks).toEqual(pendingSnapshot.checks);
    const now = Date.now();
    const insert = db.prepare("INSERT INTO check_results(check_name,source,checked_at_ms,duration_ms,outcome,status_code) VALUES ('api','server',?,?, 'up',200)");
    insert.run(now - 3 * 3600_000, 5);
    expect((await read("/checks/api")).stale).toBe(true);
    expect((await request(address, "/checks", admin)).body).toContain("Up (Stale)");
    db.run("DELETE FROM check_results");
    const ids = Array.from({ length: 51 }, (_, i) => Number(insert.run(now, i + 1).lastInsertRowid));
    const detail = await read("/checks/api");
    expect(detail.name).toBe("api");
    expect(detail.kind).toBe("http");
    expect(detail.group).toBeNull();
    expect(detail.link).toBeNull();
    expect(detail.stale).toBe(false);
    expect(detail.interval_ms).toBe(3600000);
    expect(detail.timeout_ms).toBe(5000);
    expect(detail.expected_status).toBeNull();
    expect(detail.follow_redirects).toBe(false);
    expect(detail.failure_threshold).toBe(3);
    expect(detail.recovery_threshold).toBe(2);
    expect(detail.reminder_interval_ms).toBeNull();
    expect(detail.depends_on).toEqual([]);
    expect(detail.latest.duration_ms).toBe(51);
    const tcpDetail = await read("/checks/web");
    expect(tcpDetail.kind).toBe("tcp");
    expect(tcpDetail.stale).toBe(false);
    expect(tcpDetail.expected_status).toBeNull();
    expect(tcpDetail.follow_redirects).toBeNull();
    expect((await read("/checks")).checks[0].latest).toEqual(detail.latest);
    expect((await request(address, "/checks", admin)).body).toContain("51 ms");
    const first = await read(history + "?limit=1");
    expect(first.samples).toEqual([{ ...detail.latest, id: ids[50] }]);
    expect(detail.latest).not.toHaveProperty("id");
    expect(first.next_cursor).toBeString();
    insert.run(now, 52);
    const next: HistoryPage = await read(history + "?limit=100&cursor=" + first.next_cursor);
    expect(next.next_cursor).toBeNull();
    expect(next.samples.map(s => s.id)).toEqual(ids.slice(0, 50).reverse());
    expect(next.samples.map((s) => s.duration_ms)).toEqual(Array.from({ length: 50 }, (_, i) => 50 - i));
    await read("/checks/web/history?cursor=" + first.next_cursor, 400);
    const post = await request(address, "/api/v1/report/heartbeat", {
      method: "POST", body: '{"name":"web"}', headers: { authorization: "Bearer " + "cd".repeat(32) },
    });
    expect(post.status).toBe(204);
    expect(post.body).toBe("");
    expect((await read("/agents/web")).online).toBe(true);
    expect((await request(address, "/reporting/agents", admin)).body).toContain("Online");
    db.run("UPDATE agent_contacts SET contacted_at_ns = ? * 1000000", [now - 91000]);
    expect((await read("/agents/web")).online).toBe(false);
    expect((await request(address, "/reporting/agents", admin)).body).toContain("Offline");
    const liveSnapshot = await read("/status");
    expect(liveSnapshot.captured_at_ms).toBeGreaterThanOrEqual(pendingSnapshot.captured_at_ms);
    expect(liveSnapshot.server.uptime_ms).toBeGreaterThanOrEqual(0);
    expect(liveSnapshot.checks[0].latest.duration_ms).toBe(52);
    expect(liveSnapshot.agents).toEqual([{ name: "web", offline_after_ms: 90_000, last_contact_ms: now - 91000, online: false }]);

    const { exitCode, stdout, stderr } = await runClient(
      [process.execPath, "site/src/examples/read-monitoring.mjs", address, clientToken.token_file], deadline,
    );
    expect(exitCode, stderr).toBe(0);
    const lines = stdout.trim().split("\n").map(line => {
      const row: unknown = JSON.parse(line);
      if (!record(row)) throw new Error("invalid monitoring example output");
      return row;
    });
    expect(lines[0]).toMatchObject({ started_at_ms: start });
    const pages = lines.filter(row => "samples" in row);
    const sizes = pages.filter(row => row.id === "api").map(row => {
      if (!Array.isArray(row.samples)) throw new Error("invalid history samples");
      return row.samples.length;
    });
    expect(sizes).toEqual([50, 2]);
    expect(lines.at(-1)).toEqual(await read("/agents/web"));
    expect(pages.every(row => Number.isInteger(row.retained_since_ms))).toBe(true);
    expect((await read("/incidents", 403)).error.message).toContain("incidents");
    await read("/silences", 403);
    await read("/notifications", 403);
    await read("/automations", 403);
    const monitoringPaths = [
      "/api/v1", "/api/v1/readiness",
      ...endpoints.map((endpoint: { path: string }) => endpoint.path).filter((path: string) => !path.includes("/resources")),
    ];
    expect([...covered].sort()).toEqual(monitoringPaths.sort());
  });
  await checkServer(config, async (address) => {
    const headers = { authorization: "Bearer " + token };
    const read = readFrom(address, headers.authorization);
    const server = await read("/server");
    expect(server.started_at_ms).toBeGreaterThan(start);
    const { samples }: HistoryPage = await read(history);
    expect(samples).toContainEqual(expect.objectContaining({ duration_ms: 52, outcome: "up" }));
    using db = openServerDatabase(dbPath);
    db.run("DROP TABLE agent_contacts");
    const page = await request(address, "/reporting/agents", admin);
    expect(page.status).toBe(503);
    expect(page.body.trim()).toBe("agent contacts unavailable");
    const failure = await request(address, "/api/v1/agents", { headers });
    expect(failure.status).toBe(503);
    validate(spec.components.responses.unavailable.content["application/json"].schema, JSON.parse(failure.body));
    expect((await request(address, "/api/v1/status?view=bad", { headers })).status).toBe(400);
    expect((await request(address, "/api/v1/status?view=summary", { headers })).status).toBe(503);
    const statusFailure = await request(address, "/api/v1/status", { headers });
    expect(statusFailure.status).toBe(503);
    validate(spec.components.responses.unavailable.content["application/json"].schema, JSON.parse(statusFailure.body));
  });
}, 2 * testTimeoutMs);

it.each([true, false])("returns empty collections without a database with dry_run=%s", async (dry_run) => {
  await using fixture = await temporaryDirectory();
  const config = await writeConfig(fixture.path, { auth: "none", actions: { dry_run } });
  await checkServer(config, async (address) => {
    for (const name of ["checks", "sources"]) {
      const result = await request(address, "/api/v1/" + name);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({ [name]: [] });
    }
    const agents = await request(address, "/api/v1/agents");
    expect(agents.status).toBe(200);
    expect(JSON.parse(agents.body)).toEqual({ captured_at_ms: expect.any(Number), agents: [] });
    expect(JSON.parse((await request(address, "/api/v1/incidents")).body)).toEqual({ incidents: [], next_cursor: null });
    expect(JSON.parse((await request(address, "/api/v1/silences")).body)).toEqual({ silences: [] });
    expect(JSON.parse((await request(address, "/api/v1/notifications")).body)).toEqual({ dry_run, notifications: [], next_cursor: null });
    expect((await request(address, "/incidents")).body.includes("Dry-run mode")).toBe(dry_run);
    expect(JSON.parse((await request(address, "/api/v1/automations")).body)).toEqual({ automations: [], next_cursor: null });
    const statusRes = await request(address, "/api/v1/status");
    expect(statusRes.status).toBe(200);
    const statusBody = JSON.parse(statusRes.body);
    validate(spec.paths["/api/v1/status"].get.responses["200"].content["application/json"].schema, statusBody);
    expect(statusBody.checks).toEqual([]);
    expect(statusBody.agents).toEqual([]);
    expect(statusBody.captured_at_ms).toBeGreaterThanOrEqual(statusBody.server.started_at_ms);
    const { endpoints } = await readFrom(address)("");
    expect(endpoints).toHaveLength(operations.length - 2);
    expect(endpoints).not.toContainEqual(expect.objectContaining({ access: "admin" }));
    const forbidden = await request(address, "/api/v1/server", { headers: { host: "example.com" } });
    expect(forbidden.status).toBe(403);
    validate(spec.components.responses.forbidden.content["application/json"].schema, JSON.parse(forbidden.body));
  });
}, testTimeoutMs);
