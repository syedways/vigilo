import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  checkServer, delayResponse, getJson, localReceiver, reporter, request, temporaryDirectory, testTimeoutMs,
  timeBudget, tokenFile, waitFor, waitUntil, writeConfig,
} from "./fixtures";
import { reader, spec } from "./openapi";
import { type Decoded, list, maybeStatus, maybeText, nonnegative, positive, shape, text } from "../web/guards";
import { isIncident } from "../web/incident";
import { isIncidents } from "../web/incident-api";

const isNotification = shape({
  id: positive, incident_id: positive, event_id: text, event_kind: text, destination: text, status: text,
  suppression_reason: maybeText, attempt_count: nonnegative, last_status_code: maybeStatus,
});
const isNotificationPage = shape({ notifications: list(isNotification) });
const isAutomationPage = shape({ automations: list(shape({ automation: text, status: text })) });
type NotificationRow = Decoded<typeof isNotification>;
type NotificationPage = Decoded<typeof isNotificationPage>;
type AutomationPage = Decoded<typeof isAutomationPage>;
type DeliverySettings = {
  notifications: Record<string, unknown>;
  actions?: Record<string, unknown>;
  silences?: Record<string, unknown>;
};

const adminAuth = { headers: { authorization: "Basic " + btoa("admin:admin-password") } };
const retryActions = { initial_backoff: "2s", max_backoff: "2s", max_attempts: 3 };

function webhook(server: ReturnType<typeof localReceiver>, path = "/hook") {
  return { kind: "webhook", method: "POST", url: server.url.origin + path };
}

const isWebhook = shape({ event: text, incident: shape({ id: positive, state: text }) });

async function readWebhook(req: Request) {
  const payload: unknown = await req.json();
  if (!isWebhook(payload)) throw new Error("invalid incident webhook");
  return payload;
}

async function actionMonitor(dir: string) {
  const { sources, check, report } = await reporter(dir);
  return {
    report: (address: string, outcome: "success" | "failure") => report(address, "api", outcome),
    configure: (settings: DeliverySettings) => writeConfig(dir, {
      auth: "none",
      storage: { path: join(dir, "state.db") },
      incidents: { failure_threshold: 1, recovery_threshold: 1 },
      sources,
      checks: { api: check },
      ...settings,
    }),
  };
}

async function notifications(address: string) {
  const page = await getJson(address, "/api/v1/notifications", isNotificationPage);
  return page.notifications;
}

function waitForSent(address: string, label: string) {
  return waitUntil(async () => (await notifications(address))[0]?.status === "sent", label);
}

function waitForRetry(address: string, event: "open" | "recover") {
  return waitUntil(async () => {
    const row = (await notifications(address)).find(row => row.incident_id === 1 && row.event_kind === event);
    return row?.status === "pending" && row.attempt_count === 1 && row.last_status_code === 503;
  }, `incident 1 ${event} 503 retry pending`);
}

async function waitForRecovery(address: string) {
  await waitFor(async () => {
    const { incidents } = await getJson(address, "/api/v1/incidents?state=recovered", isIncidents);
    return incidents[0];
  }, "incident recovery");
}

it("delivers opening, recovery, and failure-only automations once across restart and second outage", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const actionsToken = randomBytes(32).toString("hex");
  const incToken = randomBytes(32).toString("hex");
  const monToken = randomBytes(32).toString("hex");
  const ntfyTopic = "private-ntfy-topic-01";
  const hookSecret = "hook-bearer-secret-99";
  const wakeSecret = "wake-query-secret-42";
  const sensitiveBody = "sensitive-receiver-payload-do-not-store";

  await Bun.write(join(dir, "admin"), "admin-password");
  await Bun.write(join(dir, "ntfy-topic"), ntfyTopic);
  await Bun.write(join(dir, "hook-secret"), hookSecret);
  await Bun.write(join(dir, "wake-secret"), wakeSecret);

  const { sources, check, report } = await reporter(dir);
  const ntfyEvents: { path: string; title: string | null; click: string | null; eventId: string | null }[] = [];
  const hookEvents: { auth: string | null; eventId: string | null; env: string | null; payload: unknown }[] = [];
  const automationEvents: { method: string; token: string | null; eventId: string | null }[] = [];

  using receiver = localReceiver(async (req) => {
    const u = new URL(req.url);
    if (u.pathname.startsWith("/ntfy/")) {
      await req.text();
      ntfyEvents.push({
        path: u.pathname,
        title: req.headers.get("title"),
        click: req.headers.get("click"),
        eventId: req.headers.get("x-vigilo-event-id"),
      });
      return new Response(sensitiveBody, { status: 200 });
    }
    if (u.pathname === "/webhook") {
      hookEvents.push({
        auth: req.headers.get("authorization"),
        eventId: req.headers.get("x-vigilo-event-id"),
        env: req.headers.get("x-env"),
        payload: await req.json(),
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

  const receiverUrl = receiver.url.origin;
  const configPath = await writeConfig(dir, {
    storage: { path: join(dir, "state.db") },
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: {
      actions: { ...await tokenFile(dir, "actions", actionsToken), scopes: ["actions"] },
      inc: { ...await tokenFile(dir, "inc", incToken), scopes: ["incidents"] },
      mon: { ...await tokenFile(dir, "mon", monToken), scopes: ["monitoring"] },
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
        ...webhook(receiver, "/webhook"),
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
  const { covered, read, responseFor } = reader(actionsAuth.headers.authorization);

  async function waitForOpening(address: string, incident: number) {
    await waitUntil(async () => {
      const { notifications: rows }: NotificationPage = await read(address, "/notifications?incident=" + incident);
      const { automations }: AutomationPage = await read(address, "/automations?incident=" + incident);
      return rows.length === 2 && rows.every(row => row.status === "sent") &&
        automations.length === 1 && automations[0]?.status === "succeeded";
    }, `opening actions for incident ${incident}`);
  }

  // flapping is silent until three consecutive failures open the first incident
  await checkServer(configPath, async (address) => {
    await report(address, "api", "failure", "failure", "success");
    expect((await read(address, "/notifications")).notifications).toEqual([]);
    await report(address, "api", "failure", "failure", "failure");
    await waitForOpening(address, 1);

    expect(ntfyEvents).toEqual([{
      path: `/ntfy/${ntfyTopic}`,
      title: "[FIRING] Primary API",
      click: "https://monitor.example.test/incidents/1",
      eventId: "incident:1:open:ntfy",
    }]);
    expect(hookEvents).toHaveLength(1);
    expect(hookEvents[0]).toMatchObject({
      auth: `Bearer ${hookSecret}`,
      env: "test",
      eventId: "incident:1:open:hook",
      payload: { incident: { state: "firing" } },
    });
    expect(automationEvents).toEqual([{ method: "GET", token: wakeSecret, eventId: "automation:1:wake" }]);

    const summary = await read(address, "/action-summaries?incidents=42,1");
    expect(summary.dry_run).toBe(false);
    const [unknown, opening] = summary.summaries;
    expect(unknown.incident_id).toBe(42);
    expect(Object.values(unknown.counts).every(n => n === 0)).toBe(true);
    expect(opening).toMatchObject({ incident_id: 1, counts: { sent: 2, automation_succeeded: 1 } });
    const ids = Array.from({ length: 200 }, (_, i) => i + 1).join(",");
    expect((await read(address, "/action-summaries?incidents=" + ids)).summaries).toHaveLength(200);
    for (const invalid of ["", "0", "-1", "01", "1,1", "1,", "1&incidents=2", "1&other=2", ids + ",201"]) {
      await read(address, "/action-summaries?incidents=" + invalid, 400);
    }
    for (const { headers } of [incAuth, monAuth]) {
      for (const path of ["/action-summaries", "/notifications", "/automations"]) {
        await read(address, path, 403, headers);
      }
    }
    const filteredHtml = await request(address, "/incidents?check=api&state=firing", adminAuth);
    expect(filteredHtml.body).toContain("2 notifications sent, 1 automation ok");
    expect(filteredHtml.body).toContain("/assets/incidents.js?v=");
    expect(filteredHtml.body).not.toContain("/assets/app.js");
    expect((await request(address, "/incidents?check=other", adminAuth)).body).toContain("No incidents match the active filters.");
    expect((await request(address, "/assets/incidents.js", actionsAuth)).status).toBe(401);
    const notification = await read(address, "/notifications/1");
    const history = await read(address, "/notifications/1/attempts");
    expect(history.notification).toEqual(notification);
    expect(history.attempts).toHaveLength(notification.attempt_count);
    const execution = await read(address, "/automations/1");
    expect(execution.automation).toBe("wake");
    expect((await read(address, "/automations?automation=wake")).automations).toEqual([execution]);
    expect((await read(address, "/automations?automation=other")).automations).toEqual([]);
    expect((await request(address, "/api/v1/incidents", actionsAuth)).status).toBe(403);
    expect((await request(address, "/api/v1/notifications", adminAuth)).status).toBe(200);

    const actionPaths = Object.keys(spec.paths).filter(
      (path) => path.includes("/action-summaries") || path.includes("/notifications") || path.includes("/automations"),
    );
    expect([...covered].toSorted()).toEqual(actionPaths.toSorted());

    const html = await request(address, "/incidents/1", adminAuth);
    expect(html.status).toBe(200);
    expect(html.body).toContain("data-owner='detail:1'");
    expect(html.body).toContain("2 notifications sent, 1 automation ok");
    expect(html.body).toContain(">#1 Primary API Open</h2>");
    expect(html.body).toContain("Check <code>api</code>");
    for (const section of ["notifications", "automations"]) {
      expect(html.body).toContain(`href='#${section}'`);
      expect(html.body).toContain(`<h3 id='${section}' tabindex='-1'>`);
    }
    expect(html.body).not.toContain("data-field='next-attempt'");
    expect(html.body).toContain("<td>HTTP GET</td>");
    expect(html.body).toContain("<span class='pill' data-tone='ok'>Succeeded</span>");
    expect(html.body).toContain(`<td>${execution.duration_ms} ms</td>`);
    for (const secretText of [ntfyTopic, hookSecret, wakeSecret, sensitiveBody]) {
      expect(html.body).not.toContain(secretText);
    }
  }, { timeout: 30_000 });

  // restarting during the outage must not replay the opening or automation
  await checkServer(configPath, async (address) => {
    await report(address, "api", "failure");
    expect((await read(address, "/notifications")).notifications).toHaveLength(2);
    expect(ntfyEvents).toHaveLength(1);
    expect(hookEvents).toHaveLength(1);
    expect(automationEvents).toHaveLength(1);

    await report(address, "api", "success", "success");
    await waitUntil(async () => {
      const incident = await read(address, "/incidents/1", 200, incAuth.headers);
      const { notifications: rows }: NotificationPage = await read(address, "/notifications?incident=1");
      const recoveries = rows.filter(row => row.event_kind === "recover" && row.status === "sent");
      return incident.state === "recovered" && recoveries.length === 2;
    }, "recovery notifications");

    expect(ntfyEvents).toHaveLength(2);
    expect(hookEvents).toHaveLength(2);
    expect(automationEvents).toHaveLength(1);

    await report(address, "api", "failure", "failure", "failure");
    await waitForOpening(address, 2);

    expect(ntfyEvents).toHaveLength(3);
    expect(hookEvents).toHaveLength(3);
    expect(automationEvents).toHaveLength(2);
    expect(automationEvents[1]).toMatchObject({ eventId: "automation:2:wake" });

    const { raw: notifRaw } = await responseFor(address, "/notifications");
    const { raw: automationRaw } = await responseFor(address, "/automations");
    for (const secretText of [ntfyTopic, hookSecret, wakeSecret, sensitiveBody]) {
      expect(notifRaw).not.toContain(secretText);
      expect(automationRaw).not.toContain(secretText);
    }
  }, { timeout: 30_000 });
}, 65_000);

it("retries transient errors, fails permanent errors, and marks slow automations uncertain", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const actionsToken = randomBytes(32).toString("hex");
  const topic = "retry-secret-topic";
  const querySecret = "retry-automation-query-secret";
  await Bun.write(join(dir, "admin"), "admin-password");
  await Bun.write(join(dir, "topic"), topic);
  await Bun.write(join(dir, "qtok"), querySecret);

  using target = localReceiver(() => new Response(null, { status: 503 }));

  const retryEventIds: (string | null)[] = [];
  let permCalls = 0;
  let timeoutAutomationCalls = 0;
  let forbiddenAutomationCalls = 0;
  const bodyLeak = "receiver-secret-response-body-leak-check";

  using receiver = localReceiver(async (req) => {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/ntfy/")) {
      retryEventIds.push(req.headers.get("x-vigilo-event-id"));
      return new Response(bodyLeak, { status: retryEventIds.length <= 2 ? 503 : 200 });
    }
    if (path === "/perm") {
      permCalls++;
      return new Response(bodyLeak, { status: 403 });
    }
    if (path === "/slow-wake") {
      timeoutAutomationCalls++;
      await delayResponse(req, 300);
      return new Response(bodyLeak, { status: 200 });
    }
    if (path === "/bad-wake") {
      forbiddenAutomationCalls++;
      return new Response(bodyLeak, { status: 403 });
    }
    return new Response("ok", { status: 200 });
  });

  const base = receiver.url.origin;
  const wake = (path: string) => ({
    checks: ["api"],
    url: base + path,
    query_secrets: { token: { value_file: join(dir, "qtok") } },
  });
  const configPath = await writeConfig(dir, {
    storage: { path: join(dir, "state.db") },
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: { actions: { ...await tokenFile(dir, "actions", actionsToken), scopes: ["actions"] } },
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
        ...webhook(receiver, "/perm"),
        checks: ["api", "dep_child"],
        cooldown: "1h",
      },
    },
    automations: { slow_wake: wake("/slow-wake"), bad_wake: wake("/bad-wake") },
    checks: {
      aaa_gw: { url: `${target.url.origin}/gw`, interval: "1s" },
      api: { url: `${target.url.origin}/api`, interval: "1s" },
      dep_child: { url: `${target.url.origin}/child`, interval: "1s", depends_on: ["aaa_gw"] },
    },
  });

  const { read, responseFor } = reader("Bearer " + actionsToken);
  await checkServer(configPath, async (address) => {
    const settled = await waitFor(async () => {
      const { notifications: rows }: NotificationPage = await read(address, "/notifications?check=api");
      const { notifications: depNotifs }: NotificationPage = await read(address, "/notifications?check=dep_child");
      const { automations }: AutomationPage = await read(address, "/automations?check=api");
      const ntfyRow = rows.find(row => row.destination === "flaky_ntfy");
      const permRow = rows.find(row => row.destination === "perm_hook");
      const slowAutomation = automations.find(row => row.automation === "slow_wake");
      const badAutomation = automations.find(row => row.automation === "bad_wake");
      if (
        ntfyRow?.status === "sent" &&
        permRow?.status === "failed" &&
        slowAutomation?.status === "uncertain" &&
        badAutomation?.status === "failed" &&
        depNotifs.length > 0
      ) {
        return { ntfyRow, depNotifs };
      }
      return undefined;
    }, "retryable, permanent, suppressed, and uncertain outcomes");

    expect(retryEventIds).toHaveLength(3);
    expect(settled.ntfyRow.event_id).toBe(`incident:${settled.ntfyRow.incident_id}:open:flaky_ntfy`);
    for (const id of retryEventIds) expect(id).toBe(settled.ntfyRow.event_id);
    expect(permCalls).toBe(1);
    expect(timeoutAutomationCalls).toBe(1);
    expect(forbiddenAutomationCalls).toBe(1);

    const { attempts } = await read(address, `/notifications/${settled.ntfyRow.id}/attempts`);
    expect(attempts).toHaveLength(3);
    const { incidents } = await getJson(address, "/api/v1/incidents?check=api", isIncidents, adminAuth);
    expect(incidents[0]).toMatchObject({ reason: "unexpected_response", status_code: 503 });
    const incPageRes = await request(address, `/incidents/${settled.ntfyRow.incident_id}`, adminAuth);
    expect(incPageRes.status).toBe(200);
    expect(incPageRes.body).toContain("<details>");
    expect(incPageRes.body).toMatch(/<summary id='attempts-(\d+)'>Attempts 3\/4<span class='sr-only'> for [^<]+notification #\1<\/span><\/summary>/);
    expect(incPageRes.body).toContain("503");
    const { raw: notifsText } = await responseFor(address, "/notifications");
    const { raw: automationsText } = await responseFor(address, "/automations");
    for (const secretText of [topic, querySecret, bodyLeak]) {
      expect(notifsText).not.toContain(secretText);
      expect(automationsText).not.toContain(secretText);
    }
    expect(settled.depNotifs[0]).toMatchObject({ status: "suppressed", suppression_reason: "dependency" });
  }, { timeout: 20_000 });
}, 25_000);

it("records dry-run actions without sending or replaying them on promotion", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const { sources, check, report } = await reporter(dir);
  const shadowHits: (string | null)[] = [];
  using shadowReceiver = localReceiver((req) => {
    shadowHits.push(req.headers.get("x-vigilo-event-id"));
    return new Response(null, { status: 200 });
  });
  await Bun.write(join(dir, "shadow-topic"), "shadow-topic");
  const dryConfig = (dryRun: boolean) => writeConfig(dir, {
    storage: { path: join(dir, "state.db") },
    auth: "none",
    actions: { dry_run: dryRun, initial_backoff: "100ms" },
    incidents: { failure_threshold: 1, recovery_threshold: 1 },
    notifications: {
      shadow: {
        kind: "ntfy",
        base_url: shadowReceiver.url.origin,
        topic_file: join(dir, "shadow-topic"),
        cooldown: "5m",
      },
    },
    automations: {
      shadow_wake: {
        checks: ["probe"],
        url: `${shadowReceiver.url.origin}/wake`,
      },
    },
    sources,
    checks: { probe: check },
  });

  await checkServer(await dryConfig(true), async (address) => {
    await report(address, "probe", "failure");
    await waitUntil(async () => {
      const notifs = await notifications(address);
      const { automations } = await getJson(address, "/api/v1/automations", isAutomationPage);
      return notifs.some(row => row.status === "dry_run") &&
        automations.some(row => row.status === "dry_run");
    }, "dry-run entries");
    expect(shadowHits).toEqual([]);
    const page = JSON.parse((await request(address, "/api/v1/notifications?status=sent")).body);
    expect(page).toEqual({ dry_run: true, notifications: [], next_cursor: null });
    expect((await request(address, "/incidents")).body).toContain("Dry-run mode");
  }, { timeout: 15_000 });

  await checkServer(await dryConfig(false), async (address) => {
    await report(address, "probe", "success");
    await waitUntil(async () => {
      const incident = await getJson(address, "/api/v1/incidents/1", isIncident);
      return incident.state === "recovered";
    }, "recovery after promotion");
    expect(shadowHits).toEqual([]);
    expect((await request(address, "/incidents")).body).not.toContain("Dry-run mode");
    expect(JSON.parse((await request(address, "/api/v1/notifications")).body)).toMatchObject({ dry_run: false });
    await report(address, "probe", "failure");
    await waitUntil(() => shadowHits.length >= 2, "first live opening");
    expect(shadowHits.toSorted()).toEqual(["automation:2:shadow_wake", "incident:2:open:shadow"]);
  }, { timeout: 15_000 });
}, 35_000);

it("hands delivery to one monitor at a time and rolls back a pending retry", async () => {
  await using fixture = await temporaryDirectory();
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

  async function monitor(name: string, target: ReturnType<typeof localReceiver>) {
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
        notifications: { hook: webhook(target, "/") },
      }),
    };
  }
  const old = await monitor("previous", previous);
  const trial = await monitor("candidate", candidate);

  const remaining = timeBudget(25_000);
  // start the silent monitor first, and stop the sender before changing ownership
  async function outage(sender: typeof old, silent: typeof old, incident: number) {
    await checkServer(await silent.config(true), async shadow => {
      await checkServer(await sender.config(false), async live => {
        for (const outcome of ["failure", "success"] as const) {
          await silent.report(shadow, "api", outcome);
          await sender.report(live, "api", outcome);
          const event = outcome === "failure" ? "open" : "recover";
          const event_id = `incident:${incident}:${event}:hook`;
          expect((await notifications(shadow))[0]).toMatchObject({ event_id, status: "dry_run", attempt_count: 0 });
          const status = reject ? "pending" : "sent";
          await waitUntil(async () => {
            const [row] = await notifications(live);
            return row?.event_id === event_id && row.status === status && row.attempt_count === 1;
          }, `${event_id} ${status}`);
          if (reject) return; // stop during backoff, before recovery
        }
      }, { timeout: remaining() });
    }, { timeout: remaining(testTimeoutMs) });
  }

  await outage(old, trial, 1);
  await outage(trial, old, 2);
  reject = true;
  await outage(trial, old, 3);
  reject = false;
  // close the retry before returning ownership and reconcile the outstanding outage silently
  for (const copy of [trial, old]) {
    await checkServer(await copy.config(true), async address => {
      expect((await notifications(address))[0]).toMatchObject({
        event_id: "incident:3:open:hook", status: "dry_run", next_attempt_at_ms: null,
        attempt_count: copy === trial ? 1 : 0,
      });
      await copy.report(address, "api", "success");
    }, { timeout: remaining() });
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

it("supersedes an opening retry when the incident recovers", async () => {
  await using fixture = await temporaryDirectory();
  const { configure, report } = await actionMonitor(fixture.path);
  const deliveries: { event: string; state: string; eventId: string | null }[] = [];
  let status = 503;
  using receiver = localReceiver(async (req) => {
    const { event, incident } = await readWebhook(req);
    deliveries.push({ event, state: incident.state, eventId: req.headers.get("x-vigilo-event-id") });
    return new Response(null, { status });
  });
  const config = await configure({ actions: retryActions, notifications: { hook: webhook(receiver) } });

  await checkServer(config, async (address) => {
    await report(address, "failure");
    await waitForRetry(address, "open");
    status = 200;
    await report(address, "success");
    const { open, recovery } = await waitFor(async () => {
      const rows = await notifications(address);
      const first = rows.find(row => row.event_kind === "open");
      const recovered = rows.find(row => row.event_kind === "recover");
      if (first?.status === "suppressed" && recovered?.status === "sent") return { open: first, recovery: recovered };
    }, "recovery superseding opening retry");
    expect(open).toMatchObject({ suppression_reason: "superseded", next_attempt_at_ms: null });
    expect(deliveries.filter(row => row.event === "open")).toHaveLength(1);
    expect(deliveries.filter(row => row.event === "recover")).toEqual([
      { event: "recover", state: "recovered", eventId: recovery.event_id },
    ]);
  }, { timeout: 20_000 });
}, 25_000);

it("suppresses recovery during maintenance after a live opening", async () => {
  await using fixture = await temporaryDirectory();
  const { configure, report } = await actionMonitor(fixture.path);
  let deliveries = 0;
  using receiver = localReceiver(() => {
    deliveries++;
    return new Response(null);
  });
  const settings = {
    actions: { initial_backoff: "100ms", max_attempts: 3 },
    notifications: { hook: webhook(receiver) },
  };
  await checkServer(await configure(settings), async (address) => {
    await report(address, "failure");
    await waitUntil(async () => (await notifications(address)).some(
      row => row.event_kind === "open" && row.status === "sent",
    ), "live open before silence");
  }, { timeout: 10_000 });
  expect(deliveries).toBe(1);

  const silenced = await configure({
    ...settings,
    silences: { maint: { ends_at: "2099-01-01T00:00:00Z", checks: ["api"], reason: "Window" } },
  });
  await checkServer(silenced, async (address) => {
    await report(address, "success");
    const recovery = await waitFor(
      async () => (await notifications(address)).find(row => row.event_kind === "recover"),
      "silenced recovery row",
    );
    expect(recovery).toMatchObject({ status: "suppressed", suppression_reason: "silence" });
    expect(deliveries).toBe(1);
  }, { timeout: 10_000 });
}, 25_000);

it.each(["dry-run", "url"] as const)("stops a pending retry after a %s change on restart", async (change) => {
  await using fixture = await temporaryDirectory();
  const { configure, report } = await actionMonitor(fixture.path);
  const events: string[] = [];
  let status = 503;
  using original = localReceiver(async (req) => {
    const { event } = await readWebhook(req);
    events.push(event);
    return new Response(null, { status });
  });
  let replacementHits = 0;
  using replacement = localReceiver(() => {
    replacementHits++;
    return new Response(null);
  });
  const config = (restart: boolean) => configure({
    actions: { dry_run: restart && change === "dry-run", initial_backoff: "30s" },
    notifications: { hook: webhook(restart && change === "url" ? replacement : original) },
  });
  await checkServer(await config(false), async (address) => {
    await report(address, "failure");
    await waitUntil(async () => {
      const [row] = await notifications(address);
      return row?.status === "pending" && row.attempt_count === 1;
    }, `pending retry before ${change} change`);
  });
  expect(events).toEqual(["open"]);
  await checkServer(await config(true), async (address) => {
    const [row] = await notifications(address);
    expect(row?.status).toBe(change === "dry-run" ? "dry_run" : "failed");
    expect(events).toEqual(["open"]);
    expect(replacementHits).toBe(0);
  });
  if (change === "dry-run") {
    status = 200;
    await checkServer(await config(false), async (address) => {
      await report(address, "success");
      await waitForRecovery(address);
      const rows = await notifications(address);
      expect(rows.map(row => row.event_kind)).toEqual(["recover", "open"]);
      expect(rows[1]).toMatchObject({ attempt_count: 1, status: "dry_run" });
      await waitForSent(address, "live recovery after dry-run");
      expect(events).toEqual(["open", "recover"]);
    });
  }
}, 30_000);

it("rejects a second server before it can replay a live delivery", async () => {
  await using fixture = await temporaryDirectory();
  const { configure, report } = await actionMonitor(fixture.path);
  const release = Promise.withResolvers<void>();
  let calls = 0;
  using receiver = localReceiver(async () => {
    if (++calls === 1) await release.promise;
    return new Response(null, { status: 204 });
  });
  const config = await configure({
    actions: { timeout: "10s" },
    notifications: { alerts: webhook(receiver) },
  });
  await checkServer(config, async (address) => {
    await report(address, "failure");
    await waitUntil(() => calls === 1, "first delivery");
    try {
      // both listeners use ephemeral ports and share a single database.
      await expect(checkServer(config, async (other) => {
        await waitForSent(other, "duplicate delivery");
      })).rejects.toThrow("database is already in use by another server");
    } finally {
      release.resolve();
    }
    await waitForSent(address, "original delivery");
  }, { timeout: testTimeoutMs });
  await checkServer(config, async (address) => {
    expect(await notifications(address)).toMatchObject([{ status: "sent", attempt_count: 1 }]);
    expect(calls).toBe(1);
  });
}, 2 * testTimeoutMs);

it("stops pending retries when topic, query or header secrets rotate on restart", async () => {
  await using fixture = await temporaryDirectory();
  const { configure, report } = await actionMonitor(fixture.path);
  const hits: string[] = [];
  using receiver = localReceiver((req) => {
    const url = new URL(req.url);
    hits.push(url.pathname + url.search);
    return new Response("retry me", { status: 503 });
  });
  const topic = join(fixture.path, "topic");
  const route = join(fixture.path, "route");
  await Bun.write(topic, "old-topic");
  await Bun.write(route, "route-a");
  const config = await configure({
    actions: { initial_backoff: "30s", max_attempts: 3 },
    notifications: {
      alerts: { kind: "ntfy", base_url: receiver.url.origin + "/ntfy", topic_file: topic },
      hook: { ...webhook(receiver), query_secrets: { route: { value_file: route } } },
      tenant: { ...webhook(receiver), header_secrets: { authorization: { value_file: route } } },
    },
  });
  await checkServer(config, async (address) => {
    await report(address, "failure");
    await waitUntil(async () => {
      const rows = await notifications(address);
      return rows.length === 3 && rows.every(row => row.status === "pending" && row.attempt_count === 1);
    }, "initial failed notification attempts before rotation");
  }, { timeout: 10_000 });

  await Bun.write(topic, "new-topic");
  await Bun.write(route, "route-b");
  const before = hits.length;
  await checkServer(config, async (address) => {
    const rows = await notifications(address);
    expect(rows.filter(row => row.incident_id === 1 && row.status === "failed")).toHaveLength(3);
    expect(hits.slice(before)).toEqual([]);
  }, { timeout: 10_000 });
}, 25_000);

it("supersedes pending open-only notifications on recovery", async () => {
  await using fixture = await temporaryDirectory();
  const { configure, report } = await actionMonitor(fixture.path);
  let calls = 0;
  let status = 503;
  using receiver = localReceiver(() => {
    calls++;
    return new Response(null, { status });
  });
  const config = await configure({
    actions: retryActions,
    notifications: { oo_hook: { ...webhook(receiver), on: ["open"] } },
  });
  await checkServer(config, async (address) => {
    await report(address, "failure");
    await waitForRetry(address, "open");
    status = 200;
    await report(address, "success");
    const rows = await waitFor(async () => {
      const current = await notifications(address);
      const open = current.find(row => row.event_kind === "open");
      return open?.status === "suppressed" ? current : undefined;
    }, "open-only supersession on recovery");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ suppression_reason: "superseded", next_attempt_at_ms: null });
    expect(calls).toBe(1);
  }, { timeout: 15_000 });
}, 20_000);

it("supersedes a pending recovery retry when a new outage opens", async () => {
  await using fixture = await temporaryDirectory();
  const { configure, report } = await actionMonitor(fixture.path);
  let failRecovery = true;
  const events: { event: string; incidentId: number }[] = [];
  using receiver = localReceiver(async (req) => {
    const { event, incident } = await readWebhook(req);
    events.push({ event, incidentId: incident.id });
    return new Response(null, { status: event === "recover" && failRecovery ? 503 : 200 });
  });
  const config = await configure({ actions: retryActions, notifications: { flap_hook: webhook(receiver) } });
  const opening = (incident: number) => (row: NotificationRow) =>
    row.incident_id === incident && row.event_kind === "open";
  const recovery = (row: NotificationRow) => row.incident_id === 1 && row.event_kind === "recover";
  await checkServer(config, async (address) => {
    await report(address, "failure");
    await waitUntil(
      async () => (await notifications(address)).find(opening(1))?.status === "sent",
      "incident 1 opening sent",
    );

    await report(address, "success");
    await waitForRetry(address, "recover");

    failRecovery = false;
    await report(address, "failure");
    const superseded = await waitFor(async () => {
      const rows = await notifications(address);
      const open = rows.find(opening(2));
      const prior = rows.find(recovery);
      if (open?.status === "sent" && prior?.status === "suppressed") return prior;
    }, "incident 2 opening superseding incident 1 recovery");
    expect(superseded).toMatchObject({
      next_attempt_at_ms: null, status: "suppressed", suppression_reason: "superseded",
    });
    expect(events.filter(row => row.event === "recover" && row.incidentId === 1)).toHaveLength(1);
    expect(events).toContainEqual({ event: "open", incidentId: 2 });
  }, { timeout: 20_000 });
}, 25_000);

it.each(["success", "failure", "restart"] as const)(
  "resolves an opening waiting on an obsolete in-flight request after %s",
  async (outcome) => {
    await using fixture = await temporaryDirectory();
    const { configure, report } = await actionMonitor(fixture.path);
    const openings: number[] = [];
    const releaseFirst = Promise.withResolvers<number>();
    using receiver = localReceiver(async (req) => {
      const { incident } = await readWebhook(req);
      openings.push(incident.id);
      if (incident.id !== 1) return new Response(null);
      const timeout = setTimeout(() => releaseFirst.resolve(504), 15_000);
      try {
        return new Response(null, { status: await releaseFirst.promise });
      } finally {
        clearTimeout(timeout);
      }
    });
    const config = await configure({
      actions: { initial_backoff: "100ms", timeout: "18s", max_attempts: 3 },
      notifications: { hook: { ...webhook(receiver), on: ["open"], cooldown: "1h" } },
    });

    async function opening(address: string, incident: number) {
      return (await notifications(address)).find(row => row.incident_id === incident);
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
      await checkServer(config, async (address) => {
        await report(address, "failure");
        await waitUntil(() => openings.length > 0, "first opening started");
        await report(address, "success");
        await waitUntil(
          async () => (await opening(address, 1))?.suppression_reason === "superseded",
          "first opening superseded",
        );
        await report(address, "failure");
        const next = await waitFor(() => opening(address, 2), "second opening waiting");
        expect(next).toMatchObject({ status: "pending", next_attempt_at_ms: null, attempt_count: 0 });
        expect(openings).toEqual([1]);

        if (outcome === "restart") return;
        releaseFirst.resolve(outcome === "success" ? 200 : 503);
        if (outcome === "failure") {
          await expectSecondSent(address);
          const first = await opening(address, 1);
          expect(first).toMatchObject({ suppression_reason: "superseded", attempt_count: 1, last_status_code: 503 });
          return;
        }
        const suppressed = await waitFor(async () => {
          const row = await opening(address, 2);
          return row?.status === "suppressed" ? row : undefined;
        }, "second opening suppressed after first succeeded");
        expect(suppressed).toMatchObject({ suppression_reason: "cooldown", attempt_count: 0 });
        expect(openings).toEqual([1]);
        expect((await opening(address, 1))?.status).toBe("sent");
        const html = (await request(address, "/incidents/1")).body;
        expect(html).toContain("<details>");
        const attempts = /<summary id='attempts-(\d+)'>Attempts 1\/3<span class='sr-only'> for [^<]+notification #\1<\/span><\/summary>/.exec(html);
        expect(attempts).not.toBeNull();
        expect(html).toContain("data-owner='attempt:" + attempts![1] + ":1'");
        expect(html).toContain("<td>#1</td>");
        expect(html).toContain("<td data-caption='HTTP'>200</td>");
      }, { timeout: 25_000 });

      if (outcome === "restart") {
        releaseFirst.resolve(503);
        await checkServer(config, async (address) => {
          await expectSecondSent(address);
          const first = await opening(address, 1);
          if (!first) throw new Error("missing first opening after restart");
          expect(first).toMatchObject({ suppression_reason: "superseded", attempt_count: 1 });
          const history = await request(address, `/api/v1/notifications/${first.id}/attempts`);
          expect(JSON.parse(history.body)).toHaveProperty("attempts[0].outcome", "interrupted");
        }, { timeout: 15_000 });
      }
    } finally {
      releaseFirst.resolve(503);
    }
  },
  45_000,
);

it("delivers an unrelated notification after a stalled attempt and before its retry", async () => {
  await using fixture = await temporaryDirectory();
  const { sources, check, report } = await reporter(fixture.path);
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  using failing = localReceiver(async () => {
    calls.push("failing");
    await release.promise;
    return new Response(null, { status: 503 });
  });
  using healthy = localReceiver(() => {
    calls.push("healthy");
    return new Response(null, { status: 204 });
  });
  const config = await writeConfig(fixture.path, {
    auth: "none",
    storage: { path: join(fixture.path, "state.db") },
    incidents: { failure_threshold: 1 },
    sources,
    checks: { api: check, web: check },
    actions: { initial_backoff: "100ms", max_attempts: 2, timeout: "20s" },
    notifications: {
      failing: { ...webhook(failing), checks: ["api"] },
      healthy: { ...webhook(healthy), checks: ["web"] },
    },
  });

  await checkServer(config, async (address) => {
    try {
      await report(address, "api", "failure");
      await waitUntil(() => calls.length > 0, "first webhook started");
      await report(address, "web", "failure");
      const queued = (await notifications(address)).find(row => row.destination === "healthy");
      expect(queued).toMatchObject({ status: "pending", attempt_count: 0 });
      expect(calls).toEqual(["failing"]);
    } finally {
      release.resolve();
    }

    const rows = await waitFor(async () => {
      const page = await notifications(address);
      return page.length === 2 && page.every(row => row.status !== "pending") ? page : undefined;
    }, "healthy delivery and exhausted retry");
    expect(calls).toEqual(["failing", "healthy", "failing"]);
    expect(rows.find(row => row.destination === "healthy")).toMatchObject({
      status: "sent", attempt_count: 1, last_status_code: 204,
    });
    expect(rows.find(row => row.destination === "failing")).toMatchObject({
      status: "failed", attempt_count: 2, last_status_code: 503,
    });
  }, { timeout: 20_000 });
}, 25_000);

it("retries a notification while an automation is blocked and records uncertainty on shutdown", async () => {
  await using fixture = await temporaryDirectory();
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
    notifications: { alert: webhook(receiver, "/alert") },
    automations: { wake: { checks: ["api"], url: receiver.url.origin + "/wake" } },
    checks: { api: { url: target.url.href, interval: "1s" } },
  });
  try {
    await checkServer(config, async (address) => {
      await waitForSent(address, "notification retry during automation");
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
}, 15_000);

it("isolates paired recovery and cooldown across webhook replacements on restart", async () => {
  await using fixture = await temporaryDirectory();
  const { configure, report } = await actionMonitor(fixture.path);
  const events: string[] = [];
  using receiver = localReceiver(async (req) => {
    const { event } = await readWebhook(req);
    events.push(`${req.headers.get("x-team")}:${event}`);
    return new Response(null);
  });
  const config = (team: string) => configure({
    notifications: { alert: { ...webhook(receiver, "/alert"), headers: { "x-team": team }, cooldown: "5m" } },
  });
  await checkServer(await config("A"), async (address) => {
    await report(address, "failure");
    await waitForSent(address, "first opening");
  });
  const replacement = await config("B");
  await checkServer(replacement, async (address) => {
    await report(address, "success");
    await waitForRecovery(address);
    expect(await notifications(address)).toHaveLength(1);
  });
  await checkServer(replacement, async (address) => {
    await report(address, "failure");
    const opening = await waitFor(async () => {
      const row = (await notifications(address))[0];
      return row?.incident_id === 2 && row.status !== "pending" ? row : undefined;
    }, "replacement opening");
    expect(opening.status).toBe("sent");
    expect(events).toEqual(["A:open", "B:open"]);
  });
}, 30_000);

it("keeps ntfy recovery and cooldown across trailing slash changes", async () => {
  await using fixture = await temporaryDirectory();
  const { configure, report } = await actionMonitor(fixture.path);
  const topic = join(fixture.path, "topic");
  await Bun.write(topic, "alerts");
  const events: (string | null)[] = [];
  using ntfy = localReceiver((req) => {
    if (new URL(req.url).pathname !== "/ntfy/alerts") return new Response(null, { status: 404 });
    events.push(req.headers.get("x-vigilo-event-id"));
    return new Response(null);
  });
  const config = (suffix: string) => configure({
    notifications: {
      alert: { kind: "ntfy", base_url: `${ntfy.url.origin}/ntfy${suffix}`, topic_file: topic, cooldown: "5m" },
    },
  });
  await checkServer(await config(""), async (address) => {
    await report(address, "failure");
    await waitForSent(address, "ntfy opening");
  });
  await checkServer(await config("/"), async (address) => {
    await report(address, "success");
    await waitForRecovery(address);
    expect((await notifications(address))[0]?.event_kind).toBe("recover");
    await waitForSent(address, "ntfy recovery");
    await report(address, "failure");
    const opening = await waitFor(async () => {
      const [row] = await notifications(address);
      return row?.incident_id === 2 ? row : undefined;
    }, "second ntfy opening");
    expect(opening.suppression_reason).toBe("cooldown");
    expect(events).toEqual(["incident:1:open:alert", "incident:1:recover:alert"]);
  });
}, 2 * testTimeoutMs);
