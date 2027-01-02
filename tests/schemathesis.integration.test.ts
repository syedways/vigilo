import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { shape, text } from "../web/guards";
import { checkServer, localReceiver, request, temporaryDirectory, tokenFile, waitUntil, writeConfig } from "./fixtures";

// Give each role its own server lifetime. A slow reader pass must not leave
// the readiness check talking to a server that has already shut down.
const contractTimeoutMs = 45_000;
const serverTimeoutMs = contractTimeoutMs + 5_000;

const hasStatus = shape({ status: text });

function actionStatus(body: string) {
  const action: unknown = JSON.parse(body);
  if (!hasStatus(action)) throw new Error("missing action status");
  return action.status;
}

it.each(["reader", "admin"])("checks monitoring reads against OpenAPI with Schemathesis as %s", async role => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const token = randomBytes(32).toString("hex");
  const password = randomBytes(24).toString("hex");
  await Bun.write(join(dir, "admin"), password);
  await Bun.write(join(dir, "ntfy-topic"), "schemathesis-alerts");
  await Bun.write(join(dir, "wake-token"), "schemathesis-automation-secret");
  using receiver = localReceiver(() => new Response("ok", { status: 200 }));
  const receiverUrl = receiver.url.origin;
  const config = await writeConfig(dir, {
    storage: { path: join(dir, "state.db") },
    admin: { username: "admin", password_file: join(dir, "admin") },
    readers: { client: { ...await tokenFile(dir, "reader", token), scopes: ["monitoring", "incidents", "actions"] } },
    sources: { storage: await tokenFile(dir, "source", randomBytes(32).toString("hex")) },
    agents: { web: await tokenFile(dir, "agent", randomBytes(32).toString("hex")) },
    notifications: {
      alerts: {
        kind: "ntfy",
        base_url: receiverUrl,
        topic_file: join(dir, "ntfy-topic"),
      },
    },
    automations: {
      wake: {
        checks: ["api"],
        url: `${receiverUrl}/wake`,
        query_secrets: { token: { value_file: join(dir, "wake-token") } },
      },
    },
    checks: {
      api: {
        url: "http://127.0.0.1:0/",
        name: "API endpoint",
        group: "core",
        link: "https://status.example.test/api",
        interval: "1h",
        failure_threshold: 1,
      },
      tcp: { address: "127.0.0.1:1", interval: "1h" },
      worker: { kind: "reported", source: "storage", collector: "systemd", interval: "1m", report_within: "5m" },
    },
    silences: {
      planned: {
        ends_at: "2099-01-01T00:00:00Z",
        checks: ["tcp"],
        reason: "Contract validation window",
      },
    },
  });
  const deadline = AbortSignal.timeout(contractTimeoutMs);
  await checkServer(config, async (address, { runClient }) => {
    const headers = { authorization: "Bearer " + token };
    const read = (path: string) => request(address, path, { headers, signal: deadline });
    await waitUntil(async () => {
      const [incident, notif, automation] = await Promise.all([
        read("/api/v1/incidents/1"),
        read("/api/v1/notifications/1"),
        read("/api/v1/automations/1"),
      ]);
      const notifReady = notif.status === 200 && actionStatus(notif.body) === "sent";
      const actReady = automation.status === 200 && actionStatus(automation.body) === "succeeded";
      return incident.status === 200 && notifReady && actReady;
    }, "contract examples with completed actions");
    const spec = join(import.meta.dir, "../site/public/openapi.json");
    const diagnostics = "/api/v1/readiness";
    const basic = btoa("admin:" + password);
    const admin = role === "admin";
    if (admin) expect((await read(diagnostics)).status).toBe(403);
    const authorization = admin ? "Basic " + basic : headers.authorization;
    const { exitCode, stdout, stderr } = await runClient([
      "st", "run", spec, "--url", address, admin ? "--include-path" : "--exclude-path", diagnostics,
      "--header", "Authorization: " + authorization,
      "--phases", "examples,coverage", "--mode", "positive",
      "--checks", "not_a_server_error,status_code_conformance,content_type_conformance,response_schema_conformance",
      "--generation-deterministic", "--no-color",
    ], deadline, { cwd: dir, env: { PATH: process.env.PATH, HOME: dir } });
    const output = (stdout + stderr).replaceAll(token, "[reader]").replaceAll(basic, "[admin]").replaceAll(password, "[password]");
    expect(exitCode, output).toBe(0);
    console.log(output);
  }, { timeout: serverTimeoutMs });
}, serverTimeoutMs + 5_000);
