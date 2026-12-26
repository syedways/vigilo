import { expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { checkServer, readProcess, request, temporaryDirectory, tokenFile, waitUntil, writeConfig } from "./fixtures";

it("checks monitoring reads against OpenAPI with Schemathesis", async () => {
  await using fixture = await temporaryDirectory();
  const dir = fixture.path;
  const token = randomBytes(32).toString("hex");
  const password = randomBytes(24).toString("hex");
  await Bun.write(join(dir, "admin"), password);
  await Bun.write(join(dir, "ntfy-topic"), "schemathesis-alerts");
  await Bun.write(join(dir, "wake-token"), "schemathesis-automation-secret");
  using receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("ok", { status: 200 });
    },
  });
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
  await checkServer(config, async (address) => {
    const headers = { authorization: "Bearer " + token };
    await waitUntil(async () => {
      const [incident, notif, automation] = await Promise.all([
        request(address, "/api/v1/incidents/1", { headers }),
        request(address, "/api/v1/notifications/1", { headers }),
        request(address, "/api/v1/automations/1", { headers }),
      ]);
      const notifReady = notif.status === 200 && JSON.parse(notif.body).status === "sent";
      const actReady = automation.status === 200 && JSON.parse(automation.body).status === "succeeded";
      return incident.status === 200 && notifReady && actReady;
    }, "contract examples with completed actions");
    const spec = join(import.meta.dir, "../site/public/openapi.json");
    const diagnostics = "/api/v1/readiness";
    expect((await request(address, diagnostics, { headers })).status).toBe(403);
    const basic = btoa("admin:" + password);
    for (const [filter, authorization] of [
      ["--exclude-path", headers.authorization],
      ["--include-path", "Basic " + basic],
    ] as const) {
      const child = Bun.spawn([
        "st", "run", spec, "--url", address, filter, diagnostics,
        "--header", "Authorization: " + authorization,
        "--phases", "examples,coverage", "--mode", "positive",
        "--checks", "not_a_server_error,status_code_conformance,content_type_conformance,response_schema_conformance",
        "--generation-deterministic", "--no-color",
      ], { cwd: dir, timeout: 45000, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, HOME: dir } });
      const { exitCode, stdout, stderr } = await readProcess(child);
      const output = (stdout + stderr).replaceAll(token, "[reader]").replaceAll(basic, "[admin]").replaceAll(password, "[password]");
      expect(exitCode, output).toBe(0);
      console.log(output);
    }
  }, { timeout: 50_000 });
}, 55000);
