import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  checkServer, getJson, reporter, request, runVigilo, temporaryDirectory, testTimeoutMs, waitUntil, writeConfig,
} from "./fixtures";
import { bool, list, shape, text } from "../web/guards";
import { reader, spec } from "./openapi";

it("tracks incidents across flapping, restart, recovery, dependencies, silences, and scopes", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const incidentReader = randomBytes(32).toString("hex");
  const monitorReader = randomBytes(32).toString("hex");
  const actionReader = randomBytes(32).toString("hex");
  await Bun.write(join(dir, "inc"), incidentReader);
  await Bun.write(join(dir, "mon"), monitorReader);
  await Bun.write(join(dir, "actions"), actionReader);
  await Bun.write(join(dir, "admin"), "admin-password");

  const { sources, check, report } = await reporter(dir);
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
    sources,
    checks: withChecks ? {
      gw: { ...check, failure_threshold: 1, recovery_threshold: 1 },
      api: { ...check, name: apiName, group: "core" },
      child: { ...check, group: "apps", failure_threshold: 1, recovery_threshold: 1, depends_on: ["gw"] },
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
  const { covered, read: readValidated } = reader(incAuth.headers.authorization);

  let firstIncidentId = 0;
  let checkpoint = 0;
  await checkServer(configPath, async (address) => {
    const feed = "/incidents/export";
    expect(await readValidated(address, feed)).toEqual({ transitions: [], next_after: 0 });
    await readValidated(address, feed, 403, monAuth.headers);
    await readValidated(address, feed, 403, actionsAuth.headers);
    for (const query of ["after=-1", "after=01", "after=1&after=2", "limit=0", "limit=101", "cursor=1"]) {
      await readValidated(address, feed + "?" + query, 400);
    }
    await report(address, "api", "failure", "failure");
    expect((await readValidated(address, "/checks/api/incident")).state).toBe("pending");
    await report(address, "api", "success");
    const cleared = await readValidated(address, "/checks/api/incident");
    expect(cleared.state).toBe("unknown");
    expect(cleared.last_transition_at_ms).toBeNumber();
    expect((await readValidated(address, "/incidents")).incidents).toEqual([]);

    // Scope checks: monitoring reader is forbidden on incident routes; actions on both; admin on all.
    expect((await request(address, "/api/v1/checks", monAuth)).status).toBe(200);
    await readValidated(address, "/incidents", 403, monAuth.headers);
    await readValidated(address, "/silences", 403, monAuth.headers);
    await readValidated(address, "/incidents", 403, actionsAuth.headers);
    expect((await request(address, "/api/v1/checks", actionsAuth)).status).toBe(403);
    expect((await request(address, "/api/v1/checks", incAuth)).status).toBe(403);
    expect((await request(address, "/api/v1/incidents", adminAuth)).status).toBe(200);

    const pendingPage = await readValidated(address, feed + "?limit=1");
    expect(pendingPage.transitions).toMatchObject([{ to_state: "pending", incident_id: null }]);
    expect(pendingPage.next_after).toBe(pendingPage.transitions[0].id);

    // Three failures open incident #1.
    await report(address, "api", "failure", "failure", "failure");
    const firing = await readValidated(address, "/checks/api/incident");
    expect(firing.state).toBe("firing");
    firstIncidentId = firing.incident_id;
    expect(firstIncidentId).toBe(1);

    const list = await readValidated(address, "/incidents?state=firing&check=api&limit=10");
    expect(list.incidents).toHaveLength(1);
    expect(list.incidents[0].check_name).toBe("Original API");
    const single = await readValidated(address, `/incidents/${firstIncidentId}`);
    expect(single.reason).toBe("job_failed");
    expect(single.status_code).toBeNull();
    const transitions = await readValidated(address, `/incidents/${firstIncidentId}/transitions?limit=10`);
    expect(transitions.transitions).toHaveLength(1);
    expect(transitions.transitions[0].from_state).toBe("pending");
    expect(transitions.transitions[0].to_state).toBe("firing");
    expect(await readValidated(address, feed + "?after=0&limit=1")).toEqual(pendingPage);
    const rest = await readValidated(address, feed + "?after=" + pendingPage.next_after);
    expect(rest.transitions.map((row: { to_state: string }) => row.to_state)).toEqual(["unknown", "pending", "firing"]);
    checkpoint = rest.next_after;
    expect(checkpoint).toBe(transitions.transitions[0].id);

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
    expect(html.body).toMatch(/>Open incidents<\/h2>.*?>Original API<\/strong> <small>api · Source runner<\/small>/s);
    expect(html.body).toContain("href='/incidents' hidden>Clear filters");
    expect(html.body).toContain(`href='/incidents/${firstIncidentId}'>#${firstIncidentId}</a>`);
    const detail = await request(address, `/incidents/${firstIncidentId}`, adminAuth);
    expect(detail.status).toBe(200);
    expect(detail.body).toContain("href='/checks/api'>Check");
    expect(detail.body).toContain("href='/reporting/sources?source=runner'>runner</a>");
    const missing = await request(address, "/incidents?check=ap", adminAuth);
    expect(missing.status).toBe(200);
    expect(missing.body).toContain("value='ap'");
    expect(missing.body).toContain("href='/incidents'>Clear filters");
    expect(missing.body).toContain("No incidents match the active filters.");
    expect(missing.body).not.toContain("Original API");
    expect(html.body).toContain("Planned window");
    expect(html.body).toContain("Retired window");

    await readValidated(address, "/incidents/0", 400);
    await readValidated(address, "/incidents/999", 404);
    await readValidated(address, "/incidents/999/transitions", 404);
    await readValidated(address, "/incidents?state=bogus", 400);
    await readValidated(address, "/checks/missing/incident", 404);
  }, { timeout: 25_000 });

  // Restart with renamed display label while firing -> preserves incident #1, recovers on 2 successes, 2nd outage opens #2.
  await writeConfig(dir, makeConfig("Renamed API"));
  await checkServer(configPath, async (address) => {
    await report(address, "api", "failure");
    const persisted = await readValidated(address, `/incidents/${firstIncidentId}`);
    expect(persisted.state).toBe("firing");
    expect(persisted.check_name).toBe("Renamed API");
    expect((await readValidated(address, "/incidents")).incidents).toHaveLength(1);

    await report(address, "api", "success");
    expect((await readValidated(address, `/incidents/${firstIncidentId}`)).state).toBe("firing");
    const recovering = await request(address, "/checks/api", adminAuth);
    expect(recovering.body).toContain("Open #1 · Recovery 1 / 2");
    expect(recovering.body).toContain("Last failure · Job failed");
    expect((await request(address, "/checks", adminAuth)).body).toContain("href='/incidents/1'>Open #1");
    await report(address, "api", "success");
    expect((await request(address, "/checks/api", adminAuth)).body).not.toContain("Open #1");
    const recovered = await readValidated(address, `/incidents/${firstIncidentId}`);
    expect(recovered.state).toBe("recovered");
    expect(recovered.recovered_at_ms).toBeNumber();
    expect(recovered.consecutive_failures).toBe(0);
    expect(recovered.consecutive_successes).toBe(2);
    const timeline = `/incidents/${firstIncidentId}/transitions?limit=1`;
    const recovery = await readValidated(address, timeline);
    expect(recovery.transitions.map((t: { to_state: string }) => t.to_state)).toEqual(["recovered"]);
    expect(recovery.next_cursor).toBeString();
    const changes = await readValidated(address, "/incidents/export?after=" + checkpoint);
    expect(changes.transitions).toEqual(recovery.transitions);
    expect(await readValidated(address, "/incidents/export?after=" + changes.next_after))
      .toEqual({ transitions: [], next_after: changes.next_after });
    const opening = await readValidated(address, `${timeline}&cursor=${recovery.next_cursor}`);
    expect(opening.transitions.map((t: { to_state: string }) => t.to_state)).toEqual(["firing"]);
    expect(opening.next_cursor).toBeNull();

    // Subsequent success must not repeat recovery transition or alter recovered counters.
    await report(address, "api", "success");
    expect((await readValidated(address, `/incidents/${firstIncidentId}/transitions`)).transitions).toHaveLength(2);
    const stabilized = await readValidated(address, `/incidents/${firstIncidentId}`);
    expect(stabilized.consecutive_failures).toBe(0);
    expect(stabilized.consecutive_successes).toBe(2);

    // Second outage opens distinct incident #2 without altering recovered incident #1 counters.
    await report(address, "api", "failure", "failure", "failure");
    const second = await readValidated(address, "/checks/api/incident");
    expect(second.state).toBe("firing");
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
    const historyCursor = Buffer.from("history:incidents:2").toString("hex");
    await readValidated(address, `/incidents?cursor=${historyCursor}`, 400);

    // Dependency suppression + maintenance silence still preserve raw check_results history.
    await report(address, "gw", "failure");
    expect((await readValidated(address, "/checks/gw/incident")).state).toBe("firing");
    await report(address, "child", "failure");
    const childIncident = await readValidated(address, "/checks/child/incident");
    expect(childIncident.state).toBe("firing");
    expect(childIncident.suppressed_by).toBe("gw");
    expect(childIncident.silenced_by).toBe("active_child");
    const childDetail = await request(address, "/incidents/" + childIncident.incident_id, adminAuth);
    expect(childDetail.body).toContain("Maintenance now · active_child");
    expect(childDetail.body).toContain("Silenced then by active_child");
    const childHistory = await request(address, "/api/v1/checks/child/history", monAuth);
    expect(JSON.parse(childHistory.body)).toHaveProperty("samples[0].outcome", "down");

    const incidentPaths = Object.keys(spec.paths).filter(
      (path) => path.includes("/incidents") || path.includes("/silences") || path.endsWith("/incident"),
    );
    expect([...covered].sort()).toEqual(incidentPaths.sort());
  }, { timeout: 30_000 });

  // Removing all checks keeps persisted incident history and UI available.
  await writeConfig(dir, makeConfig("Renamed API", false));
  await checkServer(configPath, async (address) => {
    expect(JSON.parse((await request(address, "/api/v1/checks", monAuth)).body)).toHaveProperty("checks", []);
    await readValidated(address, "/checks/api/incident", 404);
    const persistedList = await readValidated(address, "/incidents");
    expect(persistedList.incidents.some((i: { id: number }) => i.id === firstIncidentId)).toBe(true);
    expect(persistedList.incidents.some((i: { id: number; state: string }) => i.id === 2 && i.state === "firing")).toBe(true);
    await readValidated(address, `/incidents/${firstIncidentId}`);
    await readValidated(address, `/incidents/${firstIncidentId}/transitions`);
    const html = await request(address, "/incidents", adminAuth);
    expect(html.status).toBe(200);
    const [open, recovered] = html.body.split(">Recovered incidents</h2>");
    expect(open).toMatch(/>Open incidents<\/h2>.*?>#2<\/a>.*?>api<\/strong> <small>Source runner<\/small>/s);
    expect(recovered).toContain("data-field='recovered'>Recovered <time");
    expect(recovered).toContain(">#1</a>");
    const removed = await request(address, "/incidents/1", adminAuth);
    expect(removed.body).toContain("Removed check <code>api</code>");
    expect(removed.body).not.toContain("href='/checks/api'");
  });

  // Invalid storage paths fail startup instead of hiding persisted storage errors.
  await Bun.write(join(dir, "not-a-dir"), "");
  const invalidStorageConfig = await writeConfig(dir, {
    auth: "none",
    storage: { path: join(dir, "not-a-dir", "state.db") },
  });
  const invalid = runVigilo(["server", invalidStorageConfig], 1);
  expect(invalid.stderr).toContain("inspect server database");
}, 25_000 + 30_000 + 2 * testTimeoutMs);

it("rotates and revokes reader credentials over SIGHUP without interrupting other clients", async () => {
  await using fixture = await temporaryDirectory();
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

  const writeReadersConfig = (rotated: boolean) => writeConfig(dir, {
    silences: rotated ? { upgrade: { ends_at: "2099-01-01T00:00:00Z" } } : {},
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: {
      rotating: {
        token_file: join(dir, "rot_cur"), scopes: ["incidents"],
        ...(!rotated && { previous_token_file: join(dir, "rot_prev") }),
      },
      candidate: { token_file: join(dir, "revoked_tok"), scopes: ["incidents"], revoked: rotated },
      steady: { token_file: join(dir, "steady"), scopes: ["monitoring"] },
    },
  });

  const configPath = await writeReadersConfig(false);
  await checkServer(configPath, async (address, { reload, stderr }) => {
    const getStatus = (path: string, token: string) =>
      request(address, path, { headers: { authorization: "Bearer " + token } }).then((r) => r.status);

    expect(await getStatus("/api/v1/incidents", tokPrimary)).toBe(200);
    expect(await getStatus("/api/v1/incidents", tokPrevious)).toBe(200);
    expect(await getStatus("/api/v1/incidents", tokRevoked)).toBe(200);
    expect(await getStatus("/api/v1/server", tokSteady)).toBe(200);

    // Retire previous token and revoke candidate (removing candidate's token file) via SIGHUP.
    const isSilences = shape({ silences: list(shape({ id: text, active: bool })) });
    const silences = async () => (await getJson(address, "/api/v1/silences", isSilences, {
      headers: { authorization: "Bearer " + tokPrimary },
    })).silences;
    expect(await silences()).toEqual([]);
    await writeReadersConfig(true);
    await rm(join(dir, "revoked_tok"));
    reload();

    await waitUntil(async () => {
      const prev = await getStatus("/api/v1/incidents", tokPrevious);
      const rev = await getStatus("/api/v1/incidents", tokRevoked);
      return prev === 401 && rev === 401;
    }, "SIGHUP rotation and revocation");

    expect(await getStatus("/api/v1/incidents", tokPrimary)).toBe(200);
    expect(await getStatus("/api/v1/server", tokSteady)).toBe(200);

    expect(await silences()).toMatchObject([{ id: "upgrade", active: true }]);

    // Invalid reload keeps last good credentials active.
    await Bun.write(configPath, "[server]\ninvalid = true\n");
    reload();
    await waitUntil(() => stderr().includes("reload config:"), "invalid reload rejection");
    expect(await getStatus("/api/v1/incidents", tokPrimary)).toBe(200);
    expect(await getStatus("/api/v1/server", tokSteady)).toBe(200);
    expect(await silences()).toMatchObject([{ id: "upgrade", active: true }]);
  }, { timeout: 12_000 });
}, 15_000);
