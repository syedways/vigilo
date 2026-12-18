import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempDisposable, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkServer, fixturePrefix, request, runVigilo, writeConfig } from "./fixtures";
import { operations, spec, validate } from "./openapi";

async function waitFor<T>(fn: () => Promise<T | undefined>, label: string, attempts = 80, delayMs = 100): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    const value = await fn();
    if (value !== undefined) return value;
    await Bun.sleep(delayMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}

it("tracks incidents across flapping, restart, recovery, dependencies, silences, and scopes", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const incidentReader = randomBytes(32).toString("hex");
  const monitorReader = randomBytes(32).toString("hex");
  const actionReader = randomBytes(32).toString("hex");
  await Bun.write(join(dir, "inc"), incidentReader);
  await Bun.write(join(dir, "mon"), monitorReader);
  await Bun.write(join(dir, "actions"), actionReader);
  await Bun.write(join(dir, "admin"), "admin-password");

  const scripts: Record<string, { queue: number[]; fallback: number; hits: number }> = {
    "/gw": { queue: [], fallback: 200, hits: 0 },
    "/api": { queue: [503, 503, 200], fallback: 200, hits: 0 },
    "/child": { queue: [], fallback: 200, hits: 0 },
  };
  using target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const entry = scripts[new URL(req.url).pathname];
      if (!entry) return new Response("not found", { status: 404 });
      entry.hits++;
      const status = entry.queue.length > 0 ? entry.queue.shift()! : entry.fallback;
      return new Response(status === 200 ? "ok" : "fail", { status });
    },
  });
  const baseUrl = `http://127.0.0.1:${target.port}`;
  const dbPath = join(dir, "state.db");
  const makeConfig = (apiName: string, withChecks = true) => ({
    storage: { path: dbPath },
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: {
      inc: { token_file: join(dir, "inc"), scopes: ["incidents"] },
      mon: { token_file: join(dir, "mon"), scopes: ["monitoring"] },
      actions: { token_file: join(dir, "actions"), scopes: ["actions"] },
    },
    incidents: { failure_threshold: 3, recovery_threshold: 2 },
    checks: withChecks ? {
      gw: { url: `${baseUrl}/gw`, interval: "1s", failure_threshold: 1, recovery_threshold: 1 },
      api: { url: `${baseUrl}/api`, name: apiName, group: "core", interval: "1s" },
      child: {
        url: `${baseUrl}/child`,
        group: "apps",
        interval: "1s",
        failure_threshold: 1,
        recovery_threshold: 1,
        depends_on: ["gw"],
      },
    } : {},
    silences: withChecks ? {
      active_child: {
        starts_at: "2020-01-01T00:00:00Z",
        ends_at: "2099-01-01T00:00:00Z",
        groups: ["apps"],
        reason: "Planned window",
      },
      past: {
        ends_at: "2020-01-01T00:00:00Z",
        checks: ["api"],
        reason: "Retired window",
      },
    } : {},
  });

  const configPath = await writeConfig(dir, makeConfig("Original API"));
  const incAuth = { headers: { authorization: "Bearer " + incidentReader } };
  const monAuth = { headers: { authorization: "Bearer " + monitorReader } };
  const actionsAuth = { headers: { authorization: "Bearer " + actionReader } };
  const adminAuth = { headers: { authorization: "Basic " + btoa("admin:admin-password") } };
  const covered = new Set<string>();

  async function readValidated(address: string, route: string, status = 200, headers = incAuth.headers) {
    const path = "/api/v1" + route;
    const url = new URL(path, address);
    const operation = operations.find(({ pattern }) => pattern.test(url.pathname))!;
    const res = await request(address, path, { headers });
    expect(res.status, route).toBe(status);
    const response = operation.get.responses[status];
    const resolved = response.$ref ? spec.components.responses[response.$ref.split("/").pop()] : response;
    const body = JSON.parse(res.body);
    validate(resolved.content["application/json"].schema, body);
    if (status === 200) covered.add(operation.path);
    return body;
  }

  let firstIncidentId = 0;
  await checkServer(configPath, "SIGTERM", async (address) => {
    // 1. Flapping: 2 failures then 1 success returns api to unknown without opening an incident.
    await waitFor(async () => {
      if (scripts["/api"].hits < 3) return undefined;
      const body = await readValidated(address, "/checks/api/incident");
      return body.state === "unknown" && body.last_transition_at_ms !== null ? body : undefined;
    }, "flapping clear to unknown");
    expect((await readValidated(address, "/incidents")).incidents).toEqual([]);

    // 2. Scope checks: monitoring reader is forbidden on incident routes; actions on both; admin on all.
    expect((await request(address, "/api/v1/checks", monAuth)).status).toBe(200);
    await readValidated(address, "/incidents", 403, monAuth.headers);
    await readValidated(address, "/silences", 403, monAuth.headers);
    await readValidated(address, "/incidents", 403, actionsAuth.headers);
    expect((await request(address, "/api/v1/checks", actionsAuth)).status).toBe(403);
    expect((await request(address, "/api/v1/checks", incAuth)).status).toBe(403);
    expect((await request(address, "/api/v1/incidents", adminAuth)).status).toBe(200);

    // 3. Three failures open incident #1.
    scripts["/api"].fallback = 503;
    const firing = await waitFor(async () => {
      const body = await readValidated(address, "/checks/api/incident");
      return body.state === "firing" ? body : undefined;
    }, "incident 1 firing");
    firstIncidentId = firing.incident_id;
    expect(firstIncidentId).toBe(1);

    const list = await readValidated(address, "/incidents?state=firing&check=api&limit=10");
    expect(list.incidents).toHaveLength(1);
    expect(list.incidents[0].check_name).toBe("Original API");
    const single = await readValidated(address, `/incidents/${firstIncidentId}`);
    expect(single.reason).toBe("unexpected_response");
    expect(single.status_code).toBe(503);
    const transitions = await readValidated(address, `/incidents/${firstIncidentId}/transitions?limit=10`);
    expect(transitions.transitions).toHaveLength(1);
    expect(transitions.transitions[0].from_state).toBe("pending");
    expect(transitions.transitions[0].to_state).toBe("firing");

    const silences = await readValidated(address, "/silences");
    expect(silences.silences.map((s: { id: string; active: boolean; expired: boolean }) => ({
      id: s.id,
      active: s.active,
      expired: s.expired,
    }))).toEqual([
      { id: "active_child", active: true, expired: false },
      { id: "past", active: false, expired: true },
    ]);

    const html = await request(address, "/incidents", adminAuth);
    expect(html.status).toBe(200);
    expect(html.body).toContain("Original API");
    expect(html.body).toContain("Firing");
    expect(html.body).toContain("Planned window");
    expect(html.body).toContain("Retired window");

    await readValidated(address, "/incidents/0", 400);
    await readValidated(address, "/incidents/999", 404);
    await readValidated(address, "/incidents/999/transitions", 404);
    await readValidated(address, "/incidents?state=bogus", 400);
    await readValidated(address, "/checks/missing/incident", 404);
  }, 25_000);

  // 4. Restart with renamed display label while firing -> preserves incident #1, recovers on 2 successes, 2nd outage opens #2.
  await writeConfig(dir, makeConfig("Renamed API"));
  scripts["/api"].queue = [503];
  scripts["/api"].fallback = 200;
  const hitsBeforeRestart = scripts["/api"].hits;
  await checkServer(configPath, "SIGTERM", async (address) => {
    await waitFor(
      async () => (scripts["/api"].hits > hitsBeforeRestart ? true : undefined),
      "first post-restart failure",
    );
    const persisted = await readValidated(address, `/incidents/${firstIncidentId}`);
    expect(persisted.state).toBe("firing");
    expect(persisted.check_name).toBe("Renamed API");
    expect((await readValidated(address, "/incidents")).incidents).toHaveLength(1);

    const recovered = await waitFor(async () => {
      const body = await readValidated(address, `/incidents/${firstIncidentId}`);
      return body.state === "recovered" ? body : undefined;
    }, "incident 1 recovery");
    expect(recovered.recovered_at_ms).toBeNumber();
    expect(recovered.consecutive_failures).toBe(0);
    expect(recovered.consecutive_successes).toBe(2);
    const timeline = `/incidents/${firstIncidentId}/transitions?limit=1`;
    const recovery = await readValidated(address, timeline);
    expect(recovery.transitions.map((t: { to_state: string }) => t.to_state)).toEqual(["recovered"]);
    expect(recovery.next_cursor).toBeString();
    const opening = await readValidated(address, `${timeline}&cursor=${recovery.next_cursor}`);
    expect(opening.transitions.map((t: { to_state: string }) => t.to_state)).toEqual(["firing"]);
    expect(opening.next_cursor).toBeNull();

    // Subsequent success must not repeat recovery transition or alter recovered counters.
    const hitsAtRecovery = scripts["/api"].hits;
    await waitFor(async () => (scripts["/api"].hits > hitsAtRecovery ? true : undefined), "extra healthy sample");
    expect((await readValidated(address, `/incidents/${firstIncidentId}/transitions`)).transitions).toHaveLength(2);
    const stabilized = await readValidated(address, `/incidents/${firstIncidentId}`);
    expect(stabilized.consecutive_failures).toBe(0);
    expect(stabilized.consecutive_successes).toBe(2);

    // Second outage opens distinct incident #2 without altering recovered incident #1 counters.
    scripts["/api"].fallback = 503;
    const second = await waitFor(async () => {
      const body = await readValidated(address, "/checks/api/incident");
      return body.state === "firing" && body.incident_id > firstIncidentId ? body : undefined;
    }, "second outage incident");
    expect(second.incident_id).toBe(2);
    const firstAfterSecond = await readValidated(address, `/incidents/${firstIncidentId}`);
    expect(firstAfterSecond.consecutive_failures).toBe(0);
    expect(firstAfterSecond.consecutive_successes).toBe(2);
    expect(firstAfterSecond.last_success_at_ms).toBe(recovered.last_success_at_ms);
    const newest = await readValidated(address, "/incidents?limit=1");
    expect(newest.incidents.map((i: { id: number }) => i.id)).toEqual([second.incident_id]);
    expect(newest.next_cursor).toBeString();
    const older = await readValidated(address, `/incidents?limit=1&cursor=${newest.next_cursor}`);
    expect(older.incidents.map((i: { id: number }) => i.id)).toEqual([firstIncidentId]);
    expect(older.next_cursor).toBeNull();
    await readValidated(address, `/incidents/${second.incident_id}/transitions?cursor=${recovery.next_cursor}`, 400);
    await readValidated(address, `/incidents?cursor=${recovery.next_cursor}`, 400);
    // A check named "incidents" can issue this history cursor.
    const historyCursor = Buffer.from("incidents:2").toString("hex");
    await readValidated(address, `/incidents?cursor=${historyCursor}`, 400);

    // 5. Dependency suppression + maintenance silence still preserve raw check_results history.
    scripts["/gw"].fallback = 503;
    await waitFor(async () => {
      const body = await readValidated(address, "/checks/gw/incident");
      return body.state === "firing" ? body : undefined;
    }, "upstream gw firing");

    const hitsChildBefore = scripts["/child"].hits;
    scripts["/child"].fallback = 503;
    const childIncident = await waitFor(async () => {
      if (scripts["/child"].hits <= hitsChildBefore) return undefined;
      const body = await readValidated(address, "/checks/child/incident");
      return body.state === "firing" ? body : undefined;
    }, "child suppressed firing");
    expect(childIncident.suppressed_by).toBe("gw");
    expect(childIncident.silenced_by).toBe("active_child");
    const childHistory = JSON.parse((await request(address, "/api/v1/checks/child/history", monAuth)).body);
    expect(childHistory.samples[0].outcome).toBe("down");

    const incidentPaths = Object.keys(spec.paths).filter(
      (path) => path.includes("/incidents") || path.includes("/silences") || path.endsWith("/incident"),
    );
    expect([...covered].sort()).toEqual(incidentPaths.sort());
  }, 30_000);

  // 6. Removing all checks keeps persisted incident history and UI available.
  await writeConfig(dir, makeConfig("Renamed API", false));
  await checkServer(configPath, "SIGTERM", async (address) => {
    expect(JSON.parse((await request(address, "/api/v1/checks", monAuth)).body).checks).toEqual([]);
    await readValidated(address, "/checks/api/incident", 404);
    const persistedList = await readValidated(address, "/incidents");
    expect(persistedList.incidents.some((i: { id: number }) => i.id === firstIncidentId)).toBe(true);
    expect(persistedList.incidents.some((i: { id: number; state: string }) => i.id === 2 && i.state === "firing")).toBe(true);
    await readValidated(address, `/incidents/${firstIncidentId}`);
    await readValidated(address, `/incidents/${firstIncidentId}/transitions`);
    const html = await request(address, "/incidents", adminAuth);
    expect(html.status).toBe(200);
    expect(html.body).toContain("api");
    expect(html.body).toContain("Firing");
  });

  // Invalid storage paths fail startup instead of hiding persisted storage errors.
  await Bun.write(join(dir, "not-a-dir"), "");
  const invalidStorageConfig = await writeConfig(dir, {
    auth: "none",
    storage: { path: join(dir, "not-a-dir", "state.db") },
  });
  const invalid = runVigilo(["server", invalidStorageConfig], 1);
  expect(invalid.stderr).toContain("inspect server database");
}, 40_000);

it("rotates and revokes reader credentials over SIGHUP without interrupting other clients", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const tokPrimary = randomBytes(32).toString("hex");
  const tokPrevious = randomBytes(32).toString("hex");
  const tokRevoked = randomBytes(32).toString("hex");
  const tokSteady = randomBytes(32).toString("hex");
  await Bun.write(join(dir, "rot_cur"), tokPrimary);
  await Bun.write(join(dir, "rot_prev"), tokPrevious);
  await Bun.write(join(dir, "revoked_tok"), tokRevoked);
  await Bun.write(join(dir, "steady"), tokSteady);
  await Bun.write(join(dir, "admin"), "admin-password");

  const writeReadersConfig = (withPrevious: boolean, revokeCandidate: boolean, maintenance = false) => writeConfig(dir, {
    silences: maintenance ? { upgrade: { ends_at: "2099-01-01T00:00:00Z" } } : {},
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: {
      rotating: withPrevious
        ? { token_file: join(dir, "rot_cur"), previous_token_file: join(dir, "rot_prev"), scopes: ["incidents"] }
        : { token_file: join(dir, "rot_cur"), scopes: ["incidents"] },
      candidate: { token_file: join(dir, "revoked_tok"), scopes: ["incidents"], revoked: revokeCandidate },
      steady: { token_file: join(dir, "steady"), scopes: ["monitoring"] },
    },
  });

  const configPath = await writeReadersConfig(true, false);
  await checkServer(configPath, "SIGTERM", async (address, reload) => {
    const getStatus = (path: string, token: string) =>
      request(address, path, { headers: { authorization: "Bearer " + token } }).then((r) => r.status);

    expect(await getStatus("/api/v1/incidents", tokPrimary)).toBe(200);
    expect(await getStatus("/api/v1/incidents", tokPrevious)).toBe(200);
    expect(await getStatus("/api/v1/incidents", tokRevoked)).toBe(200);
    expect(await getStatus("/api/v1/server", tokSteady)).toBe(200);

    // Retire previous token and revoke candidate (removing candidate's token file) via SIGHUP.
    const silences = async () => JSON.parse((await request(address, "/api/v1/silences", {
      headers: { authorization: "Bearer " + tokPrimary },
    })).body).silences;
    expect(await silences()).toEqual([]);
    await writeReadersConfig(false, true, true);
    await rm(join(dir, "revoked_tok"));
    reload();

    await waitFor(async () => {
      const prev = await getStatus("/api/v1/incidents", tokPrevious);
      const rev = await getStatus("/api/v1/incidents", tokRevoked);
      return prev === 401 && rev === 401 ? true : undefined;
    }, "SIGHUP rotation and revocation");

    expect(await getStatus("/api/v1/incidents", tokPrimary)).toBe(200);
    expect(await getStatus("/api/v1/server", tokSteady)).toBe(200);

    expect(await silences()).toMatchObject([{ id: "upgrade", active: true }]);

    // Invalid reload keeps last good credentials active.
    await Bun.write(configPath, "[server]\ninvalid = true\n");
    reload();
    await Bun.sleep(150);
    expect(await getStatus("/api/v1/incidents", tokPrimary)).toBe(200);
    expect(await getStatus("/api/v1/server", tokSteady)).toBe(200);
    expect(await silences()).toMatchObject([{ id: "upgrade", active: true }]);
  }, 12_000);
}, 15_000);
