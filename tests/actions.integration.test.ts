import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtempDisposable } from "node:fs/promises";
import { join } from "node:path";
import { reporter, waitFor, checkServer, fixturePrefix, request, writeConfig } from "./fixtures";
import { reader, spec } from "./openapi";

function localReceiver(fetch: (req: Request) => Response | Promise<Response>) {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
}

async function notifications(address: string) {
  return JSON.parse((await request(address, "/api/v1/notifications")).body).notifications;
}

async function waitForRecovery(address: string) {
  await waitFor(async () => {
    const { incidents } = JSON.parse((await request(address, "/api/v1/incidents?state=recovered")).body);
    return incidents[0];
  }, "incident recovery");
}

it("delivers opening, recovery, and failure-only automations once across restart and second outage", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const actionsToken = randomBytes(32).toString("hex");
  const incToken = randomBytes(32).toString("hex");
  const monToken = randomBytes(32).toString("hex");
  const ntfyTopic = "private-ntfy-topic-01";
  const hookSecret = "hook-bearer-secret-99";
  const wakeSecret = "wake-query-secret-42";
  const sensitiveBody = "sensitive-receiver-payload-do-not-store";

  await Bun.write(join(dir, "actions"), actionsToken);
  await Bun.write(join(dir, "inc"), incToken);
  await Bun.write(join(dir, "mon"), monToken);
  await Bun.write(join(dir, "admin"), "admin-password");
  await Bun.write(join(dir, "ntfy-topic"), ntfyTopic);
  await Bun.write(join(dir, "hook-secret"), hookSecret);
  await Bun.write(join(dir, "wake-secret"), wakeSecret);

  const { sources, check, report } = await reporter(dir);
  const ntfyEvents: { path: string; title: string | null; click: string | null; eventId: string | null; body: string }[] = [];
  const hookEvents: { auth: string | null; eventId: string | null; env: string | null; payload: Record<string, unknown> }[] = [];
  const automationEvents: { method: string; token: string | null; eventId: string | null }[] = [];

  using receiver = localReceiver(async (req) => {
    const u = new URL(req.url);
    if (u.pathname.startsWith("/ntfy/")) {
      ntfyEvents.push({
        path: u.pathname,
        title: req.headers.get("title"),
        click: req.headers.get("click"),
        eventId: req.headers.get("x-vigilo-event-id"),
        body: await req.text(),
      });
      return new Response(sensitiveBody, { status: 200 });
    }
    if (u.pathname === "/webhook") {
      hookEvents.push({
        auth: req.headers.get("authorization"),
        eventId: req.headers.get("x-vigilo-event-id"),
        env: req.headers.get("x-env"),
        payload: JSON.parse(await req.text()),
      });
      return new Response(sensitiveBody, { status: 200 });
    }
    if (u.pathname === "/wake") {
      automationEvents.push({
        method: req.method,
        token: u.searchParams.get("token"),
        eventId: req.headers.get("x-vigilo-event-id"),
      });
      return new Response(sensitiveBody, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const receiverUrl = `http://127.0.0.1:${receiver.port}`;
  const dbPath = join(dir, "state.db");
  const configPath = await writeConfig(dir, {
    storage: { path: dbPath },
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: {
      actions: { token_file: join(dir, "actions"), scopes: ["actions"] },
      inc: { token_file: join(dir, "inc"), scopes: ["incidents"] },
      mon: { token_file: join(dir, "mon"), scopes: ["monitoring"] },
    },
    actions: { max_attempts: 3, initial_backoff: "100ms", max_backoff: "500ms", timeout: "2s" },
    incidents: { failure_threshold: 3, recovery_threshold: 2 },
    notifications: {
      ntfy: {
        kind: "ntfy",
        base_url: `${receiverUrl}/ntfy`,
        topic_file: join(dir, "ntfy-topic"),
        priority: 4,
        click_url: "https://monitor.example.test/",
      },
      hook: {
        kind: "webhook",
        url: `${receiverUrl}/webhook`,
        method: "POST",
        checks: ["api"],
        headers: { "x-env": "test" },
        header_secrets: { authorization: { value_file: join(dir, "hook-secret"), prefix: "Bearer " } },
      },
    },
    automations: {
      wake: {
        kind: "http_get",
        checks: ["api"],
        url: `${receiverUrl}/wake`,
        query_secrets: { token: { value_file: join(dir, "wake-secret") } },
      },
    },
    sources,
    checks: { api: { ...check, name: "Primary API" } },
  });

  const actionsAuth = { headers: { authorization: "Bearer " + actionsToken } };
  const incAuth = { headers: { authorization: "Bearer " + incToken } };
  const monAuth = { headers: { authorization: "Bearer " + monToken } };
  const adminAuth = { headers: { authorization: "Basic " + btoa("admin:admin-password") } };
  const { covered, responseFor: readValidated } = reader(actionsAuth.headers.authorization);

  async function waitForOpening(address: string, incident: number) {
    await waitFor(async () => {
      const { body: { notifications } } = await readValidated(address, "/notifications?incident=" + incident);
      const { body: { automations } } = await readValidated(address, "/automations?incident=" + incident);
      const sent = notifications.length === 2 && notifications.every((n: { status: string }) => n.status === "sent");
      return sent && automations.length === 1 && automations[0].status === "succeeded" ? true : undefined;
    }, `opening actions for incident ${incident}`);
  }

  // First run: flapping (0 sends) -> 3 failures open incident 1 + 1 ntfy + 1 hook + 1 GET automation.
  await checkServer(configPath, "SIGTERM", async (address) => {
    await report(address, "api", "failure", "failure", "success");
    expect((await readValidated(address, "/notifications")).body.notifications).toEqual([]);
    await report(address, "api", "failure", "failure", "failure");
    await waitForOpening(address, 1);

    expect(ntfyEvents.length).toBe(1);
    expect(ntfyEvents[0].path).toBe(`/ntfy/${ntfyTopic}`);
    expect(ntfyEvents[0].title).toBe("[FIRING] Primary API");
    expect(ntfyEvents[0].click).toBe("https://monitor.example.test/incidents?incident=1");
    expect(ntfyEvents[0].eventId).toBe("incident:1:open:ntfy");

    expect(hookEvents.length).toBe(1);
    expect(hookEvents[0].auth).toBe(`Bearer ${hookSecret}`);
    expect(hookEvents[0].env).toBe("test");
    expect(hookEvents[0].eventId).toBe("incident:1:open:hook");
    expect((hookEvents[0].payload.incident as { state: string }).state).toBe("firing");

    expect(automationEvents.length).toBe(1);
    expect(automationEvents[0].method).toBe("GET");
    expect(automationEvents[0].token).toBe(wakeSecret);
    expect(automationEvents[0].eventId).toBe("automation:1:wake");

    // Scope matrix & OpenAPI coverage.
    const summary = await readValidated(address, "/action-summaries?incidents=42,1");
    expect(summary.body.dry_run).toBe(false);
    const [unknown, opening] = summary.body.summaries;
    expect(unknown.incident_id).toBe(42);
    expect(Object.values(unknown.counts).every(n => n === 0)).toBe(true);
    expect(opening.incident_id).toBe(1);
    expect(opening.counts.sent).toBe(2);
    expect(opening.counts.automation_succeeded).toBe(1);
    const ids = Array.from({ length: 200 }, (_, i) => i + 1).join(",");
    expect((await readValidated(address, "/action-summaries?incidents=" + ids)).body.summaries).toHaveLength(200);
    for (const invalid of ["", "0", "-1", "01", "1,1", "1,", "1&incidents=2", "1&other=2", ids + ",201"]) {
      await readValidated(address, "/action-summaries?incidents=" + invalid, 400);
    }
    await readValidated(address, "/action-summaries", 403, incAuth.headers);
    await readValidated(address, "/action-summaries", 403, monAuth.headers);
    const filteredHtml = await request(address, "/incidents?check=api&state=firing", adminAuth);
    expect(filteredHtml.body).toContain("2 sent, 1 automation ok");
    expect(filteredHtml.body).toContain("/assets/incidents.js?v=");
    expect(filteredHtml.body).not.toContain("/assets/app.js");
    expect((await request(address, "/incidents?check=other", adminAuth)).body).toContain("No incidents recorded.");
    expect((await request(address, "/assets/incidents.js", actionsAuth)).status).toBe(401);
    await readValidated(address, "/notifications/1");
    await readValidated(address, "/notifications/1/attempts");
    const execution = await readValidated(address, "/automations/1");
    expect(execution.body.automation).toBe("wake");
    const matching = await readValidated(address, "/automations?automation=wake");
    expect(matching.body.automations).toEqual([execution.body]);
    const other = await readValidated(address, "/automations?automation=other");
    expect(other.body.automations).toEqual([]);
    await readValidated(address, "/notifications", 403, incAuth.headers);
    await readValidated(address, "/automations", 403, incAuth.headers);
    await readValidated(address, "/notifications", 403, monAuth.headers);
    await readValidated(address, "/automations", 403, monAuth.headers);
    expect((await request(address, "/api/v1/incidents", actionsAuth)).status).toBe(403);
    expect((await request(address, "/api/v1/notifications", adminAuth)).status).toBe(200);

    const actionPaths = Object.keys(spec.paths).filter(
      (path) => path.includes("/action-summaries") || path.includes("/notifications") || path.includes("/automations"),
    );
    expect([...covered].sort()).toEqual(actionPaths.sort());

    // HTML /incidents renders action history without secrets.
    const html = await request(address, "/incidents", adminAuth);
    expect(html.status).toBe(200);
    expect(html.body).toContain("Notifications and automations");
    expect(html.body).toContain("<h2>#1</h2>");
    expect(html.body).toContain("<h3>Notifications</h3>");
    expect(html.body).toContain("<h3>Automations</h3>");
    for (const secretText of [ntfyTopic, hookSecret, wakeSecret, sensitiveBody]) {
      expect(html.body).not.toContain(secretText);
    }
  }, 30_000);

  // Restart while firing -> more failures do not duplicate open/automation -> 2 successes recover -> 2nd outage re-arms automation.
  await checkServer(configPath, "SIGTERM", async (address) => {
    await report(address, "api", "failure");
    expect((await readValidated(address, "/notifications")).body.notifications).toHaveLength(2);
    expect(ntfyEvents.length).toBe(1);
    expect(hookEvents.length).toBe(1);
    expect(automationEvents.length).toBe(1);

    await report(address, "api", "success", "success");
    await waitFor(async () => {
      const inc = await request(address, "/api/v1/incidents/1", incAuth);
      const body = JSON.parse(inc.body);
      const nRes = await readValidated(address, "/notifications?incident=1");
      const recoveries = nRes.body.notifications.filter(
        (n: { event_kind: string; status: string }) => n.event_kind === "recover" && n.status === "sent",
      );
      return body.state === "recovered" && recoveries.length === 2 ? true : undefined;
    }, "recovery notifications");

    expect(ntfyEvents.length).toBe(2);
    expect(hookEvents.length).toBe(2);
    expect(automationEvents.length).toBe(1);

    await report(address, "api", "failure", "failure", "failure");
    await waitForOpening(address, 2);

    expect(ntfyEvents.length).toBe(3);
    expect(hookEvents.length).toBe(3);
    expect(automationEvents.length).toBe(2);
    expect(automationEvents[1].eventId).toBe("automation:2:wake");

    const { raw: notifRaw } = await readValidated(address, "/notifications");
    const { raw: automationRaw } = await readValidated(address, "/automations");
    for (const secretText of [ntfyTopic, hookSecret, wakeSecret, sensitiveBody]) {
      expect(notifRaw).not.toContain(secretText);
      expect(automationRaw).not.toContain(secretText);
    }
  }, 30_000);
}, 65_000);

it("retries transient errors, fails permanent errors, marks slow automations uncertain, and supports dry-run and suppression", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;
  const actionsToken = randomBytes(32).toString("hex");
  const topic = "retry-secret-topic";
  const querySecret = "retry-automation-query-secret";
  await Bun.write(join(dir, "actions"), actionsToken);
  await Bun.write(join(dir, "admin"), "admin-password");
  await Bun.write(join(dir, "topic"), topic);
  await Bun.write(join(dir, "qtok"), querySecret);

  let probeStatus = 503;
  using target = localReceiver(() => new Response(null, { status: probeStatus }));

  const retryEventIds: (string | null)[] = [];
  let retryCalls = 0;
  let permCalls = 0;
  let timeoutAutomationCalls = 0;
  let forbiddenAutomationCalls = 0;
  const bodyLeak = "receiver-secret-response-body-leak-check";

  using receiver = localReceiver(async (req) => {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/ntfy/")) {
      retryCalls++;
      retryEventIds.push(req.headers.get("x-vigilo-event-id"));
      return new Response(bodyLeak, { status: retryCalls <= 2 ? 503 : 200 });
    }
    if (path === "/perm") {
      permCalls++;
      return new Response(bodyLeak, { status: 403 });
    }
    if (path === "/slow-wake") {
      timeoutAutomationCalls++;
      await Bun.sleep(600);
      return new Response(bodyLeak, { status: 200 });
    }
    if (path === "/bad-wake") {
      forbiddenAutomationCalls++;
      return new Response(bodyLeak, { status: 403 });
    }
    return new Response("ok", { status: 200 });
  });

  const base = `http://127.0.0.1:${receiver.port}`;
  const dbPath = join(dir, "state.db");
  const configPath = await writeConfig(dir, {
    storage: { path: dbPath },
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: { actions: { token_file: join(dir, "actions"), scopes: ["actions"] } },
    actions: { max_attempts: 4, initial_backoff: "100ms", max_backoff: "200ms", timeout: "200ms" },
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      flaky_ntfy: {
        kind: "ntfy",
        base_url: `${base}/ntfy`,
        topic_file: join(dir, "topic"),
        checks: ["api"],
      },
      perm_hook: {
        kind: "webhook",
        url: `${base}/perm`,
        method: "POST",
        checks: ["api", "dep_child"],
        cooldown: "1h",
      },
    },
    automations: {
      slow_wake: {
        checks: ["api"],
        url: `${base}/slow-wake`,
        query_secrets: { token: { value_file: join(dir, "qtok") } },
      },
      bad_wake: {
        checks: ["api"],
        url: `${base}/bad-wake`,
        query_secrets: { token: { value_file: join(dir, "qtok") } },
      },
    },
    checks: {
      aaa_gw: { url: `http://127.0.0.1:${target.port}/gw`, interval: "1s" },
      api: { url: `http://127.0.0.1:${target.port}/api`, interval: "1s" },
      dep_child: { url: `http://127.0.0.1:${target.port}/child`, interval: "1s", depends_on: ["aaa_gw"] },
    },
  });

  const actionsAuth = { headers: { authorization: "Bearer " + actionsToken } };
  await checkServer(configPath, "SIGTERM", async (address) => {
    const settled = await waitFor(async () => {
      const notifs = JSON.parse((await request(address, "/api/v1/notifications?check=api", actionsAuth)).body).notifications;
      const depNotifs = JSON.parse((await request(address, "/api/v1/notifications?check=dep_child", actionsAuth)).body).notifications;
      const automations = JSON.parse((await request(address, "/api/v1/automations?check=api", actionsAuth)).body).automations;
      const ntfyRow = notifs.find((n: { destination: string }) => n.destination === "flaky_ntfy");
      const permRow = notifs.find((n: { destination: string }) => n.destination === "perm_hook");
      const slowAutomation = automations.find((a: { automation: string }) => a.automation === "slow_wake");
      const badAutomation = automations.find((a: { automation: string }) => a.automation === "bad_wake");
      if (
        ntfyRow?.status === "sent" &&
        permRow?.status === "failed" &&
        slowAutomation?.status === "uncertain" &&
        badAutomation?.status === "failed" &&
        depNotifs.length > 0
      ) {
        return { ntfyRow, permRow, slowAutomation, badAutomation, depNotifs };
      }
      return undefined;
    }, "retryable, permanent, suppressed, and uncertain outcomes");

    expect(retryCalls).toBe(3);
    expect(new Set(retryEventIds).size).toBe(1);
    expect(permCalls).toBe(1);
    expect(timeoutAutomationCalls).toBe(1);
    expect(forbiddenAutomationCalls).toBe(1);

    const attempts = JSON.parse(
      (await request(address, `/api/v1/notifications/${settled.ntfyRow.id}/attempts`, actionsAuth)).body,
    ).attempts;
    expect(attempts).toHaveLength(3);
    const adminAuth = {
      headers: {
        authorization: "Basic " + Buffer.from("admin:admin-password").toString("base64"),
      },
    };
    const incidents = await request(address, "/api/v1/incidents?check=api", adminAuth);
    expect(JSON.parse(incidents.body).incidents[0]).toMatchObject({ reason: "unexpected_response", status_code: 503 });
    const incPageRes = await request(address, `/incidents?incident=${settled.ntfyRow.incident_id}`, adminAuth);
    expect(incPageRes.status).toBe(200);
    expect(incPageRes.body).toContain("<details>");
    expect(incPageRes.body).toMatch(/<summary id='attempts-\d+'>3\/4<\/summary>/);
    expect(incPageRes.body).toContain("503");
    const notifsText = (await request(address, "/api/v1/notifications", actionsAuth)).body;
    const automationsText = (await request(address, "/api/v1/automations", actionsAuth)).body;
    for (const secretText of [topic, querySecret, bodyLeak]) {
      expect(notifsText).not.toContain(secretText);
      expect(automationsText).not.toContain(secretText);
    }
    const depChildNotifs = settled.depNotifs;
    expect(depChildNotifs[0].status).toBe("suppressed");
    expect(depChildNotifs[0].suppression_reason).toBe("dependency");
  }, 20_000);

  // Dry-run records intended actions with 0 HTTP requests, and promoting to dry_run=false never replays them.
  const dryDir = join(dir, "dry");
  await mkdir(dryDir);
  const shadowHits: (string | null)[] = [];
  using shadowReceiver = localReceiver((req) => {
    shadowHits.push(req.headers.get("x-vigilo-event-id"));
    return new Response(null, { status: 200 });
  });
  await Bun.write(join(dir, "shadow-topic"), "shadow-topic");
  const dryDb = join(dir, "dry.db");
  const dryConfig = (dryRun: boolean) => writeConfig(dryDir, {
    storage: { path: dryDb },
    auth: "none",
    actions: { dry_run: dryRun, initial_backoff: "100ms" },
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      shadow: {
        kind: "ntfy",
        base_url: `http://127.0.0.1:${shadowReceiver.port}`,
        topic_file: join(dir, "shadow-topic"),
        cooldown: "5m",
      },
    },
    automations: {
      shadow_wake: {
        checks: ["probe"],
        url: `http://127.0.0.1:${shadowReceiver.port}/wake`,
      },
    },
    checks: {
      probe: { url: `http://127.0.0.1:${target.port}/probe`, interval: "1s" },
    },
  });

  await checkServer(await dryConfig(true), "SIGTERM", async (address) => {
    await waitFor(async () => {
      const notifs = await notifications(address);
      const automations = JSON.parse((await request(address, "/api/v1/automations")).body).automations;
      return notifs.some((n: { status: string }) => n.status === "dry_run") &&
        automations.some((a: { status: string }) => a.status === "dry_run")
        ? true
        : undefined;
    }, "dry-run entries");
    expect(shadowHits).toEqual([]);
    const page = JSON.parse((await request(address, "/api/v1/notifications?status=sent")).body);
    expect(page).toEqual({ dry_run: true, notifications: [], next_cursor: null });
    expect((await request(address, "/incidents")).body).toContain("Dry-run mode");
  }, 15_000);

  probeStatus = 200;
  await checkServer(await dryConfig(false), "SIGTERM", async (address) => {
    await waitFor(async () => {
      const incident = JSON.parse((await request(address, "/api/v1/incidents/1")).body);
      return incident.state === "recovered" ? true : undefined;
    }, "recovery after promotion");
    expect(shadowHits).toEqual([]);
    expect((await request(address, "/incidents")).body).not.toContain("Dry-run mode");
    expect(JSON.parse((await request(address, "/api/v1/notifications")).body).dry_run).toBe(false);
    probeStatus = 503;
    await waitFor(async () => shadowHits.length >= 2 ? true : undefined, "first live opening");
    expect(shadowHits.sort()).toEqual(["automation:2:shadow_wake", "incident:2:open:shadow"]);
  }, 15_000);
}, 50_000);

it("hands delivery to one monitor at a time and rolls back a pending retry", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const deliveries: string[] = [];
  let reject = false;
  function receiver(name: string) {
    return localReceiver(req => {
      deliveries.push(name + " " + req.headers.get("x-vigilo-event-id"));
      return new Response(null, { status: reject ? 503 : 204 });
    });
  }
  using previous = receiver("previous");
  using candidate = receiver("candidate");

  async function monitor(name: string, port: number) {
    const dir = join(fixture.path, name);
    await mkdir(dir);
    const { sources, check, report } = await reporter(dir);
    return {
      report,
      config: (dry_run: boolean) => writeConfig(dir, {
        auth: "none",
        storage: { path: join(dir, "state.db") },
        actions: { dry_run, initial_backoff: "30s" },
        sources,
        checks: { api: { ...check, failure_threshold: 1, recovery_threshold: 1 } },
        notifications: { hook: { kind: "webhook", method: "POST", url: `http://127.0.0.1:${port}/` } },
      }),
    };
  }
  const old = await monitor("previous", previous.port);
  const trial = await monitor("candidate", candidate.port);

  // Start the silent monitor first, and stop the sender before changing ownership.
  async function outage(sender: typeof old, silent: typeof old, incident: number) {
    await checkServer(await silent.config(true), "SIGTERM", async shadow => {
      await checkServer(await sender.config(false), "SIGTERM", async live => {
        for (const outcome of ["failure", "success"] as const) {
          await silent.report(shadow, "api", outcome);
          await sender.report(live, "api", outcome);
          const event = outcome === "failure" ? "open" : "recover";
          const event_id = `incident:${incident}:${event}:hook`;
          expect((await notifications(shadow))[0]).toMatchObject({ event_id, status: "dry_run", attempt_count: 0 });
          const status = reject ? "pending" : "sent";
          await waitFor(async () => {
            const [row] = await notifications(live);
            return row?.event_id === event_id && row.status === status && row.attempt_count === 1 ? true : undefined;
          }, `${event_id} ${status}`);
          if (reject) return; // stop during backoff, before recovery
        }
      });
    });
  }

  await outage(old, trial, 1);
  await outage(trial, old, 2);
  reject = true;
  await outage(trial, old, 3);
  reject = false;
  // Close the retry before returning ownership. Reconcile the outstanding outage silently.
  for (const copy of [trial, old]) {
    await checkServer(await copy.config(true), "SIGTERM", async address => {
      expect((await notifications(address))[0]).toMatchObject({
        event_id: "incident:3:open:hook", status: "dry_run", next_attempt_at_ms: null,
        attempt_count: copy === trial ? 1 : 0,
      });
      await copy.report(address, "api", "success");
    });
  }
  await outage(old, trial, 4);
  await outage(trial, old, 5);
  expect(deliveries).toEqual([
    "previous incident:1:open:hook", "previous incident:1:recover:hook",
    "candidate incident:2:open:hook", "candidate incident:2:recover:hook",
    "candidate incident:3:open:hook",
    "previous incident:4:open:hook", "previous incident:4:recover:hook",
    "candidate incident:5:open:hook", "candidate incident:5:recover:hook",
  ]);
}, 30_000);

it("prevents stale retries on recovery, dry-run restarts, silenced recoveries, and changed destinations", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;

  // 1. Recovery during retry backoff supersedes pending open, and silence suppresses recover.
  let probeStatus = 503;
  using probeTarget = localReceiver(() => {
    return new Response(probeStatus === 200 ? "ok" : "down", { status: probeStatus });
  });

  let hookMode: "503" | "200" = "503";
  const receivedHooks: { eventKind: string; state: string; eventId: string | null }[] = [];
  using hookServer = localReceiver(async (req) => {
    const payload = await req.json() as { event?: string; incident?: { state?: string } };
    receivedHooks.push({
      eventKind: String(payload.event ?? ""),
      state: String(payload.incident?.state ?? ""),
      eventId: req.headers.get("X-Vigilo-Event-Id"),
    });
    if (hookMode === "503") {
      return new Response("retry me", { status: 503 });
    }
    return new Response("ok", { status: 200 });
  });

  let secondHits = 0;
  using secondHook = localReceiver(() => {
    secondHits++;
    return new Response("should not receive old incidents", { status: 200 });
  });

  const supDir = join(dir, "supersede");
  await mkdir(supDir);
  const supDb = join(dir, "supersede.db");
  const supCfg = await writeConfig(supDir, {
    storage: { path: supDb },
    auth: "none",
    actions: { initial_backoff: "2s", max_backoff: "2s", max_attempts: 3 },
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      hook: { kind: "webhook", url: `http://127.0.0.1:${hookServer.port}/hook`, method: "POST" },
    },
    checks: {
      api: { url: `http://127.0.0.1:${probeTarget.port}/`, interval: "1s" },
    },
  });

  await checkServer(supCfg, "SIGTERM", async (address) => {
    await waitFor(() => Promise.resolve(receivedHooks.length >= 1 ? true : undefined), "first open attempt");
    hookMode = "200";
    probeStatus = 200;
    const settled = await waitFor(async () => {
      const rows = await notifications(address);
      const openRow = rows.find((n: { event_kind: string }) => n.event_kind === "open");
      const recRow = rows.find((n: { event_kind: string }) => n.event_kind === "recover");
      if (openRow?.status === "suppressed" && recRow?.status === "sent") {
        return { openRow, recRow };
      }
      return undefined;
    }, "recovery superseding opening retry");
    expect(settled.openRow.suppression_reason).toBe("superseded");
    expect(settled.openRow.next_attempt_at_ms).toBeNull();
    expect(receivedHooks.filter((e) => e.eventKind === "open").length).toBe(1);
    expect(receivedHooks.filter((e) => e.eventKind === "recover")).toEqual([
      {
        eventKind: "recover",
        state: "recovered",
        eventId: settled.recRow.event_id,
      },
    ]);
  }, 20_000);

  // 2. Active maintenance silence suppresses recovery of a previously live incident.
  probeStatus = 503;
  const silDir = join(dir, "silenced-recover");
  await mkdir(silDir);
  const silDb = join(dir, "silenced-recover.db");
  const silBeforeCount = receivedHooks.length;
  const silOpenCfg = await writeConfig(silDir, {
    storage: { path: silDb },
    auth: "none",
    actions: { initial_backoff: "100ms", max_attempts: 3 },
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      hook: { kind: "webhook", url: `http://127.0.0.1:${hookServer.port}/hook`, method: "POST" },
    },
    checks: {
      api: { url: `http://127.0.0.1:${probeTarget.port}/`, interval: "1s" },
    },
  });
  await checkServer(silOpenCfg, "SIGTERM", async (address) => {
    await waitFor(async () => {
      const rows = await notifications(address);
      return rows.some((n: { event_kind: string; status: string }) =>
        n.event_kind === "open" && n.status === "sent"
      )
        ? true
        : undefined;
    }, "live open before silence");
  }, 10_000);

  probeStatus = 200;
  const silRecCfg = await writeConfig(silDir, {
    storage: { path: silDb },
    auth: "none",
    actions: { initial_backoff: "100ms", max_attempts: 3 },
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    silences: {
      maint: { ends_at: "2099-01-01T00:00:00Z", checks: ["api"], reason: "Window" },
    },
    notifications: {
      hook: { kind: "webhook", url: `http://127.0.0.1:${hookServer.port}/hook`, method: "POST" },
    },
    checks: {
      api: { url: `http://127.0.0.1:${probeTarget.port}/`, interval: "1s" },
    },
  });
  const countBeforeRecover = receivedHooks.length;
  expect(countBeforeRecover).toBe(silBeforeCount + 1);
  await checkServer(silRecCfg, "SIGTERM", async (address) => {
    const recRow = await waitFor(async () => {
      const rows = await notifications(address);
      return rows.find((n: { event_kind: string }) => n.event_kind === "recover");
    }, "silenced recovery row");
    expect(recRow.status).toBe("suppressed");
    expect(recRow.suppression_reason).toBe("silence");
    expect(receivedHooks.length).toBe(countBeforeRecover);
  }, 10_000);

  // 3. Pending notification fails when destination changes across restart, and converts when dry_run turns on.
  const url = `http://127.0.0.1:${hookServer.port}/hook`;
  for (const change of ["dry-run", "url", "header"] as const) {
    probeStatus = 503;
    hookMode = "503";
    const config = (restart: boolean) => writeConfig(dir, {
      storage: { path: join(dir, `${change}.db`) },
      auth: "none",
      actions: { dry_run: restart && change === "dry-run", initial_backoff: "30s" },
      incidents: { failure_threshold: 1, recovery_threshold: 1 },
      notifications: {
        hook: {
          kind: "webhook",
          method: "POST",
          url: restart && change === "url" ? `http://127.0.0.1:${secondHook.port}/hook` : url,
          headers: { "x-team": restart && change === "header" ? "two" : "one" },
        },
      },
      checks: { api: { url: `http://127.0.0.1:${probeTarget.port}/`, interval: "10s" } },
    });
    await checkServer(await config(false), "SIGTERM", async (address) => {
      await waitFor(async () => {
        const [row] = await notifications(address);
        return row?.status === "pending" && row.attempt_count === 1 ? true : undefined;
      }, `pending retry before ${change} change`);
    });
    const hits = receivedHooks.length;
    await checkServer(await config(true), "SIGTERM", async (address) => {
      const [row] = await notifications(address);
      expect(row.status).toBe(change === "dry-run" ? "dry_run" : "failed");
      expect(receivedHooks.length).toBe(hits);
      expect(secondHits).toBe(0);
    });
    if (change === "dry-run") {
      probeStatus = 200;
      hookMode = "200";
      await checkServer(await config(false), "SIGTERM", async (address) => {
        await waitForRecovery(address);
        const rows = await notifications(address);
        expect(rows.map((row: { event_kind: string }) => row.event_kind)).toEqual(["recover", "open"]);
        expect(rows[1].attempt_count).toBe(1);
        expect(rows[1].status).toBe("dry_run");
        await waitFor(async () => (await notifications(address))[0].status === "sent" ? true : undefined,
          "live recovery after dry-run");
        expect(receivedHooks.slice(hits).map((hit) => hit.eventKind)).toEqual(["recover"]);
      });
    }
  }
}, 50_000);

it("stops retries on topic or query rotation and superseding transitions", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const dir = fixture.path;

  let probeStatus = 503;
  using target = localReceiver(() => {
    return new Response(probeStatus === 200 ? "ok" : "down", { status: probeStatus });
  });

  // 1. Rotating ntfy topic_file or webhook query_secrets file fails pending retries on restart.
  const rotHits: string[] = [];
  using rotReceiver = localReceiver((req) => {
    const u = new URL(req.url);
    rotHits.push(`${u.pathname}${u.search}`);
    return new Response("retry me", { status: 503 });
  });

  const rotDir = join(dir, "rot");
  await mkdir(rotDir);
  const topicPath = join(dir, "rot-topic");
  const queryPath = join(dir, "rot-query");
  await Bun.write(topicPath, "old-topic");
  await Bun.write(queryPath, "route-a");
  const rotCfg = await writeConfig(rotDir, {
    storage: { path: join(dir, "rot.db") },
    auth: "none",
    actions: { initial_backoff: "30s", max_attempts: 3 },
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      alerts: {
        kind: "ntfy",
        base_url: `http://127.0.0.1:${rotReceiver.port}/ntfy`,
        topic_file: topicPath,
      },
      hook: {
        kind: "webhook",
        url: `http://127.0.0.1:${rotReceiver.port}/hook`,
        method: "POST",
        query_secrets: { route: { value_file: queryPath } },
      },
      tenant: {
        kind: "webhook",
        url: `http://127.0.0.1:${rotReceiver.port}/hook`,
        method: "POST",
        header_secrets: { authorization: { value_file: queryPath } },
      },
    },
    checks: { api: { url: `http://127.0.0.1:${target.port}/`, interval: "10s" } },
  });

  await checkServer(rotCfg, "SIGTERM", async (address) => {
    await waitFor(async () => {
      const rows = await notifications(address);
      return rows.length === 3 && rows.every((n: { status: string; attempt_count: number }) =>
        n.status === "pending" && n.attempt_count === 1
      )
        ? true
        : undefined;
    }, "initial failed notification attempts before rotation");
  }, 10_000);

  await Bun.write(topicPath, "new-topic");
  await Bun.write(queryPath, "route-b");
  const rotCountBeforeRestart = rotHits.length;
  await checkServer(rotCfg, "SIGTERM", async (address) => {
    const rows = await notifications(address);
    const failedOld = rows.filter((n: { incident_id: number; status: string }) =>
      n.incident_id === 1 && n.status === "failed"
    );
    expect(failedOld.length).toBe(3);
    expect(rotHits.slice(rotCountBeforeRestart).some((p) =>
      p.includes("new-topic") || p.includes("route-b")
    )).toBe(false);
  }, 10_000);

  // 2. Opening-only destination supersedes pending open when probe recovers.
  let openOnlyCalls = 0;
  let openOnlyStatus = 503;
  using ooServer = localReceiver(() => {
    openOnlyCalls++;
    return new Response("oo", { status: openOnlyStatus });
  });
  const ooDir = join(dir, "open-only");
  await mkdir(ooDir);
  const ooCfg = await writeConfig(ooDir, {
    storage: { path: join(dir, "oo.db") },
    auth: "none",
    actions: { initial_backoff: "2s", max_backoff: "2s", max_attempts: 3 },
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      oo_hook: {
        kind: "webhook",
        url: `http://127.0.0.1:${ooServer.port}/hook`,
        method: "POST",
        on: ["open"],
      },
    },
    checks: { api: { url: `http://127.0.0.1:${target.port}/`, interval: "1s" } },
  });
  probeStatus = 503;
  await checkServer(ooCfg, "SIGTERM", async (address) => {
    await waitFor(() => Promise.resolve(openOnlyCalls >= 1 ? true : undefined), "first open-only attempt");
    probeStatus = 200;
    openOnlyStatus = 200;
    const rows = await waitFor(async () => {
      const notifs = await notifications(address);
      const openRow = notifs.find((n: { event_kind: string }) => n.event_kind === "open");
      return openRow?.status === "suppressed" ? notifs : undefined;
    }, "open-only supersession on recovery");
    expect(rows.length).toBe(1);
    expect(rows[0].suppression_reason).toBe("superseded");
    expect(rows[0].next_attempt_at_ms).toBeNull();
    expect(openOnlyCalls).toBe(1);
  }, 15_000);

  // 3. Opening a new outage supersedes pending recovery retries from the prior incident.
  let failRecover = { active: true };
  const flapEvents: { event: string; incidentId: number }[] = [];
  using flapServer = localReceiver(async (req) => {
    const payload = await req.json() as { event?: string; incident?: { id?: number } };
    const event = String(payload.event ?? "");
    const incidentId = Number(payload.incident?.id ?? 0);
    flapEvents.push({ event, incidentId });
    if (event === "recover" && failRecover.active) {
      return new Response("retry recover", { status: 503 });
    }
    return new Response("ok", { status: 200 });
  });
  const flapDir = join(dir, "flap-recover");
  await mkdir(flapDir);
  const flapCfg = await writeConfig(flapDir, {
    storage: { path: join(dir, "flap.db") },
    auth: "none",
    actions: { initial_backoff: "2s", max_backoff: "2s", max_attempts: 3 },
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      flap_hook: {
        kind: "webhook",
        url: `http://127.0.0.1:${flapServer.port}/hook`,
        method: "POST",
      },
    },
    checks: { api: { url: `http://127.0.0.1:${target.port}/`, interval: "1s" } },
  });
  probeStatus = 503;
  await checkServer(flapCfg, "SIGTERM", async (address) => {
    await waitFor(async () => {
      const rows = await notifications(address);
      const open1 = rows.find((n: { incident_id: number; event_kind: string }) =>
        n.incident_id === 1 && n.event_kind === "open"
      );
      return open1?.status === "sent" ? true : undefined;
    }, "incident 1 opening sent");

    probeStatus = 200;
    await waitFor(async () => {
      const rows = await notifications(address);
      const rec1 = rows.find((n: { incident_id: number; event_kind: string }) =>
        n.incident_id === 1 && n.event_kind === "recover"
      );
      return rec1?.status === "pending" && rec1?.attempt_count === 1 ? true : undefined;
    }, "incident 1 recover 503 retry pending");

    failRecover.active = false;
    probeStatus = 503;
    const rec1 = await waitFor(async () => {
      const rows = await notifications(address);
      const open2 = rows.find((n: { incident_id: number; event_kind: string }) =>
        n.incident_id === 2 && n.event_kind === "open"
      );
      const rec1 = rows.find((n: { incident_id: number; event_kind: string }) =>
        n.incident_id === 1 && n.event_kind === "recover"
      );
      return open2?.status === "sent" && rec1?.status === "suppressed" ? rec1 : undefined;
    }, "incident 2 opening superseding incident 1 recovery");
    expect(rec1.next_attempt_at_ms).toBeNull();
    expect(rec1.status).toBe("suppressed");
    expect(rec1.suppression_reason).toBe("superseded");
    expect(flapEvents.filter((e) => e.event === "recover" && e.incidentId === 1).length).toBe(1);
    expect(flapEvents.some((e) => e.event === "open" && e.incidentId === 2)).toBe(true);
  }, 20_000);
}, 50_000);

it.each(["success", "failure", "restart"] as const)(
  "resolves an opening waiting on an obsolete in-flight request after %s",
  async (outcome) => {
    await using fixture = await mkdtempDisposable(fixturePrefix);
    const dir = fixture.path;
    const { sources, check, report } = await reporter(dir);
    const openings: number[] = [];
    const releaseFirst = Promise.withResolvers<number>();
    using receiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const { incident } = await req.json() as { incident: { id: number } };
        openings.push(incident.id);
        if (incident.id !== 1) return new Response(null, { status: 200 });
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const status = await Promise.race([
            releaseFirst.promise,
            new Promise<number>((resolve) => {
              timeout = setTimeout(() => resolve(504), 15_000);
            }),
          ]);
          return new Response(null, { status });
        } finally {
          clearTimeout(timeout);
        }
      },
    });
    const config = await writeConfig(dir, {
      storage: { path: join(dir, "state.db") },
      auth: "none",
      actions: { initial_backoff: "100ms", timeout: "18s", max_attempts: 3 },
      incidents: { failure_threshold: 1, recovery_threshold: 1 },
      notifications: {
        hook: {
          kind: "webhook",
          url: `http://127.0.0.1:${receiver.port}/hook`,
          method: "POST",
          on: ["open"],
          cooldown: "1h",
        },
      },
      sources,
      checks: { api: check },
    });

    async function opening(address: string, incident: number) {
      const { notifications } = JSON.parse((await request(address, "/api/v1/notifications")).body);
      return notifications.find((row: { incident_id: number }) => row.incident_id === incident);
    }

    async function expectSecondSent(address: string) {
      const next = await waitFor(async () => {
        const row = await opening(address, 2);
        return row?.status === "sent" ? row : undefined;
      }, "second opening sent");
      expect(next.attempt_count).toBe(1);
      expect(openings).toEqual([1, 2]);
    }

    try {
      await checkServer(config, "SIGTERM", async (address) => {
        await report(address, "api", "failure");
        await waitFor(async () => openings.length > 0 ? true : undefined, "first opening started");
        await report(address, "api", "success");
        await waitFor(async () => {
          const row = await opening(address, 1);
          return row?.suppression_reason === "superseded" ? true : undefined;
        }, "first opening superseded");
        await report(address, "api", "failure");
        const next = await waitFor(() => opening(address, 2), "second opening waiting");
        expect(next.status).toBe("pending");
        expect(next.next_attempt_at_ms).toBeNull();
        expect(next.attempt_count).toBe(0);
        expect(openings).toEqual([1]);

        if (outcome === "restart") return;
        releaseFirst.resolve(outcome === "success" ? 200 : 503);
        if (outcome === "failure") {
          await expectSecondSent(address);
          const first = await opening(address, 1);
          expect(first.suppression_reason).toBe("superseded");
          expect(first.attempt_count).toBe(1);
          expect(first.last_status_code).toBe(503);
          return;
        }
        const suppressed = await waitFor(async () => {
          const row = await opening(address, 2);
          return row?.status === "suppressed" ? row : undefined;
        }, "second opening suppressed after first succeeded");
        expect(suppressed.suppression_reason).toBe("cooldown");
        expect(suppressed.attempt_count).toBe(0);
        expect(openings).toEqual([1]);
        expect((await opening(address, 1)).status).toBe("sent");
        const html = (await request(address, "/incidents?incident=1")).body;
        expect(html).toContain("<details>");
        const attempts = /<summary id='attempts-(\d+)'>1\/3<\/summary>/.exec(html);
        expect(attempts).not.toBeNull();
        expect(html).toContain("data-owner='attempt:" + attempts![1] + ":1'");
        expect(html).toContain("<td>#1</td>");
        expect(html).toContain("<td>200</td>");
      }, 25_000);

      if (outcome === "restart") {
        releaseFirst.resolve(503);
        await checkServer(config, "SIGTERM", async (address) => {
          await expectSecondSent(address);
          const first = await opening(address, 1);
          expect(first.suppression_reason).toBe("superseded");
          expect(first.attempt_count).toBe(1);
          const history = await request(address, `/api/v1/notifications/${first.id}/attempts`);
          expect(JSON.parse(history.body).attempts[0].outcome).toBe("interrupted");
        }, 15_000);
      }
    } finally {
      releaseFirst.resolve(503);
    }
  },
  40_000,
);

it("retries a notification while an automation is blocked and records uncertainty on shutdown", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  using target = localReceiver(() => new Response(null, { status: 503 }));
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let completed = false;
  const events: (string | null)[] = [];
  using receiver = localReceiver(async (req) => {
    if (new URL(req.url).pathname === "/wake") {
      started.resolve();
      await release.promise;
      completed = true;
      return new Response(null);
    }
    events.push(req.headers.get("x-vigilo-event-id"));
    if (events.length === 1) {
      await started.promise;
      return new Response(null, { status: 503 });
    }
    return new Response(null);
  });
  const dbPath = join(fixture.path, "state.db");
  const config = await writeConfig(fixture.path, {
    storage: { path: dbPath },
    auth: "none",
    actions: { initial_backoff: "100ms", timeout: "20s" },
    incidents: { failure_threshold: 1 },
    notifications: {
      alert: { kind: "webhook", url: `http://127.0.0.1:${receiver.port}/alert`, method: "POST" },
    },
    automations: { wake: { checks: ["api"], url: `http://127.0.0.1:${receiver.port}/wake` } },
    checks: { api: { url: `http://127.0.0.1:${target.port}/`, interval: "1s" } },
  });
  try {
    await checkServer(config, "SIGTERM", async (address) => {
      await waitFor(async () => (await notifications(address))[0]?.status === "sent" ? true : undefined,
        "notification retry during automation");
      expect(completed).toBe(false);
      expect(events).toEqual(["incident:1:open:alert", "incident:1:open:alert"]);
    });
    // inspect the shutdown write before startup reconciliation can change the result.
    using db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT status FROM automation_executions").all()).toEqual([{ status: "uncertain" }]);
  } finally {
    started.resolve();
    release.resolve();
  }
}, 15000);

it("isolates paired recovery and cooldown across webhook replacements on restart", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  let status = 503;
  using target = localReceiver(() => new Response(null, { status }));
  const events: string[] = [];
  using receiver = localReceiver(async (req) => {
    const { event } = await req.json() as { event: string };
    events.push(`${req.headers.get("x-team")}:${event}`);
    return new Response(null);
  });
  const config = (team: string) => writeConfig(fixture.path, {
    storage: { path: join(fixture.path, "state.db") },
    auth: "none",
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      alert: {
        kind: "webhook", method: "POST", url: `http://127.0.0.1:${receiver.port}/alert`,
        headers: { "x-team": team }, cooldown: "5m",
      },
    },
    checks: { api: { url: `http://127.0.0.1:${target.port}/`, interval: "1s" } },
  });
  await checkServer(await config("A"), "SIGTERM", async (address) => {
    await waitFor(async () => (await notifications(address))[0]?.status === "sent" ? true : undefined, "first opening");
  });
  status = 200;
  const replacement = await config("B");
  await checkServer(replacement, "SIGTERM", async (address) => {
    await waitForRecovery(address);
    expect(await notifications(address)).toHaveLength(1);
  });
  status = 503;
  await checkServer(replacement, "SIGTERM", async (address) => {
    const opening = await waitFor(async () => {
      const row = (await notifications(address))[0];
      return row?.incident_id === 2 && row.status !== "pending" ? row : undefined;
    }, "replacement opening");
    expect(opening.status).toBe("sent");
    expect(events).toEqual(["A:open", "B:open"]);
  });
}, 30000);

it("keeps ntfy recovery and cooldown across trailing slash changes", async () => {
  await using fixture = await mkdtempDisposable(fixturePrefix);
  const topic = join(fixture.path, "topic");
  await Bun.write(topic, "alerts");
  let status = 503;
  using target = localReceiver(() => new Response(null, { status }));
  const events: (string | null)[] = [];
  using ntfy = localReceiver((req) => {
    if (new URL(req.url).pathname !== "/ntfy/alerts") return new Response(null, { status: 404 });
    events.push(req.headers.get("x-vigilo-event-id"));
    return new Response(null);
  });
  const config = (suffix: string) => writeConfig(fixture.path, {
    storage: { path: join(fixture.path, "state.db") },
    auth: "none",
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      alert: { kind: "ntfy", base_url: `http://127.0.0.1:${ntfy.port}/ntfy${suffix}`, topic_file: topic, cooldown: "5m" },
    },
    checks: { api: { url: `http://127.0.0.1:${target.port}/`, interval: "1s" } },
  });
  await checkServer(await config(""), "SIGTERM", async (address) => {
    await waitFor(async () => (await notifications(address))[0]?.status === "sent" ? true : undefined, "ntfy opening");
  });
  status = 200;
  await checkServer(await config("/"), "SIGTERM", async (address) => {
    await waitForRecovery(address);
    expect((await notifications(address))[0].event_kind).toBe("recover");
    await waitFor(async () => (await notifications(address))[0].status === "sent" ? true : undefined, "ntfy recovery");
    status = 503;
    const opening = await waitFor(async () => {
      const [row] = await notifications(address);
      return row.incident_id === 2 ? row : undefined;
    }, "second ntfy opening");
    expect(opening.suppression_reason).toBe("cooldown");
    expect(events).toEqual(["incident:1:open:alert", "incident:1:recover:alert"]);
  });
}, 15000);
